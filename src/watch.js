import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { BridgeError } from "./protocol.js";
import { FINAL_STATES } from "./result.js";
import { RUN_FILES } from "./runs.js";

const LIVE_STATES = ["starting", "running", "waiting_for_input", "waiting_for_approval"];
const PENDING_KINDS = ["approval", "userInput", "asyncQuestion"];
const FALLBACK_MS = 2000;

const invalidCursor = () => new BridgeError("Expected a watch cursor for this run.", { kind: "usage" });

function decode(runId, cursor) {
  if (cursor === undefined) return null;
  if (cursor === `${runId}:terminal`) return "terminal";
  const [id, revision, digest, ...extra] = cursor.split(":");
  if (id !== runId || extra.length || !/^[0-9a-f]{24}$/.test(digest) ||
      !/^(0|[1-9]\d*)$/.test(revision) || !Number.isSafeInteger(Number(revision))) throw invalidCursor();
  return { revision: Number(revision), digest };
}

function terminal(store, runId, result) {
  if (result.runId !== runId || !FINAL_STATES.includes(result.state)) throw new BridgeError("Invalid result record.");
  const snapshot = { state: result.state, reason: "terminal", terminal: true, pending: [], cursor: `${runId}:terminal` };
  if (result.error?.kind === "worker-lost") snapshot.error = { kind: "worker-lost" };
  else {
    // Control closes before result.json is written. finishedAt can still be absent.
    const status = store.readLifecycle(runId);
    if (status?.runId === runId && status.interactive === true && status.controlActive === false && status.approvalWait) {
      const { count, cumulativeMs, wallMs } = status.approvalWait;
      if ([count, cumulativeMs, wallMs].every((n) => Number.isSafeInteger(n) && n >= 0)
          && wallMs <= cumulativeMs && (count > 0 || cumulativeMs === 0)) {
        snapshot.approvalWait = { count, cumulativeMs, wallMs };
      }
    }
  }
  if (result.state === "completed" && result.deferredQuestions?.some((q) => q.disposition === "awaiting_continuation")) {
    snapshot.taskState = store.readContinuation(runId) ? "continuation_claimed" : "waiting_for_input";
  }
  return snapshot;
}

function livePending(status) {
  if (!status.interactive || !status.controlActive || !status.pid) return [];
  const pending = [];
  const now = Date.now();
  for (const { id, kind, expiresAt } of status.pending) {
    if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || !PENDING_KINDS.includes(kind)) {
      throw new BridgeError("Invalid pending record.");
    }
    if (Date.parse(expiresAt) > now) pending.push({ id, kind });
  }
  return pending;
}

function snapshot(store, runId, since, ownerAlive) {
  const result = store.readResult(runId);
  if (result) return terminal(store, runId, result);
  const owner = store.readLifecycle(runId);
  if (owner?.runId !== runId) throw new BridgeError("Invalid status record.");
  const probe = owner.pid && !FINAL_STATES.includes(owner.state);
  const lost = probe && !ownerAlive(owner);
  // The owner can claim a pending request or finish while ps is running.
  const status = probe && !lost ? store.readLifecycle(runId) : owner;
  const written = store.readResult(runId);
  if (written) return terminal(store, runId, written);
  if (lost) return terminal(store, runId, { runId, state: "failed", error: { kind: "worker-lost" } });
  const revision = status?.pendingRevision ?? 0;
  if (status?.runId !== runId || !LIVE_STATES.includes(status.state) || !Number.isSafeInteger(revision) || revision < 0) {
    throw new BridgeError("Invalid lifecycle record.");
  }
  if (since === "terminal" || since?.revision > revision) throw invalidCursor();
  const pending = livePending(status);
  // Older owners have no revision. The digest also changes when an id expires
  // before the owner publishes its removal.
  const digest = createHash("sha256").update(JSON.stringify(pending)).digest("hex").slice(0, 24);
  const changed = since && (since.revision !== revision || since.digest !== digest);
  const reason = changed ? "changed" : since === null && pending.length ? "pending" : "timeout";
  return { state: status.state, pending, reason, terminal: false, cursor: `${runId}:${revision}:${digest}` };
}

export async function watchRun(store, runId, { cursor, timeoutMs = 30_000, ownerAlive }) {
  const since = decode(runId, cursor);
  if (!store.exists(runId)) throw new BridgeError("Run not found.", { kind: "run-not-found" });
  const deadline = performance.now() + timeoutMs;
  let watcher;
  let wake;
  // Atomic writes replace the inode. Subscribe to the directory before the first read.
  if (timeoutMs > 0) {
    try {
      watcher = watch(store.dir(runId), (_event, name) => {
        if (!name || name === RUN_FILES.status || name === RUN_FILES.result || name === "launcher.json") wake?.();
      });
      watcher.on("error", () => watcher.close());
    } catch {
      // Filesystem notifications may be unavailable. The timer also covers missed events and owner loss.
    }
  }
  try {
    for (;;) {
      const current = snapshot(store, runId, since, ownerAlive);
      const remaining = deadline - performance.now();
      if (current.reason !== "timeout" || remaining <= 0) {
        return { schema: "codex-bridge/watch/1", runId, ...current };
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, FALLBACK_MS));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    watcher?.close();
  }
}
