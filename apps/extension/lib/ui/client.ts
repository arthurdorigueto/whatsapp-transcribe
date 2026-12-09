/**
 * Typed client for the `wts:ui` port (popup/options <-> background).
 *
 * The UI never talks to the content script, the inference host or `ModelStore`:
 * everything goes through this RPC peer. The transport is injected so tests and
 * the development harness can drive the UI with an in-memory fake.
 */

import {
  RpcPeer,
  UI_PORT_NAME,
  channelFromRuntimePort,
  type RpcChannel,
  type UiEvents,
  type UiMethods,
} from '@whatsapp-transcribe/core';
import { browser } from 'wxt/browser';

export interface UiTransport {
  request<K extends keyof UiMethods & string>(
    method: K,
    params: UiMethods[K]['params'],
  ): Promise<UiMethods[K]['result']>;
  on<K extends keyof UiEvents & string>(
    event: K,
    listener: (payload: UiEvents[K]) => void,
  ): () => void;
  onDisconnect(listener: () => void): () => void;
  dispose(): void;
}

/** Per-method timeouts; model loading and catalog refresh are slow. */
const TIMEOUTS: Partial<Record<keyof UiMethods, number>> = {
  'engine.load': 5 * 60_000,
  'engine.unload': 60_000,
  'models.download': 60_000,
  'models.remove': 120_000,
  'models.storage': 30_000,
  'catalog.refresh': 60_000,
  'transcripts.export': 120_000,
  'dump.start': 120_000,
};

export function createRpcTransport(channel: RpcChannel): UiTransport {
  const peer = new RpcPeer<UiMethods, UiEvents>(channel, { idPrefix: 'ui' });
  const disconnectListeners = new Set<() => void>();
  let disposed = false;

  return {
    request(method, params) {
      return peer.request(method, params, { timeoutMs: TIMEOUTS[method] ?? 30_000 });
    },
    on(event, listener) {
      return peer.on(event, listener);
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      peer.dispose();
      for (const listener of [...disconnectListeners]) listener();
      disconnectListeners.clear();
    },
  };
}

/** Opens the real background port. Call once per document. */
export function connectRuntimeUi(): UiTransport {
  const port = browser.runtime.connect({ name: UI_PORT_NAME });
  const transport = createRpcTransport(channelFromRuntimePort(port));
  let disconnected = false;

  port.onDisconnect.addListener(() => {
    if (disconnected) return;
    disconnected = true;
    transport.dispose();
  });

  return {
    ...transport,
    dispose() {
      disconnected = true;
      try {
        port.disconnect();
      } catch {
        // The background may already be gone; nothing to do.
      }
      transport.dispose();
    },
  };
}