/**
 * Offscreen document (Chrome only).
 *
 * The MV3 service worker has no DOM and no `Worker`, so the inference host —
 * model store, audio decoding and the engine worker — lives here. The service
 * worker creates this document once (guarded by `chrome.offscreen.hasDocument`)
 * and connects to it with the `wts:inference` port.
 *
 * The port, unlike this document, belongs to the worker: when Chrome stops the
 * worker the port dies and a new one has to be opened (see `host-connection`).
 * Only the binding is rebuilt — the engine and its loaded model stay in the
 * `InferenceHostState` below, so a restart costs a port, not a model reload.
 */

import { browser } from 'wxt/browser';
import { INFERENCE_PORT_NAME } from '@whatsapp-transcribe/core';
import { createHostConnection } from '../../lib/pipeline/host-connection';
import {
  createInferenceHostState,
  serveInferenceHost,
  type InferenceHost,
} from '../../lib/pipeline/inference-host';
import { channelFromPort } from '../../lib/pipeline/peer';

const state = createInferenceHostState();
let host: InferenceHost | null = null;

const connection = createHostConnection({
  connect: () => browser.runtime.connect({ name: INFERENCE_PORT_NAME }),
  serve: (port) => {
    const serving = serveInferenceHost(channelFromPort(port), { state });
    host = serving;
    return () => {
      // Rebinding must keep the engine warm: only the RPC binding goes away.
      serving.detach();
      if (host === serving) host = null;
    };
  },
  debug: (message, ...details) => console.debug(message, ...details),
});

connection.start();
console.info('[wts] inference host ready in the offscreen document');

window.addEventListener('pagehide', () => {
  // Grabbed before `stop`, which unbinds the host on its way out.
  const serving = host;
  connection.stop();
  serving?.dispose();
});
