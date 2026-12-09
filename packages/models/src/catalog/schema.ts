/**
 * Handy model catalog schema (upstream: `cjpais/Handy`,
 * `src-tauri/src/catalog/catalog.json`, MIT).
 *
 * Handy pins every file by revision and SHA-256 and serves it from
 * `https://huggingface.co/<repository>/resolve/<revision>/<filename>`. The
 * shapes below mirror the fields this extension actually consumes; unknown
 * additive fields are preserved by the parser but not typed.
 */

import { AppError } from '@whatsapp-transcribe/core';
import type { ModelRole } from '@whatsapp-transcribe/core';

export interface CatalogFile {
  readonly filename: string;
  readonly size: number;
  /** Lowercase hex SHA-256 of the file. */
  readonly sha256: string;
}

export interface CatalogCapabilities {
  readonly streaming: boolean;
  readonly translate: boolean;
  readonly languageDetection: boolean;
  readonly timestamps: boolean;
  readonly diarize: boolean;
}

export interface CatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Hugging Face repository, e.g. `handy-computer/whisper-tiny-gguf`. */
  readonly repository: string;
  /** Pinned commit, so `resolve/<revision>` is immutable and CDN friendly. */
  readonly revision: string;
  readonly previousRevisions: readonly string[];
  readonly license: string | null;
  readonly family: string;
  readonly parameters: string | null;
  readonly languages: readonly string[];
  readonly capabilities: CatalogCapabilities;
  /** Default quantization label, e.g. `Q8_0`. */
  readonly quant: string;
  readonly role: ModelRole;
  readonly curated: boolean;
  readonly minEngine: string | null;
  readonly timestampGranularities: readonly string[];
  readonly maxAudioSeconds: number | null;
  readonly longFormStrategy: string | null;
  /** Keyed by quantization label: `F32`, `F16`, `BF16`, `Q8_0`, `Q6_K`, ... */
  readonly files: Readonly<Record<string, CatalogFile>>;
}

export interface CatalogEnglishPicks {
  readonly best: string | null;
  readonly fast: string | null;
  readonly accurate: string | null;
}

export interface Catalog {
  readonly schema: number;
  readonly transcribeCpp: string;
  readonly languageDetector: string | null;
  readonly englishPicks: CatalogEnglishPicks;
  readonly models: readonly CatalogModel[];
}

export const SUPPORTED_CATALOG_SCHEMA = 2;

const ROLES: readonly ModelRole[] = ['asr', 'vad', 'langid', 'turn', 'diarize'];

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Validates an untrusted JSON value (bundled snapshot, downloaded refresh or a
 * test fixture) and returns a typed catalog. Throws `invalid_request` with the
 * offending JSON path on the first problem.
 */
export function parseCatalog(input: unknown): Catalog {
  const root = asRecord(input, 'catalog');

  const schema = asNumber(root, 'schema', 'catalog', { integer: true });
  if (schema !== SUPPORTED_CATALOG_SCHEMA) {
    throw new AppError(
      'invalid_request',
      `Unsupported catalog schema ${schema}; expected ${SUPPORTED_CATALOG_SCHEMA}`,
    );
  }

  const modelsRaw = asArray(root, 'models', 'catalog');
  if (modelsRaw.length === 0) {
    throw new AppError('invalid_request', 'Catalog contains no models');
  }

  const models = modelsRaw.map((value, index) => parseModel(value, `catalog.models[${index}]`));
  const ids = new Set<string>();
  for (const model of models) {
    if (ids.has(model.id)) {
      throw new AppError('invalid_request', `Duplicate model id in catalog: ${model.id}`);
    }
    ids.add(model.id);
  }

  return {
    schema,
    transcribeCpp: asString(root, 'transcribeCpp', 'catalog'),
    languageDetector: asNullableString(root, 'languageDetector', 'catalog'),
    englishPicks: parseEnglishPicks(root['englishPicks'], 'catalog.englishPicks'),
    models,
  };
}

function parseModel(value: unknown, path: string): CatalogModel {
  const model = asRecord(value, path);
  const id = asString(model, 'id', path);
  if (!/^[\w.-]+$/.test(id)) {
    throw new AppError('invalid_request', `${path}.id has an invalid format: ${id}`);
  }

  const roleValue = asString(model, 'role', path);
  const role = ROLES.find((candidate) => candidate === roleValue);
  if (role === undefined) {
    throw new AppError('invalid_request', `${path}.role is unknown: ${roleValue}`);
  }

  const filesRaw = asRecord(model['files'], `${path}.files`);
  const files: Record<string, CatalogFile> = {};
  for (const [quant, fileValue] of Object.entries(filesRaw)) {
    files[quant] = parseFile(fileValue, `${path}.files.${quant}`);
  }
  if (Object.keys(files).length === 0) {
    throw new AppError('invalid_request', `${path}.files is empty`);
  }

  const quant = asString(model, 'quant', path);
  if (files[quant] === undefined) {
    throw new AppError('invalid_request', `${path}.quant ${quant} has no matching entry in files`);
  }

  return {
    id,
    name: asString(model, 'name', path),
    description: asString(model, 'description', path),
    repository: asString(model, 'repository', path),
    revision: asString(model, 'revision', path),
    previousRevisions: asOptionalStringArray(model['previousRevisions'], `${path}.previousRevisions`),
    license: asNullableString(model, 'license', path),
    family: asString(model, 'family', path),
    parameters: asNullableString(model, 'parameters', path),
    languages: asStringArray(model['languages'], `${path}.languages`),
    capabilities: parseCapabilities(model['capabilities'], `${path}.capabilities`),
    quant,
    role,
    curated: asBoolean(model, 'curated', path),
    minEngine: asNullableString(model, 'minEngine', path),
    timestampGranularities: asOptionalStringArray(
      model['timestampGranularities'],
      `${path}.timestampGranularities`,
    ),
    maxAudioSeconds: asNullableNumber(model, 'maxAudioSeconds', path),
    longFormStrategy: asNullableString(model, 'longFormStrategy', path),
    files,
  };
}

function parseFile(value: unknown, path: string): CatalogFile {
  const file = asRecord(value, path);
  const size = asNumber(file, 'size', path, { integer: true, min: 1 });
  const sha256 = asString(file, 'sha256', path);
  if (!SHA256_PATTERN.test(sha256)) {
    throw new AppError('invalid_request', `${path}.sha256 is not a lowercase SHA-256 digest`);
  }
  return { filename: asString(file, 'filename', path), size, sha256 };
}

function parseCapabilities(value: unknown, path: string): CatalogCapabilities {
  const caps = asRecord(value, path);
  return {
    streaming: asBoolean(caps, 'streaming', path),
    translate: asBoolean(caps, 'translate', path),
    languageDetection: asBoolean(caps, 'languageDetection', path),
    timestamps: asBoolean(caps, 'timestamps', path),
    diarize: asBoolean(caps, 'diarize', path),
  };
}

function parseEnglishPicks(value: unknown, path: string): CatalogEnglishPicks {
  if (value === undefined || value === null) {
    return { best: null, fast: null, accurate: null };
  }
  const picks = asRecord(value, path);
  return {
    best: asNullableString(picks, 'best', path),
    fast: asNullableString(picks, 'fast', path),
    accurate: asNullableString(picks, 'accurate', path),
  };
}

/* -------------------------------------------------------------------------- */
/* Small validators                                                           */
/* -------------------------------------------------------------------------- */

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AppError('invalid_request', `${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, path: string): readonly unknown[];
function asArray(root: Record<string, unknown>, key: string, path: string): readonly unknown[];
function asArray(
  valueOrRoot: unknown | Record<string, unknown>,
  keyOrPath: string,
  maybePath?: string,
): readonly unknown[] {
  const value =
    maybePath === undefined
      ? valueOrRoot
      : (valueOrRoot as Record<string, unknown>)[keyOrPath];
  const path = maybePath === undefined ? keyOrPath : `${maybePath}.${keyOrPath}`;
  if (!Array.isArray(value)) {
    throw new AppError('invalid_request', `${path} must be an array`);
  }
  return value;
}

function asString(root: Record<string, unknown>, key: string, path: string): string {
  const value = root[key];
  if (typeof value !== 'string') {
    throw new AppError('invalid_request', `${path}.${key} must be a string`);
  }
  return value;
}

function asNullableString(root: Record<string, unknown>, key: string, path: string): string | null {
  const value = root[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new AppError('invalid_request', `${path}.${key} must be a string or null`);
  }
  return value;
}

function asBoolean(root: Record<string, unknown>, key: string, path: string): boolean {
  const value = root[key];
  if (typeof value !== 'boolean') {
    throw new AppError('invalid_request', `${path}.${key} must be a boolean`);
  }
  return value;
}

function asNumber(
  root: Record<string, unknown>,
  key: string,
  path: string,
  options: { integer?: boolean; min?: number } = {},
): number {
  const value = root[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError('invalid_request', `${path}.${key} must be a number`);
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new AppError('invalid_request', `${path}.${key} must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new AppError('invalid_request', `${path}.${key} must be >= ${options.min}`);
  }
  return value;
}

function asNullableNumber(root: Record<string, unknown>, key: string, path: string): number | null {
  const value = root[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError('invalid_request', `${path}.${key} must be a number or null`);
  }
  return value;
}

function asStringArray(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new AppError('invalid_request', `${path} must be an array of strings`);
  }
  return value as string[];
}

function asOptionalStringArray(value: unknown, path: string): readonly string[] {
  if (value === undefined || value === null) return [];
  return asStringArray(value, path);
}