/**
 * Manifest fragment for the transcription pipeline.
 *
 * Owned by the **pipeline** agent (together with `entrypoints/background.ts`,
 * `entrypoints/content.ts`, `entrypoints/offscreen/**` and `lib/pipeline/**`).
 * `wxt.config.ts` merges this object into the manifest, so adding a permission
 * here does not conflict with the ui agent.
 *
 * Every entry must be justified in `docs/ARCHITECTURE.md` §8:
 *  - `storage`          settings and transcript history (`browser.storage.local`)
 *  - `unlimitedStorage` OPFS model storage (models are hundreds of MB)
 *  - `offscreen`        Chrome only: the document that hosts downloads + worker
 *  - host permissions   WhatsApp tab, Hugging Face weights, jsDelivr catalog
 */

/** Origins listed in `@whatsapp-transcribe/core` (`MODEL_DOWNLOAD_ORIGINS`, `CATALOG_ORIGINS`). */
export const NETWORK_HOST_PERMISSIONS: readonly string[] = [
  'https://huggingface.co/*',
  'https://*.hf.co/*',
  'https://cdn.jsdelivr.net/*',
];

/**
 * Cross-origin isolation enables `SharedArrayBuffer`, which WASM threads need.
 * Chrome lets extensions opt in through manifest keys; Firefox does not, so the
 * engine must also have a single-threaded path.
 */
const CHROME_CROSS_ORIGIN_ISOLATION = {
  cross_origin_embedder_policy: { value: 'require-corp' },
  cross_origin_opener_policy: { value: 'same-origin' },
} as const;

export function pipelineManifest(browser: string) {
  return {
    permissions: ['storage', 'unlimitedStorage', ...(browser === 'chrome' ? ['offscreen'] : [])],
    host_permissions: ['https://web.whatsapp.com/*', ...NETWORK_HOST_PERMISSIONS],
    content_security_policy: {
      // Bundled wasm needs `wasm-unsafe-eval`; remote code stays forbidden.
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    ...(browser === 'chrome'
      ? { minimum_chrome_version: '116', ...CHROME_CROSS_ORIGIN_ISOLATION }
      : {
          browser_specific_settings: {
            gecko: {
              id: 'whatsapp-transcribe@local-transcribe.invalid',
              // 128 is the first Firefox that supports `world: "MAIN"` for
              // manifest content scripts, which the WhatsApp page bridge needs.
              strict_min_version: '128.0',
              data_collection_permissions: { required: ['none'] },
            },
          },
        }),
  };
}