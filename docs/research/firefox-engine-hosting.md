# Hosting the engine and the queue in Firefox

Measured on Firefox 162.0 (stable, arm64 macOS, headless), the real wasm engine with the
Cohere Transcribe 2.0 Nano Q4_K_M model (335 MB, downloaded through the extension from Hugging Face
into OPFS), single thread, a 12 s Portuguese voice note. The same build was run as MV2 and as MV3
(`WXT_FIREFOX_MV3=1`). Driver: a BiDi script that installs the unpacked extension, opens the popup as a
tab and talks to the background through the same `wts:ui` / `wts:page` ports the product uses.

## Candidates

| | Verdict |
| --- | --- |
| (a) MV2, persistent background page | **chosen** |
| (b) MV3 plus a hidden extension page | not built: Firefox has no offscreen API, so the page would be a visible tab or window |
| (c) MV3 event page keep-alive | not built: `docs/research/browser-platforms.md` §1 measured that neither an open port nor a worker with a 1 s heartbeat keeps the event page alive; only extension API calls from the page context do, which is a hack on a documented 30 s limit |

## Measurements (5 min without any activity between two transcriptions)

| | MV2 persistent page | MV3 event page |
| --- | --- | --- |
| Transcription 1 (cold engine, model load) | 4.85 s | 4.60 s |
| Transcription 2 (warm) | 4.15 s | 4.11 s |
| Engine status after 5 min idle | worker still alive: `backend: wasm`, same `memoryBytes` (1 079 377 920), model released only by the engine's own 5 min idle timer (`modelId: null`) | **everything gone**: `backend: null`, no `memoryBytes`, a fresh background (event page restarted by the status request) |
| Transcription after the idle | 4.33 s (model reloaded from OPFS) | 4.82 s (wasm instantiated and model loaded again) |
| Model still installed after restarting Firefox | yes (OPFS persisted, temporary install with a fixed uuid) | yes |

Reading: with MV3 the engine does not survive the idle; every job that arrives after 30 s of quiet pays
the wasm start plus the model load, and a queue that is mid-job when the page is killed loses the job.
The in-flight-job case was **not** measured separately for MV3 (it follows from the page teardown above).
With MV2 nothing is torn down by the browser; the only unload is the engine's deliberate 5 minute idle
release, which the host now handles (see below).

## Decision

Firefox ships **MV2 with `background.persistent: true`**. Firefox still supports MV2 and AMO accepts it.
Chrome is untouched (MV3, offscreen document). Consequences:

- `wxt.config.ts` picks MV2 for `-b firefox`; output dir is `.output/firefox-mv2`.
- Manifest: `host_permissions` become `permissions` (WXT does it), CSP is the string
  `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`, `action` becomes `browser_action`.
- The worker is the packaged `engine-worker` file (no `blob:` worker), `maxThreads: 1`.
- `browser_specific_settings.gecko`: neutral id kept, `strict_min_version: "128.0"`,
  `data_collection_permissions: { required: ["none"] }` (the extension collects and transmits nothing;
  the key is required by AMO for new extensions from Firefox 140).
- Risk to keep an eye on: Mozilla could drop MV2 someday; the MV3 variant stays buildable.
  `world: "MAIN"` content scripts must keep working in an MV2 manifest (the bridge agent verifies it).

## Bug found by this test (also affects Chrome)

The engine releases its model after 5 idle minutes without emitting an event; the inference host kept a
cached `ready` status and the next job failed with `engine_not_ready`. The host now asks the worker for the
real status before every job (`refreshStatus` in `inference-host.ts`, test in `pipeline.test.ts`).

## Not covered

- WhatsApp inline button in Firefox (the page bridge fails there; content-script work belongs to the
  firefox-bridge agent), so the runs above drove the background through the extension ports directly.
- Model download cancel/delete in Firefox were not exercised; download with progress and OPFS persistence were.
