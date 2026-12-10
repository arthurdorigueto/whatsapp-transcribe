# Architecture

A browser extension for Chrome and Firefox that transcribes WhatsApp Web voice
messages **entirely on the user's machine**. This document is the contract
between the packages; the code in `packages/core` is the source of truth when
the two disagree.

## 1. Product constraints that shape everything

| Constraint | Consequence |
| --- | --- |
| Audio and transcripts never leave the machine | The only network calls are model downloads (`huggingface.co` + the `*.hf.co` CDN) and, optionally, a catalog refresh (`cdn.jsdelivr.net`). No other origin, ever. |
| No remote code | All JS and wasm is bundled; MV3 CSP is `script-src 'self' 'wasm-unsafe-eval'`. |
| Chrome extension messaging is JSON only | Audio crosses every `runtime` hop as base64 chunks (never `ArrayBuffer`). |
| Inference cannot run in the content script | It runs in a Web Worker hosted by the *inference host*. |
| Chrome has no DOM/WebAudio in the service worker | Chrome uses an offscreen document as inference host; Firefox uses the background page. |
| WASM threads need cross-origin isolation | Chrome opts in through manifest keys; Firefox cannot, so the engine must also run single-threaded. |
| Models are hundreds of MB | Stored in the extension origin (OPFS), with `unlimitedStorage`; the download runs in the long-lived inference host, never in the Chrome service worker. |
| WhatsApp voice notes are OGG/Opus | Decoded to 16 kHz mono `Float32Array` before the engine. |
| UI is Brazilian Portuguese | UI strings and docs in pt-BR; code, comments, identifiers and commits in English. |

## 2. Repository layout

```
packages/core        contracts, types, transport (RPC, base64, chunking), errors
packages/models      Handy catalog (bundled snapshot), download URLs, verification, OPFS storage
packages/engine      speech-to-text engine + worker RPC server + audio decoding
packages/whatsapp    WhatsApp Web DOM adapter (voice notes, audio bytes, inline UI)
apps/extension       WXT app: entrypoints, manifest, cross-package wiring, UI in pt-BR
```

Dependency direction: `apps/extension` → all four packages; `models`, `engine`
and `whatsapp` → `core` only. No package depends on another feature package.
Packages are **source-first** (no per-package build step): `main`/`types` point
at `src/index.ts`, and Vite/WXT bundles them.

## 3. Runtime topology

Both browsers run the same three contexts; only the inference host differs.

```
web.whatsapp.com tab                         (only context that sees the DOM)
┌──────────────────────────────────────────────────────────────┐
│ content script                                               │
│  @whatsapp-transcribe/whatsapp  → finds voice notes, reads   │
│                                   audio bytes, renders the   │
│                                   inline transcript          │
│  app flow (content)             → uploads audio, listens to  │
│                                   progress, runs chat dumps, │
│                                   stores nothing             │
└───────────────────────────┬──────────────────────────────────┘
                            │ browser.runtime Port "wts:page"
                            │ JSON: base64 audio chunks + metadata
┌───────────────────────────▼──────────────────────────────────┐
│ background  (Chrome: MV3 service worker / Firefox: event page)│
│  router: page ⇄ inference, job registry, cancellation         │
│  settings, transcript history, chat-dump orchestration        │
│  no model bytes, no DOM, no WebAudio                          │
└───────────────────────────┬──────────────────────────────────┘
                            │ Port "wts:inference" (JSON, same chunks)
┌───────────────────────────▼──────────────────────────────────┐
│ inference host (long-lived)                                  │
│  Chrome: offscreen document   Firefox: background page        │
│  @whatsapp-transcribe/models → ModelStore: downloads (OPFS),  │
│                                verification, storage usage    │
│  decode OGG/Opus → 16 kHz mono Float32                        │
│  owns the engine Worker lifecycle                             │
└───────────────────────────┬──────────────────────────────────┘
                            │ Worker postMessage (structured clone)
┌───────────────────────────▼──────────────────────────────────┐
│ engine Web Worker                                            │
│  @whatsapp-transcribe/engine → TranscriptionEngine            │
│  backend: transcribe.cpp compiled to wasm (transformers.js    │
│  stays a fallback; the contract assumes neither)              │
```

The popup is a fourth context, but it only talks to the background, over the
`wts:ui` port (`UiMethods` / `UiEvents`). **There is no options page**: the popup
is the whole UI (no `options_ui`, no `open_in_tab`, nothing opens a full tab).
It paints the last known models/settings from a `localStorage` snapshot before the
background answers, so reopening it never flashes an empty screen; downloads and
the queue keep running in the background while it is closed.

Per browser:

| Concern | Chrome (MV3) | Firefox (MV2) |
| --- | --- | --- |
| Background | service worker | persistent background page (`background.scripts`, `persistent: true`) |
| Inference host | offscreen document (`offscreen` permission, `chrome.offscreen`) | background page itself (has DOM + WebAudio) |
| Cross-origin isolation | `cross_origin_embedder_policy` + `cross_origin_opener_policy` in the manifest | not available → single-threaded |
| Worker | dedicated worker from the offscreen document | dedicated worker from the background page |
| Storage | OPFS (`unlimitedStorage`) | OPFS (`unlimitedStorage`) |
| Model downloads | offscreen document (survives the idle service worker) | background page |

The difference is hidden behind the *inference link*: the background always
talks to the inference host through the same `InferenceMethods` port API. The
app picks a host (offscreen vs self) once, at startup.

**A `wts:inference` port belongs to the service worker, not to the document.**
When Chrome stops the worker the port dies while the offscreen document keeps
running, so the document has to open a new one (`createHostConnection`: connect,
serve, and on `onDisconnect` serve again with backoff). Only the RPC binding is
rebuilt — `InferenceHostState` (model store, engine worker, last status) lives
outside the peer, so a worker restart costs a port, not a model reload. In the
other direction, a document that exists but never attaches its port is a zombie
from the previous worker's lifetime: `PortBoundInferenceLink` closes and
recreates it once (`recycleHost`) instead of waiting for a host that cannot
arrive.

Firefox ships **MV2** on purpose: an MV3 event page is killed ~30 s after the
last event and takes the engine (~1 GB of wasm heap) with it, while a persistent
MV2 page stays alive. Measurements and alternatives are in
`docs/research/firefox-engine-hosting.md`. `wxt.config.ts` selects MV2 for
`-b firefox` (`WXT_FIREFOX_MV3=1` builds the MV3 variant for experiments); the
output is `.output/firefox-mv2`.

Why the model store lives in the inference host and not in the background:

1. **A download cannot live in the Chrome service worker.** Chrome evicts the
   service worker after ~30 s of inactivity (and after ~5 min of running work),
   so a 500 MB download would be killed halfway. The offscreen document stays
   alive while it holds a reason (`chrome.offscreen.createDocument`).
2. **A `File` cannot cross extension messaging** (JSON only). If the background
   downloaded the weights it could not hand them to the engine. Keeping the
   store next to the worker means `ModelStore.open()` returns a `File` that only
   travels over `postMessage`, where structured clone preserves it and the
   worker reads it lazily instead of copying it into memory.
3. OPFS belongs to the extension origin, so any context could open the same
   file; the background only routes `models.*` calls and forwards progress.

The background therefore never sees model bytes and the content script never
sees a model path.

## 4. Data flow

### 4.1 Transcribing one voice note

1. The adapter reports a visible voice note (`VoiceMessageRef`, which carries
   `senderName`, `sentAt` and `outgoing` so exports can be attributed).
2. The content script renders a pending state and asks the adapter for the
   encoded audio: `readAudio(ref) → Blob`. How the adapter obtains it (mounted
   `<audio>` blob URL, page blob store, web-client download action) is its own
   business; nothing outside `packages/whatsapp` may assume blob URLs exist.
3. `audio.begin` `{mimeType, byteLength, totalChunks, message, dumpId?}` →
   `{uploadId}`.
4. `audio.chunk` × N, each `{uploadId, index, totalChunks, dataBase64}`, each
   **awaited** before the next one (back-pressure). The background counts bytes;
   `AudioUploadAssembler` on the receiving side rejects gaps, duplicates and
   overflow.
5. `audio.end` `{uploadId, modelId?, language?}` → `{jobId}`. The background
   validates size/mime, creates the job and forwards begin/chunks/end to the
   inference host on `wts:inference` (`infer.begin` / `infer.chunk` /
   `infer.run`). Base64 strings are forwarded as-is; nothing is re-encoded.
6. Inference host: decode → `Float32Array` → `engine.transcribe` in the worker.
7. Progress: engine `engine.status`/`engine.load-progress` → inference
   `infer.progress` → page `transcribe.progress`.
8. Exactly one terminal message per job: `infer.completed` →
   `transcribe.completed` `{jobId, record}` (background persists the
   `TranscriptRecord` first: `senderName`, `sentAt`, `outgoing`, `chatId`,
   `messageId`) or `infer.failed` → `transcribe.failed`.
9. The content script hands the text to `adapter.renderTranscript`, which
   updates the bubble in place.

Cancellation is always explicit: `job.cancel` (page) → `infer.cancel`
(background) → worker job abort; `RpcPeer`'s `AbortSignal` only rejects the
local promise and never cancels remote work.

### 4.1.1 How a transcript reaches the bubble

The inline box is a *projection* of state the adapter already holds; nothing
waits for a round trip to paint a row that WhatsApp mounted.

- **One source of truth, complete before rows mount.**
  `WhatsAppAdapterOptions.storedTranscript(messageId)` is the synchronous read
  side of the transcript store (`content.ts` keeps the records received from the
  background in memory). `InlineLayer` calls it through
  `callback.stateFor(messageId)` on every paint, so a row that mounts while the
  transcript is already known renders it on its first task — no placeholder, no
  `"Transcrevendo…"` flash, no second layout pass.
- **Two objects, one job each.** `content/note.ts` (`InlineNote`) owns one
  shadow root per voice note: CSSOM-adopted stylesheet (no `<style>` parse per
  note), structural repaint only when a *shape key* (status × fallback ×
  confirm × collapse) changes, `textContent` for the transcript, and its own
  `Copiado`/expand/confirm behaviour. `content/layer.ts` (`InlineLayer`) maps
  `data-id` → row → host, and is the only place that touches WhatsApp's DOM.
- **Idempotent, cheap writes.** `reconcile(rows, chat)` for a full pass,
  `touch(row, chat)` for the rows WhatsApp says appeared or re-rendered,
  `applyState(messageId)` after a state change. The happy path is one attribute
  read, one `contains()` and a `render()` that compares two strings. The DOM is
  the truth for "is the host still there": a React re-render that drops it is
  re-attached in the same task.
- **Scroll stability is a property of the batch, not a patch.** Nothing
  occupies height before there is text: the idle chip and the `Transcrevendo…`
  pill live in an out-of-flow dock (`position:absolute`) inside the note's host,
  so mounting a row and starting a transcription cannot move the list. The
  bubble grows exactly once, when the transcript or an error arrives. The dock
  spans the bubble and centres the chip on the middle of its last line — the
  only band that is free on both sides of a real 336×67 voice bubble (duration
  ends at x81 incoming / x143 outgoing, the time label starts at x221 / x280; a
  20px chip lands at x158..178 and an incoming bubble's avatar at x271..326 is
  never touched). Knobs: `--wa-chip-block` (`-21px`, the offset from the flow
  end that centres the chip on the time line) and `--wa-chip-inline-shift`
  (`0px`, an inline nudge away from the centre); the dock is click-through, with
  only its own controls accepting pointer events.
  `note.ts` exports `occupiesHeight()`/`resizesHeight()`; the layer samples the
  scroll position only for writes that can resize a row (`wouldResize()`), and
  decides the strategy once per scroller: when the engine supports
  `overflow-anchor` and neither the scroller nor an ancestor disables it, the
  browser owns the correction and the layer only re-pins a list that was glued
  to the bottom; otherwise it measures one anchor (hit-test at the top of the
  viewport) and applies a single `scrollTop` delta. Both paths are unit-tested.
- **No wrong first frame.** Theme (`body.dark`/`html` class, observed with a
  MutationObserver) and direction (`message-out` / `data-outgoing`, then the
  tick's `aria-label` — `Lida`/`Entregue`/`Read`/`Delivered`/… — or a leading
  `Você:`/`You:` sender prefix, which is what a real voice row actually carries;
  `isGreenish` only as a last resort) are known before insertion. When nothing
  is measurable the note paints as incoming, the neutral palette. Collapse fades
  with a CSS `mask-image` instead of reading the bubble colour, and only
  opacity/transform animate (`prefers-reduced-motion` respected).
- **Rendering never waits for identity.** The chat id is resolved through the
  page bridge asynchronously; rows already paint under a provisional
  `dom:<title>` id. The *published* surface (`onChatChanged`,
  `onVoiceMessages`, `onVoiceMessageVisible`, `listVoiceMessages()`) is withheld
  until the id is resolved, so a transcript is never filed under a chat that
  does not exist. A second pass with the resolved id re-binds the mounted notes
  in place, and a `Transcrever` click made during that window is held (the note
  keeps its zero-height pending pill) until the real ref exists — if the page
  modules turn out to be missing, it opens the fallback confirmation instead of
  firing a capture that cannot work.

### 4.2 Export

`transcripts.export` (UI) / `transcripts.list` (content) return persisted
`TranscriptRecord[]`; the background serializes them with an `Exporter`
(`createExporter` in `core/exporters/**`, formats `txt`, `md`, `json`, `srt`,
`vtt`) and returns an `ExportedFile` **as a string**. The popup turns it into a
`Blob` and downloads it, so no `downloads` permission is needed. Exporters are
pure functions of the records: no DOM, no engine, no network, no `Date.now()`
(the timestamp is in the document).

### 4.3 Transcribing a whole conversation ("dump")

The adapter only sees mounted bubbles, so a conversation can only be exported
by walking it:

1. The UI calls `dump.start` (`DumpStartOptions`: chat, model, language, export
   format, `maxVoiceMessages`). The background clamps the limit
   (`clampDumpMaxVoiceMessages`, default 200, hard cap 2 000), resolves the
   WhatsApp tab and sends `dump.request` on `wts:page`.
2. The content script calls `adapter.enumerateVoiceMessages({maxVoiceMessages,
   signal, onProgress})`: the adapter scrolls the chat up to its oldest message,
   collecting `VoiceMessageRef`s and restoring the scroll position. It never
   reads audio there, and the returned refs stay usable with `readAudio` after
   their bubbles are unmounted.
3. For each ref, in order, the content script runs the normal flow of §4.1 with
   `dumpId` set, awaits `transcribe.completed`/`transcribe.failed`, updates the
   bubble and reports `dump.progress` (`processed`, `transcribed`, `failed`).
   One job at a time: the engine is single-instance.
4. `dump.cancel` (UI → background → `dump.cancel` event) aborts the walk and
   cancels the running job; the content script then sends a final
   `dump.finished` with `cancelled: true`.
5. On `dump.finished` the background exports every record of that chat with the
   requested format and emits `dump.completed` `{status, file}` to the UI,
   which downloads it. Exactly one terminal UI event per dump
   (`dump.completed` / `dump.cancelled` / `dump.failed`).

`dump.progress` is the only live progress source: the background mirrors it
into a `DumpStatus` kept in memory, so a reopened popup can follow a running
dump with `dump.list` / `dump.status`. Nothing about a dump is persisted; the
transcripts it produces are (subject to `Settings.keepHistory`).

### 4.3.1 Automatic transcription queue

`Settings.autoTranscribe` is `manual` or `auto`. Automatic mode runs a queue in the
content script (`apps/extension/lib/auto-transcribe`):

- Opening a conversation enumerates its voice notes (`enumerateVoiceMessages`,
  metadata only) and queues the ones sent within
  `autoTranscribeWindowHours` (default 24) that have no transcript yet. A burst is
  capped (`AUTO_BACKLOG_LIMIT`); when more notes fit the window the chat is
  scanned again once the queue drains. View-once notes never reach the adapter's
  list.
- One note at a time, with a short pause between downloads. The backlog goes
  **newest first** (the most recent voice note of the window, then back in
  time; when more notes fit the window than one burst, the most recent ones are
  taken first). A note that appears after the chat was opened ("new", newest
  first, which it is anyway) and a click on "Transcrever" ("manual", last click
  first) go to the front.
- Persisted in `storage.local` (`wts:auto-queue`, written only by the content
  script; `wts:auto-queue-control` for pause/clear, written by the popup).
  Entries are deduplicated by `chatId:messageId`. A job interrupted by a reload
  is taken back on the next start; a dropped connection or dead service worker
  requeues the note (3 attempts); a missing model keeps the note and blocks the
  queue (`blocked: 'model'`), retrying on its own; an unreachable background is
  only a wait, never "install a model".
- A note that fails (audio unreadable, view-once, an engine error that is not
  a missing model or a lost connection) is **never marked as done and never
  dropped silently**: it goes to `snapshot.failed` with the reason, the code and
  a retry time (2 min, then 10 min; after 3 failures `retryAt` is `null` and the
  note stays listed as given up). Automatic scans skip failed notes; the retry
  schedule or a click on "Transcrever" brings them back, and a success clears
  the failure. The popup queue card lists them with the reason.
- `autoTranscribeAllChats` (default **on**; a stored true/false is kept as
  stored, only a missing value takes the default): off, only the open
  conversation is processed and other pending entries are dropped on a chat
  switch; on, the adapter lists the chats and scans each chat's local message
  database inside the time window (without opening them), and entries of other
  conversations keep running in the background.
- Queue state is shown only in the popup; nothing besides
  the per-audio button/transcript is injected into WhatsApp.

The popup offers only Manual and Automático (default Automático),
the "Todas as conversas" switch (on by default; the popup only has a one-line
helper, the warning that it downloads many audios through WhatsApp Web lives in
the README and PRIVACY.md) and the queue card (state, pause,
resume, clear, `blocked`). `window`/`visible` stored by an
intermediate build are read as `auto` (`normalizeAutoTranscribe`); nothing
writes them any more.

### 4.4 Why an upload protocol instead of one big message

Chrome caps a single extension message at ~64 MB (`JSON.stringify` on the
sender, structured-clone in the browser), the payload must survive JSON, and a
multi-minute voice note should not be materialized twice in memory. 64 KiB
base64 frames (`AUDIO_CHUNK_BYTES`) keep each message ~87 KB, give natural
back-pressure and let both hops stream the same frames.

Hard limits: `MAX_AUDIO_BYTES = 64 MiB` per voice note (far beyond WhatsApp's
16 MB media cap) and `SUPPORTED_AUDIO_MIME_TYPES` (`audio/ogg`, `audio/webm`,
`audio/mp4`, `audio/aac`, `audio/mpeg`).

## 5. Package contracts

| Module | Exports |
| --- | --- |
| `core/types.ts` | `ModelDescriptor`, `InstalledModelInfo`, `TranscriptRecord`, `TranscriptionResult`, `TranscribeProgress`, `LanguageCode`, `ModelRole` |
| `core/errors.ts` | `AppError` + `ErrorCode` union, `serializeError`/`deserializeError` |
| `core/audio.ts` | `TARGET_SAMPLE_RATE`, `MAX_AUDIO_BYTES`, `AudioDecoder`, mime helpers |
| `core/export.ts` | `ExportFormat`, `Exporter`, `ExportDocument`, `formatTimestamp` |
| `core/settings.ts` | `Settings`, `DEFAULT_SETTINGS`, `withDefaultSettings` |
| `core/contracts/engine.ts` | `TranscriptionEngine`, `EngineWorkerMethods`, `EngineWorkerEvents`, `ModelData` |
| `core/contracts/models.ts` | `ModelStore`, `ModelDownloadProgress`, `MODEL_DOWNLOAD_ORIGINS` |
| `core/contracts/whatsapp.ts` | `WhatsAppAdapter` (incl. `enumerateVoiceMessages`), `VoiceMessageRef`, `ChatEnumerationResult`, `InlineTranscriptState` |
| `core/contracts/dump.ts` | `DumpStartOptions`, `DumpRequest`, `DumpStatus`, `clampDumpMaxVoiceMessages`, `dumpFraction` |
| `core/contracts/page-rpc.ts` | `PageMethods`, `PageEvents`, `PAGE_PORT_NAME` (audio upload + dump loop) |
| `core/contracts/inference-rpc.ts` | `InferenceMethods`, `InferenceEvents`, `INFERENCE_PORT_NAME` (engine + `models.*`, owned by the inference host) |
| `core/contracts/ui-rpc.ts` | `UiMethods`, `UiEvents`, `UI_PORT_NAME` (popup) |
| `core/exporters/**` | `createExporter` and the five serializers |
| `core/transport/*` | `RpcPeer`, channel adapters (`RuntimePortLike` incl. optional `onDisconnect`), base64, `AudioUploadAssembler` |
| `models` | `parseCatalog`, `loadBundledCatalog`, `resolveDownloadUrl`, `toModelDescriptor`, `createModelStore` |
| `engine` | `createTranscriptionEngine`, `serveEngineWorker`, `decodeToMono16k` |
| `whatsapp` | `createWhatsAppAdapter` |

Contract rules:

- **JSON-safe payloads** on `wts:page` and `wts:inference`; `ArrayBuffer`,
  `Float32Array` and `File` are allowed **only** on the worker hop.
- **Errors**: every failure crossing a boundary is an `AppError` with a stable
  `code` (`serializeError` → `deserializeError`). UI switches on `code`, never
  on message text.
- **Progress**: `TranscribeProgress.fraction` is `null` when the engine cannot
  estimate; the UI must render an indeterminate bar then.
- **A port is a one-shot object.** `RuntimePortLike.onDisconnect` fires when the
  other side goes away (page reloaded, service worker replaced, offscreen
  document torn down) and a disconnected port can never be reused. Whoever owns
  a peer must drop it on disconnect instead of reusing it; `RpcPeer.dispose()`
  rejects pending calls and stops answering, and a request delivered to a
  disposed peer is dropped without a reply.
- **No hidden coupling**: packages never import each other's internals; only
  `@whatsapp-transcribe/core`.
- **Changing a contract** requires a `refactor(core):` commit, and this
  document must be updated in the same change.

## 6. Engine contract

`TranscriptionEngine` (inside the worker) is backend-agnostic on purpose:

```ts
init(options?): Promise<EngineStatus>
loadModel({ descriptor, data, onProgress? }): Promise<EngineStatus>
unloadModel(): Promise<void>
transcribe({ jobId, audio, sampleRate, language }): Promise<TranscriptionResult>
dispose(): Promise<void>
status(): EngineStatus
```

- `ModelData` is either a `File` (preferred: OPFS file read lazily by the
  worker) or `{bytes, filename}`. GGUF is *not* in the type; a transformers.js
  implementation must fit.
- `EngineStatus.backend` is `'wasm' | 'webgpu'`, `threads` reflects what is
  actually running (1 when threads are unavailable), `simd` what was detected.
- Input is always 16 kHz mono `Float32Array`; resampling is the inference
  host's job (`decodeToMono16k`), not the engine's.
- `engine.load` progress is emitted as `engine.load-progress` (not polled).
- `serveEngineWorker` already maps the interface onto `EngineWorkerMethods`; the
  the engine package only replaces `createTranscriptionEngine` and `decodeToMono16k`.

## 7. Model catalog, download and storage

- Catalog schema: Handy's `catalog.json` (`schema: 2`), snapshot committed at
  `packages/models/src/catalog/catalog.json` with provenance in
  `catalog-source.json`. Upstream lives in `cjpais/Handy`
  (`src-tauri/src/catalog/catalog.json`) and as the npm package
  `@handy-computer/models`.
- Refresh (optional, network): `https://cdn.jsdelivr.net/npm/@handy-computer/models@latest/catalog.json`.
  If `schema` is unknown or parsing fails, keep the bundled snapshot and show
  the old list.
- Weights URL: `https://huggingface.co/<repository>/resolve/<revision>/<filename>`
  (revision is a pinned commit). Hugging Face is the *only* source: Handy's own
  paid mirror (`blob.handy.computer`) is deliberately not allowed
  (`MODEL_DOWNLOAD_ORIGINS` in `core/contracts/models.ts`).
- Allowed origins: `https://huggingface.co/*`, `https://*.hf.co/*` (the 302
  target for weights) and `https://cdn.jsdelivr.net/*` (catalog refresh only,
  `CATALOG_REFRESH_URL`). `ALLOWED_NETWORK_ORIGINS` is the union, and the
  manifest fragment `apps/extension/lib/pipeline/manifest.ts` must match it.
- Downloads run in the inference host (§3), stream to OPFS, are cancellable and
  never hold the whole file in memory.
- Verification: streaming SHA-256 against the catalog before the file is
  promoted to "installed"; partial downloads live in `.partial` entries and are
  deleted on failure.
- Storage: OPFS in the extension origin, one directory per model, `unlimitedStorage`
  permission. `ModelStore.open()` returns a `File`, so the engine never needs a
  full copy in memory.
- Only `role: 'asr'` models are offered; entries with an unsupported
  `minEngine` are shown disabled by the app.

## 8. Security and privacy invariants

1. No `fetch`/`XMLHttpRequest` to any origin except the three allowed origins
   above; no `eval`, no remote scripts, no analytics.
2. Audio bytes exist only in memory on the content script → background →
   inference chain and are dropped after transcription; transcripts are opt-in
   history (`Settings.keepHistory`) stored locally.
3. No `web_accessible_resources` for model files; nothing is exposed to the
   WhatsApp page beyond the DOM nodes the adapter intentionally renders.
4. The content script never trusts the page: it reads only the audio blob URL
   owned by the message it is transcribing.
5. Firefox `data_collection_permissions.required = ["none"]`; Chrome has no
   network permission beyond `host_permissions` above.

## 9. Failure modes and mitigations

| Failure | Behaviour |
| --- | --- |
| Model not installed | `transcribe.failed` with `model_not_installed`; UI offers download |
| Checksum mismatch | file deleted, progress reset, `checksum_mismatch` |
| Network down | download restarts from the last byte (resume), then `network_error`; the bundled catalog keeps working offline |
| Chat dump cancelled | walk stops, running job cancelled, already persisted transcripts stay; `dump.cancelled` |
| Chat dump with unreadable media | that message is counted as failed and the dump continues |
| No WhatsApp tab open | `dump.start` rejects with `invalid_request`; the UI says to open web.whatsapp.com |
| Engine unsupported (no wasm/SIMD) | `engine_not_ready` / `unsupported`, UI explains |
| Video note / non-audio message | ignored by the adapter, no job created |
| Offscreen host orphaned by a worker restart | the document reconnects on `port.onDisconnect` and re-serves the same engine; if it never attaches, the background closes and recreates the document once, then reports `timeout` |
| Chrome service worker evicted mid-job | the port disconnect closes the page client (in-flight work fails with `network_error` instead of hanging) and `createPageConnection` opens a fresh port with backoff; jobs are not persisted, so the queue retries the message (open question) |
| Background still holding a dead port | `attachPage`/`attachUi` return the session already created for that port; `PortBoundInferenceLink.attachPort` is idempotent for the same port and `detach` is wired to `port.onDisconnect` |
| WhatsApp DOM changed | selectors live only in `packages/whatsapp`; adapter degrades to no-op, never throws into the page |

## 10. Decisions and open questions

Decisions:

- WhatsApp Web exposes no passive byte source for voice notes: a recount of an
  open chat found 60 rendered rows and **zero `<audio>` elements**, so a blob URL
  can only be observed by hooking `URL.createObjectURL` *before* playback. The
  adapter therefore hooks the page's module system/blob factory or asks the web
  client to download the media; it never scrapes the DOM for a `src`. Measured
  facts and the probe live in `docs/research/whatsapp-web.md`.
- Rendered rows carry the **bare** message hash in `data-id` (`3EB0…`, no
  `true_`/`false_` prefix, no jid), so the row→message mapping is by
  `msg.id.id`, and the adapter assembles the serialized id itself before the
  background keys storage on it.
- Handy's catalog + HF URL scheme instead of a bespoke model list (same models
  as the macOS app, checksummed).
- Source-first TypeScript packages (no build step per package) to keep parallel
  work independent.
- Base64 chunk protocol with per-frame ack (JSON-safe, bounded memory).
- Decoding in the inference host, not in the content script (WebAudio is
  unavailable in the page context without leaking audio).
- Firefox MV2 with a persistent `background.scripts` page; Chrome MV3 with a service worker plus
  offscreen document. The offscreen document owns the model store and the
  engine worker, because a 500 MB download outlives a service worker and a
  `File` cannot cross extension messaging.
- Hugging Face only for weights (no `blob.handy.computer` mirror): one source,
  the same one Handy itself uses for the catalog.
- Chat dump implemented as *one job at a time* in the content script, reported
  through `dump.progress`, exported by the background with the same
  `Exporter`s as the per-message export.

Open questions:

- transcribe.cpp in wasm (no official build): thread support and model sizes are
  unproven; `engine` keeps a single-threaded path and `ModelData`/backend stay
  backend-agnostic so transformers.js remains a viable fallback.
- How the adapter gets the encoded bytes for a *history* message (blob URL,
  page store, web-client download) is still being researched; the contract only
  requires that `readAudio` works for every ref `enumerateVoiceMessages`
  returned.
- Chrome MV3 offscreen documents can be closed by the browser; the app must
  recreate and rehydrate the worker on demand.
- WhatsApp Web's blob URLs for voice notes may be revoked after playback; the
  adapter may need to fetch the media through the message's download action.
- Firefox minimum is 128: it is the first release with `world: "MAIN"` for
  manifest content scripts, which the WhatsApp page bridge requires;
  `wasm-unsafe-eval` on older ESR builds was the previous constraint (121).
## Popup first run and active model

- The default tab is always Transcrições. With no model installed, a "Modelo
  recomendado" card sits above the tabs: one **Baixar** button, then the progress
  bar with percent/sizes and **Cancelar**. No status badges.
- When a download finishes and nothing is active, the UI loads that model
  (`engine.load`) and stores it (`settings.set { modelId }`); the card disappears.
  The same rule covers "exactly one installed model and none active" on open
  (deleting down to one). When the download finishes with **no popup connected**,
  the background applies the rule itself (`PipelineService.activateSoleModel`):
  it stores the model and loads it, so transcription works without opening the
  popup. With a popup open the popup does it, so the model is not loaded twice.
  Automatic transcription is already on by default.
- Models tab: "Usar este modelo" exists only with more than one model installed.
