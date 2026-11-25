"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { waitForArtifact } = require("./index.cjs");

const ready = { id: 12345, name: "github-pages-42-1", size: 4096 };

function fixture(responses, overrides = {}) {
  let clock = 0;
  const calls = [], sleeps = [], messages = [];
  const options = {
    artifactName: ready.name, artifactId: String(ready.id), timeoutMs: 12_000, intervalMs: 5_000,
    now: () => clock,
    sleep: async (milliseconds) => { sleeps.push(milliseconds); clock += milliseconds; },
    log: (message) => messages.push(message),
    client: { listArtifacts: async (...args) => {
      assert.deepEqual(args, [], "must use the default internal backend without findBy");
      calls.push(clock);
      const response = responses[Math.min(calls.length - 1, responses.length - 1)];
      if (response instanceof Error) throw response;
      return response;
    } },
    ...overrides,
  };
  return { options, calls, sleeps, messages, setClock: (value) => { clock = value; } };
}

test("delayed internal visibility eventually confirms the exact uploaded artifact", async () => {
  const f = fixture([{ artifacts: [] }, { artifacts: [{ id: 9, name: "unrelated", size: 1 }] }, { artifacts: [ready] }]);
  assert.deepEqual(await waitForArtifact(f.options), ready);
  assert.deepEqual(f.calls, [0, 5_000, 10_000]);
  assert.deepEqual(f.sleeps, [5_000, 5_000]);
});

test("permanent absence times out without making a request at the deadline", async () => {
  const f = fixture([{ artifacts: [] }]);
  await assert.rejects(waitForArtifact(f.options), { code: "TIMEOUT" });
  assert.deepEqual(f.calls, [0, 5_000, 10_000]);
  assert.deepEqual(f.sleeps, [5_000, 5_000, 2_000]);
});

test("an oversleep makes no request after the deadline", async () => {
  const f = fixture([{ artifacts: [] }]);
  f.options.sleep = async () => f.setClock(20_000);
  await assert.rejects(waitForArtifact(f.options), { code: "TIMEOUT" });
  assert.deepEqual(f.calls, [0]);
});

test("a result arriving after the deadline is not accepted", async () => {
  const f = fixture([]);
  f.options.client.listArtifacts = async () => {
    f.setClock(12_001);
    return { artifacts: [ready] };
  };
  await assert.rejects(waitForArtifact(f.options), { code: "TIMEOUT" });
});

test("a request that never returns is bounded by the overall deadline", async () => {
  const f = fixture([], {
    timeoutMs: 20,
    client: { listArtifacts: () => new Promise(() => {}) },
  });
  await assert.rejects(waitForArtifact(f.options), { code: "TIMEOUT" });
});

test("matching name with a different artifact ID fails without retry", async () => {
  const f = fixture([{ artifacts: [{ ...ready, id: 54321 }] }]);
  await assert.rejects(waitForArtifact(f.options), { code: "IDENTITY" });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.sleeps, []);
});

test("matching artifact ID with a different name fails without retry", async () => {
  const f = fixture([{ artifacts: [{ ...ready, name: "old-artifact" }] }]);
  await assert.rejects(waitForArtifact(f.options), { code: "IDENTITY" });
  assert.deepEqual(f.sleeps, []);
});

test("duplicate matching names fail even when one ID is correct", async () => {
  const f = fixture([{ artifacts: [ready, { ...ready, id: 54321 }] }]);
  await assert.rejects(waitForArtifact(f.options), { code: "DUPLICATE" });
  assert.deepEqual(f.sleeps, []);
});

test("empty, unknown, or nonfinite artifact sizes are rejected", async () => {
  for (const size of [0, -1, undefined, NaN, Infinity, "4096"]) {
    const f = fixture([{ artifacts: [{ ...ready, size }] }]);
    await assert.rejects(waitForArtifact(f.options), { code: "EMPTY" });
  }
});

test("API errors fail immediately and never reveal their body", async () => {
  const secret = "runtime-token-must-not-be-logged";
  const error = Object.assign(new Error(secret), { status: 503 });
  const f = fixture([error]);
  await assert.rejects(waitForArtifact(f.options), (failure) => {
    assert.equal(failure.code, "API");
    assert.match(failure.message, /HTTP 503/);
    assert.ok(!failure.message.includes(secret));
    return true;
  });
  assert.deepEqual(f.calls, [0]);
  assert.deepEqual(f.sleeps, []);
  assert.ok(!f.messages.join("\n").includes(secret));
});

test("malformed API responses fail without becoming a missing-artifact timeout", async () => {
  for (const response of [null, {}, { artifacts: null }]) {
    const f = fixture([response]);
    await assert.rejects(waitForArtifact(f.options), { code: "RESPONSE" });
    assert.deepEqual(f.sleeps, []);
  }
});

test("invalid inputs fail before any artifact request", async () => {
  for (const override of [
    { artifactName: "" }, { artifactId: "" }, { artifactId: "1.5" },
    { artifactId: "9007199254740992" }, { timeoutMs: 0 }, { timeoutMs: Infinity },
    { intervalMs: -1 }, { intervalMs: NaN },
  ]) {
    const f = fixture([{ artifacts: [ready] }], override);
    await assert.rejects(waitForArtifact(f.options), { code: "INPUT" });
    assert.deepEqual(f.calls, []);
  }
});
