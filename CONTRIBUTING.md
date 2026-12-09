# Contributing

Thanks for your interest! Bug reports and small, focused pull requests are
welcome.

## Setup

Node.js 22+ and npm.

```bash
npm ci
npm run typecheck
npm test
npm run build:chrome     # first run compiles the wasm engine, see the README
```

Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) before changing code: it
describes the packages, the message flow and the contracts in
`packages/core`. When in doubt, `packages/core` wins.

## Ground rules

- **Privacy first.** Audio and transcripts stay local. No telemetry, analytics
  or remote code, and no network calls outside the origins listed in
  `docs/ARCHITECTURE.md` and `PRIVACY.md`.
- **No real data in tests.** Use synthetic fixtures (sine waves, tiny ogg
  files, invented names). Never commit chats, contacts or recordings.
- **Dependencies.** Prefer the platform. The `core`, `models`, `engine` and
  `whatsapp` packages depend only on `@whatsapp-transcribe/core`. Open an issue
  before adding a dependency.
- **Strict TypeScript**, no `any`, no non-null `!` in new code unless unavoidable.
- **Languages.** UI strings in Brazilian Portuguese; code, comments,
  identifiers, tests and commit messages in English.
- **Tests.** New behaviour comes with tests (pure logic) or a short manual
  check (browser APIs, DOM).
- **Commits.** Small and focused, conventional style (`feat(engine): ...`,
  `fix(whatsapp): ...`, `docs: ...`).

Before opening a pull request: `npm run typecheck && npm test`, plus
`npm run build:chrome` when you touched the extension.

## Releasing

The version in `apps/extension/package.json` (the one WXT copies into the
manifest) is the source of truth, and the root `package.json` must match it.
The release workflow does not rewrite it: it fails if the tag differs.

1. Bump the version in `package.json` and `apps/extension/package.json`
   (and the two matching entries at the top of `package-lock.json`), for
   example `0.2.0`. A pre-release suffix works: `1.0.0-rc.1` gives manifest
   `version` `1.0.0` and `version_name` `1.0.0-rc.1`, and the release is
   marked as a pre-release.
2. Add the release to `CHANGELOG.md` (user-visible changes only), commit it
   together with the version (`chore: release 0.2.0`) and let CI go green.
3. Tag that commit `v0.2.0` (the tag is the version with a `v`).
4. Push the tag: `git push origin v0.2.0`. The workflow builds the zip and
   creates the GitHub Release. Only a tag with a `-` suffix is a pre-release.

The product name and description live in `apps/extension/lib/product.ts`.

## WhatsApp Web changes

The extension relies on WhatsApp Web internals that are unofficial and change
without notice. If something stops working, an issue with the browser version
and what you saw (no message content, please) is the most useful report.
