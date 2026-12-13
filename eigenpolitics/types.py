"""Strict data contracts and discriminated unions for the Senate pipeline."""

from __future__ import annotations

from typing import Literal, NotRequired, TypedDict

DataKind = Literal["votes", "members", "rollcalls"]


class SourceMeta(TypedDict):
    url: str
    fetched_at: str
    sha256: str
    bytes: int
    source_last_modified: str | None
    cache_used: NotRequired[bool]


class ExcludedMember(TypedDict):
    id: int
    name: str
    reason: str
    votes_cast: NotRequired[int]
    participation_rate: NotRequired[float]
    source_rollcall_denominator: NotRequired[int]
    effective_minimum_votes: NotRequired[int]


class NodeRecord(TypedDict):
    id: int
    name: str
    party: str
    party_code: int
    state: str
    x: float
    y: float
    betweenness: float
    votes_cast: int
    participation_rate: float
    aligned_x: NotRequired[float]
    aligned_y: NotRequired[float]


class EdgeRecord(TypedDict):
    source: int
    target: int
    weight: float


class _AlignmentBase(TypedDict):
    method: str
    reason: str
    root_congress: int
    segment_id: int
    anchor_ids: list[int]
    anchor_count: int
    source_rank: int
    target_rank: int
    cross_rank: int
    rotation: list[list[float]]
    translation: list[float]
    scale: float
    minimum_anchors: int
    weak_relative_residual_threshold: float
    rank_relative_tolerance: float


class ReferenceAlignment(_AlignmentBase):
    status: Literal["reference"]
    quality: Literal["reference"]
    reference_congress: None
    residual_before: None
    residual_after: None
    relative_residual: None


class ResetAlignment(_AlignmentBase):
    status: Literal["reset"]
    quality: Literal["reset"]
    reference_congress: int | None
    residual_before: None
    residual_after: None
    relative_residual: None


class AlignedResult(_AlignmentBase):
    status: Literal["aligned"]
    quality: Literal["ok", "weak"]
    reference_congress: int
    residual_before: float
    residual_after: float
    relative_residual: float


AlignmentResult = ReferenceAlignment | ResetAlignment | AlignedResult


class Provenance(TypedDict, total=False):
    sources: dict[str, SourceMeta]
    generated_at: str
    methodology_version: str
    source_rollcalls: int
    source_rollcall_denominator: int
    effective_minimum_votes: int
    excluded_members: list[ExcludedMember]
    parameters: dict[str, str | int | float]


class CongressSummary(TypedDict):
    congress: int
    start_year: int
    end_year: int
    members: int
    rollcalls: int
    last_vote_date: str
    fiedler_value: float
    sweep_conductance: float
    cross_aisle_walk_prob: float
    mean_betweenness: float
    max_betweenness: float
    gini_betweenness: float
    data_file: str


class CongressPayload(CongressSummary):
    schema_version: int
    methodology_version: str
    eigenvalues: list[float]
    cheeger_lower_bound: float
    cheeger_upper_bound: float
    spectral_components: int
    threshold_components: int
    sweep_partition: list[int]
    nodes: list[NodeRecord]
    edges: list[EdgeRecord]
    provenance: Provenance
    alignment: NotRequired[AlignmentResult]
