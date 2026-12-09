import { AppError } from '@whatsapp-transcribe/core';
import catalogJson from './catalog/catalog.json';
import { parseCatalog, type Catalog } from './catalog/schema.js';

let cached: Catalog | undefined;

/**
 * Parses the catalog snapshot bundled with the package. Lazy and cached so a
 * malformed snapshot fails at first use (visible in the UI) instead of at
 * module-import time.
 */
export function loadBundledCatalog(): Catalog {
  if (cached === undefined) {
    try {
      cached = parseCatalog(catalogJson);
    } catch (error) {
      throw new AppError('internal', 'Bundled model catalog is invalid', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return cached;
}