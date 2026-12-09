# @whatsapp-transcribe/models

Local model catalog, download and storage for the WhatsApp transcription
extension. The catalog is the same one used by [Handy](https://github.com/cjpais/Handy):
`@handy-computer/models` (`schema: 2`), with weights hosted on Hugging Face.

No telemetry, no remote code and no mirror: model bytes come from
`huggingface.co` and its redirect target (`cdn-lfs.huggingface.co` /
`*.hf.co`). The legacy `blob.handy.computer` mirror is deliberately not used.

## What is implemented

- **Bundled snapshot** — `src/catalog/catalog.json` plus
  `src/catalog/catalog-source.json` (provenance). `loadBundledCatalog()`
  parses and validates it. Refresh with `npm run update-catalog`; that script
  fetches the newest npm release from jsDelivr, checks `schema === 2`, and
  writes both files atomically. `npm run update-catalog -- --check` exits
  non-zero when the snapshot is behind.
- **Runtime refresh** — `ModelStore.refreshCatalog()` fetches
  `https://cdn.jsdelivr.net/npm/@handy-computer/models@latest/catalog.json`
  with a 20 s timeout. On an unsupported schema, bad JSON, network error or
  timeout it keeps the current list. A valid refreshed catalog is persisted
  in OPFS (`catalog-cache.json`) and restored on the next start.
- **ASR only** — `listAvailable()` returns role `asr` and leaves out models
  whose `minEngine` is newer than the engine bundled by the app (`0.6.0`).
  `listCatalogEntries()` keeps those entries and flags them `unsupported_engine`
  so the settings UI can explain why; see “Contract gaps” below.
- **Streaming downloads** — `downloadVerified()` streams the response into a
  storage sink, never buffering the model in memory. SHA-256 is computed over
  the resumed prefix and then the incoming chunks, so verification is
  incremental. `sha256.ts` is a small, dependency-free implementation tested
  against `node:crypto`.
- **Resume and cancel** — the partial byte count is persisted before the
  download starts. A retry sends `Range: bytes=<n>-`; a `206` appends, a `200`
  restarts from zero. `AbortSignal` cancels between chunks and keeps the
  partial for a later retry. A cancelled or failed download is never reported
  as installed.
- **Quantisations** — every model exposes all `files` entries; the UI picks a
  quant. The choice is part of the installed metadata, so switching quant
  replaces the stored file atomically.
- **Quota errors** — writes are mapped to `storage_error`
  (`reason: 'quota_exceeded'`) and the partial/installed entries are cleaned
  up. A preflight compares `navigator.storage.estimate()` with the remaining
  bytes when available.
- **Portuguese recommendations** — `PORTUGUESE_MODEL_RANKING` and
  `recommendedModels(catalog, 'pt')` live in `src/recommended.ts`; edit that
  one file to change the order. The ranking currently favours
  `whisper-large-v3-turbo` Q5_K_M for quality and `whisper-small` / `base` for
  speed. All five ranked models declare `pt`; `tiny` is kept as the smallest
  fallback.

## Public API

```ts
import { createModelStore, loadBundledCatalog } from '@whatsapp-transcribe/models';

const store = createModelStore(); // OPFS + fetch + bundled catalog
await store.refreshCatalog();
const models = await store.listAvailable();
await store.download('whisper-small', {
  quant: 'Q5_K_M',
  signal: controller.signal,
  onProgress: ({ receivedBytes, totalBytes }) => render(receivedBytes / totalBytes),
});
const file = await store.open('whisper-small');
```

Useful exports beyond the `ModelStore` contract:

| Export | Purpose |
| --- | --- |
| `parseCatalog`, `loadBundledCatalog` | Validate an untrusted catalog / load the snapshot. |
| `resolveDownloadUrl`, `downloadUrls`, `requireFile` | HF URL for a pinned revision; quant lookup. |
| `toModelDescriptor`, `catalogEntries`, `asrModels`, `findModel` | UI-facing catalog entries. |
| `getModelAvailability`, `compareVersions`, `BUNDLED_ENGINE_VERSION` | `minEngine` check. |
| `recommendedModels`, `PORTUGUESE_MODEL_RANKING` | Language-aware ordering. |
| `downloadVerified`, `DownloadTarget` | Reusable resumable/verified download. |
| `createOpfsFileSystem`, `ModelFileSystem` | OPFS adapter (tests use an in-memory fake). |
| `Sha256`, `sha256Hex` | Incremental checksum. |
| `HandyModelStore`, `ModelStoreFactoryOptions` | Explicit construction (catalog, fs, fetch, clock). |

## Storage layout

```
data                                     # per model id
  <model-id>/
    data                                 # weights
    download.json                        # partial provenance: quant, bytes, sha, filename
    installed.json                       # installed provenance + descriptor
catalog-cache.json                       # last valid refreshed catalog
```

`installed.json` is written only after the bytes are closed and verified. On
startup `listInstalled()` checks the recorded size, skips corrupt entries and
never calls the network. Everything is scoped to the extension origin's OPFS;
`unlimitedStorage` is declared in the extension manifest. The Cache API is not
used for weights.

## Verification

```bash
npm run typecheck -w @whatsapp-transcribe/models
npx vitest run packages/models
```

The unit suite uses fake HTTP responses and an in-memory filesystem: no real
model is downloaded. To prove the real Hugging Face path (redirects, a `Range`
resume and the SHA-256), run the gated test once:

```bash
MODELS_REAL_DOWNLOAD=1 npx vitest run packages/models/src/real-download.test.ts
```

It downloads the whisper-tiny Q8_0 file (~46 MB), aborts at ~1 MB, resumes and
compares the final checksum. It is skipped by default so CI stays offline.

## Contract gaps (need `packages/core`)

These are the only places where this package had to work around the current
contract. They need a `refactor(core):` change in `packages/core`:

1. **Availability is not expressible.** `ModelDescriptor` has no
   `available`/`minEngine` field. `listAvailable()` therefore omits models the
   bundled engine cannot run, while `catalogEntries()` /
   `store.listCatalogEntries()` return `{ model, descriptor, quants,
   availability }` so the settings UI can still show them as unavailable.
   Suggested core change: optional
   `available?: boolean; minEngine?: string | null` on `ModelDescriptor`, or a
   `ModelAvailability` result on the store.
2. **The download-origin allowlist still names the mirror.**
   `docs/ARCHITECTURE.md` §8 and `MODEL_DOWNLOAD_ORIGINS` include
   `https://blob.handy.computer`; this package no longer constructs that URL.
   The origin can stay allowlisted, but the docs should say it is unused.
3. **`storage: 'cache'` is not implemented.** OPFS is the only backend, as
   agreed; the factory rejects `'cache'` with `not_implemented` rather than
   silently using a different store.

All 84 bundled models currently declare `minEngine <= 0.6.0`, so the
availability flag is `true` for every model today (78 are ASR, 28 of them
declare Portuguese). It exists for future catalog refreshes.
