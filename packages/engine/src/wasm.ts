/**
 * Loads the transcribe.cpp wasm backend that ships next to the extension.
 *
 * The glue module and the binary are *assets*, not bundled imports: Vite must
 * not rewrite them, because the Emscripten glue locates `transcribe.wasm` and
 * its pthread worker relative to its own URL. Both builds copy the artifacts to
 * a stable path (`engine/`) and the host passes that base URL in
 * `EngineInitOptions.assetBaseUrl`.
 */

import { AppError } from '@whatsapp-transcribe/core';

/** Shape of the `TranscribeWasm` class exported by `native/wrapper/bindings.mjs`. */
export interface WasmModelHandle {
  readonly ptr: number;
}

export interface WasmSessionHandle {
  readonly ptr: number;
  readonly threads: number;
}

export interface WasmSegment {
  readonly t0Ms: number;
  readonly t1Ms: number;
  readonly text: string;
  readonly speakerId: number;
}

export interface WasmTimings {
  readonly loadMs: number;
  readonly melMs: number;
  readonly encodeMs: number;
  readonly decodeMs: number;
}

export interface WasmTranscription {
  readonly text: string;
  readonly rawText: string;
  readonly detectedLanguage: string;
  readonly returnedTimestamps: number;
  readonly segments: readonly WasmSegment[];
  readonly timings: WasmTimings;
}

export interface WasmModelInfo {
  readonly arch: string;
  readonly variant: string;
  readonly languageCount: number;
  readonly nativeSampleRate: number;
  /** `0` means the family chunks internally and has no practical limit. */
  readonly maxAudioMs: number;
}

export interface WasmBindings {
  readonly module: { readonly HEAPU8: Uint8Array };
  loadModelFromBlob(
    blob: Blob,
    options?: { onProgress?: (loaded: number, total: number) => void },
  ): Promise<WasmModelHandle>;
  loadModelFromArrayBuffer(buffer: ArrayBuffer): WasmModelHandle;
  modelInfo(model: WasmModelHandle): WasmModelInfo;
  createSession(model: WasmModelHandle, options?: { threads?: number }): WasmSessionHandle;
  transcribe(
    session: WasmSessionHandle,
    pcm: Float32Array,
    options?: { language?: string; timestamps?: 0 | 1; diarize?: 0 | 1 },
  ): WasmTranscription;
  freeSession(session: WasmSessionHandle): void;
  freeModel(model: WasmModelHandle): void;
  dispose(): void;
}

interface WasmBindingsModule {
  readonly TranscribeWasm: new (module: unknown) => WasmBindings;
}

type CreateTranscribeModule = (options?: {
  locateFile?: (path: string, prefix: string) => string;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<unknown>;

/** Console methods the engine log is spread over. */
export interface EngineLogSink {
  debug(...data: unknown[]): void;
  warn(...data: unknown[]): void;
  error(...data: unknown[]): void;
}

const LOG_PREFIX = /^\[transcribe (error|warn|info|debug)\]\s?([\s\S]*)$/;

/**
 * Routes one engine log line to the console method that matches its level.
 *
 * `transcribe-wasm-api.cpp` writes every line to stderr as
 * `[transcribe <level>] <msg>`, and Emscripten's default stderr sink is
 * `console.error` — which makes Chrome list every info/debug line of the engine
 * as an error of the extension. Anything unprefixed (or a level we do not know)
 * is unexpected output and stays an error.
 */
export function routeEngineLine(line: string, sink: EngineLogSink = console): void {
  const match = LOG_PREFIX.exec(line);
  if (match === null) {
    sink.error(line);
    return;
  }
  const level = match[1];
  const message = match[2] ?? '';
  if (level === 'debug' || level === 'info') sink.debug(message);
  else if (level === 'warn') sink.warn(message);
  else sink.error(message);
}

/** Same routing for a chunk that may hold more than one line. */
export function routeEngineOutput(text: string, sink: EngineLogSink = console): void {
  for (const line of text.split('\n')) {
    if (line === '') continue;
    routeEngineLine(line.endsWith('\r') ? line.slice(0, -1) : line, sink);
  }
}

export interface WasmBackend {
  readonly bindings: WasmBindings;
  readonly threads: number;
  readonly threaded: boolean;
  /** Release the entire wasm instance (all model/session memory included). */
  dispose(): void;
}

export interface LoadWasmBackendOptions {
  readonly assetBaseUrl: string;
  /** Ask for the pthread build; only true when `crossOriginIsolated` is real. */
  readonly threads: number;
  /** Where engine log lines go; `console` by default. */
  readonly log?: EngineLogSink;
}

const GLUE_SINGLE = 'transcribe.mjs';
const GLUE_THREADS = 'transcribe-threads.mjs';
const BINDINGS = 'bindings.mjs';

function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

export function assetUrl(base: string, file: string): string {
  return new URL(file, withSlash(base)).href;
}

/**
 * Compile the wasm module. Throws a Portuguese `engine_not_ready` when the
 * staged artifacts are missing, so the UI shows the build command instead of a
 * bare "Failed to fetch dynamically imported module".
 */
export async function loadWasmBackend(options: LoadWasmBackendOptions): Promise<WasmBackend> {
  const requestedThreads = Math.max(1, Math.floor(options.threads));
  const attempts: Array<{ glue: string; threads: number }> =
    requestedThreads > 1
      ? [
          { glue: GLUE_THREADS, threads: requestedThreads },
          { glue: GLUE_SINGLE, threads: 1 },
        ]
      : [{ glue: GLUE_SINGLE, threads: 1 }];

  const log = options.log ?? console;
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return await instantiate(options.assetBaseUrl, attempt.glue, attempt.threads, log);
    } catch (error) {
      lastError = error;
    }
  }

  if (isMissingAsset(lastError)) {
    throw new AppError(
      'engine_not_ready',
      'O motor de transcrição não está incluído nesta compilação. ' +
        'Gere os arquivos wasm com "node packages/engine/scripts/stage-wasm.mjs" e compile a extensão de novo.',
      { cause: lastError },
    );
  }
  throw new AppError(
    'engine_not_ready',
    'Não foi possível iniciar o motor de transcrição local neste navegador.',
    { cause: lastError },
  );
}

async function instantiate(
  baseUrl: string,
  glue: string,
  threads: number,
  log: EngineLogSink,
): Promise<WasmBackend> {
  const glueUrl = assetUrl(baseUrl, glue);
  const bindingsUrl = assetUrl(baseUrl, BINDINGS);

  const [glueModule, bindingsModule] = (await Promise.all([
    import(/* @vite-ignore */ glueUrl),
    import(/* @vite-ignore */ bindingsUrl),
  ])) as [unknown, WasmBindingsModule];

  const factory = (glueModule as { default?: unknown }).default;
  if (typeof factory !== 'function') {
    throw new Error(`wasm glue ${glue} has no default factory`);
  }
  if (typeof bindingsModule.TranscribeWasm !== 'function') {
    throw new Error(`wasm bindings ${BINDINGS} has no TranscribeWasm export`);
  }

  // Own enumerable keys become `Module.<name>` for Emscripten, and the pthread
  // glue forwards exactly these to its workers (`propertyIsEnumerable` above
  // `worker.postMessage({cmd: 1, handlers})`); the main thread then calls them
  // back for `cmd: 9`. So one pair of sinks covers the main thread and every
  // worker thread without touching the prebuilt wasm.
  const onLog = (text: string): void => routeEngineOutput(text, log);
  const module = await (factory as CreateTranscribeModule)({
    // The wasm binary sits next to the glue; with the pthread build the worker
    // helper does too, and Emscripten resolves it from `import.meta.url`.
    locateFile: (path: string) => new URL(path, glueUrl).href,
    print: onLog,
    printErr: onLog,
  });
  const bindings = new bindingsModule.TranscribeWasm(module);
  return {
    bindings,
    threads,
    threaded: threads > 1,
    dispose: () => bindings.dispose(),
  };
}

function isMissingAsset(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Cannot find module|ERR_MODULE_NOT_FOUND|fetch.*404|HTTP 404|no default factory|no TranscribeWasm/i.test(
    message,
  );
}