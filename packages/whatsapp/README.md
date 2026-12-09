# `@whatsapp-transcribe/whatsapp`

WhatsApp Web integration for the extension: finds voice notes, gets their
audio, renders the inline transcript box and enumerates a chat for the dump.

It talks to `@whatsapp-transcribe/core` contracts only. The engine, models and
pipeline never see DOM or page internals.

## Two data paths

1. **MAIN-world bridge (primary)** — `apps/extension/entrypoints/wa-bridge.content.ts`
   runs in the page realm and resolves WhatsApp's own modules:
   `WAWebCollections`, `WAWebDBMessageFindLocal`, `WAWebChatLoadMessages`.
   Modules are found by capability, never by exact shape: the resolver unwraps
   `.default`/namespace layers and looks for `Chat`/`Msg` collections,
   `msgFindMedia` and `loadEarlierMsgs`. The probe on a real client showed the
   namespace is a single wrapped export, and message rows carry a **bare hash**
   (`data-id="ABC123"`) with no `<audio>` element, so ids are resolved through
   `messageIds()` and the bare hash is the public `messageId`.

2. **DOM + blob hook (fallback)** — rows are detected by capability (seek
   slider + play control or duration), metadata comes from
   `data-pre-plain-text`, and the transcript box is mounted under the bubble.
   Audio capture is only allowed after an explicit click on that message's
   button and a second confirmation, because pressing play marks the note as
   listened on WhatsApp. Enumerating a chat or calling `readAudio` in bulk
   never plays anything; the fallback refuses those reads.

The adapter starts with the fallback UI and upgrades to the bridge when the
page modules appear (WhatsApp can load them after `document_start`).

## Safety rules enforced here

- Never sends a message, never marks a chat as read.
- Never reads view-once media (`isViewOnceMessage` is checked before download).
- The page is untrusted: every envelope, method, id and parameter is validated
  in `src/bridge/protocol.ts`; responses are accepted only for requests this
  side sent.
- Transcript text is assigned with `textContent`, never `innerHTML`.
- Audio/transcripts stay local; no network calls in this package.
- Downloads are sequential (`createSerialQueue`, 1 s gap).

## Inline UI

`src/content/ui.ts` renders a custom element with an open shadow root, so
WhatsApp's CSS cannot affect it and transcript text cannot become markup. It
follows `prefers-color-scheme` (light/dark) and exposes:
`Transcrever` → pending → text + `Copiar`, or an error with retry. In fallback
mode the first click asks for confirmation and explains that playing the note
marks it as listened.

`src/content/rows.ts` keys boxes by `data-id` and re-attaches the same host when
WhatsApp replaces a row (virtualised list), restoring the last state.

## Integration

```ts
const adapter = createWhatsAppAdapter({
  onTranscribeRequested: (ref) => pipeline.enqueue(ref),
  onVoiceMessages: (refs) => { /* optional */ },
  onChatChanged: (chat) => { /* optional */ },
});
adapter.start();
// later: adapter.renderTranscript(ref, { status: 'done', ... })

const dump = await adapter.enumerateVoiceMessages({
  maxVoiceMessages: 200,
  signal: controller.signal,
  onProgress: (event) => updateProgress(event),
});
```

`onTranscribeRequested` was added to the contract in this branch
(`refactor(core): ...`) because a shadow-root button is invisible to the content
script; it is the only path from the user's click to the pipeline.

## Firefox: values that cross realms

In Firefox the page, the MAIN-world bridge and the isolated content script live
in different compartments. Foreign values are not `instanceof` our built-ins,
and anything that reads `.constructor` throws
`Permission denied to access property "constructor"`. In practice,
`Blob.arrayBuffer()` returns a buffer whose typed-array views cannot be
`slice`d or `subarray`d (the species lookup reads `.constructor`), which broke
every upload. Rules, all in `src/realm.ts`:

- Never `instanceof` a built-in (`ArrayBuffer`, `Blob`, `Error`); use
  `Object.prototype.toString` or duck typing (`isArrayBufferLike`, `isBlobLike`,
  `errorMessage`).
- Copy foreign bytes into memory of the current realm (`copyBytes`,
  `readBlobBytes`: `new Uint8Array(n).set(view)` never reads `.constructor`)
  before slicing or encoding them.
- The bridge between worlds stays plain JSON over `window.postMessage`.

`src/realm.test.ts` simulates this with `vm` contexts (real foreign realms) and
views whose `constructor` getter throws.

## Verification status

- `npm run typecheck`, `npm test` (22 tests in this package) and
  `npm run build` (Chrome + Firefox) pass.
- Tests use jsdom and a **fake module loader** with a fake `Chat`/`Msg`
  collection; they cover DOM parsing, virtualization, protocol validation,
  fallback consent, view-once refusal, module resolution and adapter flows.
- **Nothing has been verified against a real logged-in WhatsApp session.**
  The bridge resolution, `play`/`decodeAudioData` hook, real ids and the
  virtualised list still need a manual check. Firefox `world: "MAIN"` in a
  content script may require a newer minimum Firefox than the one currently in
  the pipeline manifest.
