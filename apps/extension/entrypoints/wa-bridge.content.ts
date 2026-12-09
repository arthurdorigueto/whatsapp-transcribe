import { defineContentScript } from 'wxt/utils/define-content-script';
import { mountPageBridge } from '@whatsapp-transcribe/whatsapp';

/**
 * MAIN-world bridge into WhatsApp Web (Chrome and Firefox MV3).
 *
 * The page's modules are only reachable from the page's own realm, so this
 * entrypoint owns that side: it resolves WhatsApp's collections and serves
 * validated requests from the isolated content script. It never sends a
 * message, marks a chat as read or touches view-once media.
 */
export default defineContentScript({
  matches: ['https://web.whatsapp.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const flag = '__whatsappTranscribeBridgeMounted__';
    const bag = window as unknown as Record<string, unknown>;
    if (bag[flag] === true) return;
    bag[flag] = true;

    // MAIN-world entrypoints do not get WXT's `ContentScriptContext`, so there
    // is no invalidation hook. The bridge lives as long as the page; reloading
    // the tab or the extension replaces it. `mountPageBridge` is idempotent
    // per window via the flag above.
    mountPageBridge(window);
  },
});
