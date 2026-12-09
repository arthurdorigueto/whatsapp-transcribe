/**
 * Offscreen document (Chrome only).
 *
 * The MV3 service worker has no DOM and no `Worker`, so the inference host —
 * model store, audio decoding and the engine worker — lives here. The service
 * worker creates this document once (guarded by `chrome.offscreen.hasDocument`)
 * and connects to it with the `wts:inference` port.
 */

import { browser } from 'wxt/browser';
import { INFERENCE_PORT_NAME } from '@whatsapp-transcribe/core';
import { serveInferenceHost } from '../../lib/pipeline/inference-host';
import { channelFromPort } from '../../lib/pipeline/peer';

const port = browser.runtime.connect({ name: INFERENCE_PORT_NAME });
const host = serveInferenceHost(channelFromPort(port));

window.addEventListener('pagehide', () => {
  host.dispose();
});

console.info('[wts] inference host ready in the offscreen document');
