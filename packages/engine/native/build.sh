#!/usr/bin/env bash
# Reproducible WebAssembly build of transcribe.cpp for the WhatsApp transcriber.
#
# Fetches:
#   - emsdk (pinned emscripten version) into <cache>/emsdk
#   - handy-computer/transcribe.cpp at the v0.6.0 commit into <cache>/src
# Then applies native/patches/*, builds ggml + transcribe with SIMD, and links
# two ES modules:
#   transcribe.mjs + transcribe.wasm          single-threaded (Firefox-safe)
#   transcribe-threads.mjs + transcribe-threads.wasm   pthreads (needs COOP/COEP)
#
# Build output is not committed. Defaults to <native>/build/out; override with
# --out. Everything downloaded stays under --cache (default <repo>/.cache/engine-wasm).
#
# Usage:
#   packages/engine/native/build.sh [--cache DIR] [--out DIR] [--jobs N]
#                                   [--single-only | --threads-only]
#
# Requirements: git, cmake >= 3.20, python3, a C++ toolchain for the host
# (emsdk brings its own clang for wasm), curl.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../../.." && pwd)"

CACHE="${TRANSCRIBE_WASM_CACHE:-$REPO_ROOT/.cache/engine-wasm}"
OUT="${TRANSCRIBE_WASM_OUT:-$HERE/build/out}"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
BUILD_SINGLE=1
BUILD_THREADS=1

EMSDK_VERSION="7.0.4"
TRANSCRIBE_REPO="${TRANSCRIBE_REPO:-https://github.com/handy-computer/transcribe.cpp.git}"
# v0.6.0 = the release whose GGUF catalog the extension targets.
TRANSCRIBE_COMMIT="fcdf11ce393741db1bf7a84c9d3b6d74c6684866"

while [ $# -gt 0 ]; do
    case "$1" in
        --cache) CACHE="$2"; shift 2 ;;
        --out) OUT="$2"; shift 2 ;;
        --jobs) JOBS="$2"; shift 2 ;;
        --single-only) BUILD_THREADS=0; shift ;;
        --threads-only) BUILD_SINGLE=0; shift ;;
        -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

SRC="$CACHE/src"
EMSDK="$CACHE/emsdk"
PATCH="$HERE/patches/transcribe-0.6.0-wasm.patch"
mkdir -p "$CACHE" "$OUT"

log() { printf '\n==> %s\n' "$*"; }

log "emsdk $EMSDK_VERSION"
if [ ! -d "$EMSDK/.git" ]; then
    git clone --depth 1 https://github.com/emscripten-core/emsdk.git "$EMSDK"
else
    git -C "$EMSDK" fetch --depth 1 origin
fi
"$EMSDK/emsdk" install "$EMSDK_VERSION"
"$EMSDK/emsdk" activate "$EMSDK_VERSION"
# shellcheck disable=SC1091
source "$EMSDK/emsdk_env.sh" >/dev/null

log "transcribe.cpp @ $TRANSCRIBE_COMMIT"
if [ ! -d "$SRC/.git" ]; then
    git clone "$TRANSCRIBE_REPO" "$SRC"
fi
git -C "$SRC" fetch --tags --force origin
git -C "$SRC" checkout --detach "$TRANSCRIBE_COMMIT"
git -C "$SRC" reset --hard "$TRANSCRIBE_COMMIT"
git -C "$SRC" clean -fdxq
actual="$(git -C "$SRC" rev-parse HEAD)"
[ "$actual" = "$TRANSCRIBE_COMMIT" ] || { echo "wrong transcribe.cpp commit: $actual" >&2; exit 1; }

cp "$HERE/wrapper/transcribe-wasm-api.cpp" "$SRC/src/"
cp "$HERE/wrapper/transcribe-memory-source.h" "$SRC/src/"
git -C "$SRC" apply --check "$PATCH"
git -C "$SRC" apply "$PATCH"
log "patches applied ($(basename "$PATCH"))"

# -DEMSCRIPTEN_SYSTEM_PROCESSOR=wasm is what makes ggml pick its wasm SIMD
# quantisation kernels (ggml/src/ggml-cpu/CMakeLists.txt). The Emscripten
# toolchain otherwise advertises x86 and ggml falls back to -DGGML_CPU_GENERIC.
COMMON_CMAKE=(
    -G "Unix Makefiles"
    -DCMAKE_BUILD_TYPE=Release
    -DEMSCRIPTEN_SYSTEM_PROCESSOR=wasm
    -DTRANSCRIBE_BUILD_TESTS=OFF
    -DTRANSCRIBE_BUILD_EXAMPLES=OFF
    -DTRANSCRIBE_BUILD_TOOLS=OFF
    -DTRANSCRIBE_METAL=OFF
    -DTRANSCRIBE_VULKAN=OFF
    -DTRANSCRIBE_CUDA=OFF
    -DTRANSCRIBE_HIP=OFF
    -DGGML_OPENMP=OFF
    -DGGML_NATIVE=OFF
    -DGGML_LLAMAFILE=OFF
    -DBUILD_SHARED_LIBS=OFF
)

EXPORTS='_tw_version,_tw_status_string,_tw_log_to_stderr,_tw_model_buffer_alloc,_tw_model_buffer_free,_tw_model_load_buffer,_tw_model_load_file,_tw_model_free,_tw_model_arch,_tw_model_variant,_tw_model_n_languages,_tw_model_language,_tw_model_native_sample_rate,_tw_model_max_audio_ms,_tw_max_threads,_tw_session_create,_tw_session_free,_tw_transcribe,_tw_text,_tw_raw_text,_tw_detected_language,_tw_returned_timestamps,_tw_n_segments,_tw_get_segment,_tw_get_timings,_malloc,_free'
LINK_COMMON=(
    -O3 -msimd128 -fexceptions
    -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sINITIAL_MEMORY=64MB -sSTACK_SIZE=8MB
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createTranscribeModule
    -sENVIRONMENT=web,worker,node
    -sEXPORTED_FUNCTIONS="$EXPORTS"
    -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF32,UTF8ToString,getValue,setValue
)

build_variant() {
    local name="$1" extra="$2" outfile="$3"
    # Keep build trees next to the artifacts, not in the shared source cache:
    # a stale tree can otherwise keep flags or objects from an older wrapper.
    local build="$OUT/build/$name"
    log "configure $name"
    # shellcheck disable=SC2086
    emcmake cmake -S "$SRC" -B "$build" "${COMMON_CMAKE[@]}" \
        -DCMAKE_C_FLAGS="-msimd128 -O3 $extra" \
        -DCMAKE_CXX_FLAGS="-msimd128 -O3 -fexceptions $extra"
    log "build $name"
    cmake --build "$build" -j "$JOBS"

    log "link $outfile"
    # shellcheck disable=SC2086
    em++ "$SRC/src/transcribe-wasm-api.cpp" \
        -I"$SRC/include" -I"$SRC/src" -I"$SRC/ggml/include" \
        -Wl,--start-group \
        "$build/src/libtranscribe.a" \
        "$build/ggml/src/libggml.a" \
        "$build/ggml/src/libggml-cpu.a" \
        "$build/ggml/src/libggml-base.a" \
        -Wl,--end-group \
        "${LINK_COMMON[@]}" $extra \
        -o "$OUT/$outfile"
}

if [ "$BUILD_SINGLE" = 1 ]; then
    build_variant wasm-single "" "transcribe.mjs"
fi
if [ "$BUILD_THREADS" = 1 ]; then
    build_variant wasm-threads "-pthread" "transcribe-threads.mjs"
fi

log "artifacts in $OUT"
ls -lh "$OUT"/transcribe*.mjs "$OUT"/transcribe*.wasm
if command -v shasum >/dev/null; then
    shasum -a 256 "$OUT"/transcribe*.mjs "$OUT"/transcribe*.wasm
else
    sha256sum "$OUT"/transcribe*.mjs "$OUT"/transcribe*.wasm
fi