// Run registry: one directory per task under ~/.codex-bridge/runs/<runId>/.
//
//   request.json   what was asked
//   status.json    lifecycle (written atomically; safe to poll from another process)
//   events.ndjson  curated progress events, one JSON object per line
//   result.json    the final result document (same thing `run`/`wait` print)
//   worker.log     human-readable progress + agent stderr
//
// A background task is just a detached worker process owning such a directory, so `wait`,
// `log` and `stop` only need the filesystem. Interactive details come from the live owner.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { BridgeError } from "./protocol.js";

export const RUN_FILES = {
  request: "request.json",
  status: "status.json",
  events: "events.ndjson",
  result: "result.json",
  log: "worker.log",
  wire: "wire.ndjson",
  activity: "activity.json",
  verification: "verification.json",
  continuation: "continuation.json",
};

const RETENTION_DAYS_DEFAULT = 14;

export function bridgeHome(env = process.env) {
  return env.CODEX_BRIDGE_HOME?.trim() || join(homedir(), ".codex-bridge");
}

/** Sortable id: 20261208-231500-a1b2c3 (local time + 48 random bits). */
export function createRunId(now = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * Whether `runId` has the shape of the ids the registry hands out. A run id given on a command
 * line is checked against it before it is turned into a path: with "../" in it, `status ../x`
 * read a record outside the registry, and `wait` and `stop` wrote one there (measured 2026-12-11).
 */
export function isRunId(runId) {
  return typeof runId === "string" && /^\d{8}-\d{6}-[0-9a-f]{6}$/.test(runId);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function publicStatus({ pendingRevision, approvalWait, ...status }) {
  return status;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * The command line of `pid` as the system reports it, or null when there is no such process.
 * A pid alone does not say which process it is, so the commands read this before they conclude
 * anything about a run's worker (see `ownerAlive` in src/cli.js). It is `/bin/ps` that is run:
 * where that file does not exist, every command that looks at a live run fails (read from this
 * code; no such system was at hand to try it).
 */
export function processArgs(pid) {
  const result = spawnSync("/bin/ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  if (result.error) {
    throw new BridgeError(`Could not read the command line of pid ${pid}: ${result.error.message}`, { kind: "bridge" });
  }
  // ps exits with 1 for a pid that is gone. Any other failure on a live pid is not a reading and
  // must not pass for one: the commands would take the worker for gone.
  if (result.status !== 0 && isProcessAlive(pid)) {
    throw new BridgeError(`Could not read the command line of pid ${pid}: ps exited with ${result.status}`, { kind: "bridge" });
  }
  return result.status === 0 ? result.stdout.trim() : null;
}

export class RunStore {
  constructor({ home = bridgeHome(), now = () => new Date(), ensureDirectory = true } = {}) {
    this.home = home;
    this.runsDir = join(home, "runs");
    this.now = now;
    // The registry holds prompts, tool inputs and outputs: owner-only.
    if (ensureDirectory) mkdirSync(this.runsDir, { recursive: true, mode: 0o700 });
  }

  dir(runId) {
    // Every record path is built from this, so an id of another shape never becomes a path. It is
    // an error here rather than a silent "no such run": that silence is what let `status ../x`
    // read, and `wait` and `stop` write, outside the registry (measured 2026-12-11).
    if (!isRunId(runId)) {
      throw new BridgeError(`Not a run id: ${JSON.stringify(runId)}. A run id looks like 20261208-231500-a1b2c3; codex-bridge list shows them.`, {
        kind: "usage",
      });
    }
    return join(this.runsDir, runId);
  }

  path(runId, file) {
    // Through dir(), for its check of the id.
    return join(this.dir(runId), file);
  }

  exists(runId) {
    // An id of another shape is no run, and is not turned into a path (see dir).
    return isRunId(runId) && (statSync(this.path(runId, RUN_FILES.status), { throwIfNoEntry: false })?.isFile() ?? false);
  }

  create(request) {
    const runId = createRunId(this.now());
    const dir = this.dir(runId);
    mkdirSync(dir, { mode: 0o700 });
    const createdAt = this.now().toISOString();
    writeFileSync(this.path(runId, RUN_FILES.request), `${JSON.stringify({ ...request, runId }, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(this.path(runId, RUN_FILES.events), "", { mode: 0o600 });
    writeJsonAtomic(this.path(runId, RUN_FILES.status), {
      runId,
      state: "starting",
      pid: null,
      ...(request.interactive ? { interactive: true, controlActive: false, pending: [], pendingRevision: 0 } : {}),
      sessionId: null,
      cwd: request.cwd,
      mode: request.mode ?? null,
      promptPreview: preview(request.text),
      createdAt,
      updatedAt: createdAt,
      finishedAt: null,
    });
    return { runId, dir, createdAt, files: this.files(runId) };
  }

  /** Paths of a run's files. `wire` is listed only when a --record-wire dump exists. */
  files(runId) {
    const wire = this.path(runId, RUN_FILES.wire);
    return {
      dir: this.dir(runId),
      request: this.path(runId, RUN_FILES.request),
      status: this.path(runId, RUN_FILES.status),
      events: this.path(runId, RUN_FILES.events),
      result: this.path(runId, RUN_FILES.result),
      log: this.path(runId, RUN_FILES.log),
      ...(existsSync(wire) ? { wire } : {}),
    };
  }

  launcherPid(runId, pid) {
    // A launcher read/modify/write could replace a waiting or finished state
    // with an earlier snapshot. Only the owner writes live lifecycle changes.
    writeJsonAtomic(this.path(runId, "launcher.json"), { pid });
  }

  updateStatus(runId, patch) {
    const current = readJson(this.path(runId, RUN_FILES.status));
    if (!current) return null;
    const next = { ...current, ...patch, updatedAt: this.now().toISOString() };
    if (current.interactive && next.finishedAt) Object.assign(next, { controlActive: false, pending: [] });
    if (current.interactive && current.pending !== next.pending) {
      const previous = new Map((current.pending ?? []).map(({ id, kind }) => [id, kind]));
      const changed = previous.size !== next.pending.length || next.pending.some(({ id, kind }) => previous.get(id) !== kind);
      next.pendingRevision = (current.pendingRevision ?? 0) + Number(changed);
    }
    writeJsonAtomic(this.path(runId, RUN_FILES.status), next);
    return publicStatus(next);
  }

  appendEvents(runId, events) {
    if (!events.length) return;
    appendFileSync(this.path(runId, RUN_FILES.events), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    // Only the run owner writes this checkpoint. A concurrent launcher pid write cannot erase it.
    const activity = projectActivity(events, readJson(this.path(runId, RUN_FILES.activity)));
    writeJsonAtomic(this.path(runId, RUN_FILES.activity), activity);
  }

  appendLog(runId, text) {
    if (text) appendFileSync(this.path(runId, RUN_FILES.log), text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
  }

  /** Opens the log for a long-lived writer (the worker) so lines land immediately. */
  openLog(runId) {
    return openSync(this.path(runId, RUN_FILES.log), "a", 0o600);
  }

  writeResult(runId, result) {
    writeJsonAtomic(this.path(runId, RUN_FILES.result), result);
  }

  readLifecycle(runId) {
    const status = readJson(this.path(runId, RUN_FILES.status));
    if (!status || typeof status !== "object" || Array.isArray(status)) return status;
    status.pid ??= readJson(this.path(runId, "launcher.json"))?.pid ?? null;
    return status;
  }

  readStatus(runId) {
    const status = this.readLifecycle(runId);
    if (!status || typeof status !== "object" || Array.isArray(status)) return status;
    // Old runs and a worker dying between the append and the checkpoint still have the event log.
    const saved = readJson(this.path(runId, RUN_FILES.activity));
    const activity = saved?.sessionId || status.sessionId ? (saved ?? projectActivity(this.readEvents(runId))) : projectActivity(this.readEvents(runId));
    return withActivity(publicStatus(status), activity);
  }

  // This claim is exclusive for the original run, not for individual questions.
  // Once a caller has consented to a new turn, an interruption is ambiguous:
  // never auto-clear the claim and risk another model turn.
  readContinuation(runId) {
    const file = this.path(runId, RUN_FILES.continuation);
    return readJson(file) ?? (existsSync(file) ? { state: "claim_unreadable" } : null);
  }

  claimContinuation(runId, { questionId, threadId, turnId }) {
    const file = this.path(runId, RUN_FILES.continuation);
    let fd;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if (error.code === "EEXIST") throw new BridgeError("A continuation is already claimed; inspect status, never automatically retry.", { kind: "continuation-claimed", runId });
      throw error;
    }
    const record = { state: "claimed", questionId, threadId, turnId, claimedAt: this.now().toISOString() };
    try {
      writeFileSync(fd, JSON.stringify(record) + "\n");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return record;
  }

  writeContinuation(runId, continuation) {
    writeJsonAtomic(this.path(runId, RUN_FILES.continuation), continuation);
  }

  readVerification(runId) {
    return readJson(this.path(runId, RUN_FILES.verification)) ?? { state: "not_run" };
  }

  writeVerification(runId, verification) {
    writeJsonAtomic(this.path(runId, RUN_FILES.verification), verification);
  }

  readResult(runId) {
    return readJson(this.path(runId, RUN_FILES.result));
  }

  readRequest(runId) {
    return readJson(this.path(runId, RUN_FILES.request));
  }

  readEvents(runId, { tail = Infinity } = {}) {
    let text;
    try {
      text = readFileSync(this.path(runId, RUN_FILES.events), "utf8");
    } catch {
      return [];
    }
    const lines = text.split("\n").filter(Boolean);
    return lines.slice(-tail).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return []; // a partially written last line is simply not an event yet
      }
    });
  }

  /** Newest first, by creation time. A run id has the time to the second and then random bits,
   *  so two runs started inside one second sort at random by id. */
  list() {
    let names;
    try {
      names = readdirSync(this.runsDir);
    } catch {
      return [];
    }
    // Not everything in the directory is a run, macOS leaves a .DS_Store wherever a Finder window
    // was opened; exists() says false of such a name without building a path.
    return names
      .filter((name) => this.exists(name))
      .map((runId) => {
        const status = this.readStatus(runId) ?? {};
        const request = this.readRequest(runId) ?? {};
        return {
          runId,
          state: status.state ?? "unknown",
          sessionId: status.sessionId ?? request.sessionId ?? null,
          ...(status.deferredQuestions?.some((q) => q.disposition === "awaiting_continuation") ? {
            taskState: this.readContinuation(runId) ? "continuation_claimed" : "waiting_for_input",
          } : {}),
          cwd: status.cwd ?? request.cwd ?? null,
          mode: request.mode ?? null,
          promptPreview: status.promptPreview ?? preview(request.text),
          createdAt: status.createdAt ?? null,
          finishedAt: status.finishedAt ?? null,
          lastActivityAt: status.lastActivityAt ?? null,
          hasResult: Boolean(this.readResult(runId)),
        };
      })
      .sort(
        (a, b) =>
          (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) ||
          (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0),
      );
  }

  latest({ state } = {}) {
    return this.list().find((run) => !state || run.state === state)?.runId ?? null;
  }

  /** Deletes finished runs older than `retentionDays`. Returns the number removed. */
  cleanup({ retentionDays = RETENTION_DAYS_DEFAULT } = {}) {
    if (!(retentionDays > 0)) return 0;
    const cutoff = this.now().getTime() - retentionDays * 86_400_000;
    let removed = 0;
    for (const run of this.list()) {
      const finishedAt = Date.parse(run.finishedAt ?? run.createdAt ?? "");
      if (!Number.isFinite(finishedAt) || finishedAt >= cutoff) continue;
      if (!["completed", "failed", "stopped", "timeout"].includes(run.state)) continue;
      rmSync(this.dir(run.runId), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }
}

export function preview(text, max = 120) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A read-only projection of curated, actually observed events, not a heartbeat or a guess. */
export function projectActivity(events, previous = null) {
  const activity = { sessionId: null, turnId: null, lastActivityAt: null, subagents: [], ...previous };
  const agents = new Map((activity.subagents ?? []).map((agent) => [agent.threadId, agent]));
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (typeof event.t === "string" && Number.isFinite(Date.parse(event.t))) activity.lastActivityAt = event.t;
    if (event.type === "session" && typeof event.threadId === "string") activity.sessionId = event.threadId;
    if (event.type === "turn.started" && typeof event.turnId === "string") activity.turnId = event.turnId;
    if (event.type !== "subagent") continue;
    if (typeof event.threadId !== "string") continue;
    const old = agents.get(event.threadId) ?? { threadId: event.threadId, role: null, nickname: null, state: null };
    const next = { ...old };
    // Do not replace known metadata with null when a later event contains only a state.
    for (const key of ["parentThreadId", "path", "role", "nickname", "model", "reasoningEffort", "state", "activityKind"]) {
      if (typeof event[key] === "string") next[key] = event[key].slice(0, 160);
    }
    next.lastActivityAt = event.t ?? old.lastActivityAt ?? null;
    agents.delete(event.threadId);
    agents.set(event.threadId, next);
    // Bound the polling document even when a task starts many agents. Full events stay on disk.
    if (agents.size > 50) agents.delete(agents.keys().next().value);
  }
  activity.subagents = [...agents.values()];
  return activity;
}

export function withActivity(status, activity) {
  const lastActivityAt = activity.lastActivityAt ?? null;
  return {
    ...status,
    sessionId: activity.sessionId ?? status.sessionId ?? null,
    turnId: activity.turnId ?? null,
    lastActivityAt,
    updatedAt: Date.parse(lastActivityAt) > Date.parse(status.updatedAt) ? lastActivityAt : status.updatedAt,
    subagents: activity.subagents ?? [],
  };
}
