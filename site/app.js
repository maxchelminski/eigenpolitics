// @ts-check
"use strict";

/**
 * @typedef {"spectral" | "aligned" | "network" | "brokerage"} ViewMode
 * @typedef {"fiedler_value" | "cross_aisle_walk_prob" | "sweep_conductance" | "mean_betweenness" | "gini_betweenness"} HistoryMetric
 * @typedef {{ id: number, name: string, party: string, party_code: number, state: string, x: number, y: number, aligned_x: number, aligned_y: number, betweenness: number, votes_cast: number, participation_rate: number }} NodeRecord
 * @typedef {{ source: number, target: number, weight: number }} EdgeRecord
 * @typedef {{ id: number, name: string, reason: string }} ExcludedMember
 * @typedef {{ status: "reference" | "reset", quality: "reference" | "reset", reason: string, segment_id: number, root_congress: number, reference_congress: number | null, anchor_ids: number[], anchor_count: number, residual_before: null, residual_after: null, relative_residual: null } | { status: "aligned", quality: "ok" | "weak", reason: string, segment_id: number, root_congress: number, reference_congress: number, anchor_ids: number[], anchor_count: number, residual_before: number, residual_after: number, relative_residual: number }} AlignmentInfo
 * @typedef {{ congress: number, start_year: number, end_year: number, members: number, rollcalls: number, last_vote_date: string, fiedler_value: number, sweep_conductance: number, cross_aisle_walk_prob?: number, mean_betweenness: number, max_betweenness: number, gini_betweenness: number, data_file: string }} CongressSummary
 * @typedef {CongressSummary & { schema_version: number, methodology_version: string, sweep_partition: number[], nodes: NodeRecord[], edges: EdgeRecord[], alignment: AlignmentInfo, provenance?: { excluded_members?: ExcludedMember[] } }} CongressData
 * @typedef {{ schema_version: number, generated_at: string, methodology_version: string, axis_bounds?: { x?: number[], y?: number[], betweenness?: number[] }, aligned_axis_bounds?: { x?: number[], y?: number[] }, congresses: CongressSummary[] }} Manifest
 * @typedef {{ k: number, x: number, y: number }} Viewport
 * @typedef {{ kind: "none" } | { kind: "active", congress: number, steps: number, path: NodeRecord[], crossFlags: boolean[], shownStep: number, firstCrossStep: number | null, targetLabel: string, exactProb: number, expectedSteps: number, chamberProb: number, uniqueCount: number }} WalkState
 * @typedef {{ kind: "none" } | { kind: "selected", id: number, name: string, walk: WalkState }} SelectionState
 * @typedef {{ kind: "none" } | { kind: "loading" } | { kind: "unavailable" } | { kind: "ready", data: CongressData }} PredecessorState
 * @typedef {{ to: number, prob: number, cum: number }} TransitionEdge
 * @typedef {{ nodes: NodeRecord[], n: number, idToIndex: Map<number, number>, transitions: TransitionEdge[][], hasBoth: boolean, sweepSet: Set<number>, cache: Map<string, Float64Array>, chamberCache: Map<number, number> }} WalkModel
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const DEFAULT_WALK_STEPS = 10;
const WALK_PRESETS = [5, 10, 20, 30];
/** @type {Record<number, string>} */
const PALETTE = { 100: "#528bb0", 200: "#cb785b", 328: "#9a9468", 1: "#9c8259", 9: "#70966c", 13: "#70966c", 22: "#b2934f", 29: "#c5a54f", 37: "#9786ad", 46: "#4e9691", 112: "#778aaf", 370: "#979659", 380: "#b6819d" };

/** @type {Record<HistoryMetric, { title: string, desc: string, label: string, percent: boolean }>} */
const METRICS = {
  fiedler_value: { title: "How connected is the chamber?", desc: "Lower λ₂ indicates a sharper bottleneck in the weighted voting graph.", label: "Normalized Laplacian · λ₂", percent: false },
  cross_aisle_walk_prob: { title: "How likely is a bill walk to cross the aisle?", desc: "Exact probability that a 10-step random walk (P = D⁻¹W on ties ≥ 0.5) reaches the opposite party or bloc.", label: "Cross-aisle walk probability (10 steps)", percent: true },
  sweep_conductance: { title: "How clean is the main divide?", desc: "Share of voting-tie weight crossing the best spectral cut (upper bound on the Cheeger constant).", label: "Fiedler sweep conductance", percent: false },
  mean_betweenness: { title: "How much brokerage exists?", desc: "Mean shortest-path betweenness on the thresholded voting graph (ties ≥ 0.5).", label: "Mean betweenness", percent: false },
  gini_betweenness: { title: "How concentrated is brokerage?", desc: "Higher Gini indicates brokerage is concentrated in fewer senators.", label: "Gini coefficient", percent: false },
};

/** @type {Record<ViewMode, { title: string, desc: string, note: string }>} */
const VIEWS = {
  spectral: { title: "Laplacian embedding", desc: "Each point is a senator positioned by the normalized Laplacian’s first two non-trivial eigenvectors (v₂, v₃). Party colors are applied after computation.", note: "" },
  aligned: { title: "Tracking senators across terms", desc: "Rigid Procrustes alignment links each Congress to the previous one using continuing senators. Select a senator and scrub the timeline to trace relative movement.", note: "" },
  network: { title: "Strong voting ties", desc: "Lines connect senator pairs whose transformed voting correlation meets the display threshold. Positions match the raw Geometry view.", note: "This slider filters displayed ties only. Spectral metrics use the full graph; brokerage and random walks use ties ≥ 0.5." },
  brokerage: { title: "Who lies on the shortest paths?", desc: "Vertical position shows weighted shortest-path betweenness on ties ≥ 0.5. Higher scores identify structural bridges between voting blocs.", note: "Missing and non-service votes are encoded as zero, which can inflate brokerage for brief terms. Check record coverage before interpreting high scores." },
};

const state = {
  /** @type {Manifest | null} */ index: null,
  /** @type {CongressData | null} */ data: null,
  /** @type {ViewMode} */ view: "spectral",
  /** @type {Partial<Record<ViewMode, Viewport>>} */ zoom: {},
  /** @type {SelectionState} */ selection: { kind: "none" },
  /** @type {PredecessorState} */ previous: { kind: "none" },
  query: "",
  threshold: 0.8,
  request: 0,
  target: /** @type {number | null} */ (null),
  /** @type {Map<string, CongressData>} */ cache: new Map(),
  /** @type {Map<string, Promise<CongressData>>} */ pending: new Map(),
  generation: 0,
  axes: { x: [-1, 1], y: [-1, 1], betweenness: [0, 1], aligned_x: [-1, 1], aligned_y: [-1, 1] },
  walkSteps: DEFAULT_WALK_STEPS,
  walkTimer: /** @type {number | null} */ (null),
  bench96: /** @type {CongressData | null} */ (null),
  bench96Loading: false,
};

/** @type {WeakMap<CongressData, WalkModel>} */
const walkModels = new WeakMap();
let chartSeq = 0;
let toastTimer = /** @type {number | null} */ (null);

/** @param {string} sel @returns {HTMLElement} */
function $(sel) {
  const node = document.querySelector(sel);
  if (!(node instanceof HTMLElement)) throw new Error(`Missing DOM element: ${sel}`);
  return node;
}
/** @template {keyof SVGElementTagNameMap} K @param {K} tag @param {Record<string, string | number | boolean>} [attrs] @param {string | null} [text] */
function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== null) node.textContent = text;
  return node;
}
/** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls = "", text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
/** @param {number | null | undefined} v */
const fmt = (v, d = 3) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : "—");
/** @param {number | null | undefined} v */
const pct = (v, d = 1) => (typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : "—");
/** @param {number | null | undefined} v */
const num = (v) => Number(v || 0).toLocaleString("en-US");
/** @param {number} v */
const ord = (v) => { const t = v % 100; return `${v}${t >= 11 && t <= 13 ? "th" : (["th", "st", "nd", "rd"][v % 10] ?? "th")}`; };
/** @param {{ start_year: number, end_year: number }} d */
const span = (d) => `${d.start_year}–${String(d.end_year).slice(-2)}`;
/** @param {NodeRecord} n */
const colorOf = (n) => PALETTE[n.party_code] ?? "#87988a";
/** @param {NodeRecord} n */
const partyTag = (n) => (n.party_code === 100 ? "D" : n.party_code === 200 ? "R" : n.party_code === 328 ? "I" : (n.party[0] ?? "?"));
/** @param {string} name */
const surnameOf = (name) => (name.split(", ")[0] ?? name).toLowerCase().replace(/(^|[-\s])\S/g, c => c.toUpperCase());
/** @param {string} name */
const prettyName = (name) => {
  const parts = name.split(", ");
  return parts.length < 2 ? name : `${parts.slice(1).join(", ")} ${surnameOf(name)}`;
};
/** @param {string | null | undefined} value */
const dateLabel = (value) => {
  if (!value) return "unavailable";
  const d = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
};
/** @param {number} value */
const fmtSteps = (value) => (Number.isFinite(value) ? `${value.toFixed(1)} steps` : "∞ (trapped)");
/** @param {string} msg */
function toast(msg) {
  const box = $("#toast");
  box.textContent = msg;
  box.hidden = false;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { box.hidden = true; }, 5000);
}
/** @param {string} path @returns {Promise<any>} */
async function readJSON(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`Could not load ${path} (HTTP ${res.status}).`);
  return res.json();
}
/** @param {string} value */
function safeDataPath(value) {
  if (!/^congresses\/\d+\.json$/.test(value)) throw new Error("Invalid data path in manifest.");
  return `data/${value}`;
}

/* ---------- Random Walk Laplacian (P = D^-1 W = I - L_rw) ---------- */

/** @param {CongressData} data @returns {WalkModel} */
function walkModelFor(data) {
  const cached = walkModels.get(data);
  if (cached) return cached;
  const { nodes } = data;
  const n = nodes.length;
  /** @type {Map<number, number>} */
  const idToIndex = new Map(nodes.map((node, i) => [node.id, i]));
  /** @type {{ to: number, weight: number }[][]} */
  const adj = Array.from({ length: n }, () => []);
  const deg = new Float64Array(n);
  for (const e of data.edges) {
    const u = idToIndex.get(e.source), v = idToIndex.get(e.target);
    if (u === undefined || v === undefined || u === v || !(e.weight > 0)) continue;
    adj[u]?.push({ to: v, weight: e.weight });
    adj[v]?.push({ to: u, weight: e.weight });
    deg[u] = (deg[u] ?? 0) + e.weight;
    deg[v] = (deg[v] ?? 0) + e.weight;
  }
  const transitions = adj.map((list, i) => {
    const d = deg[i] ?? 0;
    if (!(d > 0)) return [{ to: i, prob: 1, cum: 1 }];
    let acc = 0;
    return list.map((item, k) => {
      const prob = item.weight / d;
      acc += prob;
      return { to: item.to, prob, cum: k === list.length - 1 ? 1 : acc };
    });
  });
  const hasBoth = nodes.some(x => x.party_code === 100) && nodes.some(x => x.party_code === 200);
  const model = { nodes, n, idToIndex, transitions, hasBoth, sweepSet: new Set(data.sweep_partition), cache: new Map(), chamberCache: new Map() };
  walkModels.set(data, model);
  return model;
}

/** @param {WalkModel} model @param {number} srcIdx */
function targetMaskFor(model, srcIdx) {
  const src = model.nodes[srcIdx];
  const mask = new Uint8Array(model.n);
  if (!src) return { key: "empty", mask, label: "the opposite bloc" };
  if (model.hasBoth && (src.party_code === 100 || src.party_code === 200)) {
    const opp = src.party_code === 100 ? 200 : 100;
    for (let i = 0; i < model.n; i++) if (model.nodes[i]?.party_code === opp) mask[i] = 1;
    return { key: opp === 200 ? "rep" : "dem", mask, label: opp === 200 ? "a Republican" : "a Democrat" };
  }
  const inSweep = model.sweepSet.has(src.id);
  let rep = 0, dem = 0, tot = 0;
  for (let i = 0; i < model.n; i++) {
    const node = model.nodes[i];
    if (node && model.sweepSet.has(node.id) !== inSweep) {
      mask[i] = 1; tot++;
      if (node.party_code === 200) rep++;
      if (node.party_code === 100) dem++;
    }
  }
  const label = tot > 0 && rep / tot > 0.85 ? "a Republican" : tot > 0 && dem / tot > 0.85 ? "a Democrat" : "the opposite bloc";
  return { key: inSweep ? "s0" : "s1", mask, label };
}

/** @param {WalkModel} model @param {string} key @param {Uint8Array} mask @param {number} steps */
function hitProbVector(model, key, mask, steps) {
  const ck = `p:${key}:${steps}`;
  const found = model.cache.get(ck);
  if (found) return found;
  let dp = Float64Array.from(mask, v => (v ? 1 : 0));
  let next = new Float64Array(model.n);
  for (let s = 0; s < steps; s++) {
    for (let i = 0; i < model.n; i++) {
      if (mask[i]) { next[i] = 1; continue; }
      let sum = 0;
      for (const e of model.transitions[i] ?? []) sum += e.prob * (dp[e.to] ?? 0);
      next[i] = sum;
    }
    [dp, next] = [next, dp];
  }
  model.cache.set(ck, dp);
  return dp;
}

/** @param {Float64Array[]} A @param {Float64Array} b */
function solveLinear(A, b) {
  const m = b.length;
  for (let col = 0; col < m; col++) {
    let piv = col, best = Math.abs(A[col]?.[col] ?? 0);
    for (let r = col + 1; r < m; r++) {
      const v = Math.abs(A[r]?.[col] ?? 0);
      if (v > best) { best = v; piv = r; }
    }
    if (best < 1e-12) return null;
    if (piv !== col) {
      const tr = A[col], pr = A[piv];
      if (tr && pr) { A[col] = pr; A[piv] = tr; }
      const tb = b[col] ?? 0; b[col] = b[piv] ?? 0; b[piv] = tb;
    }
    const pivRow = A[col];
    const diag = pivRow?.[col] ?? 1;
    for (let r = col + 1; r < m; r++) {
      const row = A[r];
      if (!row || !pivRow) continue;
      const f = (row[col] ?? 0) / diag;
      if (f === 0) continue;
      for (let k = col + 1; k < m; k++) row[k] = (row[k] ?? 0) - f * (pivRow[k] ?? 0);
      b[r] = (b[r] ?? 0) - f * (b[col] ?? 0);
    }
  }
  const x = new Float64Array(m);
  for (let r = m - 1; r >= 0; r--) {
    const row = A[r];
    if (!row) continue;
    let sum = b[r] ?? 0;
    for (let k = r + 1; k < m; k++) sum -= (row[k] ?? 0) * (x[k] ?? 0);
    x[r] = sum / (row[r] ?? 1);
  }
  return x;
}

/** @param {WalkModel} model @param {string} key @param {Uint8Array} mask */
function expectedHitVector(model, key, mask) {
  const ck = `h:${key}`;
  const found = model.cache.get(ck);
  if (found) return found;
  const reach = new Uint8Array(mask);
  /** @type {number[]} */
  const q = [];
  for (let i = 0; i < model.n; i++) if (mask[i]) q.push(i);
  for (let head = 0; head < q.length; head++) {
    const cur = q[head];
    if (cur === undefined) continue;
    for (const e of model.transitions[cur] ?? []) {
      if (!reach[e.to]) { reach[e.to] = 1; q.push(e.to); }
    }
  }
  const h = new Float64Array(model.n).fill(Infinity);
  /** @type {number[]} */
  const solveIds = [];
  const local = new Int32Array(model.n).fill(-1);
  for (let i = 0; i < model.n; i++) {
    if (mask[i]) { h[i] = 0; continue; }
    if (reach[i]) { local[i] = solveIds.length; solveIds.push(i); }
  }
  if (solveIds.length > 0) {
    const A = solveIds.map((u, r) => {
      const row = new Float64Array(solveIds.length);
      row[r] = 1;
      for (const e of model.transitions[u] ?? []) {
        const c = local[e.to] ?? -1;
        if (c !== -1) row[c] = (row[c] ?? 0) - e.prob;
      }
      return row;
    });
    const sol = solveLinear(A, new Float64Array(solveIds.length).fill(1));
    if (sol) solveIds.forEach((u, r) => { const v = sol[r] ?? Infinity; h[u] = v >= 0 ? v : Infinity; });
  }
  model.cache.set(ck, h);
  return h;
}

/** @param {CongressData} data @param {number} steps */
function chamberCrossProb(data, steps) {
  if (steps === DEFAULT_WALK_STEPS && typeof data.cross_aisle_walk_prob === "number") return data.cross_aisle_walk_prob;
  const model = walkModelFor(data);
  const cached = model.chamberCache.get(steps);
  if (cached !== undefined) return cached;
  let sum = 0, count = 0;
  for (let i = 0; i < model.n; i++) {
    const spec = targetMaskFor(model, i);
    if (!spec.mask.some(Boolean)) continue;
    sum += hitProbVector(model, spec.key, spec.mask, steps)[i] ?? 0;
    count++;
  }
  const value = count ? Math.max(0, Math.min(1, sum / count)) : 0;
  model.chamberCache.set(steps, value);
  return value;
}

/** @param {CongressData} data @param {number} nodeId @param {number} steps */
function senatorWalkMetrics(data, nodeId, steps) {
  const model = walkModelFor(data);
  const idx = model.idToIndex.get(nodeId);
  if (idx === undefined) return { prob: 0, expectedSteps: Infinity, label: "the opposite bloc" };
  const spec = targetMaskFor(model, idx);
  if (!spec.mask.some(Boolean)) return { prob: 0, expectedSteps: Infinity, label: spec.label };
  return {
    prob: Math.max(0, Math.min(1, hitProbVector(model, spec.key, spec.mask, steps)[idx] ?? 0)),
    expectedSteps: expectedHitVector(model, spec.key, spec.mask)[idx] ?? Infinity,
    label: spec.label,
  };
}

/** @param {number} steps */
function bench96Prob(steps) {
  if (steps === DEFAULT_WALK_STEPS) {
    const s96 = state.index?.congresses.find(d => d.congress === 96);
    if (typeof s96?.cross_aisle_walk_prob === "number") return s96.cross_aisle_walk_prob;
  }
  if (state.bench96) return chamberCrossProb(state.bench96, steps);
  const s96 = state.index?.congresses.find(d => d.congress === 96);
  if (s96 && !state.bench96Loading) {
    state.bench96Loading = true;
    loadCongress(s96).then(d => { state.bench96 = d; state.bench96Loading = false; renderDetail(); })
      .catch(() => { state.bench96Loading = false; });
  }
  return null;
}

function stopWalkTimer() {
  if (state.walkTimer !== null) { clearInterval(state.walkTimer); state.walkTimer = null; }
}

/** @param {number} startId */
function simulateBillWalk(startId) {
  if (!state.data) return;
  const model = walkModelFor(state.data);
  const startIdx = model.idToIndex.get(startId);
  const startNode = startIdx !== undefined ? model.nodes[startIdx] : undefined;
  if (startIdx === undefined || !startNode) return;
  stopWalkTimer();
  const steps = Math.max(1, Math.min(50, Math.round(state.walkSteps || DEFAULT_WALK_STEPS)));
  state.walkSteps = steps;
  const spec = targetMaskFor(model, startIdx);
  const pathIdx = [startIdx];
  let cur = startIdx;
  /** @type {number | null} */
  let firstCrossStep = null;
  for (let s = 1; s <= steps; s++) {
    const row = model.transitions[cur] ?? [];
    const r = Math.random();
    const picked = row.find(e => r <= e.cum) ?? row[row.length - 1];
    cur = picked ? picked.to : cur;
    pathIdx.push(cur);
    if (firstCrossStep === null && spec.mask[cur]) firstCrossStep = s;
  }
  const path = pathIdx.map(i => model.nodes[i]).filter(/** @returns {n is NodeRecord} */ n => n !== undefined);
  const crossFlags = pathIdx.map(i => Boolean(spec.mask[i]));
  const metrics = senatorWalkMetrics(state.data, startNode.id, steps);
  const animate = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  /** @type {WalkState} */
  const walk = {
    kind: "active",
    congress: state.data.congress,
    steps,
    path,
    crossFlags,
    shownStep: animate ? 0 : steps,
    firstCrossStep,
    targetLabel: spec.label,
    exactProb: metrics.prob,
    expectedSteps: metrics.expectedSteps,
    chamberProb: chamberCrossProb(state.data, steps),
    uniqueCount: new Set(pathIdx).size,
  };
  state.selection = { kind: "selected", id: startNode.id, name: prettyName(startNode.name), walk };
  highlightPoints();
  renderDetail();
  renderWalkOverlay();
  if (animate) {
    const ms = Math.max(55, Math.min(180, Math.round(1500 / steps)));
    state.walkTimer = window.setInterval(() => {
      if (state.selection.kind !== "selected" || state.selection.walk.kind !== "active" || state.selection.walk.congress !== state.data?.congress) {
        stopWalkTimer();
        return;
      }
      state.selection.walk.shownStep++;
      renderWalkOverlay();
      if (state.selection.walk.shownStep >= state.selection.walk.steps) stopWalkTimer();
    }, ms);
  }
}

/** @param {CongressData} data */
function representativeSponsors(data) {
  /** @type {NodeRecord[]} */
  const picks = [];
  const add = (/** @type {NodeRecord | undefined} */ n) => { if (n && !picks.some(p => p.id === n.id)) picks.push(n); };
  const dems = data.nodes.filter(n => n.party_code === 100).sort((a, b) => a.x - b.x);
  const reps = data.nodes.filter(n => n.party_code === 200).sort((a, b) => a.x - b.x);
  if (dems.length && reps.length) {
    add(dems[Math.floor(dems.length / 2)]);
    add(reps[Math.floor(reps.length / 2)]);
    const bridge = [...data.nodes].sort((a, b) => (b.betweenness - a.betweenness) || (Math.abs(a.x) - Math.abs(b.x)))[0];
    add(bridge);
  } else {
    const sorted = [...data.nodes].sort((a, b) => a.x - b.x);
    add(sorted[Math.floor(sorted.length * 0.25)]);
    add(sorted[Math.floor(sorted.length * 0.5)]);
    add(sorted[Math.floor(sorted.length * 0.75)]);
  }
  return picks.slice(0, 3);
}

function launchRandomWalk() {
  const nodes = state.data?.nodes;
  if (!nodes?.length) return;
  const pick = nodes[Math.floor(Math.random() * nodes.length)];
  if (pick) simulateBillWalk(pick.id);
}

async function compareWalkIn96th() {
  const sel = state.selection;
  const prefParty = sel.kind === "selected" ? state.data?.nodes.find(n => n.id === sel.id)?.party_code : undefined;
  const steps = state.walkSteps;
  await selectCongress(96);
  if (!state.data || state.data.congress !== 96) return;
  state.walkSteps = steps;
  const pool = state.data.nodes.filter(n => n.party_code === prefParty);
  const list = (pool.length ? pool : state.data.nodes).slice().sort((a, b) => a.x - b.x);
  const pick = list[Math.floor(list.length / 2)];
  if (pick) simulateBillWalk(pick.id);
}

/* ---------- Data Loading & State Transitions ---------- */

/** @param {CongressSummary} summary @returns {Promise<CongressData>} */
async function loadCongress(summary) {
  const gen = state.generation, key = `${gen}:${summary.congress}`;
  const cached = state.cache.get(key);
  if (cached) return cached;
  let pending = state.pending.get(key);
  if (!pending) {
    pending = readJSON(safeDataPath(summary.data_file)).then(/** @param {CongressData} data */ data => {
      if (!Array.isArray(data.nodes) || !data.nodes.length) throw new Error("Congress snapshot has no analyzed members.");
      if (!data.alignment || data.nodes.some(n => !Number.isFinite(n.aligned_x) || !Number.isFinite(n.aligned_y))) {
        throw new Error("Congress snapshot contains incomplete alignment data.");
      }
      const merged = { ...summary, ...data };
      if (gen === state.generation) state.cache.set(key, merged);
      return merged;
    }).finally(() => state.pending.delete(key));
    state.pending.set(key, pending);
  }
  return pending;
}

/** @param {Manifest} index */
function setFixedAxes(index) {
  const ok = (/** @type {number[] | undefined} */ a) => Array.isArray(a) && a.length === 2 && Number.isFinite(a[0]) && Number.isFinite(a[1]) && (a[0] ?? 0) < (a[1] ?? 0);
  state.axes = {
    x: ok(index.axis_bounds?.x) ? /** @type {number[]} */ (index.axis_bounds?.x) : [-1, 1],
    y: ok(index.axis_bounds?.y) ? /** @type {number[]} */ (index.axis_bounds?.y) : [-1, 1],
    betweenness: ok(index.axis_bounds?.betweenness) ? /** @type {number[]} */ (index.axis_bounds?.betweenness) : [0, 1],
    aligned_x: ok(index.aligned_axis_bounds?.x) ? /** @type {number[]} */ (index.aligned_axis_bounds?.x) : [-1, 1],
    aligned_y: ok(index.aligned_axis_bounds?.y) ? /** @type {number[]} */ (index.aligned_axis_bounds?.y) : [-1, 1],
  };
}

/** @param {number} congress */
async function selectCongress(congress, updateURL = true) {
  const summary = state.index?.congresses.find(d => d.congress === Number(congress));
  if (!summary) return;
  const req = ++state.request;
  $("#workspace").setAttribute("aria-busy", "true");
  syncTimeline(summary);
  $("#timeline-status").textContent = `Loading ${ord(summary.congress)}…`;
  try {
    const data = await loadCongress(summary);
    if (req !== state.request) return;
    stopWalkTimer();
    if (state.selection.kind === "selected") state.selection = { ...state.selection, walk: { kind: "none" } };
    state.data = data;
    state.previous = data.alignment.status === "aligned" ? { kind: "loading" } : { kind: "none" };
    state.query = "";
    /** @type {HTMLInputElement} */ ($("#senator-search")).value = "";
    $("#load-error").hidden = true;
    if (updateURL) {
      const url = new URL(location.href);
      url.searchParams.set("congress", String(summary.congress));
      history.replaceState(null, "", url);
    }
    renderAll();
    loadPreviousCongress(data, req);
  } catch (err) {
    if (req !== state.request) return;
    $("#load-error").textContent = `${err instanceof Error ? err.message : String(err)} Refresh the data snapshot and reload.`;
    $("#load-error").hidden = false;
    if (state.data) {
      syncTimeline(state.data);
      if (state.previous.kind === "loading") loadPreviousCongress(state.data, req);
    }
  } finally {
    if (req === state.request) {
      $("#workspace").setAttribute("aria-busy", "false");
      $("#timeline-status").textContent = "";
    }
  }
}

/** @param {CongressData} current @param {number} req */
async function loadPreviousCongress(current, req) {
  if (current.alignment.status !== "aligned") return;
  const prevSummary = state.index?.congresses.find(d => d.congress === current.alignment.reference_congress);
  if (!prevSummary) { state.previous = { kind: "unavailable" }; renderDetail(); return; }
  try {
    const prev = await loadCongress(prevSummary);
    if (state.data !== current || req !== state.request) return;
    state.previous = { kind: "ready", data: prev };
  } catch {
    if (state.data !== current || req !== state.request) return;
    state.previous = { kind: "unavailable" };
  }
  renderDetail();
  renderMemberTrail();
}

/** @param {NodeRecord} node */
function selectMember(node) {
  stopWalkTimer();
  const same = state.selection.kind === "selected" && state.selection.id === node.id;
  state.selection = { kind: "selected", id: node.id, name: prettyName(node.name), walk: same && state.selection.kind === "selected" ? state.selection.walk : { kind: "none" } };
  renderDetail();
  highlightPoints();
  renderWalkOverlay();
}

function clearSelection() {
  stopWalkTimer();
  state.selection = { kind: "none" };
  renderDetail();
  highlightPoints();
  renderWalkOverlay();
}

/* ---------- Chart Geometry, Zoom & Pan ---------- */

/** @param {ViewMode} view @returns {[number[], number[]]} */
const boundsFor = (view) => [
  view === "aligned" ? state.axes.aligned_x : state.axes.x,
  view === "brokerage" ? state.axes.betweenness : view === "aligned" ? state.axes.aligned_y : state.axes.y,
];
const viewportFor = (view = state.view) => state.zoom[view] ?? { k: 1, x: 0.5, y: 0.5 };
/** @param {Viewport} vp @returns {Viewport} */
function clampViewport(vp) {
  const k = Math.max(1, Math.min(8, vp.k)), half = 0.5 / k;
  const clamp = (/** @type {number} */ v) => Math.max(half, Math.min(1 - half, v));
  return { k, x: clamp(vp.x), y: clamp(vp.y) };
}
/** @param {ViewMode} view @returns {[[number, number], [number, number]]} */
function visibleBounds(view) {
  const { k, x, y } = viewportFor(view);
  const [xb, yb] = boundsFor(view);
  const project = (/** @type {number[]} */ b, /** @type {number} */ c) => {
    const lo = b[0] ?? -1, hi = b[1] ?? 1, s = hi - lo;
    return /** @type {[number, number]} */ ([lo + (c - 0.5 / k) * s, lo + (c + 0.5 / k) * s]);
  };
  return [project(xb, x), project(yb, y)];
}
/** @param {NodeRecord} node @param {ViewMode} [view] */
const coordsOf = (node, view = state.view) => ({
  x: view === "aligned" ? node.aligned_x : node.x,
  y: view === "brokerage" ? node.betweenness : view === "aligned" ? node.aligned_y : node.y,
});
/** @param {SVGSVGElement} svg */
function projector(svg) {
  const d = svg.dataset;
  const l = Number(d.plotLeft), r = Number(d.plotRight), t = Number(d.plotTop), b = Number(d.plotBottom);
  const x0 = Number(d.xMin), x1 = Number(d.xMax), y0 = Number(d.yMin), y1 = Number(d.yMax);
  return {
    l, r, t, b,
    sx: (/** @type {number} */ v) => l + ((v - x0) / (x1 - x0)) * (r - l),
    sy: (/** @type {number} */ v) => b - ((v - y0) / (y1 - y0)) * (b - t),
  };
}
/** @param {NodeRecord} node */
const matchesQuery = (node) => !state.query || `${node.name} ${prettyName(node.name)} ${node.state} ${node.party}`.toLowerCase().includes(state.query);

/** @param {CongressData} data */
function buildScatter(data, interactive = true) {
  const mobile = window.innerWidth < 760;
  const hostW = $("#main-chart").clientWidth;
  const width = mobile ? 400 : Math.round(Math.max(760, hostW || 960));
  const height = mobile ? 300 : Math.max(195, Math.min(340, Math.round(window.innerHeight - 445)));
  const m = { l: mobile ? 54 : 62, r: 22, t: 14, b: 42 };
  const [xb, yb] = visibleBounds(state.view);
  const sx = (/** @type {number} */ v) => m.l + ((v - xb[0]) / (xb[1] - xb[0])) * (width - m.l - m.r);
  const sy = (/** @type {number} */ v) => height - m.b - ((v - yb[0]) / (yb[1] - yb[0])) * (height - m.t - m.b);
  const aligned = state.view === "aligned";

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`, role: "group", tabindex: 0,
    "aria-label": `${ord(data.congress)} Senate ${state.view} chart`,
    "data-aligned": aligned, "data-zoom": viewportFor().k,
    "data-x-min": xb[0], "data-x-max": xb[1], "data-y-min": yb[0], "data-y-max": yb[1],
    "data-plot-left": m.l, "data-plot-right": width - m.r, "data-plot-top": m.t, "data-plot-bottom": height - m.b,
  });
  const clipId = `plot-clip-${++chartSeq}`;
  const rect = { x: m.l, y: m.t, width: width - m.l - m.r, height: height - m.t - m.b };
  const defs = svgEl("defs");
  const clip = svgEl("clipPath", { id: clipId });
  clip.append(svgEl("rect", rect));
  defs.append(clip);
  svg.append(defs, svgEl("rect", { ...rect, class: "plot-hit-area", fill: "transparent" }));

  for (let i = 0; i <= 4; i++) {
    const x = xb[0] + (i * (xb[1] - xb[0])) / 4, y = yb[0] + (i * (yb[1] - yb[0])) / 4;
    svg.append(
      svgEl("line", { x1: sx(x), x2: sx(x), y1: m.t, y2: height - m.b, class: "chart-grid" }),
      svgEl("line", { x1: m.l, x2: width - m.r, y1: sy(y), y2: sy(y), class: "chart-grid" }),
      svgEl("text", { x: sx(x), y: height - m.b + 17, "text-anchor": "middle", class: "chart-tick" }, fmt(x, 2)),
      svgEl("text", { x: m.l - 10, y: sy(y) + 4, "text-anchor": "end", class: "chart-tick" }, fmt(y, state.view === "brokerage" ? 3 : 2)),
    );
  }
  svg.append(
    svgEl("text", { x: (width + m.l) / 2, y: height - 5, "text-anchor": "middle", class: "chart-label" }, aligned ? "Aligned spectral axis 1" : "Fiedler coordinate · v₂"),
    svgEl("text", { transform: `translate(14,${(height - m.b + m.t) / 2}) rotate(-90)`, "text-anchor": "middle", class: "chart-label" }, state.view === "brokerage" ? "Betweenness centrality" : aligned ? "Aligned spectral axis 2" : "Secondary coordinate · v₃"),
  );

  const plot = svgEl("g", { class: "plot-content", "clip-path": `url(#${clipId})` });
  svg.append(plot);
  plot.append(
    svgEl("line", { x1: sx(0), x2: sx(0), y1: m.t, y2: height - m.b, class: "chart-zero" }),
    svgEl("line", { x1: m.l, x2: width - m.r, y1: sy(0), y2: sy(0), class: "chart-zero" }),
  );

  if (state.view === "network") {
    const byId = new Map(data.nodes.map(n => [n.id, coordsOf(n)]));
    const edges = data.edges.filter(e => e.weight >= state.threshold);
    const op = state.query ? 0.04 : Math.max(0.035, 0.18 - edges.length / 40000);
    for (const e of edges) {
      const a = byId.get(e.source), b = byId.get(e.target);
      if (a && b) plot.append(svgEl("line", { x1: sx(a.x), y1: sy(a.y), x2: sx(b.x), y2: sy(b.y), stroke: "#688774", "stroke-width": 0.75, opacity: op }));
    }
    $("#edge-count").textContent = `${num(edges.length)} visible ties`;
  }

  for (const node of data.nodes) {
    const { x, y } = coordsOf(node);
    const selected = state.selection.kind === "selected" && state.selection.id === node.id;
    const inFrame = x >= xb[0] && x <= xb[1] && y >= yb[0] && y <= yb[1];
    const circle = svgEl("circle", {
      cx: sx(x), cy: sy(y), r: mobile ? 4.3 : 5.1, fill: colorOf(node),
      class: `point${!matchesQuery(node) ? " dim" : ""}${selected ? " selected" : ""}`,
      tabindex: inFrame ? 0 : -1, "aria-hidden": String(!inFrame), role: "button",
      "aria-label": `${prettyName(node.name)}, ${node.party}, ${node.state}`,
    });
    circle.dataset.id = String(node.id);
    circle.append(svgEl("title", {}, `${prettyName(node.name)} · ${node.party} · ${node.state}`));
    circle.addEventListener("click", () => selectMember(node));
    circle.addEventListener("focus", () => selectMember(node));
    circle.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectMember(node); } });
    plot.append(circle);
  }
  if (interactive) bindScatterNav(svg);
  return svg;
}

/** @param {SVGSVGElement} svg */
function bindScatterNav(svg) {
  /** @type {{ id: number, p: { x: number, y: number }, cx: number, cy: number, vp: Viewport, moved: boolean } | null} */
  let drag = null;
  let suppressClick = false;
  const pos = (/** @type {MouseEvent} */ e) => {
    const m = svg.getScreenCTM();
    if (!m) return null;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse()), d = svg.dataset;
    return { x: (p.x - Number(d.plotLeft)) / (Number(d.plotRight) - Number(d.plotLeft)), y: (Number(d.plotBottom) - p.y) / (Number(d.plotBottom) - Number(d.plotTop)) };
  };
  const inside = (/** @type {{ x: number, y: number } | null} */ p) => Boolean(p && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);

  svg.addEventListener("wheel", e => {
    const p = pos(e);
    if (!p || !inside(p)) return;
    e.preventDefault();
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 300 : 1);
    zoomBy(Math.exp(-Math.max(-200, Math.min(200, delta)) * 0.002), p);
  }, { passive: false });

  svg.addEventListener("pointerdown", e => {
    suppressClick = false;
    const p = pos(e);
    if (e.button !== 0 || !e.isPrimary || (e.target instanceof Element && e.target.closest(".point")) || !p || !inside(p) || viewportFor().k <= 1) return;
    e.preventDefault();
    drag = { id: e.pointerId, p, cx: e.clientX, cy: e.clientY, vp: { ...viewportFor() }, moved: false };
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", e => {
    if (!drag || drag.id !== e.pointerId) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.cx, e.clientY - drag.cy) < 4) return;
    const p = pos(e);
    if (!p) return;
    drag.moved = true;
    svg.classList.add("is-panning");
    state.zoom[state.view] = clampViewport({ k: drag.vp.k, x: drag.vp.x - (p.x - drag.p.x) / drag.vp.k, y: drag.vp.y - (p.y - drag.p.y) / drag.vp.k });
    repaintScatter();
  });
  const endDrag = (/** @type {PointerEvent} */ e) => {
    if (!drag || drag.id !== e.pointerId) return;
    suppressClick = e.type === "pointerup" && drag.moved;
    drag = null;
    svg.classList.remove("is-panning");
    if (svg.hasPointerCapture(e.pointerId)) svg.releasePointerCapture(e.pointerId);
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
  svg.addEventListener("lostpointercapture", endDrag);
  svg.addEventListener("click", e => {
    if (suppressClick) { suppressClick = false; return; }
    if (!(e.target instanceof Element && e.target.closest(".point"))) clearSelection();
  });
  svg.addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape") clearSelection();
    else if (e.key === "+" || e.key === "=") zoomBy(1.25);
    else if (e.key === "-") zoomBy(1 / 1.25);
    else if (e.key === "0") resetZoom();
    else return;
    e.preventDefault();
  });
}

function repaintScatter() {
  const svg = $("#main-chart").querySelector("svg");
  if (!svg || !state.data) return;
  const focused = svg.contains(document.activeElement);
  const fresh = buildScatter(state.data, false);
  svg.replaceChildren(...fresh.childNodes);
  for (const [k, v] of Object.entries(fresh.dataset)) svg.dataset[k] = v;
  if (focused) svg.focus({ preventScroll: true });
  highlightPoints();
  renderWalkOverlay();
  renderZoomControls();
}
/** @param {number} factor @param {{ x: number, y: number }} [anchor] */
function zoomBy(factor, anchor = { x: 0.5, y: 0.5 }) {
  if (!state.data) return;
  const old = viewportFor(), k = Math.max(1, Math.min(8, old.k * factor));
  state.zoom[state.view] = clampViewport({ k, x: old.x + (anchor.x - 0.5) * (1 / old.k - 1 / k), y: old.y + (anchor.y - 0.5) * (1 / old.k - 1 / k) });
  repaintScatter();
}
function resetZoom() { if (state.data) { delete state.zoom[state.view]; repaintScatter(); } }

/* ---------- Overlays & UI Rendering ---------- */

function renderWalkOverlay() {
  const svg = $("#main-chart").querySelector("svg");
  if (!svg) return;
  svg.querySelector("#walk-overlay")?.remove();
  const points = svg.querySelectorAll(".point");
  /** @type {WalkState} */
  const walk = state.selection.kind === "selected" ? state.selection.walk : { kind: "none" };
  if (walk.kind !== "active" || walk.congress !== state.data?.congress) {
    points.forEach(p => p.classList.remove("walk-dim", "walk-visited"));
    return;
  }
  const shown = Math.min(walk.shownStep, walk.steps);
  const visited = new Set(walk.path.slice(0, shown + 1).map(n => String(n.id)));
  points.forEach(p => {
    const hit = visited.has(/** @type {SVGElement} */ (p).dataset.id ?? "");
    p.classList.toggle("walk-dim", !hit);
    p.classList.toggle("walk-visited", hit);
  });

  const { l, r, b, sx, sy } = projector(svg);
  const plot = svg.querySelector(".plot-content");
  if (!plot) return;
  const layer = svgEl("g", { id: "walk-overlay", "pointer-events": "none", "data-steps": walk.steps, "data-shown": shown });

  for (let i = 0; i < shown; i++) {
    const n1 = walk.path[i], n2 = walk.path[i + 1];
    if (!n1 || !n2) continue;
    const p1 = coordsOf(n1), p2 = coordsOf(n2);
    const x1 = sx(p1.x), y1 = sy(p1.y), x2 = sx(p2.x), y2 = sy(p2.y);
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(20, len * 0.14) * (i % 2 === 0 ? 1 : -1);
    const cx = (x1 + x2) / 2 - (dy / len) * bend, cy = (y1 + y2) / 2 + (dx / len) * bend;
    layer.append(svgEl("path", {
      d: `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`,
      class: `walk-segment${walk.crossFlags[i] !== walk.crossFlags[i + 1] ? " cross-aisle" : ""}`,
    }));
  }

  const start = walk.path[0], cur = walk.path[shown];
  if (start) { const p = coordsOf(start); layer.append(svgEl("circle", { cx: sx(p.x), cy: sy(p.y), r: 8.5, class: "walk-start-ring" })); }
  if (walk.firstCrossStep !== null && shown >= walk.firstCrossStep) {
    const cn = walk.path[walk.firstCrossStep];
    if (cn) {
      const p = coordsOf(cn), cx = sx(p.x), cy = sy(p.y);
      layer.append(svgEl("circle", { cx, cy, r: 9.5, class: "walk-cross-halo" }));
      const lbl = svgEl("text", { x: cx, y: cy + 19 > b - 4 ? cy - 13 : cy + 19, "text-anchor": "middle", class: "walk-step-label" }, `Step ${walk.firstCrossStep}: ${surnameOf(cn.name)} (${partyTag(cn)})`);
      if (cx < l + 75) { lbl.setAttribute("x", String(cx + 10)); lbl.setAttribute("text-anchor", "start"); }
      else if (cx > r - 75) { lbl.setAttribute("x", String(cx - 10)); lbl.setAttribute("text-anchor", "end"); }
      layer.append(lbl);
    }
  }
  if (cur) { const p = coordsOf(cur); layer.append(svgEl("circle", { cx: sx(p.x), cy: sy(p.y), r: 5.5, class: "walk-token" })); }
  plot.insertBefore(layer, plot.querySelector(".point"));
}

function selectedMovement() {
  const sel = state.selection;
  if (state.view !== "aligned" || sel.kind !== "selected" || state.previous.kind !== "ready" || !state.data) return null;
  const cur = state.data, prev = state.previous.data;
  if (cur.alignment.status !== "aligned" || cur.alignment.segment_id !== prev.alignment.segment_id || !cur.alignment.anchor_ids.includes(sel.id)) return null;
  const node = cur.nodes.find(n => n.id === sel.id);
  const before = prev.nodes.find(n => n.id === sel.id);
  return node && before ? { node, before, congress: prev.congress, dx: node.aligned_x - before.aligned_x, dy: node.aligned_y - before.aligned_y } : null;
}

function renderMemberTrail() {
  const svg = $("#main-chart").querySelector("svg");
  svg?.querySelector("#member-trail")?.remove();
  const mv = selectedMovement();
  if (!svg || !mv) return;
  const { sx, sy } = projector(svg);
  const trail = svgEl("g", { id: "member-trail", "pointer-events": "none" });
  trail.append(
    svgEl("line", { class: "trail-line", x1: sx(mv.before.aligned_x), y1: sy(mv.before.aligned_y), x2: sx(mv.node.aligned_x), y2: sy(mv.node.aligned_y) }),
    svgEl("circle", { class: "trail-start", cx: sx(mv.before.aligned_x), cy: sy(mv.before.aligned_y), r: 6 }),
  );
  svg.querySelector(".plot-content")?.insertBefore(trail, svg.querySelector(".point"));
}

function highlightPoints() {
  const selId = state.selection.kind === "selected" ? String(state.selection.id) : "";
  $("#main-chart").querySelectorAll(".point").forEach(p => p.classList.toggle("selected", /** @type {SVGElement} */ (p).dataset.id === selId));
  const svg = $("#main-chart").querySelector("svg");
  svg?.querySelector(".point-label")?.remove();
  const selDot = $("#main-chart").querySelector(".point.selected");
  const sel = state.selection;
  if (svg && selDot && sel.kind === "selected" && state.data) {
    const node = state.data.nodes.find(n => n.id === sel.id);
    if (node) {
      const x = Number(selDot.getAttribute("cx")), y = Number(selDot.getAttribute("cy"));
      const lbl = svgEl("text", { x: x + 9, y: y - 11, class: "point-label", "pointer-events": "none" }, prettyName(node.name));
      if (x > svg.viewBox.baseVal.width * 0.62) { lbl.setAttribute("x", String(x - 9)); lbl.setAttribute("text-anchor", "end"); }
      svg.querySelector(".plot-content")?.append(lbl);
    }
  }
  $("#outlier-list").querySelectorAll(".outlier-button").forEach(b => b.setAttribute("aria-pressed", String(/** @type {HTMLElement} */ (b).dataset.id === selId)));
  $("#walk-nudge-button").hidden = state.selection.kind !== "none";
  renderMemberTrail();
}

function renderZoomControls() {
  const { k } = viewportFor();
  $("#zoom-level").textContent = `${Math.round(k * 100)}%`;
  /** @type {HTMLButtonElement} */ ($("#zoom-out")).disabled = k <= 1;
  /** @type {HTMLButtonElement} */ ($("#zoom-in")).disabled = k >= 8;
  /** @type {HTMLButtonElement} */ ($("#zoom-reset")).disabled = k <= 1;
  $("#plot-source").textContent = `${state.view === "aligned" ? "Shared-senator alignment" : "Raw eigenvectors"} · ${k > 1 ? "Zoom held across Congresses" : "Fixed axes"} · Scroll to zoom, drag to pan, click empty space to clear`;
}

function renderStats() {
  const d = state.data;
  if (!d) return;
  const walkProb = chamberCrossProb(d, DEFAULT_WALK_STEPS);
  const b96 = bench96Prob(DEFAULT_WALK_STEPS);
  const cards = [
    ["SPECTRAL CONNECTIVITY", fmt(d.fiedler_value), "λ₂", "2nd Laplacian eigenvalue; lower means tighter divide"],
    ["SWEEP CONDUCTANCE", fmt(d.sweep_conductance), "", "Share of tie weight crossing the main cut"],
    ["CROSS-AISLE REACH", pct(walkProb), "10 steps", d.congress === 96 || b96 === null ? "10-step Markov reach on ties ≥ 0.5" : `vs. ${pct(b96)} in 96th (1979–81) · ties ≥ 0.5`],
    ["MEAN BROKERAGE", fmt(d.mean_betweenness, 4), "", `${num(d.members)} senators · ties ≥ 0.5`],
  ];
  $("#stats").replaceChildren(...cards.map(([label, value, suffix, note]) => {
    const card = el("div", "stat");
    const main = el("div", "stat-value", value);
    if (suffix) main.append(el("small", "", suffix));
    card.append(el("div", "stat-label", label), main, el("div", "stat-note", note));
    return card;
  }));
}

function renderDetail() {
  const panel = $("#senator-detail");
  panel.replaceChildren();
  const data = state.data;
  if (!data) return;

  if (state.selection.kind === "none") {
    panel.append(el("span", "detail-label", "EXPLORE A POINT"), el("p", "", "Click a senator on the chart or search by name to inspect their record and follow them across terms."));
    const box = el("div", "walk-nudge-box");
    const cp = chamberCrossProb(data, state.walkSteps), b96 = bench96Prob(state.walkSteps);
    const blurb = data.congress === 96 || b96 === null
      ? `Simulate a ${state.walkSteps}-step bill random walk (P = D⁻¹W). Chamber cross-aisle reach: ${pct(cp)}.`
      : `In the ${ord(data.congress)} Senate, a ${state.walkSteps}-step bill walk has a ${pct(cp)} chance of crossing party lines — vs. ${pct(b96)} in 1979–81.`;
    const btn = el("button", "walk-primary-button", "Simulate a bill walk");
    btn.type = "button";
    btn.addEventListener("click", launchRandomWalk);
    box.append(el("span", "detail-label", "BILL RANDOM WALK"), el("p", "", blurb), btn, el("span", "walk-picks-caption", "Or start from a median / bridge senator:"));
    const chips = el("div", "walk-quick-picks");
    for (const s of representativeSponsors(data)) {
      const chip = el("button", "walk-pick-chip");
      chip.type = "button";
      const dot = el("span", "walk-pick-dot");
      dot.style.backgroundColor = colorOf(s);
      chip.append(dot, document.createTextNode(`${surnameOf(s.name)} (${partyTag(s)})`));
      chip.addEventListener("click", () => simulateBillWalk(s.id));
      chips.append(chip);
    }
    box.append(chips);
    panel.append(box);
    return;
  }

  const sel = state.selection;
  const node = data.nodes.find(n => n.id === sel.id);
  if (!node) {
    const ex = data.provenance?.excluded_members?.find(n => n.id === sel.id);
    panel.append(el("span", "detail-label", "TRACKED SENATOR"), el("h4", "", sel.name), el("p", "", `Not in the ${ord(data.congress)} Congress analysis.${ex ? ` ${ex.reason}.` : ""}`));
    const clear = el("button", "inline-button clear-selection", "Clear selection");
    clear.type = "button"; clear.addEventListener("click", clearSelection);
    panel.append(clear);
    return;
  }

  const coverage = node.votes_cast / data.rollcalls;
  const rows = state.view === "aligned"
    ? [["ALIGNED AXIS 1", fmt(node.aligned_x, 4)], ["ALIGNED AXIS 2", fmt(node.aligned_y, 4)]]
    : [["FIEDLER · v₂", fmt(node.x, 4)], ["SECONDARY · v₃", fmt(node.y, 4)]];
  rows.push(["BROKERAGE", fmt(node.betweenness, 4)], ["ENCODED ±1 VOTES", num(node.votes_cast)], ["RECORD COVERAGE", `${fmt(coverage * 100, 1)}%`]);

  const vals = el("div", "detail-values");
  for (const [k, v] of rows) { const item = el("div"); item.append(el("span", "", k), el("strong", "", v)); vals.append(item); }
  panel.append(el("span", "detail-label", "SELECTED SENATOR"), el("h4", "", prettyName(node.name)), el("p", "", `${node.party} · ${node.state}`), vals);

  const mv = selectedMovement();
  if (mv) {
    panel.append(el("span", "detail-label movement-heading", `CHANGE SINCE ${ord(mv.congress).toUpperCase()}`), el("p", "", `Δ axis 1: ${fmt(mv.dx, 4)} · Δ axis 2: ${fmt(mv.dy, 4)}`));
    if (data.alignment.quality === "weak") panel.append(el("p", "coverage-warning", "Weak alignment fit; interpret change cautiously."));
  } else if (state.view === "aligned" && state.previous.kind === "loading") {
    panel.append(el("p", "", "Loading previous Congress…"));
  }
  if (coverage < 0.1) panel.append(el("p", "coverage-warning", "Low record coverage; zero-coded absences can inflate brokerage."));

  renderWalkSection(panel, node, data);
  const clear = el("button", "inline-button clear-selection", "Clear selection");
  clear.type = "button"; clear.addEventListener("click", clearSelection);
  panel.append(clear);
}

/** @param {HTMLElement} panel @param {NodeRecord} node @param {CongressData} data */
function renderWalkSection(panel, node, data) {
  const sec = el("div", "walk-section");
  sec.append(el("span", "detail-label", "BILL RANDOM WALK · P = D⁻¹W"));

  const stepsRow = el("div", "walk-steps-row");
  stepsRow.append(el("span", "walk-steps-label", "Steps"));
  const presets = el("div", "walk-step-presets");
  for (const c of WALK_PRESETS) {
    const b = el("button", "", String(c));
    b.type = "button";
    b.setAttribute("aria-pressed", String(state.walkSteps === c));
    b.addEventListener("click", () => {
      state.walkSteps = c;
      if (state.selection.kind === "selected" && state.selection.walk.kind === "active") simulateBillWalk(node.id);
      else renderDetail();
    });
    presets.append(b);
  }
  const input = el("input", "walk-steps-input");
  input.type = "number"; input.min = "1"; input.max = "50"; input.value = String(state.walkSteps);
  input.setAttribute("aria-label", "Number of random walk steps");
  input.addEventListener("change", () => {
    state.walkSteps = Math.max(1, Math.min(50, Math.round(Number(input.value) || DEFAULT_WALK_STEPS)));
    input.value = String(state.walkSteps);
    if (state.selection.kind === "selected" && state.selection.walk.kind === "active") simulateBillWalk(node.id);
    else renderDetail();
  });
  stepsRow.append(presets, input);
  sec.append(stepsRow);

  const walk = state.selection.kind === "selected" && state.selection.walk.kind === "active" && state.selection.walk.congress === data.congress ? state.selection.walk : null;
  const actions = el("div", "walk-actions");
  const runBtn = el("button", "walk-primary-button", walk ? "Simulate again" : "Simulate bill walk");
  runBtn.type = "button"; runBtn.addEventListener("click", () => simulateBillWalk(node.id));
  actions.append(runBtn);
  if (walk) {
    const clearBtn = el("button", "walk-secondary-button", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      stopWalkTimer();
      if (state.selection.kind === "selected") state.selection = { ...state.selection, walk: { kind: "none" } };
      renderDetail(); renderWalkOverlay();
    });
    actions.append(clearBtn);
  }
  sec.append(actions);

  const metrics = senatorWalkMetrics(data, node.id, state.walkSteps);
  const cp = chamberCrossProb(data, state.walkSteps), b96 = bench96Prob(state.walkSteps);
  const base = el("div", "walk-baseline");
  const r1 = el("div", "walk-baseline-row"); r1.append(el("span", "", `Exact ${state.walkSteps}-step reach to ${metrics.label}`), el("strong", "", pct(metrics.prob)));
  const r2 = el("div", "walk-baseline-row walk-hitting-row"); r2.append(el("span", "", "Expected steps to cross"), el("strong", "", fmtSteps(metrics.expectedSteps)));
  const bars = el("div", "walk-compare-bars");
  const addBar = (/** @type {string} */ lbl, /** @type {number} */ v, /** @type {string} */ cls = "") => {
    const row = el("div", "walk-bar-row"), track = el("div", "walk-bar-track"), fill = el("div", `walk-bar-fill ${cls}`.trim());
    fill.style.width = v === 0 ? "0%" : `${Math.max(2, Math.min(100, v * 100))}%`;
    track.append(fill);
    row.append(el("span", "", lbl), track, el("span", "", pct(v)));
    bars.append(row);
  };
  addBar(`${ord(data.congress)} avg`, cp, cp === 0 ? "zero" : "");
  if (data.congress !== 96 && b96 !== null) addBar("96th (79–81)", b96, "benchmark");
  base.append(r1, r2, bars);
  sec.append(base);

  if (walk) {
    const report = el("div", "walk-result");
    const crossed = walk.firstCrossStep !== null;
    const badge = crossed ? `Crossed to ${walk.targetLabel} at step ${walk.firstCrossStep}`
      : walk.exactProb === 0 ? `Trapped · 0% reach to ${walk.targetLabel}`
      : `Stayed in bloc · 0 crossings in ${walk.steps} steps`;
    report.append(el("div", `walk-outcome ${crossed ? "crossed" : "trapped"}`, badge));
    const mini = el("div", "walk-stats-mini");
    const end = walk.path[walk.path.length - 1];
    for (const [k, v] of [["EXPECTED TO CROSS", fmtSteps(walk.expectedSteps)], ["SENATORS REACHED", `${walk.uniqueCount} unique`], ["FINAL STOP", end ? `${surnameOf(end.name)} (${partyTag(end)})` : "—"], ["THIS DRAW", crossed ? `Crossed (step ${walk.firstCrossStep})` : "0 crossings"]]) {
      const box = el("div"); box.append(el("span", "", k), el("strong", "", v)); mini.append(box);
    }
    report.append(mini);
    if (walk.exactProb === 0) report.append(el("p", "walk-note", `No positive-correlation ties (r ≥ 0) bridge ${prettyName(node.name)}’s bloc to ${walk.targetLabel} in the ${ord(data.congress)} Senate.`));
    const trail = el("div", "walk-trail-list");
    walk.path.forEach((stepNode, idx) => {
      if (idx > 0) trail.append(el("span", "walk-hop-arrow", "→"));
      const cross = idx > 0 && walk.crossFlags[idx] !== walk.crossFlags[idx - 1];
      trail.append(el("span", `walk-hop${cross ? " is-cross" : ""}`, `${idx}. ${surnameOf(stepNode.name)} (${partyTag(stepNode)})`));
    });
    report.append(trail);
    if (data.congress !== 96 && cp < 0.65 && state.index?.congresses.some(d => d.congress === 96)) {
      const btn96 = el("button", "walk-contrast-button", "Compare a walk in the 96th Senate (1979–81) →");
      btn96.type = "button"; btn96.addEventListener("click", compareWalkIn96th);
      report.append(btn96);
    }
    sec.append(report);
  }
  panel.append(sec);
}

function renderChart() {
  if (!state.data) return;
  const cfg = VIEWS[state.view];
  $("#plot-title").textContent = cfg.title;
  $("#view-description").textContent = cfg.desc;
  $("#interpretation-text").textContent = cfg.note;
  const interpParent = $("#interpretation-text").parentElement;
  if (interpParent) interpParent.hidden = !cfg.note;
  $("#network-controls").hidden = state.view !== "network";
  $("#main-chart").replaceChildren(buildScatter(state.data));
  renderZoomControls();
  renderAlignmentInfo();
  renderLegend();
  renderDetail();
  renderSearch();
  highlightPoints();
  renderWalkOverlay();
}

function renderLegend() {
  if (!state.data) return;
  /** @type {Map<number, { name: string, count: number, color: string }>} */
  const groups = new Map();
  for (const n of state.data.nodes) {
    const g = groups.get(n.party_code) ?? { name: n.party, count: 0, color: colorOf(n) };
    g.count++;
    groups.set(n.party_code, g);
  }
  $("#party-legend").replaceChildren(...[...groups.values()].sort((a, b) => b.count - a.count).map(g => {
    const item = el("span", "legend-item"), dot = el("span", "legend-dot");
    dot.style.backgroundColor = g.color;
    item.append(dot, document.createTextNode(`${g.name} ${g.count}`));
    return item;
  }));
}

function renderSearch() {
  const box = $("#search-results");
  box.hidden = !state.query;
  box.replaceChildren();
  if (!state.query || !state.data) return;
  const hits = state.data.nodes.filter(matchesQuery);
  if (!hits.length) {
    const ex = (state.data.provenance?.excluded_members ?? []).filter(n => `${n.name} ${prettyName(n.name)}`.toLowerCase().includes(state.query));
    if (ex.length) ex.forEach(n => box.append(el("p", "", `${prettyName(n.name)} is excluded: ${n.reason}.`)));
    else box.append(el("p", "", "No matching senators. Try a surname, state, or party."));
    return;
  }
  for (const n of hits.slice(0, 12)) {
    const b = el("button", "", prettyName(n.name));
    b.type = "button"; b.addEventListener("click", () => selectMember(n));
    box.append(b);
  }
  if (hits.length > 12) box.append(el("p", "", `${hits.length} matches. Refine search to narrow.`));
}

function renderAlignmentInfo() {
  if (!state.data) return;
  const a = state.data.alignment, box = $("#alignment-diagnostics");
  box.replaceChildren();
  const intro = a.status === "aligned"
    ? `${ord(state.data.congress)} aligned to ${ord(a.reference_congress)} via ${a.anchor_count} shared senators (fit: ${a.quality}, relative residual ${fmt(a.relative_residual, 3)}).`
    : `${ord(state.data.congress)} starts alignment segment ${a.segment_id}. ${a.reason}`;
  box.append(el("p", "", intro));
  const statusEl = $("#alignment-status");
  statusEl.hidden = !(state.view === "aligned" && (a.quality === "weak" || a.quality === "reset"));
  statusEl.textContent = a.quality === "weak" ? "Weak alignment fit · see alignment details" : "New alignment segment · positions do not link to the preceding Congress";
}

function renderOutliers() {
  const d = state.data, box = $("#outlier-inspector");
  if (!d) return;
  box.hidden = d.congress !== 119;
  const list = $("#outlier-list");
  list.replaceChildren();
  if (box.hidden) return;
  for (const id of [42508, 42507, 21355, 41104, 49703, 40300]) {
    const node = d.nodes.find(n => n.id === id);
    if (!node) continue;
    const b = el("button", "outlier-button");
    b.type = "button"; b.dataset.id = String(id);
    b.append(el("strong", "", prettyName(node.name)), el("span", "", `${node.state} · ${num(node.votes_cast)} / ${num(d.rollcalls)} votes`));
    b.addEventListener("click", () => { state.query = ""; /** @type {HTMLInputElement} */ ($("#senator-search")).value = ""; selectMember(node); });
    list.append(b);
  }
  $("#outlier-office-note").textContent = (d.provenance?.excluded_members ?? []).map(n => `${prettyName(n.name)}: ${n.reason}.`).join(" ");
}

function renderHistory() {
  if (!state.index || !state.data) return;
  const metric = /** @type {HistoryMetric} */ (/** @type {HTMLSelectElement} */ ($("#history-metric")).value);
  const info = METRICS[metric];
  $("#history-chart-title").textContent = info.title;
  $("#history-description").textContent = info.desc;
  const items = state.index.congresses.filter(d => typeof d[metric] === "number" && Number.isFinite(d[metric]));
  if (!items.length) { $("#history-chart").replaceChildren(el("p", "", "No values available.")); return; }

  const mobile = window.innerWidth < 760;
  const width = mobile ? 400 : Math.round(Math.max(960, $("#history-chart").clientWidth || 1200));
  const height = mobile ? 240 : 250;
  const m = { l: 56, r: 22, t: 28, b: 38 };
  const start = items[0]?.start_year ?? 1789, end = items[items.length - 1]?.start_year ?? 2025;
  const max = info.percent ? 1.0 : Math.max(...items.map(d => Number(d[metric])), 0.001) * 1.12;
  const sx = (/** @type {number} */ x) => m.l + ((x - start) / Math.max(end - start, 1)) * (width - m.l - m.r);
  const sy = (/** @type {number} */ y) => height - m.b - (y / max) * (height - m.t - m.b);
  const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": `${info.label} across ${items.length} Congresses` });

  const ticks = info.percent ? 4 : 3;
  for (let i = 0; i <= ticks; i++) {
    const v = (i * max) / ticks;
    svg.append(
      svgEl("line", { x1: m.l, x2: width - m.r, y1: sy(v), y2: sy(v), class: "chart-grid" }),
      svgEl("text", { x: m.l - 10, y: sy(v) + 4, "text-anchor": "end", class: "chart-tick" }, info.percent ? `${Math.round(v * 100)}%` : fmt(v, max < 0.1 ? 3 : 2)),
    );
  }
  for (const yr of [...new Set([start, ...[1800, 1850, 1900, 1950, 2000].filter(y => y > start + 15 && y < end - 15), end])]) {
    svg.append(svgEl("text", { x: sx(yr), y: height - 10, class: "chart-tick", "text-anchor": "middle" }, String(yr)));
  }
  if (!mobile) {
    for (const [yr, lbl] of /** @type {[number, string][]} */ ([[1861, "1861 · Civil War"], [1995, "1995 · 104th"]])) {
      if (start < yr && end > yr) {
        svg.append(
          svgEl("line", { x1: sx(yr), x2: sx(yr), y1: m.t, y2: height - m.b, stroke: "#d5bca8", "stroke-dasharray": "3 4" }),
          svgEl("text", { x: sx(yr), y: m.t - 8, "text-anchor": "middle", class: "chart-tick" }, lbl),
        );
      }
    }
  }
  const path = items.map((d, i) => `${i === 0 || d.congress !== (items[i - 1]?.congress ?? -1) + 1 ? "M" : "L"}${sx(d.start_year)},${sy(Number(d[metric]))}`).join(" ");
  svg.append(svgEl("path", { d: path, stroke: "#557963", "stroke-width": 1.8, fill: "none" }));

  for (const d of items) {
    const active = d.congress === state.data.congress;
    if (active) svg.append(svgEl("line", { x1: sx(d.start_year), x2: sx(d.start_year), y1: m.t, y2: height - m.b, stroke: "#ba7547", "stroke-dasharray": "2 4", opacity: 0.5 }));
    const val = Number(d[metric]);
    const circle = svgEl("circle", { cx: sx(d.start_year), cy: sy(val), r: active ? 5.5 : 3, fill: active ? "#bb7547" : "#698972", class: "history-dot", tabindex: 0, role: "button", "aria-label": `${ord(d.congress)} Congress: ${info.percent ? pct(val) : fmt(val, 4)}` });
    circle.append(svgEl("title", {}, `${ord(d.congress)} · ${span(d)}\n${info.label}: ${info.percent ? pct(val) : fmt(val, 4)}`));
    circle.addEventListener("click", () => selectCongress(d.congress));
    circle.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectCongress(d.congress); } });
    svg.append(circle);
  }
  $("#history-chart").replaceChildren(svg);
}

function renderAll() {
  const d = state.data;
  if (!d || !state.index) return;
  renderStats();
  renderChart();
  renderHistory();
  renderOutliers();
  $("#provenance-output").textContent = JSON.stringify({ congress: d.congress, methodology_version: d.methodology_version, latest_roll_call_date: d.last_vote_date, alignment: d.alignment, provenance: d.provenance ?? {} }, null, 2);
  /** @type {HTMLAnchorElement} */ ($("#download-congress")).href = safeDataPath(d.data_file);
  const counts = new Map();
  for (const n of d.nodes) { const k = partyTag(n); counts.set(k, (counts.get(k) ?? 0) + 1); }
  const split = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${v} ${k}`).join(" · ");
  $("#congress-current").textContent = `${ord(d.congress)} Senate · ${span(d)}`;
  $("#congress-meta").textContent = `${split} · ${num(d.rollcalls)} roll calls · through ${dateLabel(d.last_vote_date)}`;
  $("#data-notes").textContent = `${ord(d.congress)} Congress (${span(d)}): ${num(d.members)} analyzed senators across ${num(d.rollcalls)} roll calls through ${dateLabel(d.last_vote_date)}.`;
  $("#plot-range").textContent = `${num(d.rollcalls)} ROLL CALLS · ${span(d)}`;
}

/* ---------- Timeline, Exports & Init ---------- */

function fillTimeline() {
  if (!state.index) return;
  const entries = state.index.congresses;
  const slider = /** @type {HTMLInputElement} */ ($("#congress-slider"));
  slider.max = String(entries.length - 1);
  slider.disabled = false;
  $("#congress-dots").style.setProperty("--congress-count", String(entries.length));
  $("#congress-dots").replaceChildren(...entries.map((d, i) => {
    const dot = el("button", "timeline-dot");
    dot.type = "button"; dot.dataset.congress = String(d.congress); dot.tabIndex = -1;
    dot.title = `${ord(d.congress)} · ${span(d)}`;
    dot.setAttribute("aria-label", `${ord(d.congress)} Congress, ${span(d)}`);
    dot.addEventListener("click", () => selectCongress(d.congress));
    dot.addEventListener("keydown", e => {
      const delta = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : e.key === "Home" ? -entries.length : e.key === "End" ? entries.length : 0;
      if (!delta) return;
      e.preventDefault();
      const pos = Math.max(0, Math.min(entries.length - 1, i + delta));
      const target = entries[pos];
      if (target) { selectCongress(target.congress); /** @type {HTMLElement | undefined} */ ($("#congress-dots").children[pos])?.focus(); }
    });
    return dot;
  }));
  const marks = [...new Set([0, Math.round((entries.length - 1) / 3), Math.round((2 * (entries.length - 1)) / 3), entries.length - 1])];
  $("#congress-years").replaceChildren(...marks.map((p, i) => {
    const entry = entries[p];
    const lbl = el("span", i === 0 ? "first" : p === entries.length - 1 ? "last" : "", entry ? `${ord(entry.congress)} · ${entry.start_year}` : "");
    lbl.style.left = `${(p / Math.max(1, entries.length - 1)) * 100}%`;
    return lbl;
  }));
}

/** @param {CongressSummary} summary */
function syncTimeline(summary) {
  if (!state.index) return;
  const entries = state.index.congresses;
  const idx = entries.findIndex(d => d.congress === summary.congress);
  state.target = summary.congress;
  const slider = /** @type {HTMLInputElement} */ ($("#congress-slider"));
  slider.value = String(idx);
  slider.style.setProperty("--progress", `${(idx / Math.max(1, entries.length - 1)) * 100}%`);
  slider.setAttribute("aria-valuetext", `${ord(summary.congress)} Congress, ${summary.start_year} to ${summary.end_year}`);
  $("#congress-readout").textContent = `${ord(summary.congress)} Senate · ${span(summary)}`;
  /** @type {HTMLButtonElement} */ ($("#congress-prev")).disabled = idx <= 0;
  /** @type {HTMLButtonElement} */ ($("#congress-next")).disabled = idx >= entries.length - 1;
  $("#congress-dots").querySelectorAll(".timeline-dot").forEach(dot => {
    const active = Number(/** @type {HTMLElement} */ (dot).dataset.congress) === summary.congress;
    dot.setAttribute("aria-current", String(active));
    /** @type {HTMLElement} */ (dot).tabIndex = active ? 0 : -1;
  });
}

function renderSnapshot() {
  if (!state.index) return;
  const first = state.index.congresses[0], latest = state.index.congresses[state.index.congresses.length - 1];
  if (!first || !latest) return;
  $("#snapshot-status").textContent = `Latest vote ${dateLabel(latest.last_vote_date)}`;
  $("#history-range").textContent = `${first.start_year}–${latest.end_year} · ${state.index.congresses.length} CONGRESSES`;
}

function downloadCSV() {
  if (!state.index) return;
  /** @type {(keyof CongressSummary)[]} */
  const cols = ["congress", "start_year", "end_year", "members", "rollcalls", "last_vote_date", "fiedler_value", "sweep_conductance", "cross_aisle_walk_prob", "mean_betweenness", "max_betweenness", "gini_betweenness"];
  const esc = (/** @type {unknown} */ v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const csv = [cols.join(","), ...state.index.congresses.map(d => cols.map(k => esc(d[k])).join(","))].join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = el("a"); a.href = url; a.download = "eigenpolitics-historical-metrics.csv";
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function init() {
  try {
    /** @type {Manifest} */
    const index = await readJSON("data/index.json");
    if (index.schema_version !== 1 || !Array.isArray(index.congresses) || !index.congresses.length) throw new Error("Manifest missing or incompatible.");
    index.congresses.sort((a, b) => a.congress - b.congress);
    state.index = index;
    setFixedAxes(index);
    fillTimeline();
    renderSnapshot();
    const params = new URLSearchParams(location.search);
    const v = params.get("view");
    if (v === "spectral" || v === "aligned" || v === "network" || v === "brokerage") state.view = v;
    document.querySelectorAll("[data-view]").forEach(b => b.setAttribute("aria-pressed", String(/** @type {HTMLElement} */ (b).dataset.view === state.view)));
    const req = Number(params.get("congress"));
    const latest = index.congresses[index.congresses.length - 1];
    const initial = index.congresses.some(d => d.congress === req) ? req : (latest?.congress ?? 119);
    await selectCongress(initial, false);
  } catch (err) {
    $("#snapshot-status").textContent = "Snapshot unavailable";
    $("#load-error").textContent = `${err instanceof Error ? err.message : String(err)} Start the local server and run python scripts/refresh_data.py.`;
    $("#load-error").hidden = false;
    $("#workspace").setAttribute("aria-busy", "false");
  }
}

$("#congress-slider").addEventListener("input", e => {
  const s = state.index?.congresses[Number(/** @type {HTMLInputElement} */ (e.target).value)];
  if (s) selectCongress(s.congress);
});
const stepCongress = (/** @type {number} */ d) => {
  if (!state.index) return;
  const i = state.index.congresses.findIndex(c => c.congress === state.target);
  const next = state.index.congresses[Math.max(0, Math.min(state.index.congresses.length - 1, i + d))];
  if (next) selectCongress(next.congress);
};
$("#congress-prev").addEventListener("click", () => stepCongress(-1));
$("#congress-next").addEventListener("click", () => stepCongress(1));
$("#zoom-in").addEventListener("click", () => zoomBy(1.25));
$("#zoom-out").addEventListener("click", () => zoomBy(1 / 1.25));
$("#zoom-reset").addEventListener("click", resetZoom);
$("#walk-nudge-button").addEventListener("click", launchRandomWalk);
$("#main-chart").addEventListener("click", e => { if (e.target === e.currentTarget && state.data) clearSelection(); });
document.querySelectorAll("[data-view]").forEach(btn => btn.addEventListener("click", () => {
  const view = /** @type {ViewMode} */ (/** @type {HTMLElement} */ (btn).dataset.view);
  state.view = view;
  const url = new URL(location.href); url.searchParams.set("view", view); history.replaceState(null, "", url);
  document.querySelectorAll("[data-view]").forEach(b => b.setAttribute("aria-pressed", String(b === btn)));
  renderChart();
}));
$("#senator-search").addEventListener("input", e => { state.query = /** @type {HTMLInputElement} */ (e.target).value.trim().toLowerCase(); renderChart(); });
$("#edge-threshold").addEventListener("input", e => { state.threshold = Number(/** @type {HTMLInputElement} */ (e.target).value); $("#threshold-value").textContent = state.threshold.toFixed(2); renderChart(); });
$("#history-metric").addEventListener("change", renderHistory);
$("#download-csv").addEventListener("click", downloadCSV);
let resizeTimer = /** @type {number | null} */ (null);
window.addEventListener("resize", () => {
  if (resizeTimer !== null) clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => { renderChart(); renderHistory(); }, 150);
});
setInterval(async () => {
  if (document.hidden || !state.index) return;
  try {
    /** @type {Manifest} */
    const next = await readJSON("data/index.json");
    if (next.schema_version !== 1 || !next.congresses.length || next.generated_at === state.index.generated_at) return;
    next.congresses.sort((a, b) => a.congress - b.congress);
    const cur = state.target ?? state.data?.congress;
    state.index = next; state.generation++; state.cache.clear(); state.bench96 = null;
    setFixedAxes(next); fillTimeline(); renderSnapshot();
    const target = next.congresses.some(d => d.congress === cur) ? Number(cur) : (next.congresses[next.congresses.length - 1]?.congress ?? 119);
    await selectCongress(target, false);
    toast("Refreshed Voteview snapshot loaded.");
  } catch { /* retain current snapshot */ }
}, 300000);
init();
