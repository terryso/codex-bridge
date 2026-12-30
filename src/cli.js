#!/usr/bin/env node
// codex-bridge command line.
//
// Contract for callers (scripts, agents):
//   • stdout always holds exactly one JSON document — the result, or an error document.
//   • stderr carries human-readable progress; it can be ignored.
//   • the exit code sums up the outcome (see EXIT in src/result.js).

import { appendFileSync, closeSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseTaskArgs } from "./args.js";
import { VERSION, diagnose, fetchSessions, isDirectory, validateRequest } from "./bridge.js";
import { cleanLostControl, sendControl } from "./control-socket.js";
import { MAX_INPUT_BYTES, validText } from "./codex/interactive.js";
import { createScope } from "./codex/scoped-approval.js";
import { executeOwned } from "./owner.js";
import { createReporter, describeEvent } from "./reporter.js";
import { MODES } from "./codex/driver.js";
import { BridgeError } from "./protocol.js";
import { RunStore, bridgeHome, isProcessAlive, isRunId, processArgs, preview, projectActivity, withActivity } from "./runs.js";
import { EXIT, FINAL_STATES, errorDocument, exitCodeForState } from "./result.js";
import { watchRun } from "./watch.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = "worker.js";
const WORKER = join(HERE, WORKER_FILE);
/** What `run` names its own process once it has a run id, so the other commands can tell it from whatever gets its pid later (see ownerAlive). */
const RUN_TITLE = "codex-bridge run";
const POLL_MS = 500;
const STOP_GRACE_MS = 30_000;
/** How long `stop` gives a killed process to be gone before it reads the result once more. */
const KILL_WAIT_MS = 2000;
const NO_TASK = "No task text. Pass it as arguments, with --file <path>, or with - to read stdin.";

const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

/** The names `--mode` takes, in the order of the table that decides what each becomes (src/codex/driver.js). */
const MODE_NAMES = Object.keys(MODES).join(" | ");

export const HELP = `codex-bridge ${VERSION} — launch tasks in OpenAI Codex from scripts and agents

Usage:
  codex-bridge run [text] [options]               Run a task, wait, print the result as JSON
  codex-bridge start [text] [options]             Start a task in the background; prints {"runId": ...}
  codex-bridge wait [runId] [--timeout S]         Wait for a background task and print its result
  codex-bridge watch <runId> --json [--cursor C] [--timeout S]  Wait for pending requests, changes or completion
  codex-bridge status [runId] [--full]            Bounded progress and result summary; --full includes the old result
  codex-bridge answer <runId> <questionId> [-]    Read one non-secret answer from stdin
  codex-bridge continue <runId> <questionId> [-] Explicitly resume the thread in a NEW turn; uses model quota
  codex-bridge approve <runId> <approvalId>       Grant the pending request once (permissions for this turn)
  codex-bridge deny <runId> <approvalId>          Decline one pending request
  codex-bridge steer <runId> [-]                  Read additional non-secret instructions from stdin
  codex-bridge verify <runId> [--timeout S] -- <program> [args...]  Run an explicit local project gate, no model
  codex-bridge log [runId] [--follow] [--tail N]   Progress as plain text
  codex-bridge stop [runId]                       Stop a running task
  codex-bridge list [--limit N]                   Recent runs, newest first
  codex-bridge show [runId]                       Result and full transcript of a run
  codex-bridge sessions [--cwd DIR] [--limit N]   Codex threads, to find a --session id
  codex-bridge doctor [--no-probe]                Check that Codex can be launched. Never calls a model

Task text: pass it as arguments, or with --file <path>, or "-" to read stdin.
  Words on both sides of an option that takes no value are refused (run fix the --quiet
  flag): the task would come out shorter. An option that takes a value keeps the word after
  it (run fix the --thought-level handling runs "fix the"). Quote the text as one
  argument, or put the options first.

Options for run / start:
  --cwd <dir>              Workspace for the task (default: current directory)
  --mode <mode>            ${MODE_NAMES}        (default: guarded)
                           The same for a continued thread. A thread in Codex's plan mode
                           keeps planning until another mode is given
  --session <id>           Continue an existing Codex thread instead of starting one.
                           The id is a run's sessionId (codex-bridge sessions lists them)
  --model <id>             Model id as Codex names it                  (default: your Codex default model)
  --thought-level <level>  Reasoning effort of the model, one it takes (default: Codex's)
  --permission-policy P    allow | deny — what to answer when Codex asks for approval   (default: allow)
  --interactive            Wait for local input and approval instead of using --permission-policy
  --approve-once COMMAND   One exact macOS stat probe of a workspace artifact (interactive build, user reviewer)
  --interaction-timeout S  Seconds per interactive request, greater than 0 up to 86400 (default: 300)
  --approvals-reviewer R   user | auto_review | guardian_subagent — who looks at approvals first
                           (default: not sent, so Codex's configured reviewer stays)
  --timeout <sec>          Give up after <sec>; 0 = no limit            (default: 0)
  --record-wire            Also dump protocol frames to wire.ndjson (debug; account identifiers left out)
  --quiet                  No progress lines on stderr
  --compact                Single-line JSON output
  --debug                  Also print an error's stack trace to stderr
  --help, --version
For log: --tail N prints the last N lines (1 to 1000) instead of all.
For watch: --timeout defaults to 30 seconds (0 = check once, maximum 300).

Exit codes: 0 success | 1 task failed | 2 usage | 3 environment | 4 timeout | 5 stopped | 6 run not found`;

function readStdin(stdin) {
  return new Promise((settle, reject) => {
    let text = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => {
      text += chunk;
    });
    stdin.on("end", () => settle(text));
    stdin.on("error", reject);
  });
}

/** The result without the bulky transcript; `show` prints the full document. */
function publicResult(result) {
  if (!result) return null;
  const { transcript, ...rest } = result;
  return rest;
}

/** Status is a polling interface, not a transcript transfer. Keep full results available on demand. */
function summaryResult(result) {
  if (!result) return null;
  return {
    schema: "codex-bridge/status-result/1",
    state: result.state, ok: result.ok, exitCode: result.exitCode,
    resultType: result.resultType, sessionId: result.sessionId ?? null,
    stopReason: result.stopReason ?? null, durationMs: result.durationMs ?? null,
    response: preview(result.response, 500),
    toolCallCount: result.toolCalls?.length ?? 0,
    failedToolCallCount: (result.toolCalls ?? []).filter((call) => call.status !== "completed").length,
    fileChangeCount: result.fileChanges?.length ?? 0,
    deniedPermissionCount: (result.permissions ?? []).filter((permission) => permission.decision === "deny").length,
    warningCount: result.warnings?.length ?? 0,
    error: result.error ? { kind: result.error.kind ?? null, code: result.error.code ?? null, message: preview(result.error.message, 500) } : null,
  };
}

function clock(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--:--" : date.toTimeString().slice(0, 8);
}

function formatEvent(event) {
  if (event.type === "text") return event.text;
  const line = describeEvent(event.type, event);
  return line ? `[${clock(event.t)}] ${line}` : null;
}

function parseLimit(value, option = "--limit") {
  const limit = Number(value ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new BridgeError(`${option} expects an integer between 1 and 1000, got "${value}"`, { kind: "usage" });
  }
  return limit;
}

function parseSeconds(value, option) {
  if (value === undefined) return 0;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new BridgeError(`${option} expects seconds (0 = no limit), got "${value}"`, { kind: "usage" });
  }
  return Math.round(seconds * 1000);
}

function storeFor(env) {
  const store = new RunStore({ home: bridgeHome(env) });
  store.cleanup({ retentionDays: Number(env.CODEX_BRIDGE_RETENTION_DAYS ?? 14) });
  return store;
}

function resolveRun(store, runId) {
  const id = runId ?? store.latest();
  if (!id || !store.exists(id)) return null;
  return id;
}

function notFound(ctx, runId) {
  // An id of another shape never reaches a record (RunStore refuses to make a path of it), so it
  // is a run that was not found, and the answer says what a run id looks like. "" is an id too:
  // only a command that was given none speaks of an empty registry.
  const given = runId !== undefined;
  const shape = given && !isRunId(runId) ? ". A run id looks like 20261208-231500-a1b2c3; codex-bridge list shows them" : "";
  const document = errorDocument(
    new Error(`Run not found${given ? `: ${runId}` : " (there are no runs yet)"}${shape}.`),
    { kind: "run-not-found" },
  );
  ctx.emit(document);
  return document.exitCode;
}

/**
 * Whether `status` still has the process that runs the task: the worker `start` launched, or the
 * `run` command itself. A live pid is not enough: the record of a process that died in a crash or
 * a reboot keeps its pid, and once the system hands that pid to another process `stop` used to
 * signal it (measured 2026-12-11 on zcode-bridge, which this code is ported from). So the process
 * is recognized by what `ps` says of it. A worker's command line ends with its file and the run
 * id. The file's directory is not compared: the registry is shared by every checkout of the
 * bridge on the machine, and the commands of a second checkout answered worker-lost over a live
 * run of the first and wrote their error document over its record (found in review, measured
 * 2026-12-11). The run id has to follow the worker file: a process that only mentions the id is
 * not the worker. `run` has no run id on its command line, so it takes the name RUN_TITLE as
 * soon as it has one.
 */
function ownerAlive(status) {
  const { pid, runId } = status;
  if (!pid || !isProcessAlive(pid) || !isRunId(runId)) return false;
  const args = processArgs(pid);
  if (args === null) return false;
  return args.startsWith(`${RUN_TITLE} ${runId}`) || args.endsWith(`/${WORKER_FILE} ${runId}`);
}

/** Which case a run without its process is in: it exited, or its pid is another process's now. */
function ownerGone(status) {
  return isProcessAlive(status.pid)
    ? `the process that ran it is gone and pid ${status.pid} now belongs to another process`
    : "the process that ran it exited without writing a result";
}

/** Why a run marked finished has nothing to print. `wait` and `log --follow` end on it, in the same words. */
function finishedWithoutResult(store, runId, status) {
  return `Run ${runId} is marked ${status.state} but has no result: ${store.path(runId, "result.json")} is missing or not readable.`;
}

/** Prints a result the way `run` and `wait` print it, with the exit code that goes with it. */
function deliver(ctx, result) {
  ctx.emit(publicResult(result));
  return result.exitCode ?? exitCodeForState(result.state);
}

/**
 * The status of a run that exists. A damaged status file is named, not read as "no pid". An
 * array is a JSON value and not a status: through here it read as one with every field missing
 * (found in review on zcode-bridge, measured 2026-12-11).
 */
function statusOf(store, runId) {
  const status = store.readStatus(runId);
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    throw new BridgeError(`The status.json of run ${runId} is not readable as a JSON object: ${store.path(runId, "status.json")}`, {
      kind: "bridge",
      runId,
    });
  }
  if (status.runId !== runId) throw new BridgeError("Run id does not match its status record.", { kind: "bridge" });
  return status;
}

async function resolveTaskText(parsed, stdin) {
  if (parsed.file === "-") return readStdin(stdin);
  if (parsed.file) return readFileSync(parsed.file, "utf8");
  return parsed.text === "-" ? readStdin(stdin) : parsed.text;
}

/** Normalizes CLI input into the request stored in request.json and passed to executeTask. */
function buildRequest(parsed, text) {
  return {
    text,
    cwd: parsed.cwd ? resolve(parsed.cwd) : process.cwd(),
    mode: parsed.mode,
    sessionId: parsed.sessionId,
    model: parsed.model,
    thoughtLevel: parsed.thoughtLevel,
    permissionPolicy: parsed.permissionPolicy,
    ...(parsed.interactive ? { interactive: true, interactionTimeoutMs: parsed.interactionTimeoutMs } : {}),
    approvalsReviewer: parsed.approvalsReviewer,
    timeoutMs: parsed.timeoutMs,
    recordWire: Boolean(parsed.recordWire),
  };
}

function finalizeRun(store, runId, result) {
  result.files = store.files(runId);
  store.writeResult(runId, result);
  store.updateStatus(runId, {
    state: result.state,
    sessionId: result.sessionId ?? store.readStatus(runId)?.sessionId ?? null,
    finishedAt: new Date().toISOString(),
    error: result.error?.message ?? null,
    ...(result.deferredQuestions ? { deferredQuestions: result.deferredQuestions } : {}),
  });
}

function reporterFor(store, runId, request, { quiet, stderr }) {
  return createReporter({
    appendEvents: (events) => store.appendEvents(runId, events),
    log: (line) => store.appendLog(runId, line),
    progress: quiet ? undefined : (line) => stderr.write(`${clock(new Date().toISOString())} ${line}\n`),
    appendWire: request.recordWire ? (line) => appendFileSync(store.path(runId, "wire.ndjson"), line, { mode: 0o600 }) : undefined,
  });
}

async function commandRun(argv, ctx) {
  const parsed = parseTaskArgs(argv, "run");
  const text = await resolveTaskText(parsed, ctx.stdin);
  if (!String(text ?? "").trim()) throw new BridgeError(NO_TASK, { kind: "usage" });
  // A request that cannot run is not a run, so it is checked before anything is recorded.
  // executeTask checks it again, which is what covers the worker of `start`.
  const request = validateRequest(buildRequest(parsed, text));
  const scope = parsed.approveOnce === undefined ? undefined : createScope(parsed.cwd, parsed.approveOnce);
  return runOwnedRequest(request, ctx, { quiet: parsed.quiet, scope });
}

async function runOwnedRequest(request, ctx, { quiet, storedRequest = request, privateTexts = [], continuation, scope } = {}) {
  const store = storeFor(ctx.env);
  const run = store.create(storedRequest);
  if (continuation) store.writeContinuation(continuation.runId, { ...continuation.claim, state: "started", continuationRunId: run.runId });
  request.runId = run.runId;
  process.title = `${RUN_TITLE} ${run.runId}`;
  store.updateStatus(run.runId, { state: "running", pid: process.pid });
  const reporter = reporterFor(store, run.runId, request, { quiet, stderr: ctx.stderr });

  // Ctrl-C / SIGTERM: stop the turn cleanly and still report what happened.
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let result;
  try {
    result = await executeOwned(request, store, { env: ctx.env, onEvent: reporter.onEvent, signal: controller.signal, privateTexts, scope });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  if (continuation) {
    result.continuationOf = { runId: continuation.runId, questionId: continuation.claim.questionId,
      threadId: continuation.claim.threadId, turnId: continuation.claim.turnId };
  }
  reporter.finish(result);
  finalizeRun(store, run.runId, result);
  if (continuation) store.writeContinuation(continuation.runId, {
    ...continuation.claim, state: "finished", continuationRunId: run.runId,
    continuationTurnId: result.turnId ?? null, outcome: result.state,
  });
  ctx.emit(publicResult(result));
  return result.exitCode;
}

async function commandStart(argv, ctx) {
  const parsed = parseTaskArgs(argv, "start");
  const text = await resolveTaskText(parsed, ctx.stdin);
  if (!String(text ?? "").trim()) throw new BridgeError(NO_TASK, { kind: "usage" });
  const request = validateRequest(buildRequest(parsed, text)); // as in `run`: answered here, before a record and a process exist
  const scope = parsed.approveOnce === undefined ? undefined : createScope(parsed.cwd, parsed.approveOnce);
  const store = storeFor(ctx.env);
  const run = store.create(request);
  const logFd = openSync(store.path(run.runId, "worker.log"), "a", 0o600);
  const child = spawn(process.execPath, [WORKER, run.runId], {
    cwd: request.cwd,
    detached: true, // survives the caller's shell
    stdio: scope ? ["ignore", logFd, logFd, "ipc"] : ["ignore", logFd, logFd],
    env: { ...ctx.env, CODEX_BRIDGE_HOME: resolve(store.home) },
  });
  const spawned = await new Promise((settle) => {
    child.once("spawn", () => {
      // The workspace can change while a detached worker starts. Never load
      // an authorization or its associated task from a mutable run record.
      if (!scope) return settle(true);
      child.send({ runId: run.runId, request, scope }, (error) => settle(error ?? true));
    });
    child.once("error", (error) => settle(error));
  });
  child.channel?.unref();
  child.unref();
  if (spawned !== true) {
    const document = errorDocument(spawned, { kind: "environment", runId: run.runId });
    finalizeRun(store, run.runId, document);
    ctx.emit(document);
    return document.exitCode;
  }
  store.launcherPid(run.runId, child.pid);
  ctx.emit({
    runId: run.runId,
    state: store.readStatus(run.runId)?.state ?? "starting",
    pid: child.pid,
    cwd: request.cwd,
    mode: request.mode ?? null,
    sessionId: request.sessionId ?? null,
    promptPreview: preview(text),
    files: store.files(run.runId),
    next: {
      wait: `codex-bridge wait ${run.runId}`,
      status: `codex-bridge status ${run.runId}`,
      log: `codex-bridge log ${run.runId} --follow`,
      stop: `codex-bridge stop ${run.runId}`,
    },
  });
  return 0;
}

async function commandWait(argv, ctx) {
  const { options, positionals } = parseArgs(argv, { valueOptions: { "--timeout": "timeout" }, command: "wait" });
  const timeoutMs = parseSeconds(options.timeout, "--timeout");
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  for (;;) {
    const result = store.readResult(runId);
    if (result) return deliver(ctx, result);
    const status = statusOf(store, runId);
    // Both facts were read after the result at the head of the loop, and the worker may have
    // finished in between: it writes result.json, marks the run finished and exits. So before
    // either is acted on, the result is read once more.
    //   - A finished status without a result takes a deleted or damaged file; until 2026-12-11
    //     `wait` of zcode-bridge had no end there.
    //   - A process that is gone writes nothing more. Concluding from the earlier read answered
    //     worker-lost over a result that was on disk (measured on zcode-bridge 2026-12-11: 4 of 80 runs).
    if (FINAL_STATES.includes(status.state) || (status.pid && !ownerAlive(status))) {
      const written = store.readResult(runId);
      if (written) return deliver(ctx, written);
      let document;
      if (FINAL_STATES.includes(status.state)) {
        const message = finishedWithoutResult(store, runId, status);
        document = errorDocument(new Error(message), { kind: "bridge", runId });
        ctx.emit(document);
      } else {
        const message = `Run ${runId} has no process running it: ${ownerGone(status)}. See ${store.path(runId, "worker.log")}`;
        document = errorDocument(new Error(message), { kind: "worker-lost", runId });
        if (status.interactive) cleanLostControl(runId);
        finalizeRun(store, runId, document);
        ctx.emit(document);
      }
      return document.exitCode;
    }
    if (deadline && Date.now() > deadline) {
      const document = errorDocument(
        new Error(`Run ${runId} is still ${status.state} after ${Math.round(timeoutMs / 1000)} s. It keeps running; call wait again.`),
        {
          kind: "timeout",
          runId,
          hint: "The run was not stopped. Call wait again, with a larger --timeout or with 0 to wait for as long as it takes.",
        },
      );
      ctx.emit(document);
      return document.exitCode;
    }
    await sleep(POLL_MS);
  }
}

async function commandWatch(argv, ctx) {
  let parsed;
  try {
    parsed = parseArgs(argv, {
      flagOptions: { "--json": "json" },
      valueOptions: { "--cursor": "cursor", "--timeout": "timeout" },
      command: "watch",
    });
  } catch {
    throw new BridgeError("Invalid arguments for watch.", { kind: "usage" });
  }
  const { options, positionals, duplicate } = parsed;
  const [runId] = positionals;
  const seconds = options.timeout ?? "30";
  if (!options.json || positionals.length !== 1 || !isRunId(runId)
      || duplicate
      || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(seconds) || Number(seconds) > 300) {
    throw new BridgeError("Watch requires one run id, --json and an optional timeout of 0 to 300 seconds.", { kind: "usage" });
  }
  const store = new RunStore({ home: bridgeHome(ctx.env), ensureDirectory: false });
  try {
    const snapshot = await watchRun(store, runId, { ownerAlive, cursor: options.cursor, timeoutMs: Number(seconds) * 1000 });
    ctx.emit(snapshot);
    return 0;
  } catch (error) {
    if (error.kind === "usage" || error.kind === "run-not-found") throw error;
    throw new BridgeError("Could not read the run or verify its owner.");
  }
}

function routeOf(status) {
  return { runId: status.runId, threadId: status.sessionId, turnId: status.turnId };
}

async function liveStatus(store, runId, status) {
  const alive = ownerAlive(status);
  if (!status.interactive) return { ...status, alive };
  if (alive && status.controlActive && status.runId === runId) {
    // The checkpoint only has ids. Ask the owner for an atomic view with the
    // actual question/approval details, including any intervening withdrawals.
    const live = await sendControl({ ...routeOf(status), command: "status" }).catch(() => null);
    if (live?.ok) return { ...status, alive, state: live.state, pending: live.pending };
  }
  const current = statusOf(store, runId);
  const result = store.readResult(runId);
  const lost = !alive && current.pid && !result && !FINAL_STATES.includes(current.state);
  const continuation = store.readContinuation(runId);
  const deferredQuestions = result?.state === "completed" ? result.deferredQuestions ?? [] : [];
  const waiting = !continuation && deferredQuestions.some((q) => q.disposition === "awaiting_continuation");
  return { ...current, state: waiting ? "waiting_for_input" : result?.state ?? (lost ? "failed" : current.state), alive,
    ...(result ? { turnState: result.state } : {}),
    ...(lost ? { error: "worker-lost" } : {}), controlActive: false, pending: [],
    deferredQuestions, ...(continuation ? { continuation } : {}) };
}

async function commandStatus(argv, ctx) {
  const { options, positionals } = parseArgs(argv, { flagOptions: { "--full": "full" }, command: "status" });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const events = store.readEvents(runId);
  // Replay the append-only log as well: a crash just after an append cannot lose a session id.
  const status = await liveStatus(store, runId, withActivity(statusOf(store, runId), projectActivity(events)));
  const progress = events.flatMap((event) => {
    const line = describeEvent(event.type, event);
    return line ? [{ t: event.t, line: options.full ? line : preview(line, 300) }] : [];
  }).slice(-15);
  const result = store.readResult(runId);
  // A completed model turn with a durable question can still be a waiting task.
  // liveStatus distinguishes that projection from the immutable turn result.
  ctx.emit({
    ...status,
    progress,
    result: options.full ? publicResult(result) : summaryResult(result),
    projectVerification: store.readVerification(runId),
  });
  return 0;
}

async function controlText(stdin) {
  const invalid = () => new BridgeError("Provide non-empty, non-secret text on stdin (up to 8192 UTF-8 bytes).", { kind: "usage" });
  let text = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    text += chunk;
    if (Buffer.byteLength(text) > MAX_INPUT_BYTES + 2) throw invalid();
  }
  text = text.replace(/\r?\n$/, "");
  if (!validText(text)) throw invalid();
  return text;
}

function commandControl(command) {
  return async (argv, ctx) => {
    const needsText = command === "answer" || command === "steer";
    const args = argv.filter((arg) => arg !== "--compact" && arg !== "--debug");
    if (needsText && args.at(-1) === "-") args.pop();
    const [runId, id] = args;
    // Never echo rejected argv. A caller may have mistakenly put private input there.
    if (args.length !== (command === "steer" ? 1 : 2) || !isRunId(runId) || (id !== undefined && !/^[a-f0-9-]{36}$/.test(id))) {
      throw new BridgeError(`Invalid arguments for ${command}. Supply explicit ids from status and pass text only on stdin.`, { kind: "usage" });
    }
    const store = storeFor(ctx.env);
    if (!store.exists(runId)) return notFound(ctx, runId);
    const status = statusOf(store, runId);
    try {
      const ended = store.readResult(runId);
      if (command === "answer" && ended?.deferredQuestions?.some((q) => q.id === id
          && q.disposition === "awaiting_continuation") && !store.readContinuation(runId)) {
        throw new BridgeError("The original turn ended. Check status and explicitly use continue to start a new turn (model quota).", { kind: "continuation-required" });
      }
      if (status.runId !== runId || !status.interactive || !status.controlActive || !status.turnId ||
          !status.sessionId || FINAL_STATES.includes(status.state) || store.readResult(runId) || !ownerAlive(status)) {
        throw new BridgeError("No active interactive turn for this run.", { kind: "inactive-turn" });
      }
      const route = routeOf(status);
      const text = needsText ? await controlText(ctx.stdin) : undefined;
      const reply = await sendControl({ ...route, command, id, text });
      if (!reply.ok) throw new BridgeError(`Control request failed (${reply.reason}). Check status before taking further action.`, { kind: reply.reason });
      ctx.emit({ ok: true, ...route, command, id, opId: reply.opId, status: reply.status });
      return 0;
    } catch (error) {
      const document = errorDocument(error, { runId });
      ctx.emit(document);
      return document.exitCode;
    }
  };
}

/** Deliberately start a NEW turn in the original thread, never as a fallback for answer.
 * The new request record contains only a placeholder; answer text stays in memory.
 * Claims are one per original run and never automatically cleared after a crash.
 */
async function commandContinue(argv, ctx) {
  const args = argv.filter((arg) => arg !== "--compact" && arg !== "--debug");
  if (args.at(-1) === "-") args.pop();
  const [runId, questionId] = args;
  if (args.length !== 2 || !isRunId(runId) || !/^[a-f0-9-]{36}$/.test(questionId)) {
    throw new BridgeError("continue requires a run id and deferred question id; pass a non-secret answer only on stdin.", { kind: "usage" });
  }
  const store = storeFor(ctx.env);
  if (!store.exists(runId)) return notFound(ctx, runId);
  const status = statusOf(store, runId);
  const original = store.readRequest(runId);
  const result = store.readResult(runId);
  const question = result?.deferredQuestions?.find((q) => q.id === questionId
    && q.disposition === "awaiting_continuation" && q.kind === "asyncQuestion"
    && q.threadId === result.sessionId && q.turnId === result.turnId);
  if (!question || result.state !== "completed" || !original?.interactive || !result.sessionId || !result.turnId || ownerAlive(status)) {
    throw new BridgeError("Only a completed, exited interactive turn with an unanswered async question can be continued.", { kind: "continuation-unavailable", runId });
  }
  if (store.readContinuation(runId)) {
    throw new BridgeError("A continuation is already claimed; inspect status, never automatically retry.", { kind: "continuation-claimed", runId });
  }
  if (!Object.hasOwn(MODES, result.effectiveMode) || !result.approvalsReviewer || !result.sandbox || !result.approvalPolicy
      || typeof question.question !== "string" || !validText(question.question)) {
    throw new BridgeError("Cannot reproduce the original control settings or question safely.", { kind: "continuation-unavailable", runId });
  }
  const answer = await controlText(ctx.stdin);
  const text = `Reply to the earlier asynchronous question "${question.question}": ${answer}`;
  const request = validateRequest({
    cwd: original.cwd, text, sessionId: result.sessionId, mode: result.effectiveMode,
    model: result.model?.modelId ?? original.model, thoughtLevel: result.model?.options?.reasoningLevel ?? original.thoughtLevel,
    approvalsReviewer: result.approvalsReviewer,
    interactive: true, interactionTimeoutMs: original.interactionTimeoutMs, timeoutMs: original.timeoutMs,
    recordWire: Boolean(original.recordWire),
    continuationExpected: { turnId: result.turnId, approvalPolicy: result.approvalPolicy, approvalsReviewer: result.approvalsReviewer,
      sandbox: result.sandbox, effectiveMode: result.effectiveMode },
  });
  const claim = store.claimContinuation(runId, { questionId, threadId: result.sessionId, turnId: result.turnId });
  // An ordinary --session run can still exist outside this command, so check the
  // server's actual latest turn after resuming, before asking for new model work.
  return runOwnedRequest(request, ctx, {
    privateTexts: [answer, text],
    storedRequest: { ...request, text: "[private continuation answer omitted]", continuationOf: { runId, questionId } },
    continuation: { runId, claim },
  });
}

/** Independent, caller-selected verification. Never run text supplied by the model as a command. */
async function commandVerify(argv, ctx) {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) {
    throw new BridgeError("verify requires a run id followed by -- and an explicit program with arguments.", { kind: "usage" });
  }
  const { options, positionals } = parseArgs(argv.slice(0, separator), { valueOptions: { "--timeout": "timeout" }, command: "verify" });
  if (positionals.length !== 1) throw new BridgeError("verify requires exactly one run id.", { kind: "usage" });
  const timeoutMs = parseSeconds(options.timeout, "--timeout");
  const command = argv.slice(separator + 1);
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const result = store.readResult(runId);
  const status = statusOf(store, runId);
  if (!result || result.state !== "completed" || ownerAlive(status)) {
    throw new BridgeError("verify needs a completed model turn and an exited worker. Wait for it first.", { kind: "usage", runId });
  }
  const cwd = store.readRequest(runId)?.cwd;
  if (typeof cwd !== "string" || !isDirectory(cwd)) throw new BridgeError("The run workspace is missing.", { kind: "usage", runId });
  const lock = store.path(runId, "verification.lock");
  let lockFd;
  try {
    lockFd = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new BridgeError("Verification is already running or was interrupted; inspect its record before clearing the lock.", { kind: "bridge", runId });
    throw error;
  }
  const startedAt = new Date().toISOString();
  const log = store.path(runId, `verification-${Date.now()}-${process.pid}.log`);
  let fd;
  let verification = { state: "running", command, cwd, startedAt, log };
  try {
    fd = openSync(log, "wx", 0o600);
    store.writeVerification(runId, verification);
    // The caller explicitly supplies argv, unlike the model's shell calls. No shell interpolation,
    // no implicit retries, no model execution; output goes only to an owner-private log.
    const done = spawnSync(command[0], command.slice(1), {
      cwd, env: ctx.env, shell: false, stdio: ["ignore", fd, fd],
      ...(timeoutMs > 0 ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {}),
    });
    verification = {
      ...verification,
      state: done.status === 0 && !done.error ? "passed" : "failed",
      exitCode: done.status ?? null,
      signal: done.signal ?? null,
      error: done.error?.code ?? null,
      finishedAt: new Date().toISOString(),
    };
    store.writeVerification(runId, verification);
    ctx.emit({ runId, modelOutcome: summaryResult(result), projectVerification: verification });
    return verification.state === "passed" ? EXIT.completed : EXIT.taskFailed;
  } finally {
    if (fd !== undefined) closeSync(fd);
    closeSync(lockFd);
    unlinkSync(lock);
  }
}

async function commandLog(argv, ctx) {
  const { options, positionals } = parseArgs(argv, {
    valueOptions: { "--tail": "tail" },
    flagOptions: { "--follow": "follow" },
    command: "log",
  });
  const out = (text) => text && ctx.stdout.write(`${text}\n`);
  // Before the run is looked up, as in `wait`: a bad option is a usage error whatever the registry holds.
  const tail = options.tail === undefined ? Infinity : parseLimit(options.tail, "--tail");
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);

  if (!options.follow) {
    for (const event of store.readEvents(runId, { tail })) out(formatEvent(event));
    return 0;
  }
  let printed = 0;
  for (;;) {
    const events = store.readEvents(runId);
    for (const event of events.slice(Math.max(printed, events.length - tail))) out(formatEvent(event));
    printed = events.length;
    if (store.readResult(runId)) return 0;
    // The two cases that end `wait`, in the same order (see commandWait): a run marked finished,
    // and a run whose process is gone. The result is read once more in both, because the worker
    // may have written it after the read above.
    const status = statusOf(store, runId);
    if (FINAL_STATES.includes(status.state) || (status.pid && !ownerAlive(status))) {
      if (store.readResult(runId)) return 0;
      out(`codex-bridge: ${FINAL_STATES.includes(status.state) ? finishedWithoutResult(store, runId, status) : ownerGone(status)}`);
      return 1;
    }
    await sleep(POLL_MS);
  }
}

async function commandStop(argv, ctx) {
  const { positionals } = parseArgs(argv, { command: "stop" });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);

  const status = statusOf(store, runId);
  if (FINAL_STATES.includes(status.state) || !ownerAlive(status)) {
    // Also false for a pid another process has by now: that one is never signalled.
    const result = store.readResult(runId);
    if (result) return deliver(ctx, result);
    if (status.interactive) cleanLostControl(runId);
    const document = errorDocument(
      new Error(`Run ${runId} is not running (state: ${status.state}) and has no result.`),
      { runId },
    );
    finalizeRun(store, runId, document);
    ctx.emit(document);
    return document.exitCode;
  }

  // The worker turns SIGTERM into an abort of the run, which interrupts the turn; it waits for
  // the turn to end as cancelled, writes result.json and exits.
  process.kill(status.pid, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline) {
    const result = store.readResult(runId);
    if (result) return deliver(ctx, result);
    if (!ownerAlive(status)) break;
    await sleep(POLL_MS);
  }
  let killed = false;
  if (ownerAlive(status)) {
    process.kill(status.pid, "SIGKILL");
    killed = true;
    // The worker writes nothing once the kill has landed, and only then is the reading below final.
    for (let waited = 0; waited < KILL_WAIT_MS && isProcessAlive(status.pid); waited += POLL_MS) {
      await sleep(POLL_MS);
    }
  }
  // The worker may have written its result between the last read of the loop and the reading that
  // found it gone: that reading takes a `ps` call, and a worker that stops fast has exited by then
  // (measured 2026-12-11 on zcode-bridge: 12 of 12 stops of a task started with `run` replaced the
  // "cancelled" result with the error document below).
  const written = store.readResult(runId);
  if (written) return deliver(ctx, written);
  // A worker that is still starting has no handler for the signal yet and dies on the spot
  // (measured on zcode-bridge 2026-12-11: `stop` right after `start`).
  const message = killed
    ? `Run ${runId} did not stop within ${Math.round(STOP_GRACE_MS / 1000)} s and was killed.`
    : `Run ${runId} was asked to stop, and its worker exited without writing a result.`;
  const document = errorDocument(new Error(message), { kind: "stopped", exitCode: EXIT.stopped, runId });
  if (status.interactive) cleanLostControl(runId);
  finalizeRun(store, runId, document);
  ctx.emit(document);
  return document.exitCode;
}

async function commandList(argv, ctx) {
  const { options } = parseArgs(argv, { valueOptions: { "--limit": "limit" }, command: "list" });
  const runs = storeFor(ctx.env).list().slice(0, parseLimit(options.limit));
  ctx.emit({ runs, total: runs.length });
  return 0;
}

async function commandShow(argv, ctx) {
  const { positionals } = parseArgs(argv, { command: "show" });
  const store = storeFor(ctx.env);
  const runId = resolveRun(store, positionals[0]);
  if (!runId) return notFound(ctx, positionals[0]);
  const result = store.readResult(runId);
  if (result) {
    ctx.emit(result); // full document, transcript included
    return 0;
  }
  const status = statusOf(store, runId);
  ctx.emit({ ...await liveStatus(store, runId, status), result: null });
  return 0;
}

async function commandSessions(argv, ctx) {
  const { options } = parseArgs(argv, {
    valueOptions: { "--cwd": "cwd", "--limit": "limit" },
    command: "sessions",
  });
  const cwd = options.cwd ? resolve(options.cwd) : undefined;
  // A path that is not there lists nothing, and would look like a Codex without threads.
  if (cwd && !isDirectory(cwd)) throw new BridgeError(`--cwd "${cwd}" is not an existing directory.`, { kind: "usage" });
  const sessions = await fetchSessions({ cwd, limit: parseLimit(options.limit), env: ctx.env });
  ctx.emit({ sessions, total: sessions.length });
  return 0;
}

async function commandDoctor(argv, ctx) {
  const { options } = parseArgs(argv, { flagOptions: { "--no-probe": "noProbe" }, command: "doctor" });
  const report = await diagnose({ env: ctx.env, probe: !options.noProbe, cwd: process.cwd() });
  ctx.emit(report);
  return report.ok ? 0 : EXIT.environment;
}

const COMMANDS = {
  run: commandRun,
  start: commandStart,
  wait: commandWait,
  watch: commandWatch,
  status: commandStatus,
  answer: commandControl("answer"),
  continue: commandContinue,
  approve: commandControl("approve"),
  deny: commandControl("deny"),
  steer: commandControl("steer"),
  verify: commandVerify,
  log: commandLog,
  stop: commandStop,
  list: commandList,
  show: commandShow,
  sessions: commandSessions,
  doctor: commandDoctor,
};

/** @param {string[]} argv arguments after the program name */
export async function main(argv, io = {}) {
  const ctx = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    stdin: io.stdin ?? process.stdin,
    env: io.env ?? process.env,
    compact: argv.includes("--compact"),
    debug: argv.includes("--debug"),
  };
  ctx.emit = (document) => ctx.stdout.write(`${JSON.stringify(document, null, ctx.compact ? 0 : 2)}\n`);

  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    ctx.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "--version" || command === "-V") {
    ctx.stdout.write(`${VERSION}\n`);
    return 0;
  }
  try {
    const handler = COMMANDS[command];
    if (!handler) throw new BridgeError(`Unknown command "${command}". Run codex-bridge --help.`, { kind: "usage" });
    return await handler(rest, ctx);
  } catch (error) {
    const document = errorDocument(error);
    ctx.stderr.write(`codex-bridge: error: ${document.error.message}\n`);
    if (ctx.debug) ctx.stderr.write(`${error?.stack ?? error}\n`);
    ctx.emit(document);
    return document.exitCode;
  }
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // Set exitCode rather than calling process.exit(): stdout may be a pipe, where a hard
  // exit can drop the JSON document that was just written.
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`codex-bridge: ${error?.stack ?? error}\n`);
      process.exitCode = EXIT.taskFailed;
    },
  );
}
