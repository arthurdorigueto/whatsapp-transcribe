/**
 * UI state: a tiny observable store plus the pure transitions the controller
 * applies when the background emits events. Kept DOM-free so it is testable.
 */

import {
  DEFAULT_SETTINGS,
  type DumpStatus,
  type EngineStatus,
  type InstalledModelInfo,
  type ModelDescriptor,
  type ModelStorageUsage,
  type Settings,
  type TranscriptRecord,
  withDefaultSettings,
} from '@whatsapp-transcribe/core';

export type ConnectionState = 'connecting' | 'ready' | 'offline';

export interface DownloadState {
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

/** A real failure, shown inline where the action happened (never floating). */
export interface InlineError {
  readonly text: string;
  /** Present when trying again makes sense; the view shows "Tentar de novo". */
  readonly retry?: () => void;
}

export type TabId = 'models' | 'transcripts' | 'settings';

export interface AppState {
  readonly connection: ConnectionState;
  /** True once the installed-model list is known (from the cache or the background). */
  readonly hydrated: boolean;
  readonly connectionError: string | null;
  readonly extensionVersion: string | null;
  readonly settings: Settings;
  readonly models: readonly ModelDescriptor[];
  readonly installed: readonly InstalledModelInfo[];
  readonly storage: ModelStorageUsage | null;
  readonly engine: EngineStatus | null;
  readonly downloads: Readonly<Record<string, DownloadState>>;
  readonly catalogBusy: boolean;
  readonly engineBusyModelId: string | null;
  readonly transcripts: readonly TranscriptRecord[];
  readonly dumps: readonly DumpStatus[];
  /** Errors by scope: `model:<id>`, `catalog`, `settings`, `transcripts`, `dump`, `queue`. */
  readonly errors: Readonly<Record<string, InlineError>>;
  /** Quiet result of the last catalog refresh, shown in the list toolbar. */
  readonly catalogStatus: string | null;
}

export function createInitialState(settings: Settings = DEFAULT_SETTINGS): AppState {
  return {
    connection: 'connecting',
    hydrated: false,
    connectionError: null,
    extensionVersion: null,
    settings: withDefaultSettings(settings),
    models: [],
    installed: [],
    storage: null,
    engine: null,
    downloads: {},
    catalogBusy: false,
    engineBusyModelId: null,
    transcripts: [],
    dumps: [],
    errors: {},
    catalogStatus: null,
  };
}

export type Patch = Partial<AppState>;

export class Store {
  private state: AppState;
  private readonly listeners = new Set<(state: AppState) => void>();

  constructor(initial: AppState) {
    this.state = initial;
  }

  get(): AppState {
    return this.state;
  }

  set(patch: Patch | ((state: AppState) => Patch)): void {
    const resolved = typeof patch === 'function' ? patch(this.state) : patch;
    this.state = { ...this.state, ...resolved };
    for (const listener of [...this.listeners]) listener(this.state);
  }

  subscribe(listener: (state: AppState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/* -------------------------------------------------------------------------- */
/* Pure transitions                                                           */
/* -------------------------------------------------------------------------- */

export function withDownload(
  state: AppState,
  progress: { modelId: string; receivedBytes: number; totalBytes: number },
): AppState {
  return {
    ...state,
    downloads: {
      ...state.downloads,
      [progress.modelId]: {
        receivedBytes: Math.max(0, progress.receivedBytes),
        totalBytes: Math.max(0, progress.totalBytes),
      },
    },
  };
}

export function withoutDownload(state: AppState, modelId: string): AppState {
  if (!(modelId in state.downloads)) return state;
  const downloads = { ...state.downloads };
  delete downloads[modelId];
  return { ...state, downloads };
}

export function withDump(state: AppState, dump: DumpStatus): AppState {
  const existing = state.dumps.findIndex((entry) => entry.dumpId === dump.dumpId);
  if (existing === -1) return { ...state, dumps: [dump, ...state.dumps] };
  const dumps = [...state.dumps];
  dumps[existing] = dump;
  return { ...state, dumps };
}

export function withError(state: AppState, scope: string, error: InlineError): AppState {
  return { ...state, errors: { ...state.errors, [scope]: error } };
}

export function withoutError(state: AppState, scope: string): AppState {
  if (!(scope in state.errors)) return state;
  const errors = { ...state.errors };
  delete errors[scope];
  return { ...state, errors };
}

export function withInstalled(state: AppState, installed: readonly InstalledModelInfo[]): AppState {
  return { ...state, installed };
}

/** True while a download for this model is running in the background. */
export function isDownloading(state: AppState, modelId: string): boolean {
  return modelId in state.downloads;
}

/** True when the engine is currently loading a model (for the status strip). */
export function isEngineLoading(state: AppState): boolean {
  return state.engine?.state === 'loading-model' || state.engineBusyModelId !== null;
}

/** Active model id: explicit setting, or whatever the engine already loaded. */
export function activeModelId(state: AppState): string | null {
  return state.settings.modelId ?? state.engine?.modelId ?? null;
}

/**
 * The first-run card: no model installed yet (or the first one is still being
 * loaded). Never shown before the installed list is known, so it cannot flash.
 */
export function needsFirstRunCard(state: AppState): boolean {
  if (!state.hydrated) return false;
  if (state.installed.length === 0) return true;
  return activeModelId(state) === null && state.engineBusyModelId !== null;
}

/** Settings currently active for a dump/export default. */
export function dumpDefaults(state: AppState) {
  return {
    modelId: state.settings.modelId,
    language: state.settings.sourceLanguage,
    exportFormat: state.settings.exportFormat,
  } as const;
}

/* -------------------------------------------------------------------------- */
/* Snapshot cache: what the popup paints before the background answers         */
/* -------------------------------------------------------------------------- */

const CACHE_KEY = 'wts:ui-cache:v1';

type Cached = Pick<AppState, 'settings' | 'models' | 'installed' | 'storage' | 'engine'>;

/** Restores the last known state so reopening the popup shows it at once. */
export function restoreCachedState(base: AppState, storage: Pick<Storage, 'getItem'> | null): AppState {
  if (storage === null) return base;
  try {
    const raw = storage.getItem(CACHE_KEY);
    if (raw === null) return base;
    const cached = JSON.parse(raw) as Partial<Cached>;
    if (!Array.isArray(cached.models) || !Array.isArray(cached.installed)) return base;
    return {
      ...base,
      hydrated: true,
      settings: cached.settings === undefined ? base.settings : withDefaultSettings(cached.settings),
      models: cached.models,
      installed: cached.installed,
      storage: cached.storage ?? null,
      engine: cached.engine ?? null,
    };
  } catch {
    return base;
  }
}

export function cacheState(state: AppState, storage: Pick<Storage, 'setItem'> | null): void {
  if (storage === null || !state.hydrated) return;
  try {
    const cached: Cached = {
      settings: state.settings,
      models: state.models,
      installed: state.installed,
      storage: state.storage,
      engine: state.engine,
    };
    storage.setItem(CACHE_KEY, JSON.stringify(cached));
  } catch {
    // Quota or a locked-down profile: the cache is only an optimisation.
  }
}
