"""Refresh validated static-site data; preserve published files on failure."""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

from . import METHODOLOGY_VERSION
from .alignment import align_congresses
from .analysis import analyze_congress, current_congress
from .data import atomic_write, fetch_csv, json_bytes, utc_now
from .types import CongressPayload, CongressSummary, DataKind, SourceMeta

KINDS: tuple[DataKind, ...] = ("votes", "members", "rollcalls")


def build_congress(congress: int, cache: Path, refresh: bool, offline: bool) -> CongressPayload:
    frames: dict[DataKind, Any] = {}
    sources: dict[str, SourceMeta] = {}
    for kind in KINDS:
        frames[kind], sources[kind] = fetch_csv(congress, kind, cache, refresh=refresh, offline=offline)
    return analyze_congress(
        frames["votes"], frames["members"], frames["rollcalls"], congress,
        {"sources": sources, "generated_at": utc_now()},
    )


def _summary(result: CongressPayload) -> CongressSummary:
    return {
        "congress": result["congress"],
        "start_year": result["start_year"],
        "end_year": result["end_year"],
        "members": result["members"],
        "rollcalls": result["rollcalls"],
        "last_vote_date": result["last_vote_date"],
        "fiedler_value": result["fiedler_value"],
        "sweep_conductance": result["sweep_conductance"],
        "cross_aisle_walk_prob": result["cross_aisle_walk_prob"],
        "mean_betweenness": result["mean_betweenness"],
        "max_betweenness": result["max_betweenness"],
        "gini_betweenness": result["gini_betweenness"],
        "data_file": result["data_file"],
    }


def axis_bounds(congresses: Iterable[CongressPayload], *, aligned: bool = False) -> dict[str, list[float]]:
    maxima: dict[str, float] = {"x": 0.0, "y": 0.0} if aligned else {"x": 0.0, "y": 0.0, "betweenness": 0.0}
    for congress in congresses:
        for node in congress["nodes"]:
            pairs = (
                (("x", node["aligned_x"]), ("y", node["aligned_y"]))
                if aligned
                else (("x", node["x"]), ("y", node["y"]), ("betweenness", node["betweenness"]))
            )
            for axis, raw_val in pairs:
                val = float(raw_val)
                if not math.isfinite(val):
                    raise ValueError(f"Nonfinite {axis} coordinate in Congress {congress['congress']}.")
                maxima[axis] = max(maxima[axis], abs(val))
    limits = {axis: round(math.ceil(max(v * 1.05, 0.05) / 0.05) * 0.05, 6) for axis, v in maxima.items()}
    return {axis: [0.0 if axis == "betweenness" else -lim, lim] for axis, lim in limits.items()}


def publish(results: list[CongressPayload], output: Path) -> dict[str, Any]:
    index_path = output / "index.json"
    existing: dict[int, CongressSummary] = {}
    if index_path.exists():
        previous = json.loads(index_path.read_text(encoding="utf-8"))
        if previous.get("schema_version") != 1 or previous.get("methodology_version") != METHODOLOGY_VERSION:
            missing = {r["congress"] for r in previous.get("congresses", [])} - {r["congress"] for r in results}
            if missing:
                raise ValueError("Methodology/schema changed: rebuild all previously published Congresses.")
        existing = {int(row["congress"]): row for row in previous.get("congresses", [])}

    if len({r["congress"] for r in results}) != len(results):
        raise ValueError("Cannot publish duplicate Congress numbers.")

    updated: dict[int, CongressPayload] = {}
    for result in results:
        num = result["congress"]
        updated[num] = result
        existing[num] = _summary(result)

    all_payloads: list[CongressPayload] = [
        updated[n] if n in updated else json.loads((output / existing[n]["data_file"]).read_text(encoding="utf-8"))
        for n in sorted(existing)
    ]
    aligned = align_congresses(all_payloads)
    serialized = [(output / r["data_file"], json_bytes(r)) for r in aligned]
    index: dict[str, Any] = {
        "schema_version": 1,
        "generated_at": utc_now(),
        "source": {"name": "Voteview Congressional Roll-Call Votes Database", "url": "https://voteview.com/data"},
        "methodology_version": METHODOLOGY_VERSION,
        "axis_bounds": axis_bounds(aligned),
        "aligned_axis_bounds": axis_bounds(aligned, aligned=True),
        "congresses": [existing[n] for n in sorted(existing)],
    }
    encoded_index = json_bytes(index)
    for path, content in serialized:
        atomic_write(path, content)
    atomic_write(index_path, encoded_index)
    return index


def _parse_congresses(values: list[str], latest: int) -> list[int]:
    chosen: set[int] = set()
    for val in values:
        if val == "all":
            chosen.update(range(1, latest + 1))
        else:
            chosen.add(latest if val == "current" else int(val))
    if not chosen or min(chosen) < 1 or max(chosen) > latest:
        raise ValueError
    return sorted(chosen)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--congress", nargs="+", default=["all"])
    parser.add_argument("--refresh", action="store_true")
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--cache-dir", type=Path, default=Path(".cache/voteview"))
    parser.add_argument("--output", type=Path, default=Path("site/data"))
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args(argv)
    if args.refresh and args.offline:
        parser.error("--refresh and --offline cannot be combined.")
    if not 1 <= args.workers <= 8:
        parser.error("--workers must be between 1 and 8.")

    latest = current_congress()
    try:
        congresses = _parse_congresses(args.congress, latest)
    except ValueError:
        parser.error(f"--congress accepts integers 1-{latest}, 'current', or 'all'.")

    results: list[CongressPayload] = []
    failures: list[int] = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        jobs = {pool.submit(build_congress, c, args.cache_dir, args.refresh, args.offline): c for c in congresses}
        for future in as_completed(jobs):
            c = jobs[future]
            try:
                res = future.result()
                results.append(res)
                print(f"Congress {c}: {res['members']} senators, {res['rollcalls']} votes, latest {res['last_vote_date']}", flush=True)
            except Exception as exc:
                failures.append(c)
                print(f"Congress {c} failed: {exc}", file=sys.stderr, flush=True)

    if failures:
        print(f"Build failed for {sorted(failures)}. Published site data was not changed.", file=sys.stderr)
        return 1
    try:
        index = publish(results, args.output)
    except (OSError, ValueError, KeyError) as exc:
        print(f"Could not publish data: {exc}", file=sys.stderr)
        return 1
    print(f"Published {len(results)} Congresses; index contains {len(index['congresses'])}.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
