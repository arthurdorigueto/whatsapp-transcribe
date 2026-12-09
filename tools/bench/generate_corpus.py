#!/usr/bin/env python3
"""Generate a small pt-BR speech corpus for benchmarking local ASR models.

The corpus is deliberately synthetic: macOS `say` voices read informal
Brazilian Portuguese sentences, which are then encoded as WhatsApp-like
mono Opus (Ogg) and decoded back to the 16 kHz mono WAV that
transcribe.cpp expects. Three conditions are produced per sentence:

  clean       - plain speech, Opus round trip only
  noisy       - pink background noise mixed in before encoding
  fast        - speech sped up with `atempo=1.25`

Each voice/sentence pair is used once, so all three conditions contain the
same utterances (and therefore the same reference texts).

No personal recordings are used or read. Everything comes from `say`.

Usage:
  python3 tools/bench/generate_corpus.py --out tools/bench/corpus
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SENTENCES = [
    "E aí, tudo bem? Cara, eu tô tentando te ligar desde ontem, mas o celular tá sem bateria.",
    "Olha, eu não vou conseguir ir hoje não, porque surgiu um imprevisto aqui em casa.",
    "Você viu aquele áudio que eu te mandei? Era sobre a reunião de amanhã, presta atenção, hein.",
    "Então, tipo assim, eu acho que a gente devia cancelar o pedido e pedir o dinheiro de volta.",
    "Meu, que chuva forte! Eu tô aqui na avenida e o trânsito tá parado faz meia hora.",
    "Beleza, combinado. Amanhã de manhã eu passo aí na sua casa umas nove horas, pode ser?",
]

# macOS pt-BR voices. Only the legacy "Luciana" voice and its enhanced variant
# produce intelligible speech through the `say` CLI on current macOS: the new
# expressive pt-BR voices (Eddy, Flo, Reed, Sandy, ...) emit garbled phonemes,
# and the enhanced Luciana variant tokenizes oddly. One real voice plus pitch
# shifted higher/lower variants gives the benchmark some variety; see the
# report's limitations section.
VOICE_PROFILES = [
    {"speaker": "luciana", "voice": "Luciana", "rate": 175, "pitch": 1.0},
    {"speaker": "luciana-high", "voice": "Luciana", "rate": 165, "pitch": 1.09},
    {"speaker": "luciana-low", "voice": "Luciana", "rate": 185, "pitch": 0.90},
]

CONDITIONS = ("clean", "noisy", "fast")

# Pink noise at this amplitude lands around 15-20 dB SNR for these voices:
# audible, WhatsApp-plausible, but not so loud that speech is unintelligible.
NOISE_AMPLITUDE = 0.045
FAST_TEMPO = 1.25


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def audio_duration(path: Path) -> float:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=nw=1:nk=1", str(path),
        ],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    return float(out)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def encode_and_decode(source: Path, ogg: Path, wav: Path, filter_graph: str | None) -> None:
    """Encode to WhatsApp-like Ogg/Opus, then decode to 16 kHz mono WAV.

    Decoding the lossy file (instead of using the source AIFF) means the ASR
    sees the same codec artifacts a WhatsApp voice message would have.
    """
    ogg.parent.mkdir(parents=True, exist_ok=True)
    wav.parent.mkdir(parents=True, exist_ok=True)
    encode = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(source),
    ]
    if filter_graph:
        encode += ["-af", filter_graph]
    encode += [
        "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "24k",
        str(ogg),
    ]
    run(encode)
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(ogg), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        str(wav),
    ])


def make_noisy(source: Path, target: Path) -> None:
    duration = audio_duration(source)
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(source),
        "-f", "lavfi",
        "-i", f"anoisesrc=color=pink:amplitude={NOISE_AMPLITUDE}:duration={duration:.3f}",
        "-filter_complex",
        "[0:a][1:a]amix=inputs=2:duration=first:weights=1 1[a]",
        "-map", "[a]", "-ac", "1", "-ar", "48000", str(target),
    ])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(__file__).with_name("corpus"))
    parser.add_argument("--keep-aiff", action="store_true", help="keep intermediate AIFF files")
    args = parser.parse_args()

    for tool in ("say", "ffmpeg"):
        if shutil.which(tool) is None:
            parser.error(f"required tool not found on PATH: {tool}")

    out: Path = args.out
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    clips = []
    with tempfile.TemporaryDirectory(prefix="pt-bench-") as tmp:
        tmpdir = Path(tmp)
        for i, sentence in enumerate(SENTENCES):
            for profile in VOICE_PROFILES:
                speaker = profile["speaker"]
                voice = profile["voice"]
                rate = profile["rate"]
                pitch = profile["pitch"]
                clip_id = f"{i + 1:02d}-{speaker}"
                said = tmpdir / f"{clip_id}-said.aiff"
                try:
                    run(["say", "-v", voice, "-r", str(rate), "-o", str(said), sentence])
                except subprocess.CalledProcessError:
                    if voice == "Luciana":
                        raise
                    print(f"voice {voice!r} unavailable, falling back to Luciana", file=sys.stderr)
                    voice = "Luciana"
                    run(["say", "-v", voice, "-r", str(rate), "-o", str(said), sentence])
                aiff = tmpdir / f"{clip_id}.aiff"
                if pitch == 1.0:
                    aiff = said
                else:
                    run([
                        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                        "-i", str(said),
                        "-af", f"asetrate=22050*{pitch},aresample=22050,atempo={1 / pitch}",
                        "-ac", "1", str(aiff),
                    ])
                noisy_source = tmpdir / f"{clip_id}-noisy.aiff"
                make_noisy(aiff, noisy_source)

                for condition in CONDITIONS:
                    if condition == "noisy":
                        source = noisy_source
                        graph = None
                    else:
                        source = aiff
                        graph = f"atempo={FAST_TEMPO}" if condition == "fast" else None

                    stem = out / condition / clip_id
                    ogg = stem.with_suffix(".ogg")
                    wav = stem.with_suffix(".wav")
                    encode_and_decode(source, ogg, wav, graph)

                    clips.append({
                        "id": clip_id,
                        "condition": condition,
                        "speaker": speaker,
                        "voice": voice,
                        "rate": rate,
                        "pitch": pitch,
                        "text": sentence,
                        "ogg": str(ogg.relative_to(out)),
                        "wav": str(wav.relative_to(out)),
                        "duration_s": round(audio_duration(wav), 3),
                        "ogg_bytes": ogg.stat().st_size,
                        "ogg_sha256": sha256(ogg),
                    })

    manifest = {
        "schema": 1,
        "language": "pt-BR",
        "synthetic": True,
        "generator": "macOS say + ffmpeg (libopus, 48 kHz mono, 24 kb/s)",
        "noise": {"kind": "pink", "amplitude": NOISE_AMPLITUDE},
        "fast_tempo": FAST_TEMPO,
        "sentences": len(SENTENCES),
        "speakers": [v["speaker"] for v in VOICE_PROFILES],
        "clips": clips,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")

    total = sum(c["duration_s"] for c in clips)
    print(f"wrote {len(clips)} clips ({total:.1f}s audio) to {out}")
    for condition in CONDITIONS:
        n = sum(1 for c in clips if c["condition"] == condition)
        dur = sum(c["duration_s"] for c in clips if c["condition"] == condition)
        print(f"  {condition:6} {n:2d} clips  {dur:6.1f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())