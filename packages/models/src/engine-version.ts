/**
 * Engine compatibility for catalog entries.
 *
 * The bundled engine is transcribe.cpp `0.6.0`; a catalog refresh may publish
 * models that need a newer engine. We still list them (the catalog is shared
 * with Handy) but mark them unavailable instead of downloading something the
 * wasm backend cannot load.
 */

/** Version of the engine bundled with this extension. Keep in sync with `packages/engine`. */
export const BUNDLED_ENGINE_VERSION = '0.6.0';

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Parses `major.minor.patch`; returns `null` for anything else. */
export function parseVersion(value: string): ParsedVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch };
}

/** Returns `-1`, `0` or `1`; throws for malformed versions. */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) {
    throw new Error(`Cannot compare versions "${left}" and "${right}"`);
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

export type ModelUnavailableReason = 'unsupported_engine';

export interface ModelAvailability {
  readonly available: boolean;
  readonly reason: ModelUnavailableReason | null;
  /** `minEngine` from the catalog, `null` when the model runs on any engine. */
  readonly minEngine: string | null;
}

/**
 * A model is available when it declares no minimum or when the bundled engine
 * is at least that version. An unparseable `minEngine` is treated as
 * unavailable: we cannot prove the engine supports it.
 */
export function getModelAvailability(
  minEngine: string | null | undefined,
  engineVersion: string = BUNDLED_ENGINE_VERSION,
): ModelAvailability {
  if (minEngine === null || minEngine === undefined || minEngine === '') {
    return { available: true, reason: null, minEngine: null };
  }
  const min = parseVersion(minEngine);
  if (min === null) {
    return { available: false, reason: 'unsupported_engine', minEngine };
  }
  const engine = parseVersion(engineVersion);
  if (engine === null) {
    return { available: false, reason: 'unsupported_engine', minEngine };
  }
  return compareVersions(minEngine, engineVersion) <= 0
    ? { available: true, reason: null, minEngine }
    : { available: false, reason: 'unsupported_engine', minEngine };
}