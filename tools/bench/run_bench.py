#!/usr/bin/env python3
"""Benchmark transcribe.cpp catalog models on the synthetic pt-BR corpus.

For every model in models.json this script:
  1. downloads the GGUF from Hugging Face and verifies its SHA-256;
  2. transcribes the whole corpus in one batch on the CPU, recording WER,
     per-clip compute time (mel + encode + decode, excluding model load)
     and peak resident memory;
  3. repeats the batch with one thread;
  4. writes per-model hypotheses and a results JSON/Markdown report, then
     deletes the model unless --keep-models is given.

GPU backends are never used: the build is CPU-only and --backend cpu is
always passed.

Usage:
  python3 tools/bench/run_bench.py \
      --cli /path/to/transcribe-cli \
      --out tools/bench/results
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from wer import load_hypotheses, score

HERE = Path(__file__).resolve().parent
TIME_BIN = Path("/usr/bin/time")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(model: dict, cache_dir: Path) -> Path:
    cache_dir.mkdir(parents=True, exist_ok=True)
    target = cache_dir / model["filename"]
    if target.exists() and target.stat().st_size == model["size"]:
        if sha256(target) == model["sha256"]:
            print(f"  using verified {target.name}")
            return target
    tmp = target.with_suffix(target.suffix + ".part")
    print(f"  downloading {model['url']}")
    with urllib.request.urlopen(model["url"]) as response, tmp.open("wb") as out:
        while True:
            block = response.read(1 << 20)
            if not block:
                break
            out.write(block)
    actual = sha256(tmp)
    if actual != model["sha256"]:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"sha256 mismatch for {model['filename']}: {actual} != {model['sha256']}")
    if target.exists():
        target.unlink()
    tmp.rename(target)
    print(f"  verified {target.name} ({target.stat().st_size / 1e6:.0f} MB)")
    return target


def parse_max_rss(stderr: str) -> int | None:
    match = re.search(r"(\d+)\s+maximum resident set size", stderr)
    return int(match.group(1)) if match else None


def run_batch(cli: Path, model: Path, wavs: list[Path], threads: int, work: Path, tag: str) -> dict:
    list_path = work / f"{tag}.list"
    list_path.write_text("".join(f"{w}\n" for w in wavs))
    command = [
        str(cli), "-m", str(model), "--backend", "cpu", "-l", "pt",
        "--threads", str(threads), "--batch", str(list_path), "--batch-jsonl", "-q",
    ]
    timed = [str(TIME_BIN), "-l", *command] if TIME_BIN.exists() else command
    started = time.monotonic()
    proc = subprocess.run(timed, capture_output=True, text=True, encoding="utf-8", errors="replace")
    wall = time.monotonic() - started
    if proc.returncode != 0:
        raise RuntimeError(f"{tag}: transcribe-cli exited {proc.returncode}\n{proc.stderr[-2000:]}")
    rows = []
    header = None
    for line in proc.stdout.splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if row.get("type") == "batch_header":
            header = row
        elif "file" in row:
            rows.append(row)
    hyp_path = work / f"{tag}.jsonl"
    hyp_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n")
    return {
        "rows": rows,
        "header": header,
        "wall_s": wall,
        "peak_rss_bytes": parse_max_rss(proc.stderr),
        "hypotheses_path": str(hyp_path),
        "stdout_tail": proc.stdout[-500:],
        "stderr_tail": proc.stderr[-1000:],
    }


def summarize(run: dict, corpus: Path, manifest: Path, threads: int) -> dict:
    rows = run["rows"]
    hypotheses = {str(Path(r["file"]).resolve()): r.get("text", "") for r in rows if "error" not in r}
    wer_result = score(manifest, hypotheses)
    audio_ms = sum(c["duration_s"] * 1000 for c in wer_result["per_clip"])
    compute_ms = sum(
        (r.get("mel_ms") or 0) + (r.get("encode_ms") or 0) + (r.get("decode_ms") or 0)
        for r in rows if "error" not in r
    )
    errors = sum(1 for r in rows if "error" in r)
    return {
        "threads": threads,
        "clips": len(rows),
        "errors": errors,
        "wall_s": round(run["wall_s"], 2),
        "audio_s": round(audio_ms / 1000, 2),
        "compute_s": round(compute_ms / 1000, 2),
        "rtf_compute": round(compute_ms / audio_ms, 4) if audio_ms else None,
        "speedup_compute": round(audio_ms / compute_ms, 1) if compute_ms else None,
        "load_ms": (run["header"] or {}).get("load_ms"),
        "peak_rss_mb": round(run["peak_rss_bytes"] / 1e6, 1) if run["peak_rss_bytes"] else None,
        "wer": wer_result["total"]["wer"],
        "wer_by_condition": {k: v["wer"] for k, v in wer_result["per_condition"].items()},
        "subs": wer_result["total"]["subs"],
        "dels": wer_result["total"]["dels"],
        "ins": wer_result["total"]["ins"],
        "ref_words": wer_result["total"]["ref_words"],
        "missing": wer_result["missing"],
        "hypotheses_path": run["hypotheses_path"],
        "per_clip": wer_result["per_clip"],
    }


def markdown(results: list[dict]) -> str:
    lines = [
        "| Model | Quant | Size MB | Threads | WER | WER clean / noisy / fast | Speed (x realtime) | RTF | Load ms | Peak RSS MB |",
        "| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |",
    ]
    for r in results:
        bc = r["wer_by_condition"]
        cond = " / ".join(f"{bc.get(c, float('nan')) * 100:.1f}%" for c in ("clean", "noisy", "fast"))
        lines.append(
            f"| {r['name']} | {r['quant']} | {r['size_mb']:.0f} | {r['threads']} | "
            f"{r['wer'] * 100:.1f}% | {cond} | {r['speedup_compute']:.1f}x | "
            f"{r['rtf_compute']:.3f} | {r['load_ms']:.0f} | {r['peak_rss_mb']:.0f} |"
        )
    return "\n".join(lines) + "\n"


def main_repo_root() -> Path:
    """Repository root (where .cache lives), also when run from a git worktree."""
    try:
        common = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            check=True, capture_output=True, text=True, cwd=HERE,
        ).stdout.strip()
        return Path(common).parent
    except (subprocess.CalledProcessError, FileNotFoundError):
        return HERE.parent.parent


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    repo_root = main_repo_root()
    parser.add_argument("--cli", type=Path,
                        default=repo_root / ".cache/model-bench/transcribe.cpp/build/bin/transcribe-cli")
    parser.add_argument("--models", type=Path, default=HERE / "models.json")
    parser.add_argument("--corpus", type=Path, default=HERE / "corpus")
    parser.add_argument("--cache-dir", type=Path, default=repo_root / ".cache/model-bench/models")
    parser.add_argument("--out", type=Path, default=HERE / "results")
    parser.add_argument("--only", help="comma-separated model ids")
    parser.add_argument("--threads", type=int, default=os.cpu_count() or 1)
    parser.add_argument("--skip-single-thread", action="store_true")
    parser.add_argument("--keep-models", action="store_true")
    parser.add_argument("--force", action="store_true", help="rerun models that already have a result")
    args = parser.parse_args()

    models = json.loads(args.models.read_text())
    if args.only:
        wanted = set(args.only.split(","))
        models = [m for m in models if m["id"] in wanted]
        if not models:
            parser.error(f"no model matched --only {args.only}")
    manifest = args.corpus / "manifest.json"
    corpus_manifest = json.loads(manifest.read_text())
    wavs = [str((args.corpus / c["wav"]).resolve()) for c in corpus_manifest["clips"]]
    args.out.mkdir(parents=True, exist_ok=True)
    work_root = args.out / "raw"
    work_root.mkdir(exist_ok=True)

    if not args.cli.exists():
        parser.error(f"transcribe-cli not found: {args.cli}")

    results = []
    for model in models:
        result_path = args.out / f"{model['id']}.json"
        if result_path.exists() and not args.force:
            print(f"{model['id']}: reusing {result_path}")
            results.append(json.loads(result_path.read_text()))
            continue

        print(f"{model['id']} ({model['quant']})")
        work = work_root / model["id"]
        work.mkdir(parents=True, exist_ok=True)
        try:
            model_path = download(model, args.cache_dir)
            all_threads = run_batch(args.cli, model_path, wavs, args.threads, work, "all-threads")
            summary = summarize(all_threads, args.corpus, manifest, args.threads)
            runs = [summary]
            if not args.skip_single_thread:
                one = run_batch(args.cli, model_path, wavs, 1, work, "one-thread")
                runs.append(summarize(one, args.corpus, manifest, 1))
            entry = {
                "id": model["id"],
                "name": model["name"],
                "family": model["family"],
                "parameters": model["parameters"],
                "quant": model["quant"],
                "size_mb": model["size"] / 1e6,
                "sha256": model["sha256"],
                "repository": model["repository"],
                "revision": model["revision"],
                "runs": runs,
            }
            entry.update(runs[0])
            result_path.write_text(json.dumps(entry, ensure_ascii=False, indent=2) + "\n")
            results.append(entry)
            print(f"  WER {summary['wer'] * 100:.1f}%  {summary['speedup_compute']:.1f}x realtime  "
                  f"peak {summary['peak_rss_mb']:.0f} MB")
            if len(runs) > 1:
                one = runs[1]
                print(f"  1 thread: WER {one['wer'] * 100:.1f}%  {one['speedup_compute']:.1f}x realtime  "
                      f"peak {one['peak_rss_mb']:.0f} MB")
        finally:
            if not args.keep_models:
                for leftover in args.cache_dir.glob(model["filename"] + "*"):
                    leftover.unlink(missing_ok=True)
                print(f"  deleted {model['filename']} from cache")

    # Aggregate every per-model result present, not just the models run in
    # this invocation, so running a subset never shrinks the report.
    all_entries = []
    for path in sorted(args.out.glob("*.json")):
        if path.name == "results.json":
            continue
        entry = json.loads(path.read_text())
        if "runs" in entry:
            all_entries.append(entry)
    all_entries.sort(key=lambda e: e["name"].lower())
    all_runs = []
    for entry in all_entries:
        for run in entry.get("runs", [entry]):
            all_runs.append({
                "name": entry["name"],
                "quant": entry["quant"],
                "size_mb": entry["size_mb"],
                **run,
            })
    table = markdown(all_runs)
    (args.out / "results.md").write_text(table)
    (args.out / "results.json").write_text(json.dumps(all_entries, ensure_ascii=False, indent=2) + "\n")
    # Compact, review-friendly copy (no per-clip hypotheses).
    summary = []
    for entry in all_entries:
        drop = {"runs", "per_clip", "hypotheses_path"}
        slim = {k: v for k, v in entry.items() if k not in drop}
        slim["runs"] = [
            {k: v for k, v in run.items() if k not in drop}
            for run in entry.get("runs", [])
        ]
        summary.append(slim)
    (args.out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    print("\n" + table)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())