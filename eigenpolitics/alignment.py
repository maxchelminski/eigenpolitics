"""Register adjacent Senate spectral embeddings via rigid orthogonal Procrustes."""

from __future__ import annotations

from collections.abc import Iterable
from copy import deepcopy
from typing import Literal

import numpy as np
from numpy.typing import NDArray
from scipy.linalg import orthogonal_procrustes

from .types import (
    AlignedResult,
    AlignmentResult,
    CongressPayload,
    ReferenceAlignment,
    ResetAlignment,
)

ALIGNMENT_METHOD = "shared-senator rigid Procrustes"
MINIMUM_ANCHORS = 3
WEAK_RELATIVE_RESIDUAL = 0.5
RANK_RELATIVE_TOLERANCE = 1e-10
FloatArray = NDArray[np.float64]


def _rank(values: FloatArray) -> int:
    singular = np.asarray(np.linalg.svd(values, compute_uv=False), dtype=np.float64)
    return 0 if singular.size == 0 or singular[0] == 0 else int(np.count_nonzero(singular > singular[0] * RANK_RELATIVE_TOLERANCE))


def _rms(values: FloatArray) -> float:
    return float(np.sqrt(np.mean(np.sum(values * values, axis=1))))


def _coords(congress: CongressPayload, *, aligned: bool = False) -> dict[int, FloatArray]:
    result: dict[int, FloatArray] = {}
    for node in congress["nodes"]:
        member_id = int(node["id"])
        if member_id in result:
            raise ValueError(f"Duplicate member {member_id} in Congress {congress['congress']}.")
        xy = (node["aligned_x"], node["aligned_y"]) if aligned else (node["x"], node["y"])
        point = np.asarray(xy, dtype=np.float64)
        if not np.isfinite(point).all():
            raise ValueError(f"Nonfinite coordinate in Congress {congress['congress']}.")
        result[member_id] = point
    if not result:
        raise ValueError(f"No spectral coordinates in Congress {congress['congress']}.")
    return result


def _reset_alignment(
    status: Literal["reference", "reset"],
    number: int,
    reason: str,
    *,
    reference: int | None = None,
    anchors: list[int] | None = None,
    ranks: tuple[int, int, int] = (0, 0, 0),
) -> ReferenceAlignment | ResetAlignment:
    anchor_ids = anchors or []
    if status == "reference":
        ref_out: ReferenceAlignment = {
            "method": ALIGNMENT_METHOD, "status": "reference", "quality": "reference",
            "reason": reason, "reference_congress": None, "root_congress": number,
            "segment_id": number, "anchor_ids": anchor_ids, "anchor_count": len(anchor_ids),
            "source_rank": ranks[0], "target_rank": ranks[1], "cross_rank": ranks[2],
            "rotation": [[1.0, 0.0], [0.0, 1.0]], "translation": [0.0, 0.0], "scale": 1.0,
            "residual_before": None, "residual_after": None, "relative_residual": None,
            "minimum_anchors": MINIMUM_ANCHORS,
            "weak_relative_residual_threshold": WEAK_RELATIVE_RESIDUAL,
            "rank_relative_tolerance": RANK_RELATIVE_TOLERANCE,
        }
        return ref_out
    reset_out: ResetAlignment = {
        "method": ALIGNMENT_METHOD, "status": "reset", "quality": "reset",
        "reason": reason, "reference_congress": reference, "root_congress": number,
        "segment_id": number, "anchor_ids": anchor_ids, "anchor_count": len(anchor_ids),
        "source_rank": ranks[0], "target_rank": ranks[1], "cross_rank": ranks[2],
        "rotation": [[1.0, 0.0], [0.0, 1.0]], "translation": [0.0, 0.0], "scale": 1.0,
        "residual_before": None, "residual_after": None, "relative_residual": None,
        "minimum_anchors": MINIMUM_ANCHORS,
        "weak_relative_residual_threshold": WEAK_RELATIVE_RESIDUAL,
        "rank_relative_tolerance": RANK_RELATIVE_TOLERANCE,
    }
    return reset_out


def _fit_adjacent(
    number: int,
    raw: dict[int, FloatArray],
    previous: CongressPayload | None,
) -> tuple[AlignmentResult, FloatArray, FloatArray]:
    eye = np.eye(2, dtype=np.float64)
    zeros = np.zeros(2, dtype=np.float64)
    if previous is None:
        return _reset_alignment("reference", number, "First published Congress establishes this segment's reference frame."), eye, zeros

    prev_num = int(previous["congress"])
    if number != prev_num + 1:
        return _reset_alignment("reset", number, "Gap in published Congresses; a new reference segment begins."), eye, zeros

    target = _coords(previous, aligned=True)
    anchors = sorted(set(raw) & set(target))
    if len(anchors) < MINIMUM_ANCHORS:
        return _reset_alignment("reset", number, "Fewer than three shared eligible senators; a new reference segment begins.", reference=prev_num, anchors=anchors), eye, zeros

    src = np.array([raw[i] for i in anchors], dtype=np.float64)
    dst = np.array([target[i] for i in anchors], dtype=np.float64)
    src_mean, dst_mean = src.mean(axis=0), dst.mean(axis=0)
    src_c, dst_c = src - src_mean, dst - dst_mean
    ranks = (_rank(src_c), _rank(dst_c), _rank(src_c.T @ dst_c))
    if min(ranks) < 2:
        return _reset_alignment("reset", number, "Shared-member geometry is rank deficient; a new reference segment begins.", reference=prev_num, anchors=anchors, ranks=ranks), eye, zeros

    rotation_raw, _ = orthogonal_procrustes(src_c, dst_c)
    rotation = np.asarray(rotation_raw, dtype=np.float64)
    translation = np.asarray(dst_mean - src_mean @ rotation, dtype=np.float64)
    res_before = _rms(src - dst)
    res_after = _rms(src @ rotation + translation - dst)
    rel_res = res_after / _rms(dst_c)
    root = previous["alignment"]["root_congress"]
    quality: Literal["ok", "weak"] = "weak" if rel_res > WEAK_RELATIVE_RESIDUAL else "ok"
    reason = "Large shared-member residual; interpret this link cautiously." if quality == "weak" else "Aligned to the previous Congress using shared eligible senators."
    aligned: AlignedResult = {
        "method": ALIGNMENT_METHOD,
        "status": "aligned",
        "quality": quality,
        "reason": reason,
        "reference_congress": prev_num,
        "root_congress": root,
        "segment_id": root,
        "anchor_ids": anchors,
        "anchor_count": len(anchors),
        "source_rank": ranks[0],
        "target_rank": ranks[1],
        "cross_rank": ranks[2],
        "rotation": rotation.tolist(),
        "translation": translation.tolist(),
        "scale": 1.0,
        "residual_before": res_before,
        "residual_after": res_after,
        "relative_residual": rel_res,
        "minimum_anchors": MINIMUM_ANCHORS,
        "weak_relative_residual_threshold": WEAK_RELATIVE_RESIDUAL,
        "rank_relative_tolerance": RANK_RELATIVE_TOLERANCE,
    }
    return aligned, rotation, translation


def align_congresses(congresses: Iterable[CongressPayload]) -> list[CongressPayload]:
    ordered = sorted(deepcopy(list(congresses)), key=lambda row: int(row["congress"]))
    if len({int(row["congress"]) for row in ordered}) != len(ordered):
        raise ValueError("Cannot align duplicate Congress numbers.")
    previous: CongressPayload | None = None
    for current in ordered:
        raw = _coords(current)
        alignment, rotation, translation = _fit_adjacent(int(current["congress"]), raw, previous)
        for node in current["nodes"]:
            ax, ay = raw[int(node["id"])] @ rotation + translation
            node["aligned_x"], node["aligned_y"] = float(ax), float(ay)
        current["alignment"] = alignment
        previous = current
    return ordered
