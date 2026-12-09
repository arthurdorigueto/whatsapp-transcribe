#!/usr/bin/env python3
"""Word error rate for the synthetic pt-BR benchmark corpus.

Reads the corpus manifest and a JSONL file with one ``{"file": ..., "text":
...}`` object per clip (the same shape ``transcribe-cli --batch-jsonl``
emits), and reports WER overall and per condition. References come from the
manifest, so hypotheses only need the WAV path.

Normalization: Unicode NFC, lowercase, punctuation and symbols replaced by
spaces, whitespace collapsed. Accents are preserved by default because
Portuguese models are expected to emit them; pass --strip-accents for a
more forgiving score.

Usage:
  python3 tools/bench/wer.py --manifest tools/bench/corpus/manifest.json \
      --hypothesis hypotheses.jsonl [--json out.json]
"""

from __future__ import annotations

import argparse
import json
import sys
import unicodedata
from collections import defaultdict
from pathlib import Path


def normalize(text: str, strip_accents: bool = False) -> str:
    text = unicodedata.normalize("NFC", text).casefold()
    # Keep letters and digits; everything else separates tokens.
    chars = []
    for ch in text:
        category = unicodedata.category(ch)
        if category[0] in ("L", "N"):
            chars.append(ch)
        else:
            chars.append(" ")
    text = "".join(chars)
    if strip_accents:
        text = "".join(
            ch for ch in unicodedata.normalize("NFD", text)
            if unicodedata.category(ch) != "Mn"
        )
    return " ".join(text.split())


def edit_counts(ref: list[str], hyp: list[str]) -> tuple[int, int, int]:
    """Levenshtein alignment; returns (substitutions, deletions, insertions)."""
    n, m = len(ref), len(hyp)
    # dp[i][j] = (cost, subs, dels, ins) for ref[:i] vs hyp[:j]
    dp = [[(0, 0, 0, 0)] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        cost, s, d, ins = dp[i - 1][0]
        dp[i][0] = (i, s, i, ins)
    for j in range(1, m + 1):
        _, s, d, ins = dp[0][j - 1]
        dp[0][j] = (j, s, d, j)
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            prev = dp[i - 1][j - 1]
            if ref[i - 1] == hyp[j - 1]:
                dp[i][j] = prev
                continue
            sub = (prev[0] + 1, prev[1] + 1, prev[2], prev[3])
            up = dp[i - 1][j]
            dele = (up[0] + 1, up[1], up[2] + 1, up[3])
            left = dp[i][j - 1]
            ins = (left[0] + 1, left[1], left[2], left[3] + 1)
            dp[i][j] = min(sub, dele, ins, key=lambda t: (t[0], t[2] + t[3]))
    return dp[n][m][1:]


def score(
    manifest_path: Path,
    hypotheses: dict[str, str],
    strip_accents: bool = False,
) -> dict:
    manifest = json.loads(manifest_path.read_text())
    corpus_dir = manifest_path.parent
    per_condition = defaultdict(lambda: {"ref_words": 0, "subs": 0, "dels": 0, "ins": 0, "clips": 0})
    clips = []
    missing = []
    for clip in manifest["clips"]:
        wav = str((corpus_dir / clip["wav"]).resolve())
        hyp_text = hypotheses.get(wav)
        if hyp_text is None:
            missing.append(clip["wav"])
            continue
        ref_words = normalize(clip["text"], strip_accents).split()
        hyp_words = normalize(hyp_text, strip_accents).split()
        subs, dels, ins = edit_counts(ref_words, hyp_words)
        errors = subs + dels + ins
        clips.append({
            "id": clip["id"],
            "condition": clip["condition"],
            "speaker": clip.get("speaker", clip.get("voice")),
            "duration_s": clip["duration_s"],
            "reference": clip["text"],
            "hypothesis": hyp_text,
            "ref_words": len(ref_words),
            "subs": subs,
            "dels": dels,
            "ins": ins,
            "errors": errors,
            "wer": errors / len(ref_words) if ref_words else 0.0,
        })
        agg = per_condition[clip["condition"]]
        agg["ref_words"] += len(ref_words)
        agg["subs"] += subs
        agg["dels"] += dels
        agg["ins"] += ins
        agg["clips"] += 1

    total = {"ref_words": 0, "subs": 0, "dels": 0, "ins": 0, "clips": 0}
    for agg in per_condition.values():
        for key in total:
            total[key] += agg[key]
    for agg in list(per_condition.values()) + [total]:
        words = agg["ref_words"]
        agg["errors"] = agg["subs"] + agg["dels"] + agg["ins"]
        agg["wer"] = agg["errors"] / words if words else None

    return {
        "clips": len(clips),
        "missing": missing,
        "total": total,
        "per_condition": dict(sorted(per_condition.items())),
        "per_clip": clips,
    }


def print_report(result: dict) -> None:
    print(f"{'set':10} {'clips':>5} {'words':>6} {'WER':>7} {'sub':>5} {'del':>5} {'ins':>5}")
    for name, agg in list(result["per_condition"].items()) + [("overall", result["total"])]:
        wer = agg["wer"]
        print(
            f"{name:10} {agg['clips']:5d} {agg['ref_words']:6d} "
            f"{wer * 100:6.1f}% {agg['subs']:5d} {agg['dels']:5d} {agg['ins']:5d}"
        )
    if result["missing"]:
        print(f"\nmissing {len(result['missing'])} hypotheses, e.g. {result['missing'][:3]}", file=sys.stderr)


def load_hypotheses(path: Path) -> dict[str, str]:
    hypotheses = {}
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("text") is not None:
            hypotheses[str(Path(row["file"]).resolve())] = row["text"]
    return hypotheses


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--hypothesis", type=Path, required=True,
                        help="JSONL with one object per clip, as emitted by transcribe-cli --batch-jsonl")
    parser.add_argument("--strip-accents", action="store_true")
    parser.add_argument("--json", type=Path)
    args = parser.parse_args()

    result = score(args.manifest, load_hypotheses(args.hypothesis), args.strip_accents)
    print_report(result)
    if args.json:
        args.json.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())