/**
 * Manifest fragment for the extension UI.
 *
 * Owned by the **ui** agent (popup, `lib/ui/**`). `wxt.config.ts` merges this
 * object into the manifest.
 *
 * WXT already generates `action.default_popup` from `entrypoints/popup`. There
 * is deliberately no options page: no `options_ui`, no `open_in_tab`. This
 * fragment only holds what WXT cannot infer.
 */

import { PRODUCT_NAME } from '../product';

export function uiManifest() {
  return {
    action: {
      default_title: PRODUCT_NAME,
    },
  };
}
