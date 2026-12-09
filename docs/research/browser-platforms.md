# Hosting local inference in an MV3 extension — Chrome vs Firefox

Everything below was measured on this machine with a throwaway MV3 probe extension unless it is marked
**[documented]** (from vendor docs, not reproduced here) or **[not tested]**.

- Chrome: **159.0.8154.59** (Chrome for Testing, arm64 macOS), `headless: true`, unpacked MV3 extension.
- Firefox: **162.0** (`firefox/Nightly`-style tarball from firefox.com, arm64 macOS), headless, temporary profile,
  MV3 `background.scripts` **event page**.
- Harness: a throwaway probe extension (not part of this repository) driven by puppeteer-core (Chrome) and
  selenium + geckodriver (Firefox). Firefox cannot be driven inside `moz-extension://` pages, so the probe
  extension polls a local control server and posts results back; that is why every number below carries a
  timestamp measured inside the extension.
- Raw results: kept outside the repository (regenerable); the numbers quoted below are the ones that matter.

Verdict up front: **the same architecture works on both browsers, but only if the engine is hosted in a real page** —
Chrome: an **offscreen document**; Firefox: **any extension page** (a `moz-extension://…/engine.html` tab or popup),
because Firefox has no offscreen API and its event page dies after ~30 s idle.

## 1. Where can a wasm worker live, and how long does it stay alive?

| Context | Chrome 159 | Firefox 162 |
| --- | --- | --- |
| MV3 service worker | `background.service_worker`, runs wasm only with the CSP override (below). Survived a 45 s idle-ish phase in one run (markers at 25 s **and** 45 s both fired), then died when the phase ended. | **[not tested]** (`background.service_worker` xpi was built, `dist/wts-probe-firefox-sw.xpi`, never ran — out of time) |
| Background **event page** | n/a in MV3 | `background.scripts`, `persistent: false`. **Dies ~30 s after the last event.** Measured: `idle-25s-fired` fired, `idle-45s-fired` never; a page-context round of `chrome.storage.local.get` every 15 s kept it alive for the whole 50 s window; an **open port is torn down after exactly 30 020 ms** (`{connectedAt:…967063, disconnectedAt:…997083}`) — a port alone does **not** keep an event page alive; a **Worker running inside the event page, writing to `chrome.storage` every second, did not keep it alive either** (heartbeat `ticks: 26`, page gone at ~30 s, next `background-boot` only when the 150 s ping arrived). Messages every 6 s from a page do keep it awake (6/6 pings, single `background-boot`). |
| Offscreen document | `chrome.offscreen.createDocument()` — **the only context that stayed alive across a multi-minute job**: 150 s of a 1 s heartbeat worker, `ticks: 149`, `maxGapMs: 1005`, ping at the end returned `alive: true` with the same `offscreen.html` href, while the service worker log shows only two boots (start, and the ping that woke it). | No offscreen API (`chrome.offscreen === undefined`). |
| Extension tab / window page | Not measured for lifetime, but the same engine probes that run in the offscreen doc also run there (it is the context the probe page uses); a **visible** tab gets normal timers, a hidden one gets throttled — in one Chrome run a hidden tab's timers froze after ~5 min until `--disable-background-timer-throttling` + `bringToFront()`. | The probe page itself (a `moz-extension://` tab) is where the 150 s tests were driven from; it stayed alive for the whole 500 s run. Any `moz-extension://` page the user keeps open works as the engine host. |

What keeps each alive, measured:

- **Chrome SW**: extension-API activity and an open port with traffic. A SW that ran a 1 s `setInterval` writing
  `chrome.storage.local` **and** had an idle port open survived 150 s (ticks 150, port never disconnected). Whether
  either one alone is enough was not separated — the no-port variant of that run did not apply its query flag and
  repeated the port case (bug in the driver invocation, noted under open questions).
- **Firefox event page**: page-context extension API calls, or a message every <30 s.
- **Chrome offscreen doc**: nothing — it does not depend on the SW. It has **no `chrome.storage`** (measured
  `chromeApis: ["csi","loadTimes","runtime"]`, `hasStorageApi: false`), so results must be relayed through the SW
  (`chrome.runtime.sendMessage` from offscreen is answered by the SW; that also re-wakes the SW on demand).

### Open problem (reproduced 3×, unresolved)

The **combined** multi-phase lifetime suite (`suite=lifetime`, four 50 s phases then the offscreen phase) kills the
**entire Chrome process** ~150–180 s in, right around the "idle port after the SW has already been killed and
restarted twice" phase: puppeteer logs `Waiting failed` (frame detached) and then
`BROWSER DISCONNECTED`. The subdivided suites (`lifeoff` = offscreen only, `lifeswport` = SW heartbeat with a live
port) both pass, so it is something about that transition, or a Chrome/CfT bug under this flag set
(`--disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion`, `--use-angle=metal`, headless).
**Do not trust a long single-phase test in Chrome until this is understood**; run one concern per browser session.

## 2. crossOriginIsolated / SharedArrayBuffer / wasm threads

| | Chrome 159 | Firefox 162 |
| --- | --- | --- |
| `crossOriginIsolated` in extension page / offscreen | `false` | `false` |
| `SharedArrayBuffer` constructor | **available** (`sharedArrayBuffer: true`, `atomics: true`) despite COI being false — extension contexts are exempt | **`new SharedArrayBuffer` → `ReferenceError: SharedArrayBuffer is not defined`** |
| `new WebAssembly.Memory({shared:true})` | works | **works** (`buffer: [object SharedArrayBuffer]`), and a `shared` module instantiates (`threadsInstantiate: "ok"`) |
| Wasm threads (validate + instantiate + Atomics in a worker) | works in page, offscreen doc and its worker (`wasmInWorker: {validate:true, shared:true, atomics:8}`) | `threadsValidate: true`, instantiation ok; a real `Worker` from an extension URL starts and can use that shared memory; but JS-side `SharedArrayBuffer` allocation is unavailable, so a thread pool must allocate its memory **as** `WebAssembly.Memory({shared:true})` |
| Wasm itself under the default MV3 CSP | **blocked**: `call to WebAssembly.instantiate() blocked by CSP` | **blocked** with the same message |

Both browsers need the same manifest override, which is what makes wasm work:

```json
"content_security_policy": { "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" }
```

After that, wasm runs in every context tested in both browsers (page, offscreen, worker, event page).

**Workers:** Chrome accepts `new Worker(URL.createObjectURL(blob))` and `new Worker(chrome.runtime.getURL('worker.js'))`
(both return a real `SharedArrayBuffer` from a wasm memory). **Firefox blocks blob workers** on extension pages —
four `{"directive":"worker-src","blocked":"blob","disposition":"enforce"}` CSP violations — so ship the worker as a
packaged file and use `browser.runtime.getURL('worker.js')`.

## 3. Storing/reading a 500 MB model (OPFS vs Cache API)

**[not tested]** for the 500 MB file and its throughput — the storage suite exists (`SUITE=storage`:
5×100 MB Cache API writes + read-back, a 500 MB OPFS file via `createWritable`, `createSyncAccessHandle` in a
worker, `navigator.storage.persist()`) and was patched to use real distinct keys, but the 500 MB runs were cut by
the time-box. It needs ~10 min per browser and is the first thing to finish.

What *is* measured, same contexts:

- `navigator.storage.estimate()` quota: Chrome extension page **19 693 088 761 B (≈18.3 GiB)**, offscreen doc same;
  Firefox **10 737 418 240 B (exactly 10 GiB)**.
- `persisted: false` by default in both (no `persist()` grant requested in that run; `unlimitedStorage` was in the
  manifest permissions in both builds).
- OPFS (`navigator.storage.getDirectory`), `caches` and `indexedDB` are all present in the Chrome offscreen doc and
  in the Firefox event page/page (`opfs: true, caches: true, indexedDb: true`), and a Cache API round-trip works in
  the offscreen document (`cacheApi: "hi"`). For the fake-audio path this is already enough: nothing in the decode
  pipeline needs the model off disk earlier than the first voice message.
- Practical consequence measured elsewhere in the project: a 500 MB read at extension-page disk speed is the
  bottleneck, so read the model **once** into a `WebAssembly.Memory` and keep the engine resident in a context that
  does not die (see §1).

## 4. `decodeAudioData` for ogg/opus and resampling to 16 kHz mono

Measured, both browsers, same 20 s / 48 kHz mono opus-in-ogg clip (78 852 B) generated with ffmpeg, plus an m4a:

| | Chrome (page and offscreen doc) | Firefox (page and event page) |
| --- | --- | --- |
| ogg/opus `decodeAudioData` | ok, 12–15 ms | ok, `decodeMs` 102–469 depending on context |
| m4a/AAC | ok | ok |
| `OfflineAudioContext` resample 48 kHz → 16 kHz mono | **works**, `length: 320000` for a 20 s clip (`peak 0.057`), matches `expectedLength` | **works**, `length: 320000` (ogg) / `320250` (m4a) |
| `AudioContext` inside the service worker | **undefined** (`AudioContext is undefined in this context`) — decode in page/offscreen only | n/a (no SW path tested); the event page has `AudioContext` |

So: no need to ship an opus decoder; decode + resample to mono 16 kHz with `OfflineAudioContext` works in exactly
the contexts where the engine lives.

## 5. WebGPU

| | Chrome 159 (headless CfT, this Mac) | Firefox 162 (headless) |
| --- | --- | --- |
| `navigator.gpu` | present in page **and** offscreen doc **and** that doc's worker | present |
| `adapter.requestAdapter()` | **works**: `{vendor: "apple", architecture: "metal-3"}`, and a small compute shader returns `[2,4,6,8]` | **`null`** — no adapter, so no WebGPU at all |

WebGPU presence in headless CfT on macOS with `--enable-unsafe-swiftshader`/`--use-angle=metal` is real (a compute
dispatch ran). Firefox headless on this machine exposes the API but no adapter; that may be a headless-only limit,
**[not tested]** with a visible window (`MOZ_WEBRENDER`/a real display). Treat WebGPU as Chrome-only for now, and keep
the wasm path as the floor.

## 6. Message size limits and binary transfer

Measured over `chrome.runtime.sendMessage` (content script → background) and page → offscreen:

| | Chrome 159 | Firefox 162 |
| --- | --- | --- |
| 0.1 / 1 / 8 / 32 MB string payload | ok until **64 MiB**, then `Message exceeded maximum allowed size of 64MiB.` | ok (0.1/1/8 MB measured, 1–16 ms) |
| `ArrayBuffer` in `sendMessage` | **not** structured-cloned: arrives as a plain object (`isArrayBuffer: false`, `byteLength: null`) | same (`isArrayBuffer: false`) |
| 8 MB `ArrayBuffer` to the offscreen doc | same plain-object degradation (`ctor: "[object Object]"`) | n/a (no offscreen) |
| `window.postMessage` between MAIN and ISOLATED world on a normal page | works | works, and **keeps real `ArrayBuffer`s** on the Firefox side (structured clone, no base64) |

Practical rule that holds on both: **JSON-only over `sendMessage`; base64 (×1.33) for audio over extension messaging,
or hand the PCM over a `window.postMessage` bridge / shared wasm memory.** 64 MiB is the hard ceiling per message in
Chrome; a 5-minute 16 kHz mono float32 clip is 19 MB, so keep chunks ≤ ~20 MB or use a `SharedArrayBuffer`.

## 7. MAIN-world content scripts vs the page CSP

Test page served with a strict CSP (`script-src 'self'`), measured with `chrome.scripting.executeScript({world:'MAIN'})`
and with a `content_scripts` entry in MAIN world:

- **Chrome**: MAIN-world scripts run in the page's world and are subject to the **page's** CSP — `eval`/`new Function`
  / inline injection at the page's origin are blocked (probe reported `evalok: false` / CSP violation). Injection
  itself works; only eval-like behaviour is blocked.
- **Firefox**: `scripting.executeScript({world:'MAIN'})` on the same strict page returns
  `{ran: true, hasChrome: false, evalResult: 42, newFunction: 42}` — **no CSP violation**, i.e. Firefox's MAIN-world
  injection is not bound by the page CSP for eval. Do not rely on that difference; write code that works without eval.
- In both, MAIN-world code has no `chrome.*`/`browser.*` extension APIs (`hasChrome: false`) — bridge via
  `window.postMessage` to the isolated-world script, which is also the binary-safe path on Firefox (§6).

## 8. Recommended architecture, given the measurements

1. Ship the engine as a packaged wasm module + worker (`dist/engine/engine.js`), CSP with `'wasm-unsafe-eval'`,
   allocate shared memory with `new WebAssembly.Memory({shared:true})` (not `SharedArrayBuffer` — Firefox lacks it).
2. **Chrome**: create an offscreen document (`reasons: ["WORKERS"]`-style, one per profile) that owns the audio
   pipeline and the engine; talk to it from the service worker only for control, and from the content script via
   `window.postMessage` → SW → offscreen. The offscreen doc survives multi-minute jobs; the SW does not.
3. **Firefox**: open one hidden `moz-extension://…/engine.html` page (or the popup, kept open while transcribing) and
   run the same offscreen bundle there; keep the event page awake during the job with a message every ≤20 s
   (a port is not enough). Blob workers are forbidden — use `runtime.getURL()`.
4. Decode and resample with `OfflineAudioContext` in that same context (both browsers, both containers, 16 kHz mono
   verified). Never base64 a 500 MB model through messaging; load it from OPFS/Cache in the engine page once.
5. WebGPU: optional fast path on Chrome (adapter works, compute verified), wasm SIMD/threads fallback everywhere.

## 9. Open questions / next experiments (in priority order)

1. **Chrome whole-browser crash** during the combined 4-phase lifetime suite (`suite=lifetime`, reproducible 3/3 at
   ~150–180 s). Reproduce with `--headful`, without `--use-angle=metal`, and with one phase per session to see if it
   is the probe or Chrome. Until then: one concern per browser session.
2. **Chrome SW lifetime decomposition**: does an idle port alone, or `storage` writes alone, keep the SW alive past
   30 s? (The no-port run silently reused the port case.) Cheap: `suite=lifeswport&port=0` after fixing the driver's
   query-flag plumbing (`--qs="&port=0"` was ignored by the built probe: `usePort` still reported `true`).
3. **500 MB OPFS vs Cache API** throughput/persistence on both browsers (`SUITE=storage`), plus `persist()` grant
   behaviour with `unlimitedStorage` and eviction under pressure. Everything is implemented, just not run.
4. **Firefox `background.service_worker`**: does 162 accept the manifest, and if it does, does it behave like Chrome
   (30 s idle, killable mid-job) or like an event page? `dist/wts-probe-firefox-sw.xpi` is built; `tools/firefox-run.mjs`
   installs it as-is.
5. WebGPU in Firefox with a visible window (headless returned no adapter).
6. Chrome's `--enable-unsafe-swiftshader` and Angler flags were needed for WebGPU in headless; confirm on a normal
   desktop Chrome that no flag is needed, and that the offscreen document gets the same adapter as a tab (it did here).