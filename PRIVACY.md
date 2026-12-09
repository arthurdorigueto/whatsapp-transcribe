# Privacy

**Your voice messages and their transcripts never leave your computer.**

Everything happens inside your browser: the audio is read from the WhatsApp Web
page, decoded and transcribed by a speech model running locally (WebAssembly),
and the text is stored in your browser's own extension storage. There is no
server, no account, no telemetry, no analytics and no remotely loaded code.

## What the extension does connect to

The extension only makes network requests for two things, and only to these
hosts (they are the only host permissions besides `web.whatsapp.com`):

| Host | Why | When |
| --- | --- | --- |
| `huggingface.co`, `*.hf.co` | Download the speech model you chose (GGUF files from the `handy-computer` organisation) and verify it with SHA-256 | Only when you press the download button |
| `cdn.jsdelivr.net` | Refresh the list of available models (the `@handy-computer/models` catalog) | Only when you press the refresh button; a copy of the catalog ships inside the extension |

Those requests carry no audio, no text and no identifiers from WhatsApp. The
model hosts see the usual metadata of any download (your IP address and the
file you asked for).

## What is stored, and where

All of it in the browser's extension storage (`storage.local`), on your machine:

- your preferences (selected model, language, automatic mode);
- the downloaded models;
- the transcripts, if history is enabled (it can be cleared in the extension);
- the state of the transcription queue.

Removing the extension deletes all of it.

## All conversations (on by default)

The setting "Todas as conversas" is on by default. The extension then reads the
chat list of WhatsApp Web and fetches the voice messages of every chat inside the
time window, in the background, one at a time. Everything stays on your machine
(nothing is sent anywhere), but WhatsApp's servers see many more media downloads
than usual, which WhatsApp may consider unusual use of its service. Turn the
setting off in the popup to process only the open conversation.

## Permissions

| Permission | Used for |
| --- | --- |
| `storage`, `unlimitedStorage` | Preferences, history and the downloaded models |
| `offscreen` (Chrome only) | A hidden page where the download and the engine run |
| `https://web.whatsapp.com/*` | Finding the voice messages in the page |
| the three hosts above | Model download and catalog refresh |

Firefox builds declare `data_collection_permissions: none`.

## Verify it yourself

The source is in this repository. The list of allowed origins is in
`packages/core/src/contracts/models.ts` (`MODEL_DOWNLOAD_ORIGINS`,
`CATALOG_ORIGINS`) and in `apps/extension/lib/pipeline/manifest.ts`. A release
zip contains only the built extension; the manifest inside it lists every
permission.
