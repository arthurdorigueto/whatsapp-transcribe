#!/usr/bin/env bash
# Generate the Portuguese test clips used by smoke.mjs (macOS only).
#
#   packages/engine/native/test/make-audio.sh [OUT_DIR]
#
# Produces 16 kHz mono raw Float32 files (and wavs for listening):
#   pt-short.f32  ~9.6 s
#   pt-long.f32   ~23 s
# The voice is Luciana (pt_BR). ffmpeg is required; say ships with macOS.

set -euo pipefail
OUT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)/.cache/engine-wasm/audio}"
mkdir -p "$OUT"
command -v say >/dev/null || { echo "say not found (macOS only)" >&2; exit 1; }
command -v ffmpeg >/dev/null || { echo "ffmpeg not found" >&2; exit 1; }

short="Oi, tudo bem? Eu estou testando a transcrição de mensagens de voz no navegador. O aplicativo deve funcionar completamente offline."
long="Olá! Esta é uma mensagem de voz um pouco mais longa para testar o desempenho do reconhecimento de fala. Preciso que o aplicativo transcreva tudo localmente, sem enviar nenhum áudio para a internet. Hoje é segunda-feira, três de fevereiro de dois mil e vinte e seis. O preço do café é vinte e cinco reais e cinquenta centavos."

for name in short long; do
    text_var="$name"
    say -v Luciana -o "$OUT/pt-$name.aiff" "${!text_var}"
    ffmpeg -y -loglevel error -i "$OUT/pt-$name.aiff" -ar 16000 -ac 1 -c:a pcm_s16le "$OUT/pt-$name.wav"
    ffmpeg -y -loglevel error -i "$OUT/pt-$name.aiff" -ar 16000 -ac 1 -f f32le "$OUT/pt-$name.f32"
    printf '%s: %.2f s\n' "$name" "$(python3 -c "import os;print(os.path.getsize('$OUT/pt-$name.f32')/4/16000)")"
done
echo "audio in $OUT"