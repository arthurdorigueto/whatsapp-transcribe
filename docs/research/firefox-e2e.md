# Firefox end to end (MV2 build, fake WhatsApp page, real engine)

Firefox 162 (stable, headless, arm64 macOS), `apps/extension/.output/firefox-mv2` installed through
WebDriver BiDi `webExtension.install` with a fixed extension uuid, real wasm engine, Cohere Transcribe 2 Nano
downloaded by the extension into OPFS. The fake WhatsApp page is served from a local port, with and without
fake WhatsApp modules (`require` returning `WAWebCollections` and `WAWebDBMessageFindLocal`), also with the
audio handed back from another realm (an iframe's `Blob`/`ArrayBuffer`). The real WhatsApp Web was not used.

| Check | Result |
| --- | --- |
| `world: "MAIN"` bridge script in the MV2 manifest (WXT keeps `"world":"MAIN"`) | pass: the bridge mounts, no injection fallback needed |
| Click "Transcrever", page with modules (`downloadMedia`, audio not played) | pass: real text inline, ~5 s |
| Same, audio from another realm | pass |
| Click on a page without modules (fallback: confirm, muted play, blob hook) | pass |
| Automatic queue, newest first | pass (AAA4, AAA3, AAA2, AAA1) |
| A new note while the queue runs jumps to the front | pass |
| Reload of the page mid-queue | pass: queue persisted, finished notes not redone, no duplicates |
| All-conversations scan with the fake modules (open chat plus another one) | pass: both chats transcribed |
| First-run card, download with progress, cancel (partial kept for resume), complete, model active by itself | pass |
| Delete the active model (confirm dialog), card comes back, settings `modelId` null | pass |
| Model and engine after 90 s idle plus 65 s more, then automatic and manual transcription | pass (4 s, engine still `ready`) |

Notes:
- A note that is running when the page reloads is not finished by the page that replaces it; it goes to the
  failed list if WhatsApp no longer has it (an artifact of the fake page, which forgets notes on reload).
- A profile directory copied while Firefox was running had a broken `storage.local` ("An unexpected error
  occurred" on every read); copy profiles only with the browser closed.
- Pending by hand with the real WhatsApp: real module shapes, real ids, `downloadMedia` on a real note.
