#!/usr/bin/env python3
"""Validate or refresh Pages data and report source-content changes."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from eigenpolitics import METHODOLOGY_VERSION
from eigenpolitics.analysis import current_congress
from eigenpolitics.cli import main as refresh_data

SHA_RE = re.compile(r"[0-9a-f]{64}")


def snapshot_fingerprint(output: Path) -> tuple[int, str, tuple[tuple[int, tuple[str, ...]], ...]]:
    index = json.loads((output / "index.json").read_text(encoding="utf-8"))
    version = (int(index["schema_version"]), str(index["methodology_version"]))
    rows = sorted(index["congresses"], key=lambda row: int(row["congress"]))
    numbers = [int(row["congress"]) for row in rows]
    if not numbers or numbers != list(range(1, max(numbers) + 1)):
        raise ValueError("Published history must contain each Congress once starting at 1.")

    fingerprints: list[tuple[int, tuple[str, ...]]] = []
    for row in rows:
        num = int(row["congress"])
        if row["data_file"] != f"congresses/{num}.json":
            raise ValueError(f"Unexpected snapshot path for Congress {num}.")
        data = json.loads((output / row["data_file"]).read_text(encoding="utf-8"))
        if data["congress"] != num or (data["schema_version"], data["methodology_version"]) != version:
            raise ValueError(f"Congress {num} does not match index version/identity.")
        sources = data["provenance"]["sources"]
        hashes = tuple(str(sources[k]["sha256"]) for k in ("votes", "members", "rollcalls"))
        if not all(SHA_RE.fullmatch(h) for h in hashes):
            raise ValueError(f"Congress {num} has invalid source checksums.")
        fingerprints.append((num, hashes))
    return (version[0], version[1], tuple(fingerprints))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--output", type=Path, default=Path("site/data"))
    parser.add_argument("--cache-dir", type=Path, default=Path(".cache/voteview"))
    args = parser.parse_args(argv)
    try:
        before = snapshot_fingerprint(args.output)
        if before[:2] != (1, METHODOLOGY_VERSION):
            raise ValueError("Snapshot methodology/schema is outdated.")
        if args.check:
            print(f"Validated {len(before[2])} Congress snapshots (method {METHODOLOGY_VERSION}).")
            return 0
        latest = current_congress()
        code = refresh_data([
            "--congress", str(latest), str(max(1, latest - 1)), "--refresh",
            "--output", str(args.output), "--cache-dir", str(args.cache_dir),
        ])
        if code:
            return code
        changed = before != snapshot_fingerprint(args.output)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"Pages snapshot validation failed: {exc}", file=sys.stderr)
        return 1

    if github_output := os.environ.get("GITHUB_OUTPUT"):
        with Path(github_output).open("a", encoding="utf-8") as stream:
            stream.write(f"changed={str(changed).lower()}\n")
    print("Source content changed." if changed else "Source content unchanged.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
