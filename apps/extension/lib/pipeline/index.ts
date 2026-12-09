/**
 * Pipeline wiring (owned by the **pipeline** agent).
 *
 * Everything that glues the content script, the background, the offscreen
 * document (Chrome) and the inference worker together belongs in this folder:
 *
 *  - `lib/pipeline/manifest.ts` — manifest fragment merged by `wxt.config.ts`
 *  - `lib/pipeline/page-port.ts` — `PageMethods`/`PageEvents` handlers
 *  - `lib/pipeline/inference-link.ts` — offscreen document vs background page
 *  - `lib/pipeline/dump-runner.ts` — the dump loop in the content script
 *  - `lib/pipeline/registry.ts` — jobs, uploads and dumps
 *
 * Placeholder so the folder exists and the manifest fragment has a home; the
 * toolchain, WXT and the tests do not depend on it.
 */
export const PIPELINE_FOLDER = 'apps/extension/lib/pipeline';