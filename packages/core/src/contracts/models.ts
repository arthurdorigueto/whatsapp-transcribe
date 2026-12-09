/**
 * Model catalog, download and storage contract.
 *
 * `@whatsapp-transcribe/models` implements this. Everything else (engine, UI,
 * backgrounds) only ever sees {@link ModelDescriptor} / {@link ModelStore};
 * no other package should know about Hugging Face, revisions or checksums.
 */

import type { InstalledModelInfo, ModelDescriptor, ModelId, Quantization } from '../types';

/**
 * Origins the extension is allowed to contact for model weights. Together with
 * {@link CATALOG_ORIGINS} this is the only network access in the whole product.
 * `*.hf.co` is required because huggingface.co answers
 * `resolve/<revision>/<file>` with a 302 to `us.aws.cdn.hf.co`.
 *
 * Handy also publishes its own paid mirror (`blob.handy.computer`); we do not
 * use it. Hugging Face is the single source of weights.
 */
export const MODEL_DOWNLOAD_ORIGINS: readonly string[] = [
  'https://huggingface.co/*',
  'https://*.hf.co/*',
];

/**
 * Where the optional catalog refresh comes from: the npm package Handy itself
 * ships (`@handy-computer/models`), served by jsDelivr.
 */
export const CATALOG_REFRESH_URL =
  'https://cdn.jsdelivr.net/npm/@handy-computer/models@latest/catalog.json';

export const CATALOG_ORIGINS: readonly string[] = ['https://cdn.jsdelivr.net/*'];

/** Every origin the extension may reach, for the manifest and for audits. */
export const ALLOWED_NETWORK_ORIGINS: readonly string[] = [
  ...MODEL_DOWNLOAD_ORIGINS,
  ...CATALOG_ORIGINS,
];

export interface ModelDownloadProgress {
  readonly modelId: ModelId;
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

export interface ModelDownloadOptions {
  /** Quantization to install; defaults to the catalog's default quant. */
  readonly quant?: Quantization;
  readonly onProgress?: (progress: ModelDownloadProgress) => void;
  readonly signal?: AbortSignal;
}

export interface ModelStorageUsage {
  readonly usedBytes: number;
  /** `null` when the browser does not expose an estimate. */
  readonly quotaBytes: number | null;
}

export interface CatalogRefreshResult {
  /** `false` when the cached/bundled catalog is already current. */
  readonly updated: boolean;
  readonly models: number;
  /** ISO-8601 timestamp of the catalog that is now active. */
  readonly updatedAt: string;
}

export interface ModelStore {
  /** Models bundled with the extension or fetched by `refreshCatalog`. */
  listAvailable(): Promise<readonly ModelDescriptor[]>;
  listInstalled(): Promise<readonly InstalledModelInfo[]>;
  isInstalled(modelId: ModelId): Promise<boolean>;
  /** Downloads, verifies (size + SHA-256) and stores a model. Resumable. */
  download(modelId: ModelId, options?: ModelDownloadOptions): Promise<InstalledModelInfo>;
  /** Opens the installed weights for the engine. Throws `model_not_installed`. */
  open(modelId: ModelId): Promise<File>;
  remove(modelId: ModelId): Promise<void>;
  storageUsage(): Promise<ModelStorageUsage>;
  /** Re-fetches the catalog from the pinned upstream URL; offline-safe. */
  refreshCatalog(): Promise<CatalogRefreshResult>;
}

/**
 * Storage backend. OPFS is the default because it streams multi-gigabyte files
 * without materializing them in memory; Cache API is the fallback where OPFS
 * is unavailable.
 *
 * The store lives in the *inference host* (Chrome: offscreen document,
 * Firefox: background page), not in the background service worker: a 500 MB
 * download outlives a Chrome service worker, and the `File` that `open()`
 * returns never has to cross extension messaging — the same context that owns
 * the store owns the engine worker, and a `File` survives `postMessage`.
 */
export type ModelStorageBackend = 'opfs' | 'cache';

export interface ModelStoreOptions {
  /** Overrides the bundled catalog (tests, future remote catalog). */
  readonly catalogUrl?: string;
  readonly storage?: ModelStorageBackend;
  /** Defaults to `navigator.storage` directory of the extension origin. */
  readonly directoryName?: string;
}

export type ModelStoreFactory = (options?: ModelStoreOptions) => ModelStore;