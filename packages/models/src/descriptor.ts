/** Mapping from catalog entries to the shared `ModelDescriptor` contract. */

import type { ModelDescriptor } from '@whatsapp-transcribe/core';
import type { Catalog, CatalogModel } from './catalog/schema.js';
import { BUNDLED_ENGINE_VERSION, getModelAvailability, type ModelAvailability } from './engine-version.js';
import { requireFile } from './download.js';

export interface CatalogSelection {
  readonly model: CatalogModel;
  readonly quant: string;
}

/**
 * Everything the UI needs about one catalog model: the portable
 * `ModelDescriptor`, the available quantisations and engine compatibility.
 *
 * `ModelDescriptor` (core contract) has no field for "unavailable", so the
 * concrete store exposes this richer view separately to avoid changing the
 * shared contract. See `packages/models/README.md`.
 */
export interface CatalogModelEntry {
  readonly model: CatalogModel;
  readonly descriptor: ModelDescriptor;
  readonly quants: readonly string[];
  readonly availability: ModelAvailability;
}

/** Catalog models usable for speech-to-text, in catalog order. */
export function asrModels(catalog: Catalog): CatalogModel[] {
  return catalog.models.filter((model) => model.role === 'asr');
}

export function findModel(catalog: Catalog, id: string): CatalogModel | undefined {
  return catalog.models.find((model) => model.id === id);
}

export function toModelDescriptor(model: CatalogModel, quant: string = model.quant): ModelDescriptor {
  const file = requireFile(model, quant);
  return {
    id: model.id,
    name: model.name,
    family: model.family,
    role: model.role,
    languages: model.languages,
    capabilities: model.capabilities,
    defaultQuant: quant,
    sizeBytes: file.size,
    license: model.license,
  };
}

export function toModelDescriptors(catalog: Catalog): ModelDescriptor[] {
  return asrModels(catalog).map((model) => toModelDescriptor(model));
}

/** ASR catalog entries with quantisations and engine availability. */
export function catalogEntries(
  catalog: Catalog,
  engineVersion: string = BUNDLED_ENGINE_VERSION,
): CatalogModelEntry[] {
  return asrModels(catalog).map((model) => ({
    model,
    descriptor: toModelDescriptor(model),
    quants: Object.keys(model.files),
    availability: getModelAvailability(model.minEngine, engineVersion),
  }));
}

/**
 * Tiny helper for a "download size" label: the catalog stores exact byte
 * counts, the UI wants something human readable in pt-BR.
 */
export function formatBytes(bytes: number, locale = 'pt-BR'): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : 1;
  return `${value.toLocaleString(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })} ${units[unit]}`;
}