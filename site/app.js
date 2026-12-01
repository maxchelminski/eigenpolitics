"use strict";

const $ = (selector) => document.querySelector(selector);
const SVG_NS = "http://www.w3.org/2000/svg";
const DEFAULT_WALK_STEPS = 10;
const WALK_STEP_PRESETS = [5, 10, 20, 30];
const palette = { 100: "#528bb0", 200: "#cb785b", 328: "#9a9468", 1: "#9c8259", 9: "#70966c", 13: "#70966c", 22: "#b2934f", 29: "#c5a54f", 37: "#9786ad", 46: "#4e9691", 112: "#778aaf", 370: "#979659", 380: "#b6819d" };
const state = {
  index: null,
  data: null,
  view: "spectral",
  get aligned() { return this.view === "aligned"; },
  zoom: {},
  selected: null,
  selectedName: "",
  previousData: null,
  previousStatus: "none",
  query: "",
  threshold: 0.8,
  request: 0,
  target: null,
  compare: false,
  cache: new Map(),
  pending: new Map(),
  generation: 0,
  axes: null,
  walkSteps: DEFAULT_WALK_STEPS,
  walk: null,
  walkTimer: null,
  bench96: null,
  bench96Loading: false,
};
const walkModelCache = new WeakMap();
let chartSequence = 0;

const metricInfo = {
  fiedler_value: ["How connected is the chamber?", "Lower λ₂ indicates a sharper bottleneck in the weighted voting graph.", "Normalized Laplacian · λ₂", false],
  cross_aisle_walk_prob: ["How likely is a bill walk to cross the aisle?", "Exact probability that a 10-step random walk (P = D⁻¹W on ties ≥ 0.5) reaches the opposite party or bloc.", "Cross-aisle walk probability (10 steps)", true],
  sweep_conductance: ["How clean is the main divide?", "Share of voting-tie weight crossing the best spectral cut (upper bound on the Cheeger constant).", "Fiedler sweep conductance", false],
  mean_betweenness: ["How much brokerage exists?", "Mean shortest-path betweenness on the thresholded voting graph (ties ≥ 0.5).", "Mean betweenness", false],
  gini_betweenness: ["How concentrated is brokerage?", "Higher Gini indicates computed brokerage is concentrated in fewer senators.", "Gini coefficient", false],
};

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== null) node.textContent = text;
  return node;
}
function html(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function format(value, digits = 3) {
  return Number.isFinite(Number(value)) && value !== null ? Number(value).toFixed(digits) : "—";
}
function percent(value, digits = 1) {
  return Number.isFinite(Number(value)) && value !== null ? `${(Number(value) * 100).toFixed(digits)}%` : "—";
}
function number(value) { return Number(value || 0).toLocaleString("en-US"); }
function ordinal(value) { const v = Number(value), t = v % 100; return `${v}${t >= 11 && t <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[v % 10] || "th")}`; }
function period(d) { return `${d.start_year}–${String(d.end_year).slice(-2)}`; }
function partyColor(n) { return palette[n.party_code] || "#87988a"; }
function partyShort(n) {
  if (n.party_code === 100) return "D";
  if (n.party_code === 200) return "R";
  if (n.party_code === 328) return "I";
  return n.party ? n.party[0] : "?";
}
function prettyName(name) {
  if (!name) return "Unknown member";
  const parts = String(name).split(", ");
  if (parts.length < 2) return name;
  const surname = parts[0].toLowerCase().replace(/(^|[-\s])\S/g, (letter) => letter.toUpperCase());
  return `${parts.slice(1).join(", ")} ${surname}`;
}
function shortSurname(name) {
  if (!name) return "Unknown";
  const surname = String(name).split(", ")[0];
  return surname.toLowerCase().replace(/(^|[-\s])\S/g, (letter) => letter.toUpperCase());
}
function dateLabel(value) {
  if (!value) return "unavailable";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}
function toast(message) {
  $("#toast").textContent = message;
  $("#toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { $("#toast").hidden = true; }, 6000);
}
async function readJSON(path) {
  const response = await fetch(path, { cache: "no-cache" });
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status}).`);
  return response.json();
}
function safeDataPath(value) {
  if (typeof value !== "string" || !/^congresses\/\d+\.json$/.test(value)) throw new Error("The data manifest contains an invalid file path.");
  return `data/${value}`;
}

/* ---------- Random Walk Laplacian (L_rw = I - D^-1 W) Engine ---------- */

function buildWalkModel(data) {
  if (walkModelCache.has(data)) return walkModelCache.get(data);
  const nodes = data.nodes;
  const n = nodes.length;
  const idToIndex = new Map(nodes.map((node, index) => [String(node.id), index]));
  const rawAdj = Array.from({ length: n }, () => []);
  const degrees = new Float64Array(n);
  for (const edge of (data.edges || [])) {
    const u = idToIndex.get(String(edge.source));
    const v = idToIndex.get(String(edge.target));
    const w = Number(edge.weight);
    if (u === undefined || v === undefined || u === v || !(w > 0)) continue;
    rawAdj[u].push({ to: v, weight: w });
    rawAdj[v].push({ to: u, weight: w });
    degrees[u] += w;
    degrees[v] += w;
  }
  const transitions = rawAdj.map((list, index) => {
    const deg = degrees[index];
    if (!(deg > 0)) return [{ to: index, prob: 1, cum: 1 }];
    let acc = 0;
    return list.map((item, idx) => {
      const prob = item.weight / deg;
      acc += prob;
      return { to: item.to, prob, cum: idx === list.length - 1 ? 1 : acc };
    });
  });
  const hasDem = nodes.some(node => node.party_code === 100);
  const hasRep = nodes.some(node => node.party_code === 200);
  const sweepSet = new Set((data.sweep_partition || []).map(String));
  const model = { data, nodes, n, idToIndex, transitions, degrees, hasDem, hasRep, sweepSet, dpCache: new Map() };
  walkModelCache.set(data, model);
  return model;
}

function targetSpecFor(model, startIdx) {
  const src = model.nodes[startIdx];
  const mask = new Uint8Array(model.n);
  let label = "the opposite bloc";
  let key = "";
  if (model.hasDem && model.hasRep && src.party_code === 100) {
    key = "rep";
    label = "a Republican";
    for (let i = 0; i < model.n; i++) if (model.nodes[i].party_code === 200) mask[i] = 1;
  } else if (model.hasDem && model.hasRep && src.party_code === 200) {
    key = "dem";
    label = "a Democrat";
    for (let i = 0; i < model.n; i++) if (model.nodes[i].party_code === 100) mask[i] = 1;
  } else {
    const srcInSweep = model.sweepSet.has(String(src.id));
    key = srcInSweep ? "sweep0" : "sweep1";
    let repCount = 0, demCount = 0, total = 0;
    for (let i = 0; i < model.n; i++) {
      if (model.sweepSet.has(String(model.nodes[i].id)) !== srcInSweep) {
        mask[i] = 1;
        total++;
        if (model.nodes[i].party_code === 200) repCount++;
        if (model.nodes[i].party_code === 100) demCount++;
      }
    }
    if (total > 0 && repCount / total > 0.85) label = "a Republican";
    else if (total > 0 && demCount / total > 0.85) label = "a Democrat";
  }
  return { key, mask, label };
}

function hittingProbabilitiesForMask(model, key, mask, steps) {
  const cacheKey = `${key}:${steps}`;
  if (model.dpCache.has(cacheKey)) return model.dpCache.get(cacheKey);
  const n = model.n;
  let dp = new Float64Array(n);
  for (let i = 0; i < n; i++) dp[i] = mask[i] ? 1 : 0;
  let next = new Float64Array(n);
  for (let step = 0; step < steps; step++) {
    for (let i = 0; i < n; i++) {
      if (mask[i]) {
        next[i] = 1;
        continue;
      }
      let sum = 0;
      const row = model.transitions[i];
      for (let e = 0; e < row.length; e++) sum += row[e].prob * dp[row[e].to];
      next[i] = sum;
    }
    const tmp = dp; dp = next; next = tmp;
  }
  model.dpCache.set(cacheKey, dp);
  return dp;
}

function exactChamberCrossProb(data, steps) {
  if (steps === DEFAULT_WALK_STEPS && Number.isFinite(data.cross_aisle_walk_prob)) {
    return data.cross_aisle_walk_prob;
  }
  const model = buildWalkModel(data);
  const key = `chamber:${steps}`;
  if (model.dpCache.has(key)) return model.dpCache.get(key);
  let sum = 0, count = 0;
  for (let i = 0; i < model.n; i++) {
    const spec = targetSpecFor(model, i);
    if (!spec.mask.some(Boolean)) continue;
    const probs = hittingProbabilitiesForMask(model, spec.key, spec.mask, steps);
    sum += probs[i];
    count++;
  }
  const value = count ? Math.max(0, Math.min(1, sum / count)) : 0;
  model.dpCache.set(key, value);
  return value;
}

function solveLinearSystem(matrix, rhs) {
  const m = rhs.length;
  const A = matrix.map(row => Float64Array.from(row));
  const b = Float64Array.from(rhs);
  for (let col = 0; col < m; col++) {
    let pivot = col, best = Math.abs(A[col][col]);
    for (let row = col + 1; row < m; row++) {
      const value = Math.abs(A[row][col]);
      if (value > best) { best = value; pivot = row; }
    }
    if (best < 1e-12) return null;
    if (pivot !== col) {
      const tmpRow = A[col]; A[col] = A[pivot]; A[pivot] = tmpRow;
      const tmpVal = b[col]; b[col] = b[pivot]; b[pivot] = tmpVal;
    }
    const diag = A[col][col];
    for (let row = col + 1; row < m; row++) {
      const factor = A[row][col] / diag;
      if (factor === 0) continue;
      for (let k = col + 1; k < m; k++) A[row][k] -= factor * A[col][k];
      b[row] -= factor * b[col];
    }
  }
  const x = new Float64Array(m);
  for (let row = m - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < m; k++) sum -= A[row][k] * x[k];
    x[row] = sum / A[row][row];
  }
  return x;
}

function expectedHittingTimesForMask(model, key, mask) {
  const cacheKey = `hit:${key}`;
  if (model.dpCache.has(cacheKey)) return model.dpCache.get(cacheKey);
  const n = model.n;
  const reach = new Uint8Array(mask);
  const queue = [];
  for (let i = 0; i < n; i++) if (mask[i]) queue.push(i);
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    for (const edge of model.transitions[cur]) {
      if (!reach[edge.to]) {
        reach[edge.to] = 1;
        queue.push(edge.to);
      }
    }
  }
  const h = new Float64Array(n);
  h.fill(Infinity);
  const solveNodes = [];
  const localPos = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (mask[i]) { h[i] = 0; continue; }
    if (reach[i]) { localPos[i] = solveNodes.length; solveNodes.push(i); }
  }
  const m = solveNodes.length;
  if (m > 0) {
    const A = Array.from({ length: m }, (_, r) => {
      const row = new Float64Array(m);
      row[r] = 1;
      for (const edge of model.transitions[solveNodes[r]]) {
        const c = localPos[edge.to];
        if (c !== -1) row[c] -= edge.prob;
      }
      return row;
    });
    const rhs = new Float64Array(m).fill(1);
    const sol = solveLinearSystem(A, rhs);
    if (sol) {
      for (let r = 0; r < m; r++) h[solveNodes[r]] = sol[r] >= 0 ? sol[r] : Infinity;
    }
  }
  model.dpCache.set(cacheKey, h);
  return h;
}

function exactSenatorCrossProb(data, nodeId, steps) {
  const model = buildWalkModel(data);
  const startIdx = model.idToIndex.get(String(nodeId));
  if (startIdx === undefined) return { prob: 0, expectedSteps: Infinity, label: "the opposite bloc" };
  const spec = targetSpecFor(model, startIdx);
  if (!spec.mask.some(Boolean)) return { prob: 0, expectedSteps: Infinity, label: spec.label };
  const probs = hittingProbabilitiesForMask(model, spec.key, spec.mask, steps);
  const hits = expectedHittingTimesForMask(model, spec.key, spec.mask);
  return {
    prob: Math.max(0, Math.min(1, probs[startIdx])),
    expectedSteps: hits[startIdx],
    label: spec.label,
  };
}

function formatExpectedSteps(value) {
  if (!Number.isFinite(value)) return "∞ (trapped)";
  return `${value.toFixed(1)} steps`;
}

function benchmark96CrossProb(steps) {
  if (steps === DEFAULT_WALK_STEPS) {
    const summary96 = state.index?.congresses?.find(d => d.congress === 96);
    if (Number.isFinite(summary96?.cross_aisle_walk_prob)) return summary96.cross_aisle_walk_prob;
  }
  if (state.bench96) return exactChamberCrossProb(state.bench96, steps);
  if (!state.bench96Loading && state.index) {
    const summary96 = state.index.congresses.find(d => d.congress === 96);
    if (summary96) {
      state.bench96Loading = true;
      loadCongress(summary96).then(d96 => {
        state.bench96 = d96;
        state.bench96Loading = false;
        renderDetail();
      }).catch(() => { state.bench96Loading = false; });
    }
  }
  return null;
}

function stopWalkTimer() {
  if (state.walkTimer !== null) {
    clearInterval(state.walkTimer);
    state.walkTimer = null;
  }
}

function clearWalk({ rerender = true } = {}) {
  stopWalkTimer();
  if (!state.walk) return;
  state.walk = null;
  if (rerender) {
    renderWalkOverlay();
    renderDetail();
  }
}

function sampleNextNeighbor(row) {
  const r = Math.random();
  for (let i = 0; i < row.length; i++) {
    if (r <= row[i].cum) return row[i].to;
  }
  return row[row.length - 1].to;
}

function simulateBillWalk(startId, { animate = true } = {}) {
  if (!state.data) return;
  const model = buildWalkModel(state.data);
  const startIdx = model.idToIndex.get(String(startId));
  if (startIdx === undefined) return;
  stopWalkTimer();
  const startNode = model.nodes[startIdx];
  state.selected = startNode.id;
  state.selectedName = prettyName(startNode.name);
  const steps = Math.max(1, Math.min(50, Math.round(Number(state.walkSteps) || DEFAULT_WALK_STEPS)));
  state.walkSteps = steps;

  const spec = targetSpecFor(model, startIdx);
  const pathIndices = [startIdx];
  let cur = startIdx;
  let firstCrossStep = null;
  for (let step = 1; step <= steps; step++) {
    cur = sampleNextNeighbor(model.transitions[cur]);
    pathIndices.push(cur);
    if (firstCrossStep === null && spec.mask[cur]) firstCrossStep = step;
  }
  const pathNodes = pathIndices.map(idx => model.nodes[idx]);
  const crossFlags = pathIndices.map(idx => Boolean(spec.mask[idx]));
  const uniqueCount = new Set(pathIndices).size;
  const { prob: exactProb, expectedSteps } = exactSenatorCrossProb(state.data, startNode.id, steps);
  const chamberProb = exactChamberCrossProb(state.data, steps);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const shouldAnimate = animate && !reducedMotion;

  state.walk = {
    congress: state.data.congress,
    startId: startNode.id,
    steps,
    pathNodes,
    crossFlags,
    shownStep: shouldAnimate ? 0 : steps,
    firstCrossStep,
    targetLabel: spec.label,
    exactProb,
    expectedSteps,
    chamberProb,
    uniqueCount,
  };

  highlightPoints();
  renderDetail();
  renderWalkOverlay();

  if (shouldAnimate) {
    const interval = Math.max(55, Math.min(180, Math.round(1600 / steps)));
    state.walkTimer = setInterval(() => {
      if (!state.walk || state.walk.congress !== state.data?.congress) {
        stopWalkTimer();
        return;
      }
      state.walk.shownStep++;
      renderWalkOverlay();
      if (state.walk.shownStep >= state.walk.steps) stopWalkTimer();
    }, interval);
  }
}

function representativeSponsors(data) {
  const nodes = data.nodes;
  if (!nodes.length) return [];
  const picks = [];
  const seen = new Set();
  const add = (node) => {
    if (node && !seen.has(node.id)) {
      seen.add(node.id);
      picks.push(node);
    }
  };
  const byParty = (code) => nodes.filter(n => n.party_code === code).sort((a, b) => a.x - b.x);
  const dems = byParty(100), reps = byParty(200);
  if (dems.length && reps.length) {
    // Pick median Democrat, median Republican, and the closest-to-center member (or top broker).
    add(dems[Math.floor(dems.length / 2)]);
    add(reps[Math.floor(reps.length / 2)]);
    const topBroker = [...nodes].sort((a, b) => (b.betweenness - a.betweenness) || (Math.abs(a.x) - Math.abs(b.x)))[0];
    const moderate = [...nodes].sort((a, b) => Math.abs(a.x) - Math.abs(b.x))[0];
    add(topBroker && topBroker.betweenness > 0 ? topBroker : moderate);
  } else {
    const sorted = [...nodes].sort((a, b) => a.x - b.x);
    add(sorted[Math.floor(sorted.length * 0.25)]);
    add(sorted[Math.floor(sorted.length * 0.5)]);
    add(sorted[Math.floor(sorted.length * 0.75)]);
  }
  return picks.slice(0, 3);
}

function launchRandomSenatorWalk() {
  if (!state.data?.nodes?.length) return;
  const pool = state.data.nodes;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  simulateBillWalk(chosen.id, { animate: true });
}

async function compareWalkIn96th() {
  if (!state.index) return;
  const preferredParty = state.data?.nodes?.find(n => String(n.id) === String(state.selected))?.party_code;
  const steps = state.walkSteps;
  await selectCongress(96);
  if (!state.data || state.data.congress !== 96) return;
  state.walkSteps = steps;
  const candidates = state.data.nodes.filter(n => n.party_code === preferredParty);
  const list = candidates.length ? candidates : state.data.nodes;
  const sorted = [...list].sort((a, b) => a.x - b.x);
  const pick = sorted[Math.floor(sorted.length / 2)];
  simulateBillWalk(pick.id, { animate: true });
  $("#explorer").scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ---------- Data Loading & Timeline ---------- */

async function loadCongress(summary) {
  const generation = state.generation, key = `${generation}:${summary.congress}`;
  if (state.cache.has(key)) return state.cache.get(key);
  if (!state.pending.has(key)) {
    const pending = readJSON(safeDataPath(summary.data_file)).then(data => {
      if (!Array.isArray(data.nodes) || !data.nodes.length) throw new Error("The Congress data contains no analyzed members.");
      const alignment = data.alignment;
      if (!alignment || !["reference", "aligned", "reset"].includes(alignment.status)
        || !Number.isInteger(alignment.segment_id) || !Number.isInteger(alignment.root_congress)
        || (alignment.status === "aligned" && (!Number.isInteger(alignment.reference_congress) || !Array.isArray(alignment.anchor_ids)))
        || data.nodes.some(node => !Number.isFinite(node.aligned_x) || !Number.isFinite(node.aligned_y))) {
        throw new Error("The Congress snapshot contains incomplete alignment data.");
      }
      const result = { ...summary, ...data };
      if (generation === state.generation) state.cache.set(key, result);
      return result;
    }).finally(() => state.pending.delete(key));
    state.pending.set(key, pending);
  }
  return state.pending.get(key);
}
function setFixedAxes(index) {
  const source = index.axis_bounds;
  const valid = (a) => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite) && a[0] < a[1];
  state.axes = {
    x: valid(source?.x) ? [...source.x] : [-1, 1],
    y: valid(source?.y) ? [...source.y] : [-1, 1],
    betweenness: valid(source?.betweenness) ? [...source.betweenness] : [0, 1],
    aligned_x: valid(index.aligned_axis_bounds?.x) ? [...index.aligned_axis_bounds.x] : [-1, 1],
    aligned_y: valid(index.aligned_axis_bounds?.y) ? [...index.aligned_axis_bounds.y] : [-1, 1],
  };
}
function fillTimeline() {
  const entries = state.index.congresses, slider = $("#congress-slider");
  slider.max = entries.length - 1;
  slider.disabled = false;
  $("#congress-dots").style.setProperty("--congress-count", entries.length);
  $("#congress-dots").replaceChildren(...entries.map((d, index) => {
    const dot = html("button", "timeline-dot");
    dot.type = "button";
    dot.dataset.congress = d.congress;
    dot.dataset.index = index;
    dot.title = `${ordinal(d.congress)} · ${period(d)}`;
    dot.setAttribute("aria-label", `${ordinal(d.congress)} Congress, ${period(d)}`);
    dot.tabIndex = -1;
    dot.addEventListener("click", () => selectCongress(d.congress));
    dot.addEventListener("keydown", event => {
      const changes = { ArrowLeft: -1, ArrowRight: 1, Home: -entries.length, End: entries.length };
      if (!(event.key in changes)) return;
      event.preventDefault();
      const position = Math.max(0, Math.min(entries.length - 1, index + changes[event.key]));
      selectCongress(entries[position].congress);
      $("#congress-dots").children[position].focus();
    });
    return dot;
  }));
  const labels = entries.length > 1 ? [0, Math.round((entries.length - 1) / 3), Math.round(2 * (entries.length - 1) / 3), entries.length - 1] : [0];
  $("#congress-years").replaceChildren(...[...new Set(labels)].map((position, index) => {
    const label = html("span", "", `${ordinal(entries[position].congress)} · ${entries[position].start_year}`);
    label.style.left = `${position / Math.max(1, entries.length - 1) * 100}%`;
    if (index === 0) label.classList.add("first");
    if (position === entries.length - 1) label.classList.add("last");
    return label;
  }));
}
function syncTimeline(summary) {
  const entries = state.index.congresses;
  const index = entries.findIndex(d => d.congress === summary.congress);
  state.target = summary.congress;
  $("#congress-slider").value = index;
  $("#congress-slider").style.setProperty("--progress", `${index / Math.max(1, entries.length - 1) * 100}%`);
  $("#congress-slider").setAttribute("aria-valuetext", `${ordinal(summary.congress)} Congress, ${summary.start_year} to ${summary.end_year}`);
  $("#congress-readout").textContent = `${ordinal(summary.congress)} Senate · ${period(summary)}`;
  $("#congress-prev").disabled = index <= 0;
  $("#congress-next").disabled = index >= entries.length - 1;
  $("#congress-dots").querySelectorAll(".timeline-dot").forEach(dot => {
    const active = Number(dot.dataset.congress) === summary.congress;
    dot.setAttribute("aria-current", String(active));
    dot.tabIndex = active ? 0 : -1;
  });
}
function stepCongress(direction) {
  if (!state.index) return;
  const entries = state.index.congresses;
  const position = entries.findIndex(d => d.congress === state.target);
  const next = Math.max(0, Math.min(entries.length - 1, position + direction));
  selectCongress(entries[next].congress);
}
function renderSnapshot() {
  const latest = state.index.congresses.at(-1);
  $("#snapshot-status").textContent = `Updated ${dateLabel(state.index.generated_at)}`;
  $("#history-range").textContent = `${state.index.congresses[0].start_year}–${latest.end_year} · ${state.index.congresses.length} CONGRESSES`;
}
function partyBreakdownText(data) {
  const counts = new Map();
  for (const node of data.nodes) {
    const label = node.party_code === 100 ? "D" : node.party_code === 200 ? "R" : node.party_code === 328 ? "I" : node.party;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([label, count]) => `${count} ${label}`).join(" · ");
}
async function selectCongress(congress, updateURL = true) {
  const summary = state.index.congresses.find((d) => Number(d.congress) === Number(congress));
  if (!summary) return;
  const request = ++state.request;
  $("#workspace").setAttribute("aria-busy", "true");
  syncTimeline(summary);
  $("#timeline-status").textContent = `Loading ${ordinal(summary.congress)}…`;
  try {
    const data = await loadCongress(summary);
    if (request !== state.request) return;
    stopWalkTimer();
    state.walk = null;
    state.data = data;
    state.previousData = null;
    state.previousStatus = data.alignment?.status === "aligned" ? "loading" : "none";
    state.query = "";
    $("#senator-search").value = "";
    $("#load-error").hidden = true;
    if (updateURL) {
      const url = new URL(location.href);
      url.searchParams.set("congress", summary.congress);
      history.replaceState(null, "", url);
    }
    renderStats();
    renderLegend();
    renderChart();
    renderDetail();
    renderHistory();
    renderProvenance();
    renderAlignmentInfo();
    renderComparison();
    renderOutliers();
    $("#congress-current").textContent = `${ordinal(data.congress)} Senate · ${period(data)}`;
    $("#congress-meta").textContent = `${partyBreakdownText(data)} · ${number(data.rollcalls)} roll calls · through ${dateLabel(data.last_vote_date)}`;
    const latestSummary = state.index.congresses.at(-1);
    const compareTarget = data.congress === 96 && latestSummary && latestSummary.congress !== 96
      ? `${ordinal(latestSummary.congress)} (${period(latestSummary)})`
      : "96th (1979–81)";
    $("#compare-button").innerHTML = `Compare with ${compareTarget} <span aria-hidden="true">↗</span>`;
    const included = number(data.members || data.nodes.length);
    $("#data-notes").textContent = `${ordinal(data.congress)} Congress (${period(data)}): ${included} analyzed senators (including replacements) across ${number(data.rollcalls)} roll calls through ${dateLabel(data.last_vote_date)}.`;
    $("#plot-range").textContent = `${number(data.rollcalls)} ROLL CALLS · ${period(data)}`;
    loadPreviousCongress(data, request);
  } catch (error) {
    if (request !== state.request) return;
    $("#load-error").textContent = `${error.message} Run the data refresh command in the README and reload. The last successfully loaded chart, if any, remains below.`;
    $("#load-error").hidden = false;
    if (state.data) {
      syncTimeline(state.data);
      if (state.previousStatus === "loading") loadPreviousCongress(state.data, request);
    }
  } finally {
    if (request === state.request) {
      $("#workspace").setAttribute("aria-busy", "false");
      $("#timeline-status").textContent = "";
    }
  }
}
async function loadPreviousCongress(current, request) {
  if (current.alignment?.status !== "aligned") return;
  const summary = state.index.congresses.find(d => d.congress === current.alignment.reference_congress);
  if (!summary) { state.previousStatus = "unavailable"; renderDetail(); return; }
  try {
    const previous = await loadCongress(summary);
    if (state.data !== current || request !== state.request) return;
    state.previousData = previous;
    state.previousStatus = "ready";
  } catch {
    if (state.data !== current || request !== state.request) return;
    state.previousStatus = "unavailable";
  }
  renderDetail();
  renderMemberTrail();
}
function selectMember(node) {
  if (state.walk && String(state.walk.startId) !== String(node.id)) {
    stopWalkTimer();
    state.walk = null;
  }
  state.selected = node.id;
  state.selectedName = prettyName(node.name);
  renderDetail();
  highlightPoints();
  renderWalkOverlay();
}
function clearSelection() {
  stopWalkTimer();
  state.walk = null;
  state.selected = null;
  state.selectedName = "";
  renderDetail();
  highlightPoints();
  renderWalkOverlay();
}
function appendClearSelection(panel) {
  const clear = html("button", "inline-button clear-selection", "Clear selection");
  clear.id = "clear-selection";
  clear.type = "button";
  clear.addEventListener("click", clearSelection);
  panel.append(clear);
}
function selectedMovement() {
  const current = state.data, previous = state.previousData;
  if (!state.aligned || current?.alignment?.status !== "aligned" || !previous
    || previous.congress !== current.alignment.reference_congress
    || current.alignment.segment_id !== previous.alignment?.segment_id
    || !current.alignment.anchor_ids?.includes(Number(state.selected))) return null;
  const node = current.nodes.find(n => String(n.id) === String(state.selected));
  const before = previous.nodes.find(n => String(n.id) === String(state.selected));
  if (!node || !before) return null;
  return { node, before, congress: previous.congress,
    dx: node.aligned_x - before.aligned_x, dy: node.aligned_y - before.aligned_y };
}
function renderAlignmentInfo() {
  const a = state.data.alignment, box = $("#alignment-diagnostics");
  box.replaceChildren();
  if (!a) { box.append(html("p", "", "Alignment data is unavailable. Rebuild the research snapshot.")); return; }
  const intro = a.status === "aligned" ?
    `${ordinal(state.data.congress)} aligned to the ${ordinal(a.reference_congress)} using ${a.anchor_count} shared senators. Fit: ${a.quality}.` :
    `${ordinal(state.data.congress)} starts alignment segment ${a.segment_id}. ${a.reason || "This is the reference frame."}`;
  box.append(html("p", "", intro));
  if (a.status === "aligned") box.append(html("p", "",
    `Anchor RMS distance: ${format(a.residual_before, 4)} before → ${format(a.residual_after, 4)} after. Relative residual: ${format(a.relative_residual, 3)}. No rescaling.`));
  box.append(html("p", "", `Reference frame: ${ordinal(a.root_congress)} Congress. Exact anchors and transforms are included in the downloaded JSON.`));
  $("#alignment-status").hidden = !(state.aligned && ["weak", "reset"].includes(a.quality));
  $("#alignment-status").textContent = a.quality === "weak" ? "Weak alignment fit · see alignment details" :
    "New alignment segment · positions do not link to the preceding Congress";
}
function renderStats() {
  const d = state.data;
  const walkProb = exactChamberCrossProb(d, DEFAULT_WALK_STEPS);
  const bench96 = benchmark96CrossProb(DEFAULT_WALK_STEPS);
  const walkNote = d.congress === 96 || bench96 === null
    ? "10-step Markov reach on ties ≥ 0.5"
    : `vs. ${percent(bench96)} in 96th (1979–81) · ties ≥ 0.5`;
  const specs = [
    ["SPECTRAL CONNECTIVITY", format(d.fiedler_value), "λ₂", "2nd Laplacian eigenvalue; lower means tighter divide"],
    ["SWEEP CONDUCTANCE", format(d.sweep_conductance), "", "Share of tie weight crossing the main cut"],
    ["CROSS-AISLE REACH", percent(walkProb), "10 steps", walkNote],
    ["MEAN BROKERAGE", format(d.mean_betweenness, 4), "", `${number(d.members || d.nodes.length)} senators · ties ≥ 0.5`],
  ];
  $("#stats").replaceChildren(...specs.map(([label, value, suffix, note]) => {
    const card = html("div", "stat");
    const main = html("div", "stat-value", value);
    if (suffix) main.append(html("small", "", suffix));
    card.append(html("div", "stat-label", label), main, html("div", "stat-note", note));
    return card;
  }));
}
function renderLegend() {
  const groups = new Map();
  coordinates(state.data, state.view).forEach(({ node }) => {
    const group = groups.get(node.party_code) || { name: node.party, count: 0, color: partyColor(node) };
    group.count++;
    groups.set(node.party_code, group);
  });
  $("#party-legend").replaceChildren(...[...groups.values()].sort((a, b) => b.count - a.count).map((group) => {
    const item = html("span", "legend-item"), dot = html("span", "legend-dot");
    dot.style.backgroundColor = group.color;
    item.append(dot, document.createTextNode(`${group.name} ${group.count}`));
    return item;
  }));
}
function coordinates(data, view) {
  return data.nodes.map(node => ({ node,
    x: view === "aligned" ? node.aligned_x : node.x,
    y: view === "brokerage" ? node.betweenness : view === "aligned" ? node.aligned_y : node.y }));
}
function nodeCoords(node, view = state.view) {
  return {
    x: view === "aligned" ? node.aligned_x : node.x,
    y: view === "brokerage" ? node.betweenness : view === "aligned" ? node.aligned_y : node.y,
  };
}
function boundsFor(view) {
  return [view === "aligned" ? state.axes.aligned_x : state.axes.x,
    view === "brokerage" ? state.axes.betweenness : view === "aligned" ? state.axes.aligned_y : state.axes.y];
}
function viewportFor(view = state.view) {
  return state.zoom[view] || { k: 1, x: .5, y: .5 };
}
function clampViewport(viewport) {
  const k = Math.max(1, Math.min(8, viewport.k)), half = .5 / k;
  const clamp = value => Math.max(half, Math.min(1 - half, value));
  return { k, x: clamp(viewport.x), y: clamp(viewport.y) };
}
function visibleBounds(view) {
  const { k, x, y } = viewportFor(view);
  return boundsFor(view).map(([lo, hi], index) => {
    const center = index === 0 ? x : y, span = hi - lo;
    return [lo + (center - .5 / k) * span, lo + (center + .5 / k) * span];
  });
}
function renderZoomControls() {
  const { k } = viewportFor();
  $("#zoom-level").textContent = `${Math.round(k * 100)}%`;
  $("#zoom-out").disabled = k <= 1;
  $("#zoom-in").disabled = k >= 8;
  $("#zoom-reset").disabled = k <= 1;
  $("#plot-source").textContent = `${state.aligned ? "Shared-senator alignment" : "Raw eigenvectors"} · ${k > 1 ? "Zoom held across Congresses" : "Fixed axes"}`;
}
function repaintScatter() {
  const svg = $("#main-chart svg");
  if (!svg || !state.data) return;
  const hadFocus = svg.contains(document.activeElement);
  const fresh = buildScatter(state.data, { interactive: false });
  svg.replaceChildren(...fresh.childNodes);
  for (const [key, value] of Object.entries(fresh.dataset)) svg.dataset[key] = value;
  if (hadFocus) svg.focus({ preventScroll: true });
  highlightPoints();
  renderWalkOverlay();
  renderZoomControls();
}
function zoomBy(factor, anchor = { x: .5, y: .5 }) {
  if (!state.data) return;
  const old = viewportFor(), k = Math.max(1, Math.min(8, old.k * factor));
  state.zoom[state.view] = clampViewport({ k,
    x: old.x + (anchor.x - .5) * (1 / old.k - 1 / k),
    y: old.y + (anchor.y - .5) * (1 / old.k - 1 / k) });
  repaintScatter();
}
function resetZoom() {
  if (!state.data) return;
  delete state.zoom[state.view];
  repaintScatter();
}
function bindScatterNavigation(svg) {
  let drag = null, suppressClick = false;
  const position = event => {
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse()), d = svg.dataset;
    return { x: (p.x - Number(d.plotLeft)) / (Number(d.plotRight) - Number(d.plotLeft)),
      y: (Number(d.plotBottom) - p.y) / (Number(d.plotBottom) - Number(d.plotTop)) };
  };
  const inside = p => p && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
  svg.addEventListener("wheel", event => {
    const p = position(event);
    if (!inside(p)) return;
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 300 : 1);
    zoomBy(Math.exp(-Math.max(-200, Math.min(200, delta)) * .002), p);
  }, { passive: false });
  svg.addEventListener("pointerdown", event => {
    suppressClick = false;
    const p = position(event);
    if (event.button !== 0 || !event.isPrimary || event.target.closest(".point") || !inside(p) || viewportFor().k <= 1) return;
    event.preventDefault();
    drag = { id: event.pointerId, p, x: event.clientX, y: event.clientY, viewport: { ...viewportFor() }, moved: false };
    svg.setPointerCapture(event.pointerId);
  });
  svg.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4 && !drag.moved) return;
    const p = position(event);
    if (!p) return;
    drag.moved = true;
    svg.classList.add("is-panning");
    const start = drag.viewport;
    state.zoom[state.view] = clampViewport({ k: start.k, x: start.x - (p.x - drag.p.x) / start.k, y: start.y - (p.y - drag.p.y) / start.k });
    repaintScatter();
  });
  const finish = event => {
    if (!drag || drag.id !== event.pointerId) return;
    suppressClick = event.type === "pointerup" && drag.moved;
    drag = null;
    svg.classList.remove("is-panning");
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
  };
  svg.addEventListener("pointerup", finish);
  svg.addEventListener("pointercancel", finish);
  svg.addEventListener("lostpointercapture", finish);
  svg.addEventListener("click", event => {
    if (suppressClick) { suppressClick = false; return; }
    if (!event.target.closest(".point")) clearSelection();
  });
  svg.addEventListener("keydown", event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Escape") clearSelection();
    else if (event.key === "+" || event.key === "=") zoomBy(1.25);
    else if (event.key === "-") zoomBy(1 / 1.25);
    else if (event.key === "0") resetZoom();
    else return;
    event.preventDefault();
  });
}
function matches(node) {
  return !state.query || `${node.name} ${prettyName(node.name)} ${node.state} ${node.party}`.toLowerCase().includes(state.query);
}
function buildScatter(data, { compact = false, view = state.view, sharedBounds = null, interactive = true } = {}) {
  const mobile = window.innerWidth < 760;
  const width = compact ? 560 : (mobile ? 400 : 860), height = compact ? 280 : (mobile ? 315 : 355);
  const margin = { left: compact ? 50 : 58, right: 24, top: 25, bottom: 51 };
  const points = coordinates(data, view);
  const [xb, yb] = sharedBounds || (compact ? boundsFor(view) : visibleBounds(view));
  const sx = (v) => margin.left + (v - xb[0]) / (xb[1] - xb[0]) * (width - margin.left - margin.right);
  const sy = (v) => height - margin.bottom - (v - yb[0]) / (yb[1] - yb[0]) * (height - margin.top - margin.bottom);
  const aligned = view === "aligned";
  const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, role: "group", tabindex: compact ? -1 : 0, "aria-label": `${ordinal(data.congress)} Senate ${view} chart. Use Tab to explore senators. Plus and minus zoom, 0 resets, Escape clears selection.`, "data-aligned": aligned, "data-zoom": compact ? 1 : viewportFor(view).k, "data-x-min": xb[0], "data-x-max": xb[1], "data-y-min": yb[0], "data-y-max": yb[1], "data-plot-left": margin.left, "data-plot-right": width - margin.right, "data-plot-top": margin.top, "data-plot-bottom": height - margin.bottom });
  svg.append(el("title", {}, `${ordinal(data.congress)} Senate: ${aligned ? "aligned" : "raw"} spectral ${view === "brokerage" ? "coordinate versus betweenness" : "embedding"}`));
  const clipID = `plot-clip-${++chartSequence}`, defs = el("defs"), clip = el("clipPath", { id: clipID });
  const plotRect = { x: margin.left, y: margin.top, width: width - margin.left - margin.right, height: height - margin.top - margin.bottom };
  clip.append(el("rect", plotRect)); defs.append(clip); svg.append(defs);
  svg.append(el("rect", { ...plotRect, class: "plot-hit-area", fill: "transparent" }));
  for (let i = 0; i <= 4; i++) {
    const x = xb[0] + i * (xb[1] - xb[0]) / 4, y = yb[0] + i * (yb[1] - yb[0]) / 4;
    svg.append(el("line", { x1: sx(x), x2: sx(x), y1: margin.top, y2: height - margin.bottom, class: "chart-grid" }));
    svg.append(el("line", { x1: margin.left, x2: width - margin.right, y1: sy(y), y2: sy(y), class: "chart-grid" }));
    svg.append(el("text", { x: sx(x), y: height - margin.bottom + 19, "text-anchor": "middle", class: "chart-tick" }, format(x, 2)));
    svg.append(el("text", { x: margin.left - 10, y: sy(y) + 4, "text-anchor": "end", class: "chart-tick" }, format(y, view === "brokerage" ? 3 : 2)));
  }
  svg.append(el("text", { x: (width + margin.left) / 2, y: height - 6, "text-anchor": "middle", class: "chart-label" }, aligned ? "Aligned spectral axis 1" : "Fiedler coordinate · v₂"));
  svg.append(el("text", { transform: `translate(13,${(height - margin.bottom) / 2}) rotate(-90)`, "text-anchor": "middle", class: "chart-label" }, view === "brokerage" ? "Betweenness centrality" : aligned ? "Aligned spectral axis 2" : "Secondary coordinate · v₃"));
  const plot = el("g", { class: "plot-content", "clip-path": `url(#${clipID})` });
  svg.append(plot);
  plot.append(el("line", { x1: sx(0), x2: sx(0), y1: margin.top, y2: height - margin.bottom, class: "chart-zero" }));
  plot.append(el("line", { x1: margin.left, x2: width - margin.right, y1: sy(0), y2: sy(0), class: "chart-zero" }));
  if (view === "network") {
    const byID = new Map(points.map((p) => [String(p.node.id), p]));
    const edges = (data.edges || []).filter((edge) => edge.weight >= state.threshold);
    edges.forEach((edge) => {
      const source = byID.get(String(edge.source)), target = byID.get(String(edge.target));
      if (!source || !target) return;
      plot.append(el("line", { x1: sx(source.x), y1: sy(source.y), x2: sx(target.x), y2: sy(target.y), stroke: "#688774", "stroke-width": 0.65, opacity: state.query ? 0.04 : Math.max(0.035, 0.18 - edges.length / 40000) }));
    });
    if (!compact) $("#edge-count").textContent = `${number(edges.length)} visible ties`;
  }
  points.forEach(({ node, x, y }) => {
    const isSelected = !compact && String(state.selected) === String(node.id);
    const inFrame = x >= xb[0] && x <= xb[1] && y >= yb[0] && y <= yb[1];
    const description = aligned ? `Aligned axes: ${format(node.aligned_x, 4)}, ${format(node.aligned_y, 4)} · Brokerage: ${format(node.betweenness, 4)}` :
      `Fiedler: ${format(node.x, 4)} · Brokerage: ${format(node.betweenness, 4)}`;
    const circle = el("circle", { cx: sx(x), cy: sy(y), r: compact ? 3.5 : (mobile ? 3.8 : 4.4), fill: partyColor(node), class: `point${!compact && !matches(node) ? " dim" : ""}${isSelected ? " selected" : ""}`, tabindex: compact || !inFrame ? -1 : 0, "aria-hidden": String(!inFrame), role: "button", "aria-label": `${prettyName(node.name)}, ${node.party}, ${node.state}. ${description}` });
    circle.append(el("title", {}, `${prettyName(node.name)} · ${node.party} · ${node.state}\n${description}`));
    if (!compact) {
      const activate = () => selectMember(node);
      circle.dataset.id = node.id;
      circle.addEventListener("click", activate);
      circle.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } });
      circle.addEventListener("focus", activate);
    }
    plot.append(circle);
  });
  if (!compact && interactive) bindScatterNavigation(svg);
  return svg;
}

function renderWalkOverlay() {
  const svg = $("#main-chart svg");
  if (!svg) return;
  svg.querySelector("#walk-overlay")?.remove();
  const points = svg.querySelectorAll(".point");
  const walk = state.walk;
  if (!walk || !state.data || walk.congress !== state.data.congress) {
    points.forEach(p => { p.classList.remove("walk-dim", "walk-visited"); });
    return;
  }
  const shown = Math.min(walk.shownStep, walk.steps);
  const visitedIds = new Set(walk.pathNodes.slice(0, shown + 1).map(n => String(n.id)));
  points.forEach(p => {
    const visited = visitedIds.has(p.dataset.id);
    p.classList.toggle("walk-dim", !visited);
    p.classList.toggle("walk-visited", visited);
  });

  const d = svg.dataset;
  const sx = value => Number(d.plotLeft) + (value - Number(d.xMin)) / (Number(d.xMax) - Number(d.xMin)) * (Number(d.plotRight) - Number(d.plotLeft));
  const sy = value => Number(d.plotBottom) - (value - Number(d.yMin)) / (Number(d.yMax) - Number(d.yMin)) * (Number(d.plotBottom) - Number(d.plotTop));
  const plot = svg.querySelector(".plot-content");
  const layer = el("g", { id: "walk-overlay", "pointer-events": "none", "data-steps": walk.steps, "data-shown": shown });

  for (let i = 0; i < shown; i++) {
    const a = nodeCoords(walk.pathNodes[i]), b = nodeCoords(walk.pathNodes[i + 1]);
    const x1 = sx(a.x), y1 = sy(a.y), x2 = sx(b.x), y2 = sy(b.y);
    const isCross = walk.crossFlags[i] !== walk.crossFlags[i + 1];
    // Slight quadratic curve so back-and-forth hops stay legible.
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(22, len * 0.14) * (i % 2 === 0 ? 1 : -1);
    const cx = mx - (dy / len) * bend, cy = my + (dx / len) * bend;
    layer.append(el("path", {
      d: `M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`,
      class: `walk-segment${isCross ? " cross-aisle" : ""}`,
    }));
  }

  const startPos = nodeCoords(walk.pathNodes[0]);
  layer.append(el("circle", { cx: sx(startPos.x), cy: sy(startPos.y), r: 8.5, class: "walk-start-ring" }));

  if (walk.firstCrossStep !== null && shown >= walk.firstCrossStep) {
    const crossNode = walk.pathNodes[walk.firstCrossStep];
    const cp = nodeCoords(crossNode);
    const cx = sx(cp.x), cy = sy(cp.y);
    layer.append(el("circle", { cx, cy, r: 9.5, class: "walk-cross-halo" }));
    const lblY = cy + 19 > Number(d.plotBottom) - 4 ? cy - 13 : cy + 19;
    const lbl = el("text", { x: cx, y: lblY, "text-anchor": "middle", class: "walk-step-label" }, `Step ${walk.firstCrossStep}: ${shortSurname(crossNode.name)} (${partyShort(crossNode)})`);
    if (cx < Number(d.plotLeft) + 75) { lbl.setAttribute("x", cx + 10); lbl.setAttribute("text-anchor", "start"); }
    else if (cx > Number(d.plotRight) - 75) { lbl.setAttribute("x", cx - 10); lbl.setAttribute("text-anchor", "end"); }
    layer.append(lbl);
  }

  const curNode = walk.pathNodes[shown];
  const curPos = nodeCoords(curNode);
  layer.append(el("circle", { cx: sx(curPos.x), cy: sy(curPos.y), r: 5.5, class: "walk-token" }));

  plot.insertBefore(layer, plot.querySelector(".point"));
}

function highlightPoints() {
  $("#main-chart").querySelectorAll(".point").forEach((point) => point.classList.toggle("selected", point.dataset.id === String(state.selected)));
  const svg = $("#main-chart svg"), selected = $("#main-chart .point.selected");
  svg?.querySelector(".point-label")?.remove();
  if (selected) {
    const node = state.data.nodes.find(item => String(item.id) === String(state.selected));
    const x = Number(selected.getAttribute("cx")), y = Number(selected.getAttribute("cy"));
    const label = el("text", { x: x + 9, y: y - 11, class: "point-label", "pointer-events": "none" }, prettyName(node.name));
    if (x > svg.viewBox.baseVal.width * .62) { label.setAttribute("x", x - 9); label.setAttribute("text-anchor", "end"); }
    svg.querySelector(".plot-content").append(label);
  }
  $("#outlier-list").querySelectorAll(".outlier-button").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.id === String(state.selected))));
  const nudge = $("#walk-nudge-button");
  if (nudge) nudge.hidden = state.selected !== null;
  renderMemberTrail();
}
function renderMemberTrail() {
  const svg = $("#main-chart svg");
  svg?.querySelector("#member-trail")?.remove();
  const movement = selectedMovement();
  if (!svg || !movement || state.view === "brokerage") return;
  const d = svg.dataset;
  const sx = value => Number(d.plotLeft) + (value - Number(d.xMin)) / (Number(d.xMax) - Number(d.xMin)) * (Number(d.plotRight) - Number(d.plotLeft));
  const sy = value => Number(d.plotBottom) - (value - Number(d.yMin)) / (Number(d.yMax) - Number(d.yMin)) * (Number(d.plotBottom) - Number(d.plotTop));
  const trail = el("g", { id: "member-trail", "data-member-id": movement.node.id,
    "data-from-congress": movement.congress, "data-to-congress": state.data.congress, "pointer-events": "none" });
  trail.append(el("line", { class: "trail-line", x1: sx(movement.before.aligned_x), y1: sy(movement.before.aligned_y),
    x2: sx(movement.node.aligned_x), y2: sy(movement.node.aligned_y) }));
  trail.append(el("circle", { class: "trail-start", cx: sx(movement.before.aligned_x), cy: sy(movement.before.aligned_y), r: 6 }));
  trail.append(el("title", {}, `${prettyName(movement.node.name)}: hollow marker shows ${ordinal(movement.congress)} Congress; filled point shows ${ordinal(state.data.congress)}.`));
  svg.querySelector(".plot-content").insertBefore(trail, svg.querySelector(".point"));
}
function renderChart() {
  if (!state.data) return;
  const config = {
    spectral: ["SPECTRAL GEOMETRY", "Laplacian embedding", "Each point is a senator positioned by the normalized Laplacian’s first two non-trivial eigenvectors (v₂, v₃). Party colors are applied after computation.", ""],
    aligned: ["SHARED-SENATOR ALIGNMENT", "Tracking senators across terms", "Rigid Procrustes alignment links each Congress to the previous one using continuing senators. Select a senator and move the timeline to trace relative movement.", ""],
    network: ["WEIGHTED VOTING NETWORK", "Strong voting ties", "Lines connect senator pairs whose transformed voting correlation meets the display threshold. Positions match the raw Geometry view.", "This slider filters displayed ties only. Spectral metrics use the full graph; brokerage and random walks use ties ≥ 0.5."],
    brokerage: ["SHORTEST-PATH BROKERAGE", "Who lies on the shortest paths?", "Height shows weighted shortest-path betweenness on ties ≥ 0.5. Higher scores identify structural bridges between voting blocs.", "Short service can inflate brokerage because missing votes are encoded as zero. Check each senator’s record coverage before interpreting high scores."],
  }[state.view];
  $("#plot-eyebrow").textContent = config[0];
  $("#plot-title").textContent = config[1];
  $("#view-description").textContent = config[2];
  $("#interpretation-text").textContent = config[3];
  $("#interpretation-text").parentElement.hidden = !config[3];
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
function renderOutliers() {
  const data = state.data, inspector = $("#outlier-inspector");
  inspector.hidden = data.congress !== 119;
  $("#outlier-list").replaceChildren();
  if (inspector.hidden) return;
  const identifiers = [42508, 42507, 21355, 41104, 49703, 40300];
  identifiers.forEach(id => {
    const node = data.nodes.find(item => item.id === id);
    if (!node) return;
    const button = html("button", "outlier-button");
    button.type = "button"; button.dataset.id = id;
    button.setAttribute("aria-pressed", String(String(state.selected) === String(id)));
    button.append(html("strong", "", prettyName(node.name)), html("span", "", `${node.state} · ${number(node.votes_cast)} / ${number(data.rollcalls)} encoded votes`));
    button.addEventListener("click", () => {
      stopWalkTimer();
      state.walk = null;
      state.selected = id;
      state.selectedName = prettyName(node.name);
      state.query = "";
      $("#senator-search").value = "";
      renderDetail(); renderChart();
    });
    $("#outlier-list").append(button);
  });
  const excluded = data.provenance?.excluded_members || [];
  $("#outlier-office-note").textContent = excluded.map(node => `${prettyName(node.name)}: ${node.reason}.`).join(" ");
}
function renderSearch() {
  const container = $("#search-results");
  container.hidden = !state.query;
  container.replaceChildren();
  if (!state.query) return;
  const results = state.data.nodes.filter(matches);
  if (!results.length) {
    const exclusions = (state.data.provenance?.excluded_members || []).filter(node =>
      `${node.name} ${prettyName(node.name)}`.toLowerCase().includes(state.query));
    if (exclusions.length) exclusions.forEach(node => container.append(html("p", "", `${prettyName(node.name)} is excluded from this Congress: ${node.reason}.`)));
    else container.append(html("p", "", "No matching senators. Try a surname, state, or party."));
    return;
  }
  results.slice(0, 12).forEach((node) => {
    const button = html("button", "", prettyName(node.name));
    button.type = "button";
    button.addEventListener("click", () => selectMember(node));
    container.append(button);
  });
  if (results.length > 12) container.append(html("p", "", `${results.length} matches. Refine the search to see more names.`));
}

function buildWalkComparisonBars(chamberProb, bench96Prob, congressNumber) {
  const wrap = html("div", "walk-compare-bars");
  const addBar = (label, value, extraClass = "") => {
    const row = html("div", "walk-bar-row");
    const track = html("div", "walk-bar-track");
    const fill = html("div", `walk-bar-fill${extraClass ? ` ${extraClass}` : ""}`);
    const pct = Math.max(0, Math.min(100, (value || 0) * 100));
    fill.style.width = pct === 0 ? "0%" : `${Math.max(2, pct)}%`;
    track.append(fill);
    row.append(html("span", "", label), track, html("span", "", percent(value)));
    wrap.append(row);
  };
  addBar(`${ordinal(congressNumber)} avg`, chamberProb, chamberProb === 0 ? "zero" : "");
  if (congressNumber !== 96 && bench96Prob !== null) {
    addBar("96th (79–81)", bench96Prob, "benchmark");
  }
  return wrap;
}

function appendWalkSimulator(panel, node) {
  const section = html("div", "walk-section");
  section.id = "walk-simulator";
  const header = html("div", "walk-header");
  header.append(html("span", "detail-label", "BILL RANDOM WALK · P = D⁻¹W"));
  section.append(header);

  const stepsRow = html("div", "walk-steps-row");
  stepsRow.append(html("span", "walk-steps-label", "Steps"));
  const presets = html("div", "walk-step-presets");
  presets.setAttribute("role", "group");
  presets.setAttribute("aria-label", "Random walk step presets");
  WALK_STEP_PRESETS.forEach(count => {
    const btn = html("button", "", String(count));
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(state.walkSteps === count));
    btn.addEventListener("click", () => {
      state.walkSteps = count;
      if (state.walk && String(state.walk.startId) === String(node.id)) simulateBillWalk(node.id, { animate: true });
      else renderDetail();
    });
    presets.append(btn);
  });
  const input = html("input", "walk-steps-input");
  input.id = "walk-steps-input";
  input.type = "number";
  input.min = "1";
  input.max = "50";
  input.value = String(state.walkSteps);
  input.setAttribute("aria-label", "Number of random walk steps");
  input.addEventListener("change", () => {
    const next = Math.max(1, Math.min(50, Math.round(Number(input.value) || DEFAULT_WALK_STEPS)));
    state.walkSteps = next;
    input.value = String(next);
    if (state.walk && String(state.walk.startId) === String(node.id)) simulateBillWalk(node.id, { animate: true });
    else renderDetail();
  });
  stepsRow.append(presets, input);
  section.append(stepsRow);

  const activeWalk = state.walk && state.walk.congress === state.data.congress && String(state.walk.startId) === String(node.id) ? state.walk : null;
  const actions = html("div", "walk-actions");
  const runBtn = html("button", "walk-primary-button", activeWalk ? "Simulate again" : "Simulate bill walk");
  runBtn.id = "simulate-walk-button";
  runBtn.type = "button";
  runBtn.addEventListener("click", () => simulateBillWalk(node.id, { animate: true }));
  actions.append(runBtn);
  if (activeWalk) {
    const clearBtn = html("button", "walk-secondary-button", "Clear");
    clearBtn.id = "clear-walk-button";
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => clearWalk());
    actions.append(clearBtn);
  }
  section.append(actions);

  const { prob: senatorProb, expectedSteps, label: targetLabel } = exactSenatorCrossProb(state.data, node.id, state.walkSteps);
  const chamberProb = exactChamberCrossProb(state.data, state.walkSteps);
  const bench96Prob = benchmark96CrossProb(state.walkSteps);

  const baseline = html("div", "walk-baseline");
  const topRow = html("div", "walk-baseline-row");
  topRow.append(
    html("span", "", `Exact ${state.walkSteps}-step reach to ${targetLabel}`),
    html("strong", "", percent(senatorProb)),
  );
  const hitRow = html("div", "walk-baseline-row walk-hitting-row");
  hitRow.append(
    html("span", "", "Expected steps to cross"),
    html("strong", "", formatExpectedSteps(expectedSteps)),
  );
  baseline.append(topRow, hitRow, buildWalkComparisonBars(chamberProb, bench96Prob, state.data.congress));
  section.append(baseline);

  if (activeWalk) {
    const report = html("div", "walk-result");
    report.id = "walk-report";
    const crossed = activeWalk.firstCrossStep !== null;
    const badge = html(
      "div",
      `walk-outcome ${crossed ? "crossed" : "trapped"}`,
      crossed
        ? `Crossed to ${activeWalk.targetLabel} at step ${activeWalk.firstCrossStep}`
        : activeWalk.exactProb === 0
          ? `Trapped · 0% reach to ${activeWalk.targetLabel}`
          : `Stayed in bloc · 0 crossings in ${activeWalk.steps} steps`,
    );
    report.append(badge);

    const mini = html("div", "walk-stats-mini");
    const endNode = activeWalk.pathNodes[activeWalk.pathNodes.length - 1];
    [
      ["EXPECTED TO CROSS", formatExpectedSteps(activeWalk.expectedSteps)],
      ["SENATORS REACHED", `${activeWalk.uniqueCount} unique`],
      ["FINAL STOP", `${shortSurname(endNode.name)} (${partyShort(endNode)})`],
      ["THIS DRAW", crossed ? `Crossed (step ${activeWalk.firstCrossStep})` : "0 crossings"],
    ].forEach(([lbl, val]) => {
      const box = html("div");
      box.append(html("span", "", lbl), html("strong", "", val));
      mini.append(box);
    });
    report.append(mini);

    if (activeWalk.exactProb === 0) {
      report.append(html("p", "walk-note",
        `No positive-correlation ties (r ≥ 0) bridge ${prettyName(node.name)}’s bloc to ${activeWalk.targetLabel} in the ${ordinal(state.data.congress)} Senate, so any random walk on this network remains inside its starting cluster.`));
    }

    const trail = html("div", "walk-trail-list");
    trail.setAttribute("aria-label", "Simulated bill path");
    activeWalk.pathNodes.forEach((stepNode, idx) => {
      if (idx > 0) trail.append(html("span", "walk-hop-arrow", "→"));
      const isCrossStep = idx > 0 && activeWalk.crossFlags[idx] !== activeWalk.crossFlags[idx - 1];
      const hop = html("span", `walk-hop${isCrossStep ? " is-cross" : ""}`, `${idx}. ${shortSurname(stepNode.name)} (${partyShort(stepNode)})`);
      hop.title = `Step ${idx}: ${prettyName(stepNode.name)} (${stepNode.party}, ${stepNode.state})`;
      trail.append(hop);
    });
    report.append(trail);

    if (state.data.congress !== 96 && chamberProb < 0.65 && state.index?.congresses?.some(d => d.congress === 96)) {
      const contrast = html("button", "walk-contrast-button", "Compare a walk in the 96th Senate (1979–81) →");
      contrast.id = "walk-compare-96";
      contrast.type = "button";
      contrast.addEventListener("click", compareWalkIn96th);
      report.append(contrast);
    }
    section.append(report);
  } else if (senatorProb === 0 && state.data.congress !== 96 && state.index?.congresses?.some(d => d.congress === 96)) {
    const contrast = html("button", "walk-contrast-button", "Try a walk in the 96th Senate (1979–81) →");
    contrast.type = "button";
    contrast.addEventListener("click", compareWalkIn96th);
    section.append(contrast);
  }

  panel.append(section);
}

function appendUnselectedNudge(panel) {
  panel.append(
    html("span", "detail-label", "EXPLORE A POINT"),
    html("p", "", "Click a senator on the chart or search by name to inspect their record and follow them across Congresses."),
  );
  const box = html("div", "walk-nudge-box");
  box.id = "walk-nudge-box";
  const chamberProb = exactChamberCrossProb(state.data, state.walkSteps);
  const bench96Prob = benchmark96CrossProb(state.walkSteps);
  const blurb = state.data.congress === 96 || bench96Prob === null
    ? `Simulate a ${state.walkSteps}-step random walk (P = D⁻¹W) of a bill across voting ties. Chamber cross-aisle reach: ${percent(chamberProb)}.`
    : `In the ${ordinal(state.data.congress)} Senate, a ${state.walkSteps}-step bill walk has a ${percent(chamberProb)} chance of crossing party lines — vs. ${percent(bench96Prob)} in 1979–81.`;
  const btn = html("button", "walk-primary-button", "Simulate a bill walk");
  btn.id = "nudge-simulate-button";
  btn.type = "button";
  btn.addEventListener("click", launchRandomSenatorWalk);
  box.append(html("span", "detail-label", "BILL RANDOM WALK"), html("p", "", blurb), btn);

  const picks = representativeSponsors(state.data);
  if (picks.length) {
    box.append(html("span", "walk-picks-caption", "Or start from a median / bridge senator:"));
    const chips = html("div", "walk-quick-picks");
    picks.forEach(sponsor => {
      const chip = html("button", "walk-pick-chip");
      chip.type = "button";
      const dot = html("span", "walk-pick-dot");
      dot.style.backgroundColor = partyColor(sponsor);
      chip.append(dot, document.createTextNode(`${shortSurname(sponsor.name)} (${partyShort(sponsor)})`));
      chip.title = `Select ${prettyName(sponsor.name)} and run a live random walk`;
      chip.addEventListener("click", () => simulateBillWalk(sponsor.id, { animate: true }));
      chips.append(chip);
    });
    box.append(chips);
  }
  panel.append(box);
}

function renderDetail() {
  const panel = $("#senator-detail");
  panel.replaceChildren();
  const node = state.data.nodes.find((item) => String(item.id) === String(state.selected));
  if (!node) {
    if (state.selected !== null) {
      const excluded = state.data.provenance?.excluded_members?.find(n => String(n.id) === String(state.selected));
      panel.append(html("span", "detail-label", "TRACKED SENATOR"), html("h4", "", state.selectedName),
        html("p", "", `Not included in the ${ordinal(state.data.congress)} Congress analysis.${excluded ? ` ${excluded.reason}.` : ""}`));
      panel.append(html("p", "", "Move the timeline to follow their eligible records."));
      appendClearSelection(panel);
    } else {
      appendUnselectedNudge(panel);
    }
    return;
  }
  panel.append(html("span", "detail-label", "SELECTED SENATOR"), html("h4", "", prettyName(node.name)), html("p", "", `${node.party} · ${node.state}`));
  const values = html("div", "detail-values");
  const coverage = Number(node.votes_cast) / state.data.rollcalls;
  const positions = state.aligned ?
    [["ALIGNED AXIS 1", format(node.aligned_x, 4)], ["ALIGNED AXIS 2", format(node.aligned_y, 4)]] :
    [["FIEDLER · v₂", format(node.x, 4)], ["SECONDARY · v₃", format(node.y, 4)]];
  positions.push(["BROKERAGE", format(node.betweenness, 4)]);
  [...positions, ["ENCODED ±1 VOTES", number(node.votes_cast)], ["RECORD COVERAGE", `${format(coverage * 100, 1)}%`]].forEach(([label, value]) => {
    const item = html("div");
    item.append(html("span", "", label), html("strong", "", value));
    values.append(item);
  });
  panel.append(values);
  const movement = selectedMovement();
  if (movement) {
    panel.append(html("span", "detail-label movement-heading", `CHANGE SINCE ${ordinal(movement.congress).toUpperCase()}`),
      html("p", "member-change", `Δ axis 1: ${format(movement.dx, 4)} · Δ axis 2: ${format(movement.dy, 4)}`),
      html("p", "", state.view === "brokerage" ? "Relative movement after fitting shared senators." : "Hollow marker: previous Congress. Filled point: this Congress."));
    if (state.data.alignment.quality === "weak") panel.append(html("p", "coverage-warning", "Weak alignment fit. Inspect the alignment details before interpreting this change."));
  } else if (state.aligned && state.previousStatus === "loading") panel.append(html("p", "", "Loading the previous Congress’s position…"));
  else if (state.aligned && state.previousStatus === "unavailable") panel.append(html("p", "", "Previous Congress unavailable; movement is not shown."));
  if (coverage < 0.1) panel.append(html("p", "coverage-warning", "Low record coverage. Zero-coded nonservice or missing votes can inflate apparent brokerage. This fraction is not a service-adjusted attendance rate."));
  appendWalkSimulator(panel, node);
  appendClearSelection(panel);
}

/* ---------- Historical Chart, Comparison, Provenance ---------- */

function renderHistory() {
  if (!state.index || !state.data) return;
  const metric = $("#history-metric").value, info = metricInfo[metric];
  const isPercent = Boolean(info[3]);
  $("#history-chart-title").textContent = info[0];
  $("#history-description").textContent = info[1];
  const items = state.index.congresses.filter((d) => typeof d[metric] === "number" && Number.isFinite(d[metric]));
  if (!items.length) { $("#history-chart").replaceChildren(html("p", "", "No values are available for this measure.")); return; }
  const mobile = window.innerWidth < 760;
  const width = mobile ? 400 : 1200, height = mobile ? 250 : 238;
  const margin = { l: 48, r: 20, t: 28, b: 38 };
  const start = Math.min(...items.map((d) => d.start_year)), end = Math.max(...items.map((d) => d.start_year));
  const max = isPercent ? 1.0 : Math.max(...items.map((d) => d[metric]), 0.001) * 1.12;
  const sx = (x) => margin.l + (x - start) / Math.max(end - start, 1) * (width - margin.l - margin.r);
  const sy = (y) => height - margin.b - y / max * (height - margin.t - margin.b);
  const svg = el("svg", { viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": `${info[2]} across ${items.length} Congresses. Each point selects a Congress.` });
  const tickCount = isPercent ? 4 : 3;
  for (let i = 0; i <= tickCount; i++) {
    const value = i * max / tickCount;
    svg.append(el("line", { x1: margin.l, x2: width - margin.r, y1: sy(value), y2: sy(value), class: "chart-grid" }));
    const label = isPercent ? `${Math.round(value * 100)}%` : format(value, max < 0.1 ? 3 : 2);
    svg.append(el("text", { x: margin.l - 10, y: sy(value) + 4, "text-anchor": "end", class: "chart-tick" }, label));
  }
  const years = [...new Set([start, ...[1800, 1850, 1900, 1950, 2000].filter((y) => y > start + 15 && y < end - 15), end])];
  years.forEach((year) => svg.append(el("text", { x: sx(year), y: height - 12, class: "chart-tick", "text-anchor": "middle" }, year)));
  if (start < 1861 && end > 1861 && !mobile) {
    svg.append(el("line", { x1: sx(1861), x2: sx(1861), y1: margin.t, y2: height - margin.b, stroke: "#d5bca8", "stroke-dasharray": "3 4" }));
    svg.append(el("text", { x: sx(1861), y: margin.t - 8, "text-anchor": "middle", class: "chart-tick" }, "1861 · Civil War"));
  }
  if (start < 1995 && end > 1995 && !mobile) {
    svg.append(el("line", { x1: sx(1995), x2: sx(1995), y1: margin.t, y2: height - margin.b, stroke: "#d5bca8", "stroke-dasharray": "3 4" }));
    svg.append(el("text", { x: sx(1995), y: margin.t - 8, "text-anchor": "middle", class: "chart-tick" }, "1995 · 104th"));
  }
  let segment = [];
  const segments = [];
  items.forEach((item, index) => {
    if (index && item.congress !== items[index - 1].congress + 1) { segments.push(segment); segment = []; }
    segment.push(item);
  });
  segments.push(segment);
  segments.forEach((series) => {
    const path = series.map((d, i) => `${i ? "L" : "M"}${sx(d.start_year)},${sy(d[metric])}`).join(" ");
    svg.append(el("path", { d: path, stroke: "#557963", "stroke-width": 1.8, fill: "none" }));
  });
  items.forEach((d) => {
    const active = d.congress === state.data.congress;
    if (active) svg.append(el("line", { x1: sx(d.start_year), x2: sx(d.start_year), y1: margin.t, y2: height - margin.b, stroke: "#ba7547", "stroke-dasharray": "2 4", opacity: 0.5 }));
    const formatted = isPercent ? percent(d[metric]) : format(d[metric], 4);
    const circle = el("circle", { cx: sx(d.start_year), cy: sy(d[metric]), r: active ? 5.5 : 3, fill: active ? "#bb7547" : "#698972", class: "history-dot", tabindex: 0, role: "button", "aria-label": `${ordinal(d.congress)} Congress, ${period(d)}: ${formatted}. Select to explore.` });
    circle.append(el("title", {}, `${ordinal(d.congress)} · ${period(d)}\n${info[2]}: ${formatted}`));
    const activate = () => { selectCongress(d.congress); };
    circle.addEventListener("click", activate);
    circle.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } });
    svg.append(circle);
  });
  $("#history-chart").replaceChildren(svg);
}
async function renderComparison() {
  const panel = $("#comparison-panel");
  panel.hidden = !state.compare;
  if (!state.compare || !state.data) return;
  const current = state.data, view = state.view, aligned = state.aligned;
  const latest = state.index.congresses.at(-1);
  const partnerSummary = current.congress === 96 && latest && latest.congress !== 96
    ? latest
    : state.index.congresses.find((d) => d.congress === 96);
  if (!partnerSummary) { panel.replaceChildren(html("p", "", "The 96th Congress snapshot is not available. Refresh Congress 96 to enable this comparison.")); return; }
  try {
    const partner = await loadCongress(partnerSummary);
    if (!state.compare || state.data !== current || state.view !== view || state.aligned !== aligned) return;
    const sharedBounds = boundsFor(view);
    const pair = partner.congress < current.congress ? [partner, current] : [current, partner];
    panel.replaceChildren(html("h3", "", aligned ? "Two Senates, aligned spectral geometry" : "Two Senates, raw spectral geometry"));
    if (aligned && partner.alignment?.segment_id !== current.alignment?.segment_id)
      panel.append(html("p", "coverage-warning", "These Congresses belong to different alignment segments; their coordinates are not linked."));
    const grid = html("div", "comparison-grid");
    pair.forEach((data) => {
      const item = html("div"), caption = html("div", "comparison-caption");
      const crossProb = exactChamberCrossProb(data, DEFAULT_WALK_STEPS);
      caption.append(html("strong", "", `${ordinal(data.congress)} · ${period(data)}`),
        html("span", "", `λ₂ ${format(data.fiedler_value)} · Walk reach ${percent(crossProb)}`));
      item.append(caption, buildScatter(data, { compact: true, view, sharedBounds }));
      grid.append(item);
    });
    panel.append(grid);
  } catch (error) {
    if (!state.compare || state.data !== current || state.view !== view || state.aligned !== aligned) return;
    panel.replaceChildren(html("p", "", `Comparison unavailable: ${error.message}`));
  }
}
function renderProvenance() {
  const data = state.data;
  $("#provenance-output").textContent = JSON.stringify({
    congress: data.congress,
    snapshot_generated_at: state.index.generated_at,
    methodology_version: data.methodology_version || state.index.methodology_version,
    latest_roll_call_date: data.last_vote_date,
    alignment: data.alignment,
    provenance: data.provenance || {},
  }, null, 2);
  const summary = state.index.congresses.find((d) => d.congress === data.congress);
  $("#download-congress").href = safeDataPath(summary.data_file);
}
function downloadCSV() {
  if (!state.index) return;
  const columns = ["congress", "start_year", "end_year", "members", "rollcalls", "last_vote_date", "fiedler_value", "sweep_conductance", "cross_aisle_walk_prob", "mean_betweenness", "max_betweenness", "gini_betweenness"];
  const escape = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const text = [columns.join(","), ...state.index.congresses.map((d) => columns.map((key) => escape(d[key])).join(","))].join("\r\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const anchor = html("a");
  anchor.href = url; anchor.download = "eigenpolitics-historical-metrics.csv";
  document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function init() {
  try {
    const index = await readJSON("data/index.json");
    if (index.schema_version !== 1 || !Array.isArray(index.congresses) || !index.congresses.length) throw new Error("The data manifest is missing or incompatible.");
    index.congresses.sort((a, b) => a.congress - b.congress);
    state.index = index;
    setFixedAxes(index);
    fillTimeline();
    renderSnapshot();
    const params = new URLSearchParams(location.search);
    const requested = Number(params.get("congress"));
    if (["spectral", "aligned", "network", "brokerage"].includes(params.get("view"))) state.view = params.get("view");
    else if (params.has("view")) { const url = new URL(location.href); url.searchParams.set("view", "spectral"); history.replaceState(null, "", url); }
    if (params.has("align")) { const url = new URL(location.href); url.searchParams.delete("align"); history.replaceState(null, "", url); }
    document.querySelectorAll("[data-view]").forEach(item => item.setAttribute("aria-pressed", String(item.dataset.view === state.view)));
    const initial = index.congresses.some((d) => d.congress === requested) ? requested : index.congresses.at(-1).congress;
    await selectCongress(initial, false);
    $("#compare-button").disabled = !index.congresses.some((d) => d.congress === 96);
  } catch (error) {
    $("#snapshot-status").textContent = "Snapshot unavailable";
    $("#load-error").textContent = `${error.message} Start the local server and run python scripts/refresh_data.py as described in the README.`;
    $("#load-error").hidden = false;
    $("#workspace").setAttribute("aria-busy", "false");
  }
}

$("#congress-slider").addEventListener("input", event => {
  const summary = state.index?.congresses[Number(event.target.value)];
  if (summary) selectCongress(summary.congress);
});
$("#congress-prev").addEventListener("click", () => stepCongress(-1));
$("#congress-next").addEventListener("click", () => stepCongress(1));
$("#zoom-in").addEventListener("click", () => zoomBy(1.25));
$("#zoom-out").addEventListener("click", () => zoomBy(1 / 1.25));
$("#zoom-reset").addEventListener("click", resetZoom);
$("#walk-nudge-button").addEventListener("click", launchRandomSenatorWalk);
$("#main-chart").addEventListener("click", event => { if (event.target === event.currentTarget && state.data) clearSelection(); });
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => {
  state.view = button.dataset.view;
  const url = new URL(location.href);
  url.searchParams.set("view", state.view);
  history.replaceState(null, "", url);
  document.querySelectorAll("[data-view]").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
  renderChart();
  renderComparison();
}));
$("#senator-search").addEventListener("input", (event) => { state.query = event.target.value.trim().toLowerCase(); renderChart(); });
$("#edge-threshold").addEventListener("input", (event) => { state.threshold = Number(event.target.value); $("#threshold-value").textContent = state.threshold.toFixed(2); renderChart(); });
$("#history-metric").addEventListener("change", renderHistory);
$("#compare-button").addEventListener("click", () => { state.compare = !state.compare; $("#compare-button").setAttribute("aria-pressed", String(state.compare)); renderComparison(); });
$("#download-csv").addEventListener("click", downloadCSV);
let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { renderChart(); renderHistory(); renderComparison(); }, 150); });
setInterval(async () => {
  if (document.hidden || !state.index) return;
  try {
    const next = await readJSON("data/index.json");
    if (next.schema_version !== 1 || !Array.isArray(next.congresses) || !next.congresses.length || next.generated_at === state.index.generated_at) return;
    const selected = state.target || state.data?.congress;
    next.congresses.sort((a, b) => a.congress - b.congress);
    state.index = next; state.generation++; state.cache.clear(); state.bench96 = null;
    setFixedAxes(next); fillTimeline(); renderSnapshot();
    await selectCongress(next.congresses.some((d) => d.congress === selected) ? selected : next.congresses.at(-1).congress, false);
    toast("A refreshed research snapshot is now available.");
  } catch { /* Retain the last successful snapshot on temporary server errors. */ }
}, 300000);
init();
