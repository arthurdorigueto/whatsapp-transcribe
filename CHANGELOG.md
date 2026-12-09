# Changelog

All notable user-visible changes to this project are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [Semantic Versioning](https://semver.org/) (while it is `0.x`, minor
versions may still change behaviour).

## [Unreleased]

## [0.1.4] - 2026-12-09

### Fixed

- **The automatic queue no longer freezes.** A background that stopped answering
  could leave the queue stuck on "N na fila" with nothing being transcribed.
  Requests to the background now time out after 60 s, and a note that takes more
  than 10 minutes is retried instead of holding the queue.

### Changed

- **Firefox: signed by Mozilla, permanent install from the `.xpi`.** The signed
  `.xpi` is attached to the release; the `.zip` stays as the unsigned build for
  `about:debugging`.

## [0.1.3] - 2026-12-09

### Added

- **Extension icon** (a speech bubble with text lines) in the browser toolbar, the
  extensions page and the popup tab, for Chrome and Firefox.

### Changed

- **"Todas as conversas" is on by default.** A new install reads the chat list
  and transcribes the voice notes of all chats inside the time window; a choice
  you already saved (on or off) is kept. The README and PRIVACY.md explain the
  extra traffic through WhatsApp Web, and the switch can be turned off in the
  popup.
- The popup wording of that setting is shorter: the label is "Todas as
  conversas" with a one-line helper, and the long warning is no longer shown
  there.

## [0.1.2] - 2026-12-09

### Added

- **Firefox support (experimental).** The release now includes
  `whatsapp-transcribe-firefox-vX.Y.Z.zip`, a Manifest V2 build with a persistent
  background page that hosts the engine. It is not signed yet, so Firefox 128 or
  newer installs it as a temporary add-on (`about:debugging`) that lasts until the
  browser is closed.
- The release also attaches a source archive and `BUILD.md`, with
  `npm run build-for-amo` for a clean, reproducible Firefox build.
- The extension manifest carries the real release version and one product name,
  "Local Transcribe for WhatsApp Web" (short name "Local Transcribe"), instead
  of `0.0.0` and a different name.

### Changed

- The popup header shows the short name and an icon-only theme button; the
  "100% local" chip is gone.
- The WhatsApp page path no longer depends on which JavaScript realm hands over
  the audio, which Firefox requires.

### Fixed

- Transcriptions that failed after the engine had been idle for about five
  minutes: the engine releases its model on its own, and the model is now
  reloaded when needed.
- Release builds on GitHub Actions use current action versions (no Node 20
  deprecation warning).

## [0.1.1] - 2026-12-09

### Changed

- The "download all audios of a chat" card sits below the transcript list.
- Transcript groups are collapsed by default, and the groups you open stay open.
- Releases of `0.x` versions are published as normal releases (marked Latest);
  only versions with a suffix such as `-rc.1` are pre-releases. The release notes
  include install steps in English and Portuguese.

## [0.1.0] - 2026-12-09

First public release.

### Added

- **All-chats scan.** The "all conversations" setting really lists the chats and
  reads each chat's local message database, without opening them; progress is
  shown in the queue card.
- The chat dump (download all audios of the open chat) is saved by the WhatsApp
  tab, so it works with the popup closed.
- Local transcription of WhatsApp Web voice messages in the browser, with the
  model of your choice downloaded from Hugging Face and verified with SHA-256.
- Inline "Transcrever" button and transcript inside the voice message bubble.
- Automatic queue that transcribes the notes of the last N hours, **newest
  first**, with new notes jumping to the front; failed notes stay visible with
  the reason and are retried later (a "Tentar de novo" button retries them now).
- Popup-only interface with a first-run card that offers the recommended model;
  errors appear inline instead of in pop-ups.
- Export to TXT, Markdown, JSON, SRT and VTT; copy, search, group and sort the
  saved transcripts.

### Fixed

- "Mostrar mais" no longer collapses on its own, and the expanded state is
  remembered per message.
- Deleting the active model is always possible, and the model list no longer
  flickers while a download is running.
- A model that finishes downloading while the popup is closed becomes the active
  one by itself.
- A cancelled model load no longer leaves the model loaded.
