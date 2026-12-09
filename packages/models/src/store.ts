/**
 * `ModelStore` implementation: Handy catalog + Hugging Face downloads + OPFS.
 *
 * Design notes (see `README.md`):
 * - One OPFS directory per model (`<directory>/<modelId>/`). The weights are
 *   written as `data`, the marker `installed.json` promotes them, and
 *   `download.json` records the expected quantization/checksum so a partial
 *   download can be resumed or discarded safely.
 * - A download never materializes the file in memory: it streams from `fetch`
 *   through `Sha256` into an OPFS writable.
 * - Refreshing the catalog is best effort. Any network/parse/write error keeps
 *   the active list, as required by the architecture.
 */

import {
  AppError,
  isAppError,
  type CatalogRefreshResult,
  type InstalledModelInfo,
  type ModelDescriptor,
  type ModelDownloadOptions,
  type ModelStorageUsage,
  type ModelStore,
  type ModelStoreOptions,
} from '@whatsapp-transcribe/core';
import { loadBundledCatalog } from './bundled-catalog.js';
import catalogSource from './catalog/catalog-source.json';
import { parseCatalog, type Catalog, type CatalogModel } from './catalog/schema.js';
import {
  asrModels,
  catalogEntries,
  findModel,
  toModelDescriptor,
  type CatalogModelEntry,
} from './descriptor.js';
import { downloadVerified, type DownloadTarget, type FetchLike } from './download-stream.js';
import { resolveDownloadUrl } from './download.js';
import { BUNDLED_ENGINE_VERSION, getModelAvailability } from './engine-version.js';
import { joinKey, type ModelFileSystem, createOpfsFileSystem } from './storage.js';

export const DEFAULT_CATALOG_URL =
  'https://cdn.jsdelivr.net/npm/@handy-computer/models@latest/catalog.json';

const DATA_FILE = 'data';
const INSTALLED_FILE = 'installed.json';
const PARTIAL_FILE = 'download.json';
const CATALOG_CACHE_FILE = 'catalog-cache.json';
const CACHE_VERSION = 1;

const MODEL_ID_PATTERN = /^[\w.-]+$/;
const DEFAULT_CATALOG_TIMEOUT_MS = 20_000;

export interface ModelStoreFactoryOptions extends ModelStoreOptions {
  /** Injectable for tests and for a non-browser `fetch`. */
  readonly fetchImpl?: FetchLike;
  readonly now?: () => Date;
  /** In-memory/tests implementation; defaults to OPFS. */
  readonly fileSystem?: ModelFileSystem;
  /** Initial catalog (tests); persisted cache still wins when present. */
  readonly catalog?: Catalog;
  /** Engine version used for `minEngine` availability; defaults to `0.6.0`. */
  readonly engineVersion?: string;
  readonly catalogTimeoutMs?: number;
}

interface InstalledMetadata {
  readonly version: 1;
  readonly modelId: string;
  readonly quant: string;
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly installedAt: string;
  readonly descriptor: ModelDescriptor;
}

interface PartialMetadata {
  readonly version: 1;
  readonly modelId: string;
  readonly quant: string;
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface CatalogCache {
  readonly version: 1;
  readonly updatedAt: string;
  readonly catalog: unknown;
}

export class HandyModelStore implements ModelStore {
  private readonly fs: ModelFileSystem;
  private readonly catalogUrl: string;
  private readonly engineVersion: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => Date;
  private readonly fallbackCatalog: Catalog;
  private readonly catalogTimeoutMs: number;
  private readonly activeDownloads = new Map<string, Promise<InstalledModelInfo>>();

  private catalog: Catalog | undefined;
  private catalogUpdatedAt: string;

  constructor(options: ModelStoreFactoryOptions = {}) {
    if (options.storage !== undefined && options.storage !== 'opfs') {
      throw new AppError(
        'not_implemented',
        'Only OPFS storage is implemented; the Cache API backend is not available',
      );
    }
    this.fs = options.fileSystem ?? createOpfsFileSystem(options.directoryName ?? 'models');
    this.catalogUrl = options.catalogUrl ?? DEFAULT_CATALOG_URL;
    this.engineVersion = options.engineVersion ?? BUNDLED_ENGINE_VERSION;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.fallbackCatalog = options.catalog ?? loadBundledCatalog();
    this.catalogTimeoutMs = options.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
    this.catalogUpdatedAt = bundledUpdatedAt();
  }

  async listAvailable(): Promise<readonly ModelDescriptor[]> {
    const catalog = await this.ensureCatalog();
    return asrModels(catalog)
      .filter((model) => getModelAvailability(model.minEngine, this.engineVersion).available)
      .map((model) => toModelDescriptor(model));
  }

  /**
   * Richer view used by the settings UI: includes quantization choices and
   * engine compatibility. `ModelDescriptor` cannot express "unavailable"
   * without changing the shared contract.
   */
  async listCatalogEntries(): Promise<readonly CatalogModelEntry[]> {
    const catalog = await this.ensureCatalog();
    return catalogEntries(catalog, this.engineVersion);
  }

  async listInstalled(): Promise<readonly InstalledModelInfo[]> {
    const entries = await this.fs.list('');
    const installed: InstalledModelInfo[] = [];
    for (const entry of entries) {
      if (entry.kind !== 'directory' || !MODEL_ID_PATTERN.test(entry.name)) continue;
      const metadata = await this.readInstalled(entry.name);
      if (metadata !== null) installed.push(toInstalledInfo(metadata));
    }
    installed.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
    return installed;
  }

  async isInstalled(modelId: string): Promise<boolean> {
    assertModelId(modelId);
    return (await this.readInstalled(modelId)) !== null;
  }

  async download(modelId: string, options: ModelDownloadOptions = {}): Promise<InstalledModelInfo> {
    assertModelId(modelId);
    // Reserve the slot before the first await so two callers cannot both pass
    // the check and write the same OPFS entry concurrently.
    if (this.activeDownloads.has(modelId)) {
      throw new AppError('invalid_request', `Model ${modelId} is already being downloaded`, {
        details: { reason: 'download_in_progress', modelId },
      });
    }

    const task = this.runDownload(modelId, options);
    this.activeDownloads.set(modelId, task);
    try {
      return await task;
    } finally {
      this.activeDownloads.delete(modelId);
    }
  }

  private async runDownload(
    modelId: string,
    options: ModelDownloadOptions,
  ): Promise<InstalledModelInfo> {
    const model = await this.requireModel(modelId);
    const quant = options.quant ?? model.quant;
    if (model.files[quant] === undefined) {
      throw new AppError('invalid_request', `Model ${modelId} has no quantization ${quant}`, {
        details: { modelId, quant, quants: Object.keys(model.files) },
      });
    }
    const availability = getModelAvailability(model.minEngine, this.engineVersion);
    if (!availability.available) {
      throw new AppError(
        'model_download_failed',
        `Model ${modelId} requires engine ${availability.minEngine ?? '?'} (bundled ${this.engineVersion})`,
        {
          details: {
            reason: 'unsupported_engine',
            modelId,
            minEngine: availability.minEngine,
            engineVersion: this.engineVersion,
          },
        },
      );
    }

    return this.performDownload(model, quant, options);
  }

  async open(modelId: string): Promise<File> {
    assertModelId(modelId);
    const metadata = await this.readInstalled(modelId);
    if (metadata === null) {
      throw new AppError('model_not_installed', `Model ${modelId} is not installed`, {
        details: { modelId },
      });
    }
    const file = await this.fs.getFile(joinKey(modelId, DATA_FILE));
    if (file === null || file.size !== metadata.bytes) {
      throw new AppError('model_not_installed', `Model ${modelId} files are missing or incomplete`, {
        details: { modelId },
      });
    }
    return file;
  }

  async remove(modelId: string): Promise<void> {
    assertModelId(modelId);
    await this.fs.removePrefix(modelId);
  }

  async storageUsage(): Promise<ModelStorageUsage> {
    const estimate = await this.fs.estimate();
    if (estimate !== null) {
      return { usedBytes: estimate.usageBytes, quotaBytes: estimate.quotaBytes };
    }
    // Fallback for browsers without `navigator.storage.estimate()`: at least
    // account for installed weights (partial downloads are ignored).
    const entries = await this.fs.list('');
    let usedBytes = 0;
    for (const entry of entries) {
      if (entry.kind !== 'directory' || !MODEL_ID_PATTERN.test(entry.name)) continue;
      const metadata = await this.readInstalled(entry.name);
      if (metadata !== null) usedBytes += metadata.bytes;
    }
    return { usedBytes, quotaBytes: null };
  }

  async refreshCatalog(): Promise<CatalogRefreshResult> {
    const current = await this.ensureCatalog();
    const currentCount = asrModels(current).length;

    try {
      const text = await this.fetchCatalogText();
      const parsed = parseCatalog(JSON.parse(text) as unknown);
      if (JSON.stringify(parsed) === JSON.stringify(current)) {
        return { updated: false, models: currentCount, updatedAt: this.catalogUpdatedAt };
      }
      const updatedAt = this.now().toISOString();
      const cache: CatalogCache = { version: CACHE_VERSION, updatedAt, catalog: parsed };
      await this.fs.writeText(CATALOG_CACHE_FILE, JSON.stringify(cache));
      this.catalog = parsed;
      this.catalogUpdatedAt = updatedAt;
      return { updated: true, models: asrModels(parsed).length, updatedAt };
    } catch {
      // Offline, schema mismatch, oversized body, quota: keep the current list.
      return { updated: false, models: currentCount, updatedAt: this.catalogUpdatedAt };
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Catalog                                                                */
  /* ---------------------------------------------------------------------- */

  private async ensureCatalog(): Promise<Catalog> {
    if (this.catalog !== undefined) return this.catalog;
    try {
      const text = await this.fs.readText(CATALOG_CACHE_FILE);
      if (text !== null) {
        const value: unknown = JSON.parse(text);
        if (isRecord(value) && value['version'] === CACHE_VERSION) {
          const updatedAt = value['updatedAt'];
          if (typeof updatedAt === 'string') {
            const cached = parseCatalog(value['catalog']);
            this.catalog = cached;
            this.catalogUpdatedAt = updatedAt;
            return cached;
          }
        }
      }
    } catch {
      // Corrupt cache: fall back to the bundled snapshot and keep going.
    }
    this.catalog = this.fallbackCatalog;
    return this.catalog;
  }

  private async requireModel(modelId: string): Promise<CatalogModel> {
    const catalog = await this.ensureCatalog();
    const model = findModel(catalog, modelId);
    if (model === undefined || model.role !== 'asr') {
      throw new AppError('invalid_request', `Unknown speech-to-text model: ${modelId}`, {
        details: { modelId },
      });
    }
    return model;
  }

  private async fetchCatalogText(): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.catalogTimeoutMs);
    try {
      const response = await this.fetchImpl(this.catalogUrl, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AppError('network_error', `Catalog refresh failed with HTTP ${response.status}`, {
          details: { status: response.status },
        });
      }
      return response.text();
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Installed metadata                                                     */
  /* ---------------------------------------------------------------------- */

  private async readInstalled(modelId: string): Promise<InstalledMetadata | null> {
    const text = await this.fs.readText(joinKey(modelId, INSTALLED_FILE));
    if (text === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isInstalledMetadata(value, modelId)) return null;
    const size = await this.fs.size(joinKey(modelId, DATA_FILE));
    if (size !== value.bytes) return null;
    return value;
  }

  /* ---------------------------------------------------------------------- */
  /* Download                                                               */
  /* ---------------------------------------------------------------------- */

  private async performDownload(
    model: CatalogModel,
    quant: string,
    options: ModelDownloadOptions,
  ): Promise<InstalledModelInfo> {
    const file = model.files[quant];
    if (file === undefined) {
      throw new AppError('invalid_request', `Model ${model.id} has no quantization ${quant}`);
    }

    const installed = await this.readInstalled(model.id);
    if (installed !== null) {
      if (installed.quant === quant && installed.sha256 === file.sha256) {
        return toInstalledInfo(installed);
      }
      await this.remove(model.id);
    }

    const directory = model.id;
    const dataKey = joinKey(directory, DATA_FILE);
    const partialKey = joinKey(directory, PARTIAL_FILE);
    const installedKey = joinKey(directory, INSTALLED_FILE);

    const partial = await this.readPartial(partialKey, model.id);
    if (partial !== null) {
      if (
        partial.quant !== quant ||
        partial.sha256 !== file.sha256 ||
        partial.filename !== file.filename ||
        partial.bytes !== file.size
      ) {
        await this.fs.removePrefix(directory);
      }
    }
    let existingBytes = (await this.fs.size(dataKey)) ?? 0;
    if (existingBytes > 0 && (await this.readPartial(partialKey, model.id)) === null) {
      // Orphan file without provenance: we cannot know its quantization.
      await this.fs.remove(dataKey);
      existingBytes = 0;
    }

    await this.preflightStorage(file.size - existingBytes);

    const partialMetadata: PartialMetadata = {
      version: 1,
      modelId: model.id,
      quant,
      filename: file.filename,
      bytes: file.size,
      sha256: file.sha256,
    };
    await this.fs.writeText(partialKey, JSON.stringify(partialMetadata));

    const fs = this.fs;
    const sink = await fs.openForAppend(dataKey, existingBytes);
    const target: DownloadTarget = {
      existingBytes,
      async *readExisting() {
        const readable = await fs.openRead(dataKey);
        if (readable === null) return;
        yield* readable.chunks();
      },
      write: (chunk) => sink.write(chunk),
      close: () => sink.close(),
      discard: () => sink.discard(),
    };

    try {
      await downloadVerified({
        url: resolveDownloadUrl(model.repository, model.revision, file.filename),
        expectedSize: file.size,
        expectedSha256: file.sha256,
        target,
        fetchImpl: this.fetchImpl,
        signal: options.signal,
        onProgress:
          options.onProgress === undefined
            ? undefined
            : (receivedBytes, totalBytes) =>
                options.onProgress?.({ modelId: model.id, receivedBytes, totalBytes }),
        restart: async () => {
          const fresh = await fs.openForAppend(dataKey, 0);
          return {
            existingBytes: 0,
            async *readExisting() {
              return;
            },
            write: (chunk) => fresh.write(chunk),
            close: () => fresh.close(),
            discard: () => fresh.discard(),
          };
        },
      });
    } catch (error) {
      // Always release the writable, including the pre-abort and early-size-error
      // paths where `downloadVerified` never touched the sink. OPFS keeps a
      // writable locked until it is closed or discarded.
      await target.close().catch(() => undefined);
      if (
        !isAppError(error) ||
        (error.code !== 'cancelled' && error.code !== 'network_error')
      ) {
        await this.fs.remove(dataKey).catch(() => undefined);
        await this.fs.remove(partialKey).catch(() => undefined);
      }
      throw error;
    }

    const installedAt = this.now().toISOString();
    const metadata: InstalledMetadata = {
      version: 1,
      modelId: model.id,
      quant,
      filename: file.filename,
      bytes: file.size,
      sha256: file.sha256,
      installedAt,
      descriptor: toModelDescriptor(model, quant),
    };
    try {
      await this.fs.writeText(installedKey, JSON.stringify(metadata));
    } catch (error) {
      await this.fs.remove(dataKey).catch(() => undefined);
      await this.fs.remove(partialKey).catch(() => undefined);
      throw error;
    }
    await this.fs.remove(partialKey).catch(() => undefined);
    return toInstalledInfo(metadata);
  }

  private async readPartial(key: string, modelId: string): Promise<PartialMetadata | null> {
    const text = await this.fs.readText(key);
    if (text === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
    return isPartialMetadata(value, modelId) ? value : null;
  }

  private async preflightStorage(neededBytes: number): Promise<void> {
    if (neededBytes <= 0) return;
    const estimate = await this.fs.estimate();
    if (estimate === null) return;
    if (estimate.usageBytes + neededBytes > estimate.quotaBytes) {
      throw new AppError('storage_error', 'Not enough storage space for this model', {
        details: {
          reason: 'quota_exceeded',
          neededBytes,
          usageBytes: estimate.usageBytes,
          quotaBytes: estimate.quotaBytes,
        },
      });
    }
  }
}

export function createModelStore(options: ModelStoreFactoryOptions = {}): HandyModelStore {
  return new HandyModelStore(options);
}

/* -------------------------------------------------------------------------- */
/* Validation helpers                                                         */
/* -------------------------------------------------------------------------- */

function assertModelId(modelId: string): void {
  if (!MODEL_ID_PATTERN.test(modelId)) {
    throw new AppError('invalid_request', `Invalid model id: ${modelId}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isModelDescriptor(value: unknown): value is ModelDescriptor {
  if (!isRecord(value)) return false;
  const capabilities = value['capabilities'];
  return (
    typeof value['id'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['family'] === 'string' &&
    value['role'] === 'asr' &&
    Array.isArray(value['languages']) &&
    value['languages'].every((language) => typeof language === 'string') &&
    isRecord(capabilities) &&
    typeof capabilities['streaming'] === 'boolean' &&
    typeof capabilities['translate'] === 'boolean' &&
    typeof capabilities['languageDetection'] === 'boolean' &&
    typeof capabilities['timestamps'] === 'boolean' &&
    typeof capabilities['diarize'] === 'boolean' &&
    typeof value['defaultQuant'] === 'string' &&
    typeof value['sizeBytes'] === 'number' &&
    value['sizeBytes'] > 0 &&
    (value['license'] === null || typeof value['license'] === 'string')
  );
}

function isInstalledMetadata(value: unknown, modelId: string): value is InstalledMetadata {
  if (!isRecord(value)) return false;
  return (
    value['version'] === CACHE_VERSION &&
    value['modelId'] === modelId &&
    typeof value['quant'] === 'string' &&
    typeof value['filename'] === 'string' &&
    typeof value['bytes'] === 'number' &&
    Number.isSafeInteger(value['bytes']) &&
    value['bytes'] > 0 &&
    typeof value['sha256'] === 'string' &&
    /^[0-9a-f]{64}$/.test(value['sha256']) &&
    typeof value['installedAt'] === 'string' &&
    !Number.isNaN(Date.parse(value['installedAt'])) &&
    isModelDescriptor(value['descriptor']) &&
    value['descriptor'].id === modelId
  );
}

function isPartialMetadata(value: unknown, modelId: string): value is PartialMetadata {
  if (!isRecord(value)) return false;
  return (
    value['version'] === CACHE_VERSION &&
    value['modelId'] === modelId &&
    typeof value['quant'] === 'string' &&
    typeof value['filename'] === 'string' &&
    typeof value['bytes'] === 'number' &&
    Number.isSafeInteger(value['bytes']) &&
    value['bytes'] > 0 &&
    typeof value['sha256'] === 'string' &&
    /^[0-9a-f]{64}$/.test(value['sha256'])
  );
}

function toInstalledInfo(metadata: InstalledMetadata): InstalledModelInfo {
  return {
    descriptor: metadata.descriptor,
    installedAt: metadata.installedAt,
    bytes: metadata.bytes,
    quant: metadata.quant,
  };
}

function bundledUpdatedAt(): string {
  const value: unknown = catalogSource;
  if (isRecord(value) && typeof value['fetchedAt'] === 'string') return value['fetchedAt'];
  return new Date(0).toISOString();
}