"""Focused core invariants for spectral analysis, random walks, alignment, and publishing."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import cast

import networkx as nx
import numpy as np
import pandas as pd
from scipy.linalg import eigh
from scipy.sparse.csgraph import laplacian

from eigenpolitics.alignment import align_congresses
from eigenpolitics.analysis import (
    analyze_congress,
    centrality_graph,
    cross_aisle_walk_probability,
    gini,
    similarity_matrix,
    sweep_conductance,
)
from eigenpolitics.cli import publish
from eigenpolitics.types import CongressPayload
from scripts.refresh_pages import snapshot_fingerprint


def _fixture_frames() -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    members = pd.DataFrame([
        [119, "Senate", 1, 43, "FL", 200, "EXAMPLE, Republican"],
        [119, "Senate", 2, 1, "CT", 100, "EXAMPLE, Democrat"],
        [119, "Senate", 3, 2, "ME", 328, "EXAMPLE, Independent"],
        [119, "Senate", 4, 3, "MA", 100, "EXAMPLE, Brief"],
        [119, "Senate", 42304, 99, "USA", 200, "VANCE, J. D."],
    ], columns=["congress", "chamber", "icpsr", "state_icpsr", "state_abbrev", "party_code", "bioname"])
    patterns = {
        1: [1, 6, 1, 6] * 5,
        2: [6, 1, 6, 1] * 5,
        3: [1, 1, 6, 6] * 5,
        4: [1] + [9] * 19,
        42304: [1, 1, 6, 6] * 5,
    }
    votes = pd.DataFrame(
        [[119, "Senate", mid, roll + 1, code] for mid, codes in patterns.items() for roll, code in enumerate(codes)],
        columns=["congress", "chamber", "icpsr", "rollnumber", "cast_code"],
    )
    rollcalls = pd.DataFrame(
        [[119, "Senate", r, f"2025-01-{r + 2:02d}"] for r in range(1, 21)],
        columns=["congress", "chamber", "rollnumber", "date"],
    )
    return votes, members, rollcalls


class CoreInvariantTests(unittest.TestCase):
    def test_similarity_and_weighted_betweenness(self) -> None:
        adj = similarity_matrix(np.array([[1.0, -1.0, 1.0], [1.0, -1.0, 1.0], [-1.0, 1.0, -1.0]]))
        np.testing.assert_allclose(np.diag(adj), 0.0)
        self.assertAlmostEqual(float(adj[0, 1]), 1.0)
        self.assertAlmostEqual(float(adj[0, 2]), 0.0)
        with self.assertRaises(ValueError):
            similarity_matrix(np.array([[1.0, 1.0, 1.0], [1.0, -1.0, 0.0]]))

        bridge_adj = np.array([[0.0, 0.9, 0.6], [0.9, 0.0, 0.9], [0.6, 0.9, 0.0]])
        centrality = nx.betweenness_centrality(centrality_graph(bridge_adj), weight="distance")
        self.assertEqual(centrality[1], 1.0)
        self.assertEqual(centrality[0], 0.0)
        self.assertAlmostEqual(gini([0.0, 0.0, 1.0]), 2 / 3)

    def test_spectrum_sweep_and_random_walk(self) -> None:
        complete = np.ones((4, 4)) - np.eye(4)
        vals, vecs = eigh(laplacian(complete, normed=True))
        np.testing.assert_allclose(vals, [0.0, 4 / 3, 4 / 3, 4 / 3], atol=1e-12)
        cond, cut = sweep_conductance(complete, np.asarray(vecs[:, 1], dtype=np.float64))
        self.assertAlmostEqual(cond, 2 / 3)
        self.assertEqual(len(cut), 2)

        parties = np.array([100, 100, 200, 200])
        disconnected = np.array([[0, 0.9, 0.2, 0.2], [0.9, 0, 0.2, 0.2], [0.2, 0.2, 0, 0.9], [0.2, 0.2, 0.9, 0]])
        self.assertEqual(cross_aisle_walk_probability(disconnected, parties, [0, 1], steps=10), 0.0)
        connected = np.full((4, 4), 0.8) - 0.8 * np.eye(4)
        self.assertAlmostEqual(cross_aisle_walk_probability(connected, parties, [0, 1], steps=1), 2 / 3)
        self.assertAlmostEqual(cross_aisle_walk_probability(connected, parties, [0, 1], steps=2), 1 - (1 / 3) ** 2)

    def test_analyze_congress_filters_and_publishes(self) -> None:
        votes, members, rollcalls = _fixture_frames()
        result = analyze_congress(votes, members, rollcalls, 119, {"sources": {}})
        self.assertEqual({n["id"] for n in result["nodes"]}, {1, 2, 3})
        self.assertEqual({e["id"] for e in result["provenance"]["excluded_members"]}, {4, 42304})
        self.assertEqual(result["last_vote_date"], "2025-01-22")

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            index = publish([result], out)
            self.assertEqual(len(index["congresses"]), 1)
            saved = json.loads((out / "congresses/119.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["alignment"]["status"], "reference")

    def test_rigid_alignment_recovers_transform_and_resets_on_gap(self) -> None:
        base = np.array([[-0.3, -0.1], [0.1, 0.4], [0.5, -0.2], [-0.2, 0.3]])
        theta = np.deg2rad(50.0)
        rot = np.array([[np.cos(theta), -np.sin(theta)], [np.sin(theta), np.cos(theta)]])
        moved = (base - np.array([0.2, -0.1])) @ rot.T

        def make_payload(num: int, pts: list[list[float]]) -> CongressPayload:
            return cast(CongressPayload, {
                "congress": num,
                "nodes": [{"id": i + 1, "x": float(p[0]), "y": float(p[1])} for i, p in enumerate(pts)],
            })

        aligned = align_congresses([make_payload(1, base.tolist()), make_payload(2, moved.tolist()), make_payload(4, base.tolist())])
        self.assertEqual(aligned[0]["alignment"]["status"], "reference")
        self.assertEqual(aligned[1]["alignment"]["status"], "aligned")
        self.assertEqual(aligned[2]["alignment"]["status"], "reset")
        got = np.array([[n["aligned_x"], n["aligned_y"]] for n in aligned[1]["nodes"]])
        np.testing.assert_allclose(got, base, atol=1e-10)

    def test_published_site_snapshot_validates(self) -> None:
        fp = snapshot_fingerprint(Path("site/data"))
        self.assertEqual(len(fp[2]), 119)


if __name__ == "__main__":
    unittest.main()
