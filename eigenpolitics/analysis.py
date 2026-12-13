"""Spectral graph, brokerage, and Markov random-walk analysis of Senate roll calls."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime
from math import ceil

import networkx as nx
import numpy as np
import pandas as pd
from numpy.typing import NDArray
from scipy.linalg import eigh
from scipy.sparse.csgraph import connected_components, laplacian

from . import METHODOLOGY_VERSION
from .types import CongressPayload, ExcludedMember, Provenance

FloatArray = NDArray[np.float64]
IntArray = NDArray[np.int_]

EDGE_THRESHOLD = 0.5
RANDOM_WALK_STEPS = 10
DISTANCE_EPSILON = 1e-6
MIN_USABLE_VOTES = 20
MIN_PARTICIPATION_RATE = 0.10
CAST_VALUES: dict[int, int] = {0: 0, 1: 1, 2: 1, 3: 1, 4: -1, 5: -1, 6: -1, 7: 0, 8: 0, 9: 0}
PARTIES: dict[int, str] = {
    1: "Federalist", 13: "Democratic-Republican", 22: "Adams", 26: "Anti-Masonic",
    29: "Whig", 37: "Constitutional Unionist", 44: "Nullifier", 46: "States Rights",
    100: "Democratic", 108: "Anti-Lecompton Democrat", 112: "Conservative", 114: "Readjuster",
    117: "Readjuster Democrat", 200: "Republican", 203: "Unconditional Unionist", 206: "Unionist",
    208: "Liberal Republican", 213: "Progressive Republican", 300: "Free Soil", 310: "American",
    326: "National Greenbacker", 328: "Independent", 329: "Independent Democrat",
    331: "Independent Republican", 340: "Populist", 347: "Prohibitionist", 354: "Silver Republican",
    355: "Union Labor", 356: "Union Labor", 370: "Progressive", 380: "Socialist", 402: "Liberal",
    403: "Law and Order", 522: "American Labor", 523: "American Labor (La Guardia)",
    537: "Farmer-Labor", 555: "Jackson", 603: "Independent Whig", 1060: "Silver", 1111: "Liberty",
    1116: "Conservative Republican", 1275: "Anti-Jacksonian", 1346: "Jackson Republican",
    3333: "Opposition", 3334: "Opposition (36th)", 4000: "Anti-Administration",
    4444: "Constitutional Unionist", 5000: "Pro-Administration", 6000: "Crawford Federalist",
    7000: "Jackson Federalist", 7777: "Crawford Republican", 8000: "Adams-Clay Federalist",
    8888: "Adams-Clay Republican",
}


def current_congress(today: date | None = None) -> int:
    today = today or datetime.now(UTC).date()
    year = today.year - int(today.year % 2 == 1 and (today.month, today.day) < (1, 3))
    return (year - 1789) // 2 + 1


def gini(values: FloatArray | list[float]) -> float:
    x = np.sort(np.asarray(values, dtype=np.float64))
    if x.size == 0 or np.any(x < 0) or not np.isfinite(x).all():
        raise ValueError("Gini requires a nonempty finite nonnegative vector.")
    if x.sum() == 0:
        return 0.0
    return float(np.dot(2 * np.arange(1, x.size + 1) - x.size - 1, x) / (x.size * x.sum()))


def similarity_matrix(votes: FloatArray) -> FloatArray:
    arr = np.asarray(votes, dtype=np.float64)
    if arr.ndim != 2 or min(arr.shape) < 2:
        raise ValueError("At least two members and two roll calls are required.")
    if not np.isfinite(arr).all() or np.any(np.std(arr, axis=1) == 0):
        raise ValueError("Vote rows must be finite and have nonzero variance.")
    adj: FloatArray = np.clip((np.corrcoef(arr) + 1.0) / 2.0, 0.0, 1.0)
    adj = (adj + adj.T) / 2.0
    np.fill_diagonal(adj, 0.0)
    return adj


def centrality_graph(adjacency: FloatArray, threshold: float = EDGE_THRESHOLD) -> nx.Graph:
    graph: nx.Graph = nx.Graph()
    graph.add_nodes_from(range(len(adjacency)))
    for i, j in zip(*np.triu_indices(len(adjacency), k=1), strict=True):
        weight = float(adjacency[i, j])
        if weight >= threshold:
            graph.add_edge(int(i), int(j), weight=weight, distance=max(1.0 - weight, DISTANCE_EPSILON))
    return graph


def cross_aisle_walk_probability(
    adjacency: FloatArray,
    party_codes: IntArray,
    sweep_partition: list[int],
    steps: int = RANDOM_WALK_STEPS,
    threshold: float = EDGE_THRESHOLD,
) -> float:
    """Exact mean k-step probability of crossing party/bloc under P = D^-1 W (L_rw = I - P)."""
    n = len(adjacency)
    if n < 2 or steps < 1:
        return 0.0
    weights = np.where(adjacency >= threshold, adjacency, 0.0).astype(np.float64)
    np.fill_diagonal(weights, 0.0)
    degrees = weights.sum(axis=1)
    transition = np.divide(weights, degrees[:, None], out=np.zeros_like(weights), where=degrees[:, None] > 0)
    transition[degrees <= 0, degrees <= 0] = 1.0

    parties = np.asarray(party_codes, dtype=np.int_)
    has_both = bool(np.any(parties == 100)) and bool(np.any(parties == 200))
    in_sweep = np.zeros(n, dtype=bool)
    in_sweep[sweep_partition] = True

    cache: dict[bytes, FloatArray] = {}
    probs: list[float] = []
    for i in range(n):
        if has_both and parties[i] in (100, 200):
            target = parties == (200 if parties[i] == 100 else 100)
        else:
            target = in_sweep != in_sweep[i]
        if not np.any(target):
            continue
        key = target.tobytes()
        if key not in cache:
            q = transition.copy()
            q[target] = 0.0
            q[target, target] = 1.0
            cache[key] = np.linalg.matrix_power(q, steps)[:, target].sum(axis=1)
        probs.append(float(np.clip(cache[key][i], 0.0, 1.0)))
    return float(np.mean(probs)) if probs else 0.0


def sweep_conductance(adjacency: FloatArray, eigenvector: FloatArray) -> tuple[float, list[int]]:
    degrees = adjacency.sum(axis=1)
    if np.any(degrees <= 0):
        raise ValueError("Conductance requires positive weighted degrees.")
    order = np.argsort(eigenvector / np.sqrt(degrees), kind="stable")
    total_vol = float(degrees.sum())
    selected: list[int] = []
    best_cut: list[int] = []
    best = float("inf")
    vol = cut = 0.0
    for idx in order[:-1]:
        node = int(idx)
        cut += float(degrees[node]) - 2.0 * float(adjacency[node, selected].sum())
        vol += float(degrees[node])
        selected.append(node)
        score = max(0.0, cut) / min(vol, total_vol - vol)
        if score < best:
            best, best_cut = score, selected.copy()
    return best, best_cut


def orient_vector(vector: FloatArray, party_codes: IntArray | None = None) -> FloatArray:
    out = vector.copy()
    if party_codes is not None and np.any(party_codes == 100) and np.any(party_codes == 200):
        delta = float(out[party_codes == 200].mean() - out[party_codes == 100].mean())
        if abs(delta) > 1e-12:
            return out if delta > 0 else -out
    return out if out[int(np.argmax(np.abs(out)))] >= 0 else -out


@dataclass(frozen=True)
class PreparedVotes:
    matrix: pd.DataFrame
    members: pd.DataFrame
    excluded: list[ExcludedMember]
    source_rollcalls: int
    source_rollcall_denominator: int
    effective_minimum_votes: int


def prepare_votes(votes: pd.DataFrame, members: pd.DataFrame, congress: int) -> PreparedVotes:
    cong_members = members[members["congress"] == congress]
    senators = cong_members[cong_members["chamber"] == "Senate"].copy()
    nonstate = (senators["state_icpsr"] == 99) | (senators["state_abbrev"] == "USA")
    excluded: list[ExcludedMember] = [
        {"id": int(r.icpsr), "name": str(r.bioname), "reason": "non-state Senate office (vice president)"}
        for r in senators[nonstate].itertuples()
    ]
    senators = senators[~nonstate].drop_duplicates("icpsr", keep="last").set_index("icpsr")

    chamber_votes = votes[(votes["congress"] == congress) & (votes["chamber"] == "Senate")].copy()
    if not chamber_votes["cast_code"].isin(CAST_VALUES).all():
        raise ValueError(f"Congress {congress}: unknown cast codes.")
    unknown = set(chamber_votes["icpsr"]) - set(members["icpsr"])
    if unknown:
        raise ValueError(f"Congress {congress}: votes lack metadata for {sorted(unknown)}.")

    seen_excluded = {e["id"] for e in excluded}
    non_senate = cong_members[
        (cong_members["chamber"] != "Senate")
        & cong_members["icpsr"].isin(chamber_votes["icpsr"])
        & ~cong_members["icpsr"].isin(senators.index)
        & ~cong_members["icpsr"].isin(seen_excluded)
    ].drop_duplicates("icpsr", keep="last")
    excluded.extend(
        {"id": int(r.icpsr), "name": str(r.bioname), "reason": f"non-Senate office ({r.chamber})"}
        for r in non_senate.itertuples()
    )

    chamber_votes = chamber_votes[chamber_votes["icpsr"].isin(senators.index)]
    if chamber_votes.duplicated(["icpsr", "rollnumber"]).any():
        raise ValueError(f"Congress {congress}: duplicate member/roll-call records.")
    chamber_votes["value"] = chamber_votes["cast_code"].map(CAST_VALUES)
    source_rollcalls = int(chamber_votes["rollnumber"].nunique())
    matrix = chamber_votes.pivot(index="icpsr", columns="rollnumber", values="value").fillna(0).sort_index()
    matrix = matrix.loc[:, (matrix != 0).any(axis=0)]
    denom = int(matrix.shape[1])
    min_votes = max(MIN_USABLE_VOTES, ceil(MIN_PARTICIPATION_RATE * denom))
    if denom < MIN_USABLE_VOTES:
        raise ValueError(f"Congress {congress}: requires at least {MIN_USABLE_VOTES} usable roll calls ({denom} available).")

    def add_exclusion(member_id: int, usable: int, reason: str | None = None) -> None:
        excluded.append({
            "id": int(member_id),
            "name": str(senators.loc[member_id, "bioname"]),
            "reason": reason or (
                f"insufficient voting record: {usable} usable {'vote' if usable == 1 else 'votes'}; "
                f"requires {min_votes} (at least {MIN_USABLE_VOTES} and {MIN_PARTICIPATION_RATE:.0%} of {denom} Senate roll calls)"
            ),
            "votes_cast": usable,
            "participation_rate": usable / denom,
            "source_rollcall_denominator": denom,
            "effective_minimum_votes": min_votes,
        })

    for missing_id in senators.index.difference(matrix.index):
        add_exclusion(int(missing_id), 0)

    while len(matrix):
        matrix = matrix.loc[:, (matrix != 0).any(axis=0)]
        usable = (matrix != 0).sum(axis=1)
        keep = (usable >= min_votes) & (matrix.std(axis=1, ddof=0) > 0)
        for member_id in matrix.index[~keep]:
            count = int(usable.loc[member_id])
            add_exclusion(int(member_id), count, None if count < min_votes else "constant encoded vote row")
        matrix = matrix.loc[keep]
        if keep.all():
            break

    if matrix.shape[0] < 3 or matrix.shape[1] < 2:
        raise ValueError(f"Congress {congress}: insufficient usable data for spectral analysis.")
    return PreparedVotes(matrix, senators.loc[matrix.index], excluded, source_rollcalls, denom, min_votes)


def analyze_congress(
    votes: pd.DataFrame,
    members: pd.DataFrame,
    rollcalls: pd.DataFrame,
    congress: int,
    provenance: Provenance,
) -> CongressPayload:
    prep = prepare_votes(votes, members, congress)
    matrix, meta = prep.matrix, prep.members
    adjacency = similarity_matrix(matrix.to_numpy(dtype=np.float64))
    if np.any(adjacency.sum(axis=1) <= 0):
        raise ValueError(f"Congress {congress}: isolated node prevents normalized sweep analysis.")

    eigenvalues_raw, eigenvectors_raw = eigh(laplacian(adjacency, normed=True))
    eigenvalues: FloatArray = np.maximum(np.asarray(eigenvalues_raw, dtype=np.float64), 0.0)
    eigenvectors: FloatArray = np.asarray(eigenvectors_raw, dtype=np.float64)
    parties: IntArray = meta["party_code"].fillna(0).astype(int).to_numpy(dtype=np.int_)
    x = orient_vector(eigenvectors[:, 1], parties)
    y = orient_vector(eigenvectors[:, 2])
    conductance, partition = sweep_conductance(adjacency, x)
    cross_prob = cross_aisle_walk_probability(adjacency, parties, partition)
    graph = centrality_graph(adjacency)
    between: dict[int, float] = nx.betweenness_centrality(graph, normalized=True, weight="distance")
    centrality = np.array([between[i] for i in range(len(matrix))], dtype=np.float64)
    ids = [int(v) for v in matrix.index]

    selected_rc = rollcalls.loc[
        (rollcalls["congress"] == congress)
        & (rollcalls["chamber"] == "Senate")
        & rollcalls["rollnumber"].isin(matrix.columns)
    ]
    if set(matrix.columns) - set(selected_rc["rollnumber"]):
        raise ValueError(f"Congress {congress}: votes lack matching roll-call metadata.")
    dates = pd.to_datetime(selected_rc["date"], errors="coerce")
    if dates.empty or dates.isna().any():
        raise ValueError(f"Congress {congress}: roll-call dates unavailable.")

    start_year = 1789 + 2 * (congress - 1)
    return {
        "schema_version": 1,
        "methodology_version": METHODOLOGY_VERSION,
        "congress": congress,
        "start_year": start_year,
        "end_year": start_year + 2,
        "members": len(matrix),
        "rollcalls": int(matrix.shape[1]),
        "last_vote_date": str(dates.max().date().isoformat()),
        "fiedler_value": float(eigenvalues[1]),
        "sweep_conductance": conductance,
        "cross_aisle_walk_prob": cross_prob,
        "mean_betweenness": float(centrality.mean()),
        "max_betweenness": float(centrality.max()),
        "gini_betweenness": gini(centrality),
        "data_file": f"congresses/{congress}.json",
        "eigenvalues": [float(v) for v in eigenvalues],
        "cheeger_lower_bound": float(eigenvalues[1] / 2.0),
        "cheeger_upper_bound": min(1.0, float(np.sqrt(2.0 * eigenvalues[1]))),
        "spectral_components": int(connected_components(adjacency, directed=False)[0]),
        "threshold_components": int(nx.number_connected_components(graph)),
        "sweep_partition": [ids[i] for i in partition],
        "nodes": [
            {
                "id": member_id,
                "name": str(meta.loc[member_id, "bioname"]),
                "party": PARTIES.get(int(parties[i]), f"Other ({parties[i]})"),
                "party_code": int(parties[i]),
                "state": str(meta.loc[member_id, "state_abbrev"]),
                "x": float(x[i]),
                "y": float(y[i]),
                "betweenness": float(centrality[i]),
                "votes_cast": int((matrix.iloc[i] != 0).sum()),
                "participation_rate": float((matrix.iloc[i] != 0).mean()),
            }
            for i, member_id in enumerate(ids)
        ],
        "edges": [
            {"source": ids[u], "target": ids[v], "weight": float(attrs["weight"])}
            for u, v, attrs in graph.edges(data=True)
        ],
        "provenance": {
            **provenance,
            "methodology_version": METHODOLOGY_VERSION,
            "source_rollcalls": prep.source_rollcalls,
            "source_rollcall_denominator": prep.source_rollcall_denominator,
            "effective_minimum_votes": prep.effective_minimum_votes,
            "excluded_members": prep.excluded,
            "parameters": {
                "similarity": "(Pearson correlation + 1) / 2; zero diagonal",
                "missing_vote_encoding": 0,
                "minimum_usable_votes": MIN_USABLE_VOTES,
                "minimum_participation_rate": MIN_PARTICIPATION_RATE,
                "minimum_voting_record_rule": "max(minimum_usable_votes, ceil(minimum_participation_rate * source_rollcall_denominator))",
                "source_rollcall_denominator": prep.source_rollcall_denominator,
                "effective_minimum_votes": prep.effective_minimum_votes,
                "centrality_edge_threshold": EDGE_THRESHOLD,
                "centrality_distance": "max(1 - similarity, 0.000001)",
                "distance_epsilon": DISTANCE_EPSILON,
                "sweep_order": "symmetric normalized Fiedler vector / sqrt(weighted degree)",
            },
        },
    }
