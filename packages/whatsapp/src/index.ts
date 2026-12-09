/**
 * `@whatsapp-transcribe/whatsapp` — WhatsApp Web DOM adapter.
 *
 * Nothing here is implemented yet; the contract in
 * `@whatsapp-transcribe/core` (`contracts/whatsapp.ts`) is the specification the
 * this package must satisfy.
 */

export { createWhatsAppAdapter } from './adapter.js';
export { mountPageBridge, installBlobHook, createBridgeChannel } from './page/index.js';
export { copyBytes, errorMessage, readBlobBytes } from './realm.js';
