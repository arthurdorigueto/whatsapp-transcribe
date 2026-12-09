# WhatsApp Web: finding voice notes, getting their bytes, showing text under them

Research date: 2026-12-09. Sources are the current source of the maintained libraries (cloned at the
versions below), WhatsApp's own Help Center pages, and the WhatsApp Web code names that those
libraries pin. Sections 1–9 are source-derived; **§10 records what was actually measured** on a real,
logged-in account with `tools/wa-probe/probe.js` (v1.0.0), and the two disagree in places — where they
do, §10 wins. Every remaining assumption that a probe can test is listed in §9 and is what probe v2
targets.

Clones used (all under `.cache/whatsapp-research/`, not committed):

| Project | Commit date | Licence |
| --- | --- | --- |
| `wppconnect-team/wa-js` | 2026-12-09 | Apache-2.0 |
| `pedroslopez/whatsapp-web.js` | 2026-11-24 | Apache-2.0 |
| `WesleyLamb/audio-transcriber` | recent | MIT |
| `LEstradioto/whatsapp-audio-transcriber` | recent | MIT |
| `RobertoReale/Voice-Message-Transcriber` | recent | MIT |
| `josesiqueira/local-voice-transcriber` | recent | **AGPL-3.0** (read it, do not copy code into this repo) |

---

## 1. Recommendation (TL;DR)

**Primary: a MAIN-world bridge into WhatsApp Web's own module system**, used for (a) enumerating
audio messages of the open chat from WhatsApp's local store/database, and (b) fetching + decrypting
the audio blob with `msg.downloadMedia(...)`. The content script (isolated world) keeps everything
that touches the DOM: discovery of visible bubbles, metadata cross-check, and the inline
`[T]`/caption UI. This is the only approach that meets all four hard requirements: audio **never
played**, **all** audios of a chat (including ones never rendered), **no** "played" receipt, and
**no** risk of consuming a view-once message.

**Fallback: DOM + blob hook** (`URL.createObjectURL` / `HTMLMediaElement.prototype.play` /
`AudioContext.decodeAudioData` wrapped in MAIN world), clicking the bubble's own play button muted.
It needs no internal module names, so it survives a loader rewrite; in exchange it only works for
messages the user can see, it *does* mark the note as played (unavoidable, see §6), and it must
never touch view-once bubbles. `josesiqueira/local-voice-transcriber` ships exactly this and it is
the only public project that documents today's DOM in detail.

Do **not** build the product on DOM alone, and do **not** read the IndexedDB as the primary path:
it gives metadata but not decrypted audio (§3.4).

---

## 2. What WhatsApp Web is, as of this writing

### 2.1 Two loaders

* **Meta/Metro loader** (WhatsApp `>= 2.3000.0`): the page defines `global.__d` (module registry) and
  `global.require` (numeric ids); modules are resolved **by name** through
  `global.importNamespace('WAWebCollections')`. This is what a current client uses.
  `wa-js/src/loader/index.ts` installs setter traps on `__d`/`require` and wraps
  `moduleRequire = (id) => global.importNamespace(id)`.
* **Legacy webpack loader**: `window.webpackChunkwhatsapp_web_client` (`wa-js/src/loader/index.ts:360`).
  Still handled, but it is the old path; do not assume it exists.

`wa-js` waits for the module graph to settle (quiet window, `waitForMetaModulesSettle`) and polls
until `importNamespace('WAWebUserPrefsMeUser')` resolves before touching anything. A cold load
registers modules progressively — resolving too early yields a `null`/pinned `undefined` and a bridge
that silently never works. Our bridge must do the same: poll, do not sleep once.

### 2.2 Modules we actually need

| Name | What it gives us |
| --- | --- |
| `WAWebCollections` | the collections envelope; **measured: 1 export only**, and it is `default` — see the warning below |
| `WAWebDownloadManager` | `downloadManager`; `msg.downloadMedia(...)` uses it |
| `WAWebMediaInMemoryBlobCache` (`MediaBlobCache` / `InMemoryMediaBlobCache` on older builds) | decrypted blob of a message whose chat is open |
| `LruMediaStore` | persistent media cache, keyed by `filehash` (what the download manager writes) |
| `WAWebDBMessageFindLocal` | `msgFindMedia`, `msgFindByDirection`, … : **local** message DB queries |
| `WAWebChatLoadMessages` | `loadEarlierMsgs({ chat })`, the same call the scroll-to-top triggers |

Names, not ids: WhatsApp renumbers modules between builds, and `wa-js` resolves every one of these by
scanning module *sources* for a signature. Our bridge should resolve by name and refuse to run
(graceful degradation to the fallback) when a name is missing.

**`importNamespace` wraps the CommonJS module as `{ default: exports }`** — that is the single most
common way to write a bridge that silently sees nothing. `wa-js` documents it at
`wa-js/src/loader/index.ts:877` ("`moduleRequire` goes through `importNamespace`, which wraps a
CommonJS module as `{ default: exports }`, so accept either shape") and then always does
`module?.default ?? module` (e.g. `getBootloader()`, `loadJSResource()`). Measured consequence: a
probe that read `mod.Chat` off `WAWebCollections` found nothing while the module resolved fine; with
the unwrap, `mod.default.ChatCollection`/`MsgCollection` are there.

Measured export counts (`probe.js` v1, real account, 2026-12-09) — the shapes are small and named:

| Module | exports | notes |
| --- | --- | --- |
| `WAWebCollections` | 1 | `default` (holds `ChatCollection`, `MsgCollection`, …) |
| `WAWebChatLoadMessages` | 3 | includes `loadEarlierMsgs` |
| `WAWebDownloadManager` | 4 | download + decrypt entry points |
| `WAWebMediaInMemoryBlobCache` | 2 | in-memory blob cache |
| `WAWebDBMessageFindLocal` | 16 | `msgFindMedia`, `msgFindByDirection`, `msgFindQuery`, … |

The chat/msg collections are also reachable as their own store modules (`WAWebChatStore`,
`WAWebMsgStore`, each `default` = collection instance, or the named `ChatCollection`/`MsgCollection`
key); `wa-js` resolves those instead of `WAWebCollections`
(`wa-js/src/whatsapp/stores.ts:180-188`). Resolve both ways, unwrapping `default`, and keep whichever
value answers `getModelsArray()`.

`msgFindMedia`'s docstring says `WAWebDBMessageFindLocal >= 2.3000.1034162388`, and `wa-js` keeps a
legacy variant behind `TODO: Remove legacy API support after 2026-06-26`
(`wa-js/src/chat/functions/getMessages.ts:138`). Expect this surface to keep moving every few weeks.

### 2.3 Local storage

* IndexedDB `model-storage`, object store `message`, index `rowId`
  (`wa-js/src/indexdb/functions/getMessagesFromRowId.ts`). Records are the decrypted message
  *models*: ids, timestamps, senders, `type`, `isViewOnce`, `mediaData` (keys, hashes, size,
  mimetype, `mediaStage`).
* Media bytes are **not** there. They live in the download manager's caches (`LruMediaStore` keyed by
  `filehash`, plus the in-memory `MediaBlobCache` while a chat is open). `wa-js`'s
  `chat.downloadMedia` reads exactly those two caches before and after asking WhatsApp to download
  (`wa-js/src/chat/functions/downloadMedia.ts:53-99`), and calls:

  ```js
  await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true });
  ```

  That call is the whole "get bytes" story. It performs an ordinary media fetch with the existing
  session/cookies, decrypts with the message's `mediaKey`, and populates the blob cache. No UI, no
  playback, no receipt.

---

## 3. The four candidate mechanisms

### 3.1 (a) Internal module system — MAIN world

Injected with `world: "MAIN"` (Chrome MV3 `content_scripts`, Firefox ≥128) or a `<script src>` tag
pointing at a `web_accessible_resources` file, at `document_start`.

* **Strengths**: full metadata; enumerates messages that are not in the DOM (`msgFindMedia`, or the
  IDB); downloads unplayed/undownloaded audio; can `loadEarlierMsgs()` to pull older history;
  does not mark anything played; can *detect* `isViewOnce` and refuse before any fetch.
* **Weaknesses**: breaks whenever WhatsApp reshuffles module names or the loader (seen repeatedly:
  `$1` serialization change, `msgFindMedia` v2, `getSearchContext` arity change); needs a MAIN-world
  context and a postMessage bridge; calling internal APIs is exactly the "modify/reverse engineer the
  service" surface of the ToS.
* **What we take from it**: `msg.downloadMedia` + `Msg`/`Chat` collections; `msgFindMedia` for "all
  audios of the chat".

### 3.2 (b) Hooking media elements / `URL.createObjectURL`

MAIN world, wraps standard browser functions only:

```js
const orig = URL.createObjectURL;
URL.createObjectURL = function (o) { const u = orig.apply(this, arguments); if (o instanceof Blob && /^(audio\/|video\/ogg|application\/ogg)/i.test(o.type)) blobs.set(u, o); return u; };
```

plus `HTMLMediaElement.prototype.play` (to know when a note starts) and
`AudioContext.prototype.decodeAudioData` (WhatsApp decodes the Opus buffer itself for the waveform —
a second, independent place the plaintext bytes appear). This is what `local-voice-transcriber` does;
it also keeps blobs after `revokeObjectURL` and re-`fetch`es the blob URL as a fallback.

* **Strengths**: only standard APIs, no module names, survives loader changes; the blob map gives the
  real bytes for a note that was played *at least once*.
* **Weaknesses**: nothing happens until playback; only rendered messages exist; playback = receipt;
  view-once must not be played at all.

### 3.3 (c) DOM only

Rows are `#main [role="row"]` carrying `[data-id]`; audio bubbles expose a `[role="slider"]` with
`aria-valuetext="0:03 / 0:34"` and a play button that is identified **only** by a localized
`aria-label` (`/^(play|reproduz|reproduc|…)/i`) — `local-voice-transcriber/extension/selectors.js`
documents this and falls back to "the first button in the smallest block that holds the seek bar".
Useful for: which bubbles exist, direction (`.message-out`), duration, and mounting our UI.

Measured on a real account (2026-12-09): 60 rows, 60 `data-id`, **all of them bare hashes**, audio
bubbles with a seek bar and a play button, `data-pre-plain-text` on the text bubbles, **zero `<audio>`
elements** in the DOM.

* **Strengths**: cheapest, most stable, survives everything.
* **Weaknesses**: no bytes at all, and only the visible window exists — WhatsApp Web virtualises the
  message list. Community scrapers (2026) explicitly instruct "scroll to the top repeatedly, only
  visible messages exist in the DOM"; `local-voice-transcriber` treats rows as recyclable ("the row
  may have been reused for another message") and re-scans on `data-id` mutations. A DOM-only product
  could at best offer "click play and transcribe live" through `captureStream()`/WebAudio — real time,
  receipt side effects, and nothing for unplayed or older audio.

### 3.4 (d) IndexedDB only

`indexedDB.open('model-storage')` → `message` → `rowId` cursor. Passive, no WhatsApp module, no
server signal at all, no receipt, no view-once risk. It is excellent for **enumeration and metadata**
("this chat has 214 audio messages, 3 of them view-once, oldest 2023-04-11") and for the "dump all
audios" list, including messages never rendered. It is *not* a source of audio bytes, and schema
changes (as with everything else) are unannounced. Same-origin storage is shared with the page, so a
content script can read it; the probe checks that rather than assuming it.

Measured 2026-12-09: `model-storage` had **122 object stores**, `message` held a large number of records, and
the first record had **71 fields** including `id`, `type` and `t` and **no `mediaData`** — i.e. the
store was, for that record, metadata-only, which matches §2.3. Read it as "metadata and enumeration
only"; never as the audio path.

---

## 4. The hard cases

### 4.1 Audio that was never played or downloaded

Only (a) can do it: `msg.downloadMedia(...)` fetches and decrypts on demand. Nobody has to press play,
and nothing marks the note as played. Caveats: very old media can fail (`media_not_found`, expired
`directPath`), and downloading in bulk is network work — one message at a time, with a small pause.

### 4.2 "Dump ALL audios of a chat", including older ones never rendered

Layered, best effort — there is no supported way to get a complete archive:

1. `Msg.getModelsArray()` filtered by chat — the loaded window.
2. `msgFindMedia({ chat: chat.id, count: Infinity, mediaType: 'allMedia', direction: 'before' })` —
   queries the **local DB**, so it reaches messages outside the DOM window, but only those already
   synced to this device.
3. `chat.loadEarlierMsgs()` in a loop (cap it, stop when the collection stops growing) — asks the
   server for older history, the same as scrolling up.
4. Hard stop exists: WhatsApp Web shows "Use WhatsApp on your phone to see older messages"
   (`wwebjs` issue #3915), and WhatsApp's own FAQ says not all messages/chats are synced to linked
   devices. So: "everything this browser has, plus what we can ask for", never "the chat's archive".
   Expose it as a progress-with-limit UI, not as a promise.

Multidevice note: history requests are serialised and rate-limited; the loop must be cancellable and
must not block the message list.

### 4.3 Stable message id

Three representations exist:

* `msg.id._serialized` — `false_5511999999999@c.us_3EB0C0FFEE`. **Since `2.3000.1042401057` WhatsApp
  caches it in a minified property (`this.$1 = […].join('_')`)**, so `_serialized` is `undefined`
  until `wa-js` patches the prototype (see its `MsgKey` patch). Do not depend on it being present.
* Build it yourself, always works: `` `${m.id.fromMe ? 'true' : 'false'}_${m.id.remote._serialized}_${m.id.id}` ``.
* DOM `data-id`: **measured 2026-12-09, current build: 60/60 rows carried the bare message hash**
  (`3EB0…`, no `true_/false_` prefix, no jid) — treats "usually the serialized form" as obsolete.
  `local-voice-transcriber` and `audio-transcriber` handle both shapes, keep doing the same. Map a
  bare id once per chat (`Msg.getModelsArray().find(m => m.id.id === bare)`) and cache the mapping;
  never treat the bare hash as globally unique. Probe v2 checks the containment
  (`data-id` set ⊆ `msg.id.id` set) and reports `n/m casaram` instead of assuming.

Primary key for our own storage: the assembled serialized id; keep `id.id` as a secondary index.

### 4.4 Sender and time

From the store: `m.t` (unix seconds, UTC), sender = `m.author || m.from` (`author` is the participant
in groups; in 1:1 `author` is empty), `m.notifyName` (the push name), chat title
`chat.formattedTitle`/`chat.name`, and `m.id.remote` for the chat jid. Detect our own messages with
`m.id.fromMe`.

The DOM carries `[data-pre-plain-text]="[HH:MM, D/M/YYYY] Name: "` — **localised** date order and a
display name, i.e. a parsing trap and PII. Use it only as a cross-check when the store is unavailable;
never as the source of truth.

### 4.5 Virtualised list re-rendering

Consequences for the UI, not just for scraping:

* A bubble's DOM node can be removed and re-created (same `data-id`) or **reused for another message**
  while our caption is attached. Anything we append must be idempotent: dedupe by message id, remove
  our node when the row's `data-id` no longer matches ours, and re-attach on `MutationObserver`
  (`childList`, `subtree`, `attributes: ['data-id']`) with a ~200 ms debounce.
* Never keep a reference to a row across an `await`; re-resolve `document.querySelector('[data-id="…"]')`
  after the transcription finishes.
* Appending our `<div>` as the last child of the message row works today (both public extensions do
  it) and is far more robust than absolute positioning, which drifts on scroll.
* Stop propagation of `click`/`pointerdown` on our controls, or WhatsApp treats the click as a
  message selection.
* Transcripts should be cached in extension storage keyed by message id, so a re-render restores them
  instantly instead of re-running inference.

### 4.6 Voice note vs forwarded audio file vs document

`msg.type`:

| `type` | Meaning | Notes |
| --- | --- | --- |
| `ptt` | voice note recorded in WhatsApp | Opus in OGG, `mediaData.duration`; `isViewOnce` possible |
| `audio` | audio file sent from the picker (mp3, m4a, …) | may show a music/audio icon, not a waveform |
| `document` with `mimetype` `audio/*` | audio forwarded "as document" | still playable in the bubble; must be included |
| `ptv` | video note | out of scope |

So the filter is `type === 'ptt' || type === 'audio' || (type === 'document' && /^audio\//.test(mimetype))`,
**plus** `!m.isViewOnce`. Forwarded status is `m.isForwarded` (metadata only; irrelevant for whether we
transcribe).

### 4.7 View-once

WhatsApp supports view-once **voice messages** ("photos, voice messages, and videos that disappear
from a chat after the recipient has opened them once" — Help Center 578442220724722). Opening is
destructive and irreversible on every device, and the sender is told it was opened.

Rules for us, non-negotiable:

* Refuse when `m.isViewOnce` or `m.mediaData?.isViewOnce` is true; refuse before any download call.
* In the DOM fallback: never click a view-once bubble. Because a reliable view-once marker in the DOM
  is not documented anywhere we could verify, the fallback must only act on an explicit user click on
  *that* bubble — the human decides — and the button must say so in pt-BR.
* Never include view-once items in "dump all audios"; count them, skip them, and say why.

### 4.8 Account risk per mechanism

Context first: this is **not** a second linked device. Baileys/whatsapp-web.js create their own
session, speak the protocol, and send messages; that is what the ban reports are about (e.g.
`whatsapp-web.js` #3966: restriction after ~250 automated sends). We run inside the user's real Web
client, read what the page already has, and never send anything.

| Mechanism | Server-visible side effects | Ban exposure |
| --- | --- | --- |
| (c) DOM only | none | none beyond "is a browser extension" (undetectable in practice) |
| (b) blob hook + muted play | **played receipt** (voice notes), view-once consumed | low; scripted clicks are `isTrusted: false`, theoretically detectable |
| (d) IndexedDB read | none (local only) | none |
| (a) modules, read/download | ordinary media fetch, like pressing the download arrow | low–moderate; same surface as automation libraries, and WhatsApp has no obligation to tolerate it |
| automation (send/bulk) | messages, receipts | high; documented bans |

ToS wording: WhatsApp's Help Center on unofficial apps says using them "violates our Terms of Service";
the ToS forbids reverse engineering/modifying the service and unauthorised automated access. Our
product is a grey area that the ToS does not bless: disclose it in the README and the store listing,
do not automate sending, do not scrape across chats unattended, keep downloads sequential, and prefer
user-initiated work.

---

## 5. Primary approach, concretely

Two files in the page, one bridge:

```
content (isolated)                         page (MAIN, document_start)
  scan DOM, mount [T] + caption   ──msg──▶  resolve modules by name
  re-render safe, dedupe by id              enumerate audio msgs (store + msgFindMedia)
  base64 → background → engine              downloadMedia → blob → ArrayBuffer
                                  ◀──msg──  { id, buffer, mime, duration, isViewOnce }
```

### 5.1 Resolving modules (page side)

```js
const seen = new Map();
function req(name) {
  if (seen.has(name)) return seen.get(name);
  let mod = null;
  try { if (typeof window.importNamespace === 'function') mod = window.importNamespace(name); } catch {}
  if (!mod) { try { mod = typeof window.require === 'function' ? window.require(name) : null; } catch {} }
  if (mod) seen.set(name, mod);
  return mod;
}
async function waitFor(names, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const mods = Object.fromEntries(names.map((n) => [n, req(n)]));
    if (names.every((n) => mods[n])) return mods;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null; // → fall back to (b)/(c)
}
```

`importNamespace` is the Meta-loader path; `window.require(name)` still works on some builds (it is the
legacy path and, on Meta builds, usually throws for a string id — hence try/catch first). Both were
measured as present on the real client.

Always unwrap before reading fields, otherwise every lookup is `undefined`:

```js
const unwrap = (m) => {
  let v = m, hops = 0;
  while (v && typeof v === 'object' && hops < 2) {
    const inner = v.default;
    if (!inner || (typeof inner !== 'object' && typeof inner !== 'function')) break;
    if (Object.keys(v).length > 3) break; // envelope, not a module with a real `default` export
    v = inner; hops += 1;
  }
  return v;
};
const collections = unwrap(req('WAWebCollections'));   // → { ChatCollection, MsgCollection, … }
const Chat = collections.ChatCollection ?? collections.Chat;
const Msg  = collections.MsgCollection  ?? collections.Msg;
// fallback for builds where the collection lives in its own store module:
// unwrap(req('WAWebChatStore')).getActive?.()
```

Sanity check the resolved value (`typeof Chat.getActive === 'function'`,
`typeof Msg.getModelsArray === 'function'`) before using it; a module can resolve and still be the
wrong shape.

### 5.2 Enumerating audio messages

```js
function isAudio(m) {
  return m && !m.isViewOnce && !m.mediaData?.isViewOnce && (
    m.type === 'ptt' || m.type === 'audio' ||
    (m.type === 'document' && /^audio\//.test(m.mimetype || ''))
  );
}

async function audioOfChat(chat) {
  const { Msg } = req('WAWebCollections');
  const byKey = new Map();
  const take = (m) => { if (isAudio(m)) byKey.set(m.id.id, m); };
  for (const m of Msg.getModelsArray()) if (m.id.remote?.equals?.(chat.id)) take(m);

  const local = req('WAWebDBMessageFindLocal');
  if (local?.msgFindMedia) {
    const res = await local.msgFindMedia({
      chat: chat.id, count: Infinity, mediaType: 'allMedia', direction: 'before',
    });
    for (const m of Array.isArray(res) ? res : res?.messages ?? []) {
      // plain model properties, not live Msg instances: re-resolve before downloading
      take(Msg.get(m.id) || m);
    }
  }
  return [...byKey.values()].sort((a, b) => a.t - b.t);
}
```

Notes: `msgFindMedia` returns media of all kinds (`mediaType: 'allMedia'`), so filter by `type`; the
plain objects must be re-resolved through `Msg.get(...)` before `downloadMedia` exists on them. Cap
`count` and paginate with `anchor`/`direction` if the chat is huge — `Infinity` on a 10-year chat is a
long local scan.

### 5.3 Getting the bytes

```js
async function audioBlob(m) {
  if (m.isViewOnce || m.mediaData?.isViewOnce) throw new Error('view_once_refused');
  const cached = await m.mediaData?.mediaBlob?.forceToBlob?.();
  if (cached) return cached;
  await m.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true });
  const blob = await m.mediaData?.mediaBlob?.forceToBlob?.();
  if (!blob) throw new Error('media_not_found');
  return blob; // audio/ogg; codecs=opus for ptt
}
```

Sequential only, ~1 s apart, cancellable. On `media_not_found`, retry once after 500 ms; then report
"this one is no longer on the server" instead of retrying forever. A 40 MB cap is already the
project's contract.

### 5.4 Inline UI

Isolated world, `#main [role="row"]` elements that contain an audio bubble. Recognition needs two
independent signals (seek bar + play button, or voice icon + play/pause button), because WhatsApp
keeps dropping one of them. Mount `<div class="wts-box" data-wts-id="…">` as the row's last child,
`stopPropagation` on our events, cache transcripts by id, and re-scan on mutation + on `data-id`
changes. Voice-note duration from `[role="slider"]` `aria-valuetext` (`"0:03 / 0:34"`, localised
digits not expected but tolerate `,` decimal in some locales).

---

## 6. Fallback approach, concretely

For the day the module names move and we need a release that still works:

1. Isolated world finds a bubble (as above) and reads `data-id`.
2. Ask MAIN world for the blob: it keeps a `Map<blobUrl, Blob>` filled from the
   `URL.createObjectURL` wrapper, and — if the bubble has an `<audio>` with a `blob:` src —
   `fetch(src)` works too.
3. If there is no blob yet: arm the hook, then `playButton.click()`; the hook mutes the element,
   reads the blob, and pauses/seeks back to 0. One capture at a time, serialised queue.
4. Also wrap `AudioContext.prototype.decodeAudioData` (WhatsApp decodes the Opus buffer for the
   waveform, so the plaintext `ArrayBuffer` passes through there).

What it costs, and must be said in the UI: the note is marked **played** (blue microphone; play
receipts cannot be turned off — Help Center), it only covers rendered bubbles, and it is a real
playback. Never wire this to a view-once bubble. `local-voice-transcriber` is AGPL-3.0: its code is a
specification for us, not a source we can paste.

---

## 7. What we do **not** do

* No sending, forwarding, deleting, marking read, or `markPlayed` calls.
* No background crawling of chats the user has not opened (that is the pattern that looks like
  automation). One chat, user-initiated, cancellable.
* No view-once audio, at all.
* No reading of message text/IDs/names into logs; the probe only prints counts and booleans.
* No claiming "all history": the linked-device history is partial by design.

---

## 8. Failure modes to design for

| Symptom | Cause | Handling |
| --- | --- | --- |
| `importNamespace` returns null, `require` throws | loader not ready, or renamed | poll ≤20 s, then fall back to blob hook; log once |
| `WAWebCollections` resolves but `Msg` is `undefined` | resolved during cold load (the `wa-js` #3419/#3481 trap) | re-resolve on `loader ready`, retry with backoff |
| `msg.id._serialized === undefined` | `$1` minification since 2.3000.1042401057 | assemble the id ourselves |
| `data-id` is a bare hash | new DOM serialization | map through the store, cache per chat |
| `media_not_found` | expired media / never uploaded | one retry, then a clear pt-BR message |
| Our caption vanishes | virtualisation re-render / row reuse | idempotent re-scan, id-keyed cache |
| `msgFindMedia` missing | older build | `Msg.getModelsArray()` only, and say "recent messages only" |
| Duplicate transcription | same audio, two blob URLs / two mounts | dedupe on message id **and** on a hash of the first 64 KB |

---

## 9. Probe

`tools/wa-probe/probe.js` is a console snippet (pt-BR instructions in `tools/wa-probe/README.md`)
that reports, as booleans/counts only:

1. which loader exists (`__d`/`require`/`importNamespace`/webpack chunk);
2. which of the module names above resolve, plus the **export key names** of each one and, when the
   module is an envelope, the key names behind `default`;
3. `WAWebCollections` counts for the open chat: messages, audio (`ptt`/`audio`/document-audio),
   view-once audio, how many already have a cached blob;
4. whether `msgFindMedia` exists and how many audio messages it finds beyond the DOM window;
5. `indexedDB` database/store names and the `message` store record count, plus the **field names** of
   one record (never values);
6. DOM: rows, audio bubbles, `data-id` full vs bare, `data-pre-plain-text` presence, audio element
   with `blob:` src, play button found by label;
7. virtualisation: rendered audio rows vs the store's audio count for the same chat, and whether
   every DOM `data-id` (bare hash) is present in `msg.id.id` (`n/m casaram`);
8. presence of the "use your phone for older messages" limit notice;
9. opt-in only (`window.__waProbeOptions = { tryDownload: true }`): one download attempt on a
   non-view-once note, reporting `ok`, byte size and mime family. Nothing is printed as content,
   nothing is sent, nothing is stored, no button is clicked by default.

---

## 10. Measured on a real, logged-in account (2026-12-09)

`probe.js` v1.0.0 was run by the user in Chrome on a current build. Numbers below are measurements,
not inferences; everything else in this document remains source-derived and is flagged as such.

**Loader** — `__d` + `importNamespace`: yes. `require`: yes. `webpackChunkwhatsapp_web_client`: also
present. All five modules resolved and every function looked for was a function
(`msgFindMedia`, `loadEarlierMsgs`). Total probe time: **80 ms**.

**The bug v1 exposed** — `WAWebCollections` resolved with **1 export** and `collections.Chat` /
`collections.Msg` were `undefined`, so no chat was found and `msgFindMedia` never ran. Cause confirmed
in `wa-js/src/loader/index.ts:877`: `importNamespace` wraps a CommonJS module as `{ default: exports }`.
v1 read `mod.Chat`; the correct read is `unwrap(mod).ChatCollection` (or `.MsgCollection`).
Measured export counts: `WAWebCollections` 1, `WAWebDownloadManager` 4,
`WAWebMediaInMemoryBlobCache` 2, `WAWebDBMessageFindLocal` 16, `WAWebChatLoadMessages` 3.

**DOM of an open chat** — 60 `[role="row"]`, all 60 with `data-id`, and **every `data-id` was the bare
message hash** (`3EB0…`): no `true_/false_` prefix, no jid. The audio bubbles all had a seek bar and a
play button identifiable by the localized `aria-label`. **Zero `<audio>` elements** — there is no
`src`/`blob:` to read from the DOM, which is the empirical death of the "scrape `<audio>` src"
idea (§3.2 only works because the hook runs *before* playback). The text bubbles carried
`data-pre-plain-text`. No view-once icons in that chat.

**IndexedDB** — `model-storage` had 122 object stores; `message` existed and was **large**; the
first record had **71 fields**, including `id`, `type` and `t`, and **no `mediaData`**. Enumeration
and metadata: yes. Audio bytes: no — exactly as §3.4 predicted.

### What these measurements change in the plan

1. §5.1's module resolution must unwrap `default` (code added there). Anything else silently yields a
   bridge that "found the module" and still does nothing — the worst failure mode because it looks
   like a WhatsApp-side break.
2. §4.3 is settled for the current build: DOM `data-id` is the **bare** hash. So the row→message
   mapping is `Msg.getModelsArray().find(m => m.id.id === bare)` (or a `Map` built once per chat
   render), and the extension must key its own storage on the assembled serialized id.
3. §3.2 (blob hook) is confirmed as a *hook or nothing*: with zero `<audio>` elements there is no
   passive DOM byte source at all.
4. §3.3 alone cannot do "all audios": the visible window is 60 rows while the store held far more
   records than that.

### Still unmeasured (probe v2 targets)

* Does `msgFindMedia({ chat, count, mediaType: 'allMedia', direction: 'before' })` actually return
  messages on a real chat, in which shape (`Array` vs `{ messages, mediaCount, … }`), how many audio
  messages, and how many of their ids overlap the loaded window?
* Which of the two collection paths works on this build: `WAWebCollections.default.ChatCollection`
  or the store modules (`WAWebChatStore`/`WAWebMsgStore`, `default`).
* The real export key names of each module — the numbers above say "16 exports", the names say which
  ones, and that is what tells us whether the API shape in §5.2/§5.3 is still the current one.
* Whether `data-id` ⊆ `msg.id.id` holds for every rendered row (v2 prints `n/m casaram`).

v2.0.0 answers those and keeps the same privacy contract: names of modules/exports/fields, booleans and
counts; no text, names, numbers, jids, ids or media; nothing sent, nothing stored, nothing clicked.
