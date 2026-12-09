/**
 * `@whatsapp-transcribe/models` — Handy-compatible model catalog, download,
 * verification and storage.
 *
 * `createModelStore()` is the public entry point for the app. Everything else
 * is exposed for tests, tooling and the settings UI (catalog entries with
 * engine availability, quantization choices, byte formatting).
 */

export type {
  Catalog,
  CatalogCapabilities,
  CatalogEnglishPicks,
  CatalogFile,
  CatalogModel,
} from './catalog/schema.js';
export { parseCatalog, SUPPORTED_CATALOG_SCHEMA } from './catalog/schema.js';

export {
  HUGGING_FACE_ORIGIN,
  assertValidFilename,
  assertValidRepository,
  assertValidRevision,
  downloadUrls,
  requireFile,
  resolveDownloadUrl,
} from './download.js';

export {
  asrModels,
  catalogEntries,
  findModel,
  formatBytes,
  toModelDescriptor,
  toModelDescriptors,
  type CatalogModelEntry,
  type CatalogSelection,
} from './descriptor.js';

export {
  BUNDLED_ENGINE_VERSION,
  compareVersions,
  getModelAvailability,
  parseVersion,
  type ModelAvailability,
  type ModelUnavailableReason,
  type ParsedVersion,
} from './engine-version.js';

export { PORTUGUESE_MODEL_RANKING, recommendedModels } from './recommended.js';

export { loadBundledCatalog } from './bundled-catalog.js';

export { Sha256, sha256Hex, toHex } from './sha256.js';

export {
  downloadVerified,
  type DownloadTarget,
  type FetchLike,
  type VerifiedDownloadOptions,
} from './download-stream.js';

export {
  createOpfsFileSystem,
  joinKey,
  splitKey,
  type DirEntry,
  type FileSink,
  type ModelFileSystem,
  type ReadableFile,
  type StorageEstimate,
} from './storage.js';

export {
  DEFAULT_CATALOG_URL,
  HandyModelStore,
  createModelStore,
  type ModelStoreFactoryOptions,
} from './store.js';

export type { ModelStore, ModelStoreOptions } from '@whatsapp-transcribe/core';