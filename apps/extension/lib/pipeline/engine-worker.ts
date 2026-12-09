/**
 * Engine worker (Chrome offscreen document and Firefox background page both
 * spawn it the same way).
 *
 * The worker owns the only instance of the speech-to-text engine; the inference
 * host talks to it over the `engine.*` RPC in `@whatsapp-transcribe/core`. With
 * `WXT_FAKE_ENGINE=1` the fake engine is mounted, so the whole hop is real.
 */

/// <reference lib="webworker" />

import {
  AppError,
  channelFromWorker,
  type EngineStatus,
  type TranscriptionEngine,
} from '@whatsapp-transcribe/core';
import { createTranscriptionEngine, serveEngineWorker } from '@whatsapp-transcribe/engine';
import { createFakeEngine } from './fake-engine';

const FAKE_ENGINE = Boolean(import.meta.env.WXT_FAKE_ENGINE);

/**
 * Public assets are not part of WXT's generated `PublicPath` union, and
 * dedicated workers do not get the `chrome.*` namespace, so resolve the
 * packaged directory against the worker's own extension URL instead.
 */
function packagedAssetUrl(path: string): string {
  return new URL(path, self.location.href).href;
}

/** Stand-in for a build where the engine backend is not implemented yet. */
function createUnavailableEngine(reason: string): TranscriptionEngine {
  const status: EngineStatus = {
    state: 'error',
    backend: null,
    threads: 1,
    simd: false,
    modelId: null,
    error: { code: 'not_implemented', message: reason },
  };
  const fail = (): never => {
    throw new AppError('not_implemented', reason);
  };
  return {
    init: () => fail(),
    loadModel: () => fail(),
    unloadModel: () => fail(),
    transcribe: () => fail(),
    dispose: async () => undefined,
    status: () => status,
  };
}

function createEngine(): TranscriptionEngine {
  if (FAKE_ENGINE) return createFakeEngine();
  try {
    // Staged by packages/engine/scripts/stage-wasm.mjs into public/engine/.
    // The HTTP headers already make the page cross-origin isolated, but the
    // threaded wasm build deadlocks on `transcribe` inside a nested worker
    // (init and model load succeed, the job never returns). Keep one thread
    // until that is fixed upstream; the engine still reports `threads` and
    // will use more when the limit is raised.
    return createTranscriptionEngine({ assetBaseUrl: packagedAssetUrl('/engine/'), maxThreads: 1 });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : 'the engine backend is not available yet';
    console.warn('[wts] engine backend unavailable:', reason);
    return createUnavailableEngine(reason);
  }
}

serveEngineWorker(createEngine(), channelFromWorker(self as unknown as Worker));
