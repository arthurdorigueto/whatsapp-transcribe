import { defineConfig } from 'wxt';
import { EXTENSION_KEY } from './lib/manifest-key';
import { PRODUCT_DESCRIPTION, PRODUCT_NAME, PRODUCT_SHORT_NAME } from './lib/product';
import { pipelineManifest } from './lib/pipeline/manifest';
import { uiManifest } from './lib/ui/manifest';

/**
 * Extension config: only composition. Everything browser specific lives in the
 * manifest fragments below, so feature work rarely has to touch this file:
 *
 *  - `lib/pipeline/manifest.ts` — permissions, host permissions, CSP,
 *    cross-origin isolation, minimum browser versions;
 *  - `lib/ui/manifest.ts` — popup (`action`); there is no options page.
 *
 * The Chrome `key` pins the extension id to a committed public key (see
 * `lib/manifest-key.ts`) instead of deriving it from the folder the extension is
 * loaded from, so moving the install folder no longer wipes the downloaded
 * model. Firefox derives its id from `browser_specific_settings.gecko.id`, so it
 * gets no `key`.
 */
export default defineConfig({
  // Firefox defaults to MV2 in WXT; both targets must ship MV3.
  manifestVersion: 3,
  manifest: ({ browser }) => ({
    name: PRODUCT_NAME,
    short_name: PRODUCT_SHORT_NAME,
    description: PRODUCT_DESCRIPTION,
    ...pipelineManifest(browser),
    ...uiManifest(),
    ...(browser === 'chrome' ? { key: EXTENSION_KEY } : {}),
  }),
});