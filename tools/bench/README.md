# Portuguese model benchmark

CPU-only benchmark of the transcription models in the
[`@handy-computer/models`](https://www.npmjs.com/package/@handy-computer/models)
catalog that support Portuguese, run through
[`transcribe.cpp`](https://github.com/handy-computer/transcribe.cpp) — the same
engine the extension will use in WebAssembly. The goal is to decide which
models are worth shipping and which one should be the default.

The full write-up is in [`docs/research/models-pt.md`](../../docs/research/models-pt.md).

## Results (Apple M4, 10 cores, 16 GB)

All models are Q8_0, greedy, `-l pt`, batch of 54 clips (316 s of audio).
WER uses the accent-preserving normalization described below. Speed is
`audio_seconds / (mel + encode + decode)`; it excludes model load. "1 thread"
is the column that matters most for a future single-threaded WASM build.

| Model | Params | Size | WER | clean / noisy / fast | 10 threads | 1 thread | RTF 1t | Load | Peak RSS |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| Cohere Transcribe 2 Nano | 456M | 528 MB | **3.0%** | 3.3% / 2.6% / 3.0% | 27.7x | **10.6x** | 0.094 | 17 ms | **646 MB** |
| Nemotron Labs Unified ASR 0.6B | 627M | 740 MB | 4.3% | 4.6% / 3.0% / 5.3% | 17.4x | 7.6x | 0.131 | 58 ms | 1206 MB |
| Parakeet TDT 0.6B v3 | 627M | 740 MB | 4.6% | 5.6% / 2.3% / 5.9% | 21.6x | 6.3x | 0.158 | 68 ms | 1219 MB |
| Parakeet Ultra | 627M | 740 MB | 6.2% | 7.3% / 3.3% / 7.9% | 20.1x | 6.4x | 0.155 | 69 ms | 1216 MB |
| Qwen3-ASR 0.6B | 782M | 850 MB | 7.4% | 7.3% / 7.6% / 7.3% | 5.9x | 3.2x | 0.317 | 52 ms | 1294 MB |
| Whisper Small | 242M | 270 MB | 7.9% | 7.6% / 6.6% / 9.6% | 5.7x | 1.7x | 0.604 | 15 ms | 450 MB |
| Whisper Base | 73M | 85 MB | 8.7% | 7.6% / 6.6% / 11.9% | 12.6x | 5.8x | 0.173 | 13 ms | 176 MB |
| Whisper Tiny | 38M | 46 MB | 22.1% | 19.8% / 18.8% / 27.7% | 12.2x | 11.7x | 0.085 | 12 ms | 124 MB |

**Recommendation:** `cohere-transcribe-2.0-nano` (Q8_0) as the default —
best accuracy by a clear margin, fastest on one thread, and half the memory
of the 0.6B models. It is also the only model here that reliably emits
punctuation, capitalization and spelled-out numbers, which matters for the
text shown in WhatsApp. (The CLI exposes `--style clean` for Cohere to drop
fillers; this benchmark uses the default verbatim style.) Offer `parakeet-tdt-0.6b-v3` as a larger alternative for
users who prefer a different model family, and `whisper-base` as the small
low-memory fallback. Avoid `whisper-tiny` (22% WER) and treat Qwen3-ASR as
too slow/heavy for the browser.

These numbers are `say`-synthesized speech, not real WhatsApp recordings.
Use them to rank models, not to predict real-world accuracy.

## Corpus

`generate_corpus.py` uses the macOS `say` CLI and ffmpeg only. It produces
six informal Brazilian Portuguese sentences, each spoken by three synthetic
speaker profiles and rendered in three conditions:

| Condition | Processing |
| --- | --- |
| `clean` | Opus round trip only (mono, 48 kHz, 24 kb/s, decoded to 16 kHz WAV) |
| `noisy` | pink noise mixed in before the Opus encode |
| `fast` | `atempo=1.25` before the Opus encode |

54 clips, 316 s total. The reference text is the exact sentence passed to
`say`; `manifest.json` contains the text, speaker, condition, duration and
the SHA-256 of the Opus file.

Speaker profiles are all based on the only pt-BR voice that `say` renders
intelligibly on current macOS (`Luciana`), with rate and pitch changes for
variety. The newer expressive pt-BR voices (Eddy, Flo, Reed, Sandy, …) emit
garbled phonemes through the CLI, so they are not used. This is the main
limitation of the benchmark: one underlying voice, synthetic prosody.

## Setup

Requirements: macOS with `say`, ffmpeg with `libopus`, Python 3.10+, CMake and
a C++ toolchain. No Python packages are needed.

```sh
# 1. Build transcribe.cpp CPU-only (GPU/Metal off, like the browser build).
CACHE=~/projects/whatsapp-transcribe/.cache/model-bench
mkdir -p "$CACHE"
git clone --depth 1 https://github.com/handy-computer/transcribe.cpp "$CACHE/transcribe.cpp"
cmake -S "$CACHE/transcribe.cpp" -B "$CACHE/transcribe.cpp/build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DTRANSCRIBE_METAL=OFF \
  -DTRANSCRIBE_BUILD_TESTS=OFF
cmake --build "$CACHE/transcribe.cpp/build" -j

# 2. Generate the corpus (11 MB, not committed).
python3 tools/bench/generate_corpus.py --out tools/bench/corpus

# 3. Benchmark all models listed in models.json.
python3 tools/bench/run_bench.py \
  --cli "$CACHE/transcribe.cpp/build/bin/transcribe-cli" \
  --cache-dir "$CACHE/models" \
  --out tools/bench/results

# A subset, keeping the GGUF files for a second run:
python3 tools/bench/run_bench.py --only cohere-transcribe-2.0-nano,whisper-base \
  --keep-models
```

`run_bench.py` verifies the SHA-256 of every download against
`models.json`, runs the batch once with all cores and once with a single
thread, and deletes each GGUF after its run unless `--keep-models` is passed.
Downloads and the build live outside the repo. A full run downloads about
4 GB in total (one GGUF at a time; peak disk use is the largest model plus
the build) and takes roughly 20–30 minutes on an M4, mostly download time.

## Files

| Path | Purpose |
| --- | --- |
| `generate_corpus.py` | `say` + ffmpeg corpus generator (texts are in the script) |
| `wer.py` | WER scorer with substitution/deletion/insertion counts |
| `run_bench.py` | download, verify, run, measure, aggregate, clean up |
| `models.json` | the 8 catalog models, pinned revisions and SHA-256 |
| `results/results.md` | generated table (committed) |
| `results/summary.json` | compact per-model numbers (committed) |
| `results/<id>.json` | full per-clip output (ignored, regenerated) |
| `corpus/` | generated audio and manifest (ignored) |

## WER normalization

Unicode NFC, casefold, letters and digits kept, everything else becomes a
token separator, whitespace collapsed. Accents are **kept** by default, so
`voce` vs `você` counts as an error; `wer.py --strip-accents` gives the more
forgiving score. WER is the Levenshtein word error count divided by the
number of reference words, aggregated over all clips (not averaged per
clip).

## Caveats

- Synthetic TTS is cleaner than real WhatsApp audio: no disfluencies,
  overlaps, room noise, compression artifacts from phone microphones, or
  regional accents. Absolute WER will be worse in production.
- The noisy/fast conditions are simplistic and can make a model look
  *better* (e.g. Parakeet on noisy), which is an artifact of the small
  sample, not a real property.
- Native CPU timings are an upper bound for WASM: the browser build will be
  slower, especially single-threaded without SIMD/threads. Use the relative
  ranking, not the absolute multipliers.
- Peak RSS is the whole CLI process on macOS. In WASM the model plus
  runtime memory must fit the browser's limits; the 0.6B models need
  ~1.2 GB resident, which is a real constraint for a browser extension.
