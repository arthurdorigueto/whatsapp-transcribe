#!/usr/bin/env bash
# Deterministic build of the Firefox extension from a clean checkout, for the
# reviewers of addons.mozilla.org (see BUILD.md). It:
#   1. checks the tool versions,
#   2. throws away every generated artifact (previous builds and the staged
#      WebAssembly engine), so nothing stale can end up in the result,
#   3. npm ci (exact versions from package-lock.json),
#   4. compiles the WebAssembly engine from source (pinned emsdk and
#      transcribe.cpp, see packages/engine/native/build.sh) and builds the
#      extension: apps/extension/.output/firefox-mv2.
# Then it prints the SHA-256 of every output file. Nothing is downloaded except
# npm packages, emsdk and the pinned transcribe.cpp commit. Nothing is signed or
# uploaded anywhere.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() { echo "build-for-amo: $*" >&2; exit 1; }

command -v node >/dev/null || fail "node not found (Node.js 22 or newer is required)"
major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$major" -ge 22 ] || fail "Node.js 22 or newer is required (found $(node -v))"
for tool in npm git cmake python3 curl; do
    command -v "$tool" >/dev/null || fail "$tool not found (see BUILD.md, Requirements)"
done
[ -f package-lock.json ] || fail "package-lock.json is missing: this is not a clean checkout"

echo "==> node $(node -v), npm $(npm -v), cmake $(cmake --version | head -1 | awk '{print $3}'), python $(python3 --version | awk '{print $2}')"

echo "==> removing generated artifacts"
rm -rf apps/extension/.output apps/extension/.wxt packages/engine/native/build
# The staged engine (generated, git-ignored); keep the tracked .gitignore.
find apps/extension/public/engine -mindepth 1 ! -name .gitignore -delete 2>/dev/null || true

echo "==> npm ci"
npm ci

echo "==> build:firefox (compiles the WebAssembly engine from source first)"
npm run build:firefox

OUT="apps/extension/.output/firefox-mv2"
[ -f "$OUT/manifest.json" ] || fail "expected $OUT/manifest.json was not produced"

echo "==> output: $ROOT/$OUT"
(
    cd "$OUT"
    find . -type f | LC_ALL=C sort | while IFS= read -r file; do
        if command -v sha256sum >/dev/null; then sha256sum "$file"; else shasum -a 256 "$file"; fi
    done
)
