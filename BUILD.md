# Building the Firefox extension from source (for AMO reviewers)

This file describes how to rebuild, from the source archive, the exact
Firefox extension that is submitted to addons.mozilla.org. The source archive
is `whatsapp-transcribe-source-vX.Y.Z.zip` (a `git archive` of the release tag:
no `.git`, no `node_modules`), attached to each GitHub Release next to the
Firefox zip `whatsapp-transcribe-firefox-vX.Y.Z.zip`.

## One command

```bash
unzip whatsapp-transcribe-source-vX.Y.Z.zip
cd whatsapp-transcribe-source-vX.Y.Z
npm run build-for-amo
```

`npm run build-for-amo` runs `scripts/build-for-amo.sh`, which checks the tool
versions, deletes every generated artifact, runs `npm ci`, compiles the
WebAssembly engine from source and builds the extension. At the end it prints
the SHA-256 of every output file.

**Output:** `apps/extension/.output/firefox-mv2/`. Its contents are what is
zipped (with `manifest.json` at the zip root) into
`whatsapp-transcribe-firefox-vX.Y.Z.zip`.

## Requirements

| Tool | Version |
| --- | --- |
| Node.js | **22** (CI builds releases with the latest 22.x that `actions/setup-node` provides; 22 or newer is required; also built successfully with Node 26.13.1) |
| npm | the one shipped with Node (npm 11.20.0 was used for the check above); dependencies come from `package-lock.json` through `npm ci` |
| git, curl, python3 | any recent version (the engine build clones two pinned repositories) |
| cmake | 3.20 or newer (3.31 and 4.x were used) |
| A C++ toolchain for the host | needed by cmake only to configure; the WebAssembly code is compiled by Emscripten's own clang |
| Disk and time | about 2.2 GB of tools in `.cache/engine-wasm/` (emsdk, sources), and a clean first build takes tens of minutes |

Network access is needed for npm packages, `git clone` of emsdk and of
transcribe.cpp. Nothing else is downloaded during the build, and nothing is
uploaded or signed by it.

## How the WebAssembly engine is compiled from source

The speech engine is [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)
(MIT) compiled to WebAssembly. There is no prebuilt binary in the repository:
`packages/engine/native/build.sh` builds it, and `npm run build:firefox` calls it
through `packages/engine/scripts/stage-wasm.mjs --ensure` whenever the artifacts
are missing. The pins:

- **Emscripten (emsdk) `7.0.4`**, installed with
  `emsdk install 7.0.4 && emsdk activate 7.0.4` (the emsdk repository itself is
  cloned at its default branch; only the Emscripten version is pinned).
- **transcribe.cpp commit `fcdf11ce393741db1bf7a84c9d3b6d74c6684866`** (release
  v0.6.0). The script checks out that exact commit, hard-resets to it and aborts
  if `git rev-parse HEAD` differs.
- **One patch** (`packages/engine/native/patches/transcribe-0.6.0-wasm.patch`) and
  two wrapper files (`packages/engine/native/wrapper/transcribe-wasm-api.cpp`,
  `transcribe-memory-source.h`) are applied on top. The wrapper is the C API the
  JavaScript side calls; `wrapper/bindings.mjs` is the JavaScript binding that is
  copied next to the wasm.
- Two variants are linked with `-O3 -msimd128`: `transcribe.wasm` (single
  thread, used by Firefox) and `transcribe-threads.wasm` (pthreads, used by
  Chrome). Third-party licenses are in `packages/engine/native/licenses/`.
- Rebuilding from the same pins gives bit-identical `.wasm` files (checked by
  comparing SHA-256 of two independent builds). `apps/extension/public/engine/artifacts.json`
  records the pins and the hashes of what was staged.

If you already have a compiled engine cache, `TRANSCRIBE_WASM_CACHE=/path` makes
the build reuse the emsdk and source checkout in that directory; the compilation
itself still runs.

## What the extension loads and sends

- **No remote code.** Every script, including the WebAssembly module, is
  bundled in the package. The source has no `eval`, no `new Function`, no
  `importScripts`, and does not inject remote scripts. The page-side bridge is a
  packaged content script with `"world": "MAIN"` (Firefox 128+), not an injected
  string.
- **Content Security Policy** (in the Firefox manifest as built):
  `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`. `'wasm-unsafe-eval'`
  is what allows the bundled WebAssembly engine to run; it does not allow eval of
  strings.
- **Permissions:** `storage`, `unlimitedStorage` (the model is stored in the
  origin-private file system), and host permissions for
  `https://web.whatsapp.com/*`, `https://huggingface.co/*`, `https://*.hf.co/*`
  and `https://cdn.jsdelivr.net/*`.
  `browser_specific_settings.gecko.data_collection_permissions.required` is
  `["none"]`.
- **The model download.** The first time, the user chooses a speech model (about
  500 MB for the recommended one). It is downloaded from Hugging Face
  (`huggingface.co`, `*.hf.co`; files published by the `handy-computer`
  organisation), checked against the size and SHA-256 listed in the catalog while
  streaming, and stored locally. It is model weights (data), never code. The
  catalog is a JSON file fetched from `cdn.jsdelivr.net` (an optional refresh; a
  copy ships inside the extension). No other network request is made, and audio
  and transcripts never leave the browser.
- **Build tooling.** The extension is bundled with WXT 0.21 (Vite); the output is
  minified by Vite's defaults and not obfuscated. Source maps are not shipped.

## Layout

```
packages/core        shared contracts and types
packages/models      model catalog, download, SHA-256 verification, storage
packages/engine      speech engine worker and the wasm build (native/)
packages/whatsapp    WhatsApp Web integration (content script and page bridge)
apps/extension       the extension (WXT): manifests, background, popup
scripts/build-for-amo.sh   the reviewer build described above
```

`docs/ARCHITECTURE.md` describes the flow and the privacy invariants.
