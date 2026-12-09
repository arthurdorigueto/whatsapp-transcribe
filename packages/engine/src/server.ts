/**
 * Serves a {@link TranscriptionEngine} over the worker RPC channel.
 *
 * This is glue, not model code: the wasm/WebGPU backend lives behind the
 * `TranscriptionEngine` interface and can be swapped (transcribe.cpp → wasm, or
 * transformers.js) without touching the inference host.
 */

import {
  AppError,
  type EngineWorkerEvents,
  type EngineWorkerMethods,
  type RpcChannel,
  type RpcPeer,
  RpcPeer as RpcPeerClass,
} from '@whatsapp-transcribe/core';
import type { TranscriptionEngine } from '@whatsapp-transcribe/core';

export interface EngineWorkerServer {
  readonly peer: RpcPeer<EngineWorkerMethods, EngineWorkerEvents>;
  dispose(): void;
}

export interface EngineWorkerServerOptions {
  readonly idPrefix?: string;
}

export function serveEngineWorker(
  engine: TranscriptionEngine,
  channel: RpcChannel,
  options: EngineWorkerServerOptions = {},
): EngineWorkerServer {
  const peer = new RpcPeerClass<EngineWorkerMethods, EngineWorkerEvents>(channel, {
    idPrefix: options.idPrefix ?? 'engine',
    // Model loading and inference can take minutes; the host enforces its own
    // deadlines and cancels explicitly.
    timeoutMs: 0,
  });

  peer.handle('engine.init', async (params) => {
    const status = await engine.init(params ?? {});
    peer.emit('engine.status', status);
    return status;
  });

  peer.handle('engine.load', async ({ descriptor, data }) => {
    const status = await engine.loadModel({
      descriptor,
      data,
      onProgress: ({ fraction }) => {
        peer.emit('engine.load-progress', { modelId: descriptor.id, fraction });
      },
    });
    peer.emit('engine.status', status);
    return status;
  });

  peer.handle('engine.unload', async () => {
    await engine.unloadModel();
    peer.emit('engine.status', engine.status());
    return {};
  });

  peer.handle('engine.transcribe', async (request) => {
    if (!(request.audio instanceof Float32Array)) {
      throw new AppError('invalid_request', 'engine.transcribe expects Float32Array audio');
    }
    return engine.transcribe(request);
  });

  peer.handle('engine.cancel', async ({ jobId }) => {
    engine.cancel?.(jobId);
    return {};
  });

  peer.handle('engine.dispose', async () => {
    await engine.dispose();
    return {};
  });

  peer.handle('engine.status', async () => engine.status());

  return {
    peer,
    dispose: () => peer.dispose(),
  };
}