"use strict";

class ArtifactReadinessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ArtifactReadinessError";
    this.code = code;
  }
}

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const timedOut = () => new ArtifactReadinessError(
  "TIMEOUT", "Timed out waiting for the exact uploaded Pages artifact in the internal artifact service."
);

function positiveDuration(value, label) {
  if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
    throw new ArtifactReadinessError("INPUT", `${label} must be a finite positive duration below the timer limit.`);
  }
}

async function boundedRequest(request, remaining, setTimer, clearTimer) {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimer(() => reject(timedOut()), remaining);
  });
  try {
    return await Promise.race([Promise.resolve().then(request), expiry]);
  } finally {
    clearTimer(timer);
  }
}

/**
 * Wait only for missing visibility. Identity, content, and API failures are
 * permanent for this attempt and must not turn into a misleading timeout.
 * No findBy option is passed: the SDK must use the job's internal runtime API.
 * Clock/sleep and client injection make retry behavior testable without GitHub.
 */
async function waitForArtifact({
  client, artifactName, artifactId, timeoutMs = 120_000, intervalMs = 5_000,
  now = () => performance.now(), sleep = pause, log = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  if (typeof artifactName !== "string" || !artifactName.trim()) {
    throw new ArtifactReadinessError("INPUT", "artifact_name is required.");
  }
  const id = String(artifactId ?? "");
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    throw new ArtifactReadinessError("INPUT", "artifact_id must be the positive integer returned by the upload step.");
  }
  positiveDuration(timeoutMs, "timeout");
  positiveDuration(intervalMs, "interval");
  if (!client || typeof client.listArtifacts !== "function") {
    throw new ArtifactReadinessError("INPUT", "An artifact client is required.");
  }
  const deadline = now() + timeoutMs;
  let attempts = 0;
  while (true) {
    const remaining = deadline - now();
    if (remaining <= 0) throw timedOut();
    let response;
    try {
      response = await boundedRequest(() => {
        if (now() >= deadline) throw timedOut();
        attempts += 1;
        return client.listArtifacts();
      }, remaining, setTimer, clearTimer);
    } catch (error) {
      if (error instanceof ArtifactReadinessError && error.code === "TIMEOUT") throw error;
      // Do not surface SDK messages, responses, tokens, or runtime environment.
      const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599
        ? ` (HTTP ${error.status})` : "";
      throw new ArtifactReadinessError("API", `Artifact API request failed${status}; readiness was not confirmed.`);
    }
    if (now() >= deadline) throw timedOut();
    if (!response || !Array.isArray(response.artifacts)) {
      throw new ArtifactReadinessError("RESPONSE", "The artifact API returned an invalid artifact list.");
    }
    const named = response.artifacts.filter((artifact) => artifact.name === artifactName);
    if (named.length > 1) {
      throw new ArtifactReadinessError("DUPLICATE", "Multiple artifacts match the expected name; refusing an ambiguous deployment.");
    }
    if (named.length === 1) {
      const artifact = named[0];
      if (String(artifact.id) !== id) {
        throw new ArtifactReadinessError("IDENTITY", "The artifact name resolves to a different ID than the upload step returned.");
      }
      if (!Number.isFinite(artifact.size) || artifact.size <= 0) {
        throw new ArtifactReadinessError("EMPTY", "The uploaded artifact is empty or has no valid size.");
      }
      log(`Confirmed Pages artifact ID ${id} after ${attempts} lookup(s).`);
      return artifact;
    }
    if (response.artifacts.some((artifact) => String(artifact.id) === id)) {
      throw new ArtifactReadinessError("IDENTITY", "The uploaded artifact ID has a different name than expected.");
    }
    const delay = Math.min(intervalMs, deadline - now());
    if (delay <= 0) throw timedOut();
    log(`Uploaded artifact is not visible yet; checking again within ${Math.ceil(delay / 1000)} seconds.`);
    await sleep(delay);
  }
}

async function main() {
  const artifactName = (process.env.INPUT_ARTIFACT_NAME || "").trim();
  const artifactId = (process.env.INPUT_ARTIFACT_ID || "").trim();
  const timeoutMs = Number(process.env.INPUT_TIMEOUT || "120") * 1000;
  const intervalMs = Number(process.env.INPUT_INTERVAL || "5") * 1000;
  const { DefaultArtifactClient } = await import("@actions/artifact");
  await waitForArtifact({
    client: new DefaultArtifactClient(), artifactName, artifactId, timeoutMs, intervalMs,
    log: (message) => console.log(message),
  });
}

module.exports = { ArtifactReadinessError, waitForArtifact };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((error) => {
    const message = error instanceof ArtifactReadinessError
      ? error.message : "The Pages readiness action could not initialize; verify the installed dependencies and action runtime.";
    console.error(`::error::${message}`);
    // A timed-out SDK request may still have sockets/retries active. End this
    // read-only action promptly rather than allowing those to exceed the bound.
    process.exit(1);
  });
}
