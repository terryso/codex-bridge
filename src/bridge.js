// One task, from the working directory to the result document:
//
//   locate Codex → measure the directory → start the app-server → read the account → open the thread
//   → run one turn, answering what Codex asks → close the server → measure the directory again → result
//
// Next to each line that is not obvious stands what it rests on: a recorded run in .audit/proto/ (Codex
// 0.171.0 or 0.177.1), or a section of docs/protocol.md.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { connectAppServer, DEFAULT_MODE, listModels, listThreads, MODES, openThread, readAccount, runTurn, startAppServer } from "./codex/driver.js";
import { createHostPolicy, PERMISSION_POLICIES, permissionWarnings } from "./codex/host.js";
import { inspectEnvironment, locateCodex } from "./codex/locate.js";
import { BridgeError } from "./protocol.js";
import { RESULT_SCHEMA, classifyOutcome } from "./result.js";
import { bridgeHome } from "./runs.js";
import { diffWorktree, snapshotWorktree } from "./worktree.js";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** Who may review Codex's approval requests. The third is the second one's old name (docs/protocol.md §5). */
export const APPROVALS_REVIEWERS = ["user", "auto_review", "guardian_subagent"];

/** Longest tool output in `toolCalls[]`. The transcript keeps all of it. */
const MAX_OUTPUT_CHARS = 4_000;

/** The `type` a thread reports for each sandbox the bridge asks for (SandboxPolicy.ts; workspaceWrite measured, log-turn-0.171.0.ndjson L12). */
const SANDBOX_TYPE = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };

/** Whether there is a directory at `path`. One that cannot be looked at counts as none. */
export const isDirectory = (path) => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
};

/**
 * Checks a request the way a task will, before anything is started or recorded. Returns it as the task
 * reads it: `cwd` absolute, and a new thread's mode filled in (DEFAULT_MODE unless one was asked for). A
 * resumed thread that was given no mode gets none here either; what it then runs with is decided where it
 * is resumed (openThread, src/codex/driver.js: the default's settings, as for a new thread).
 * `executeTask` runs this too, for callers of the library.
 */
export function validateRequest(request) {
  if (request.approveOnce !== undefined) {
    throw new BridgeError("--approve-once is CLI-only. Use onPermission for library decisions.", { kind: "usage" });
  }
  if (!String(request.text ?? "").trim()) {
    throw new BridgeError("No task text given. Pass it as an argument, with --file <path>, or pipe it on stdin with `-`.", { kind: "usage" });
  }
  if (request.mode !== undefined && request.mode !== null && !Object.hasOwn(MODES, request.mode)) {
    throw new BridgeError(`Unknown --mode "${request.mode}". Expected one of: ${Object.keys(MODES).join(", ")}`, { kind: "usage" });
  }
  if (request.permissionPolicy !== undefined && !PERMISSION_POLICIES.includes(request.permissionPolicy)) {
    throw new BridgeError(`Unknown --permission-policy "${request.permissionPolicy}". Expected: ${PERMISSION_POLICIES.join(", ")}`, { kind: "usage" });
  }
  if (request.approvalsReviewer !== undefined && !APPROVALS_REVIEWERS.includes(request.approvalsReviewer)) {
    throw new BridgeError(`Unknown --approvals-reviewer "${request.approvalsReviewer}". Expected one of: ${APPROVALS_REVIEWERS.join(", ")}`, {
      kind: "usage",
    });
  }
  if (request.timeoutMs !== undefined && !(Number.isFinite(request.timeoutMs) && request.timeoutMs >= 0)) {
    throw new BridgeError(`--timeout expects milliseconds (0 = no limit), got "${request.timeoutMs}"`, { kind: "usage" });
  }
  const cwd = resolve(request.cwd ?? process.cwd());
  if (!isDirectory(cwd)) {
    throw new BridgeError(`--cwd "${cwd}" is not an existing directory.`, { kind: "usage" });
  }
  return { ...request, cwd, mode: request.mode ?? (request.sessionId ? undefined : DEFAULT_MODE) };
}

/**
 * Which account this run's model requests went through, by how Codex is signed in: "login" is a ChatGPT
 * account, "api-key" an API key. Codex says how it is signed in (the `type` of its account, v2/Account.ts)
 * and not which a request used. Empty when the run made no model request, or when nobody is signed in to
 * this Codex. Any other word Codex gives for the type is passed on as it came.
 */
export function credentialSources(account, turn) {
  if (!turn.usage.modelRequestCount) return [];
  const { authMode } = account ?? {};
  if (authMode === "chatgpt") return ["login"];
  if (authMode === "apiKey") return ["api-key"];
  return authMode ? [authMode] : [];
}

/** The `toolCalls[]` of a result. An output over MAX_OUTPUT_CHARS is cut and says so; the transcript keeps it whole. */
export function publicToolCalls(toolCalls) {
  return toolCalls.map((call) => {
    const output = call.output;
    return typeof output === "string" && output.length > MAX_OUTPUT_CHARS
      ? { ...call, output: `${output.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated ${output.length - MAX_OUTPUT_CHARS} chars; the transcript of the run has all of it]` }
      : call;
  });
}

/**
 * `changes` from diffWorktree, each with the tools that wrote its file. Codex's protocol does not say which
 * files a run wrote (src/worktree.js), so the disk says what changed and a `fileChange` item says through
 * which tool: `apply_patch`. A file a shell command wrote has no such item, and gets an empty list.
 * An item's path is absolute or relative to the thread's cwd; a rename names where the file went too.
 */
export function withToolNames(changes, toolCalls, cwd) {
  const patched = new Set();
  for (const call of toolCalls) {
    // A patch that was refused or failed wrote nothing.
    if (call.tool !== "apply_patch" || call.status !== "completed") continue;
    for (const change of call.input?.changes ?? []) {
      for (const path of [change?.path, change?.kind?.move_path]) {
        if (typeof path === "string" && path) patched.add(resolve(cwd, path));
      }
    }
  }
  // `path` of a change is absolute: the diff builds it from the same resolved cwd.
  return changes.map((change) => ({ ...change, toolNames: patched.has(change.path) ? ["apply_patch"] : [] }));
}

const sandboxType = (sandbox) => (typeof sandbox === "string" ? sandbox : sandbox?.type) ?? null;

/** The name the bridge asks for when it wants the sandbox whose `type` a thread reported; the type itself when it is not one of those. */
const sandboxName = (type) => Object.keys(SANDBOX_TYPE).find((name) => SANDBOX_TYPE[name] === type) ?? type;

/**
 * How a thread is allowed to act, in the bridge's vocabulary: the mode whose approval policy and sandbox the
 * thread says it has. `edit` and `guarded` are one setting to Codex, so the one that was asked for is the
 * name. A thread that is not in plan mode and has a plan's two settings is a read-only workspace and not a
 * plan, so `plan` is a name only for a thread in plan mode. A pair that is no mode at all is reported as
 * Codex's two words: "<approvalPolicy>/<sandbox type>".
 */
function permissionModeOf(thread, { asked, planMode }) {
  const policy = thread.approvalPolicy;
  const type = sandboxType(thread.sandbox);
  if (policy == null || type == null) return asked ?? "unknown";
  const names = Object.keys(MODES).filter(
    (name) => MODES[name].approvalPolicy === policy && SANDBOX_TYPE[MODES[name].sandbox] === type && (planMode || name !== "plan"),
  );
  return names.includes(asked) ? asked : (names[0] ?? `${policy}/${type}`);
}

/**
 * One warning for a thread whose approvals Codex's own reviewer looks at first. The bridge's policy is asked
 * only for what that reviewer leaves open, so `--permission-policy` decides less than it seems to.
 */
function reviewerWarning(approvalsReviewer, interactive) {
  // A thread that says nothing about its reviewer was not said to have another one.
  if (approvalsReviewer == null || approvalsReviewer === "user") return null;
  if (interactive) return "Codex's configured reviewer can decide approvals before they reach the bridge. Use --approvals-reviewer user to request human review.";
  return (
    `Unattended run: this thread's approvalsReviewer is "${approvalsReviewer}", so Codex's own reviewer decides the approval requests it has a verdict for, and the bridge is asked for none of them. ` +
    "--permission-policy and permissions[] cover only the requests that reviewer leaves open. " +
    "Pass --approvals-reviewer user to have every request decided by the bridge and on record."
  );
}

/**
 * Runs one prompt in a Codex thread and returns the result document.
 *
 * `request`: { text, cwd, mode, sessionId, model, thoughtLevel, permissionPolicy, approvalsReviewer,
 *             timeoutMs, recordWire, onPermission, onUserInput, runId }
 * `mode` is always honored. Without one a thread runs in guarded, a new one and a resumed one alike; a
 * resumed thread that is in Codex's plan mode keeps plan's read-only sandbox, and plans.
 * `onPermission` and `onUserInput` are what the host policy asks before it decides on its own (src/codex/host.js).
 * `io` (tests only) stands in for locating Codex, for measuring the directory, and for how long a stop is
 * waited for (`stopGraceMs`).
 *
 * Rejects with a BridgeError for a request that cannot run, for a Codex that cannot be started, for a
 * thread that cannot be resumed ("resume-failed"), and when the server goes away before the turn ends
 * ("agent-exit"). A turn that fails resolves with `ok: false`.
 */
export async function executeTask(request, { env = process.env, home = homedir(), onEvent = () => {}, signal, io = {}, control } = {}) {
  const validated = validateRequest(request);
  if (validated.interactive && !control) throw new BridgeError("Interactive runs require a CLI owner.", { kind: "usage" });
  const events = (type, data) => onEvent(type, data);

  // The order matters. The directory is measured before anything this run starts can change it, and the
  // server is gone before the change is measured: a file a tool is still writing would be read half-made.
  const located = await (io.locate ?? locateCodex)({ env, home });
  const before = await (io.snapshot ?? snapshotWorktree)(validated.cwd);
  for (const note of before.notes) events("warning", { message: note });

  const connect = () =>
    startAppServer({
      bin: located.bin,
      cwd: validated.cwd,
      env,
      version: VERSION,
      onEvent: events,
      recordWire: validated.recordWire === true,
      interactive: Boolean(control),
    });
  const open = (client, mode) =>
    openThread(client, {
      cwd: validated.cwd,
      threadId: validated.sessionId,
      mode,
      model: validated.model,
      thoughtLevel: validated.thoughtLevel,
      approvalsReviewer: validated.approvalsReviewer,
    });

  let client = null;
  let turn;
  let thread;
  let record;
  let account = null;
  let planMode = false;
  let permissionMode = null;
  let effectiveMode = null;
  let model = null;
  let reviewer = null;
  try {
    client = await connect();
    // Only what `credentialSources` is named from. A Codex that does not answer is no reason to fail a task
    // that may well run, so it is a warning and not the end.
    try {
      account = await readAccount(client);
    } catch (error) {
      events("warning", {
        message: `Codex did not say whether an account is signed in (${error.message}), so the result cannot say which account this run used.`,
      });
    }
    thread = await open(client, validated.mode);
    if (thread.needsReadOnly) {
      // The thread is in plan mode and no mode was asked for, so it was resumed with guarded's sandbox. A
      // plan run is read-only, and only the first resume of a thread in a server takes effect (docs/protocol.md
      // §9): another server resumes it with plan's settings. The turn is left to the thread: it plans.
      await client.close();
      client = await connect();
      thread = await open(client, "plan");
    }
    for (const note of thread.notes) events("warning", { message: note });
    reviewer = reviewerWarning(thread.approvalsReviewer, control);
    if (reviewer) events("warning", { message: reviewer });

    // Plan is a mode of the turn and of the thread (docs/protocol.md §6). This run asked for it, or the
    // resumed thread is in it and was given no mode: the turn then runs in the thread's (measured,
    // m11-plan-persist.ndjson L197-L262). A mode asked for a thread in plan mode takes the turn out of it
    // (L364-L391), so it is no plan run, and the thread's note in `warnings` says what that did to the thread.
    planMode = validated.mode === "plan" || (thread.inPlanMode === true && validated.mode === undefined);
    permissionMode = permissionModeOf(thread, { asked: validated.mode, planMode });
    effectiveMode = planMode ? "plan" : permissionMode;
    if (validated.continuationExpected) {
      const expected = validated.continuationExpected;
      if (thread.threadId !== validated.sessionId || thread.threadStatus === "active" ||
          !isDeepStrictEqual(thread.sandbox, expected.sandbox) || !isDeepStrictEqual(thread.approvalPolicy, expected.approvalPolicy) ||
          thread.approvalsReviewer !== expected.approvalsReviewer || effectiveMode !== expected.effectiveMode) {
        throw new BridgeError("Original thread controls changed or a turn is already active. No new turn was started.", { kind: "continuation-unavailable" });
      }
      const page = await client.request("thread/turns/list", {
        threadId: thread.threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
      });
      const latest = page?.data?.[0];
      if (latest?.id !== expected.turnId || latest?.status !== "completed") {
        throw new BridgeError("The thread advanced or no longer has the original completed turn. No new turn was started.", { kind: "continuation-unavailable" });
      }
    }
    model = {
      providerId: thread.modelProvider,
      modelId: thread.model,
      // The level that was asked for went out with the turn as `effort` (docs/protocol.md §2). What the
      // thread said when it opened is the one it had before that.
      options: { reasoningLevel: validated.thoughtLevel ?? thread.reasoningEffort },
    };
    // Prompts arrive during the turn, and the mode is known only now.
    events("session", {
      threadId: thread.threadId,
      continued: thread.continued,
      permissionMode,
      planMode,
      effectiveMode,
      approvalPolicy: thread.approvalPolicy,
      sandbox: sandboxName(sandboxType(thread.sandbox)),
      approvalsReviewer: thread.approvalsReviewer,
      model,
    });

    const host = createHostPolicy({
      permissionPolicy: validated.permissionPolicy,
      onPermission: validated.onPermission,
      onUserInput: validated.onUserInput,
      onEvent: events,
    });
    record = host.record;
    turn = await runTurn(client, {
      threadId: thread.threadId,
      text: validated.text,
      mode: validated.mode,
      timeoutMs: validated.timeoutMs ?? 0,
      stopGraceMs: io.stopGraceMs,
      signal,
      policy: host,
      control,
      record,
      onEvent: events,
    });
  } catch (error) {
    // Codex's own words are kept as they came. The kind is what a caller branches on.
    if (error.kind === "protocol" && validated.sessionId && !thread) {
      throw new BridgeError(`Could not continue thread ${validated.sessionId}: ${error.message}`, {
        kind: "resume-failed",
        code: error.code,
        data: error.data,
      });
    }
    throw error;
  } finally {
    await client?.close();
  }

  const diff = await (io.diff ?? diffWorktree)(before);
  for (const note of diff.notes) events("warning", { message: note });

  return {
    schema: RESULT_SCHEMA,
    runId: validated.runId ?? null,
    ...classifyOutcome(turn),
    resultType: turn.resultType,
    sessionId: thread.threadId,
    turnId: turn.turnId,
    inputId: turn.inputId,
    turnCount: turn.turnCount,
    durationMs: turn.durationMs,
    usage: turn.usage,
    // Always null. Whether a sub-agent's requests are counted in its thread's token use was not measured
    // (docs/protocol.md §13), and the bridge listens to the task's thread alone.
    subagentUsage: null,
    toolCalls: publicToolCalls(turn.toolCalls),
    fileChanges: withToolNames(diff.changes, turn.toolCalls, validated.cwd),
    response: turn.response,
    error: turn.error,
    stopReason: turn.stopReason,
    title: thread.title,
    continuedSession: thread.continued,
    cwd: validated.cwd,
    // What was asked for. Null for a resumed thread that was given no mode: that thread was resumed with
    // `guarded`'s settings, which `permissionMode` names.
    mode: validated.mode ?? null,
    // How the thread may act. `planMode` says whether this run planned, so `effectiveMode` is the field to
    // branch on.
    permissionMode,
    planMode,
    effectiveMode,
    approvalPolicy: thread.approvalPolicy,
    approvalsReviewer: thread.approvalsReviewer,
    sandbox: thread.sandbox,
    model,
    // Kept whole in result.json and printed by `show`; `run` and `wait` leave it out of stdout.
    transcript: turn.transcript,
    permissions: record.permissions,
    questions: record.questions,
    // Things that did not stop the task but change how it reads. A refusal among them leaves the turn a
    // success, so this list is where a caller learns of it.
    warnings: [...before.notes, ...diff.notes, ...turn.notes, ...thread.notes, ...(reviewer ? [reviewer] : []), ...permissionWarnings(record.permissions)],
    credentialSources: credentialSources(account, turn),
    // Requests Codex sent that the bridge has no answer for. They were answered with an error.
    hostRequestsNotServed: [...record.unserved].sort(),
    agent: { source: located.source, cli: located.bin, version: located.version, app: located.app },
  };
}

/** Lists Codex threads (all, or those of one working directory) through a short-lived app-server. */
export async function fetchSessions({ cwd, limit = 50, env = process.env, home = homedir(), io = {} } = {}) {
  const workspace = cwd ? resolve(cwd) : undefined;
  const located = await (io.locate ?? locateCodex)({ env, home });
  const client = await startAppServer({ bin: located.bin, cwd: process.cwd(), env, version: VERSION });
  try {
    return await listThreads(client, { cwd: workspace, limit });
  } finally {
    await client.close();
  }
}

const FIX = {
  find: "Install the Codex desktop app or the codex CLI, or set CODEX_BRIDGE_CODEX to the codex to use.",
  handshake:
    "This codex-bridge speaks the app-server protocol as it was measured on Codex 0.171.0 and 0.177.1 (docs/protocol.md). " +
    "Point CODEX_BRIDGE_CODEX at a Codex of one of those versions, or update Codex.",
  account: "A task runs without this answer and says so in its warnings. If Codex was updated, its account/read may have changed.",
  model: "Run with --model and a model this Codex lists, or point CODEX_BRIDGE_CODEX at a Codex that knows the configured default model.",
};

/** The model a thread starts with here, and whether this Codex's own list has it. */
async function defaultModel(client, cwd) {
  // Ephemeral, so that the probe leaves no thread behind: nothing is written to disk for one (docs/protocol.md §9).
  const thread = await client.request("thread/start", { cwd, ephemeral: true });
  const models = await listModels(client);
  return {
    id: thread?.model ?? null,
    provider: thread?.modelProvider ?? null,
    reasoningEffort: thread?.reasoningEffort ?? null,
    known: Boolean(thread?.model) && models.some((model) => model.model === thread.model),
    models: models.map((model) => model.model),
  };
}

/**
 * What `doctor` prints. Never throws: a step that cannot be made is a problem in the report.
 *
 * The environment is the candidate list of src/codex/locate.js, every candidate asked for its version. The
 * probe, unless `probe` is false, starts the app-server as a task would and asks it three things that cost no
 * tokens: the handshake, the signed-in account, and the model a thread starts with. The last one is asked
 * because a binary whose model/list has not got the configured default model still completes the handshake
 * and fails the turn with modelNotFound (measured on 0.171.0: .audit/proto/m1.ndjson L12 says the model,
 * L67 the error). Nothing else the bridge can ask shows that before a task is run.
 *
 * `io` stands in for the outside world, for tests: `inspect` answers for inspectEnvironment, and
 * `connect` for the driver's way of starting the server and shaking hands with it.
 */
export async function diagnose({ env = process.env, home = homedir(), probe = true, cwd = process.cwd(), io = {} } = {}) {
  const environment = (io.inspect ?? inspectEnvironment)({ env, home });
  const report = {
    ok: false,
    bridge: { version: VERSION, node: process.version, nodePath: process.execPath, runsDir: join(bridgeHome(env), "runs") },
    environment,
    probe: null,
    // Candidates that gave no version while another one did are in `environment.candidates`, and are no
    // problem: the bridge does not start them.
    problems: environment.found ? [] : environment.problems.map((message) => ({ message, fix: FIX.find })),
  };
  const startedAt = Date.now();
  const live = { ok: true, durationMs: 0, handshake: null, account: null, model: null };
  const finish = () => {
    live.durationMs = Date.now() - startedAt;
    report.ok = report.problems.length === 0;
    return report;
  };
  if (!environment.found || !probe) return finish();

  const server = { bin: environment.bin, cwd, env, version: VERSION };
  report.probe = live;
  const fail = (message, fix) => {
    live.ok = false;
    report.problems.push({ message, fix });
  };
  /** The answer to one question, or the error that stands in for it. */
  const quietly = async (question) => {
    try {
      return await question();
    } catch (error) {
      return { error: error.message };
    }
  };
  let client = null;
  try {
    // One server for the handshake and for the questions after it: the way a task talks to it.
    ({ client, handshake: live.handshake } = await (io.connect ?? connectAppServer)(server));
  } catch (error) {
    live.handshake = { error: error.message };
    fail(
      `Codex was found (${environment.bin}, version ${environment.version}), but its app-server did not complete the handshake: ${error.message}`,
      FIX.handshake,
    );
    return finish();
  }
  try {
    live.account = await quietly(() => readAccount(client));
    live.model = await quietly(() => defaultModel(client, cwd));
  } finally {
    await client.close();
  }
  const { account, model } = live;
  if (account.error) {
    fail(`Codex did not say whether an account is signed in: ${account.error}`, FIX.account);
  } else if (account.authMode == null && account.requiresOpenaiAuth) {
    // The flag is the model provider's (docs/protocol.md §7): a provider that takes a key of its own needs no account.
    fail("Codex has no account signed in, and this configuration needs one (requiresOpenaiAuth).", "Sign in to Codex once, then run this again.");
  }
  if (model.error) {
    fail(`The model a thread starts with could not be read: ${model.error}`, FIX.model);
  } else if (model.id == null) {
    fail("Codex did not say which model a thread starts with.", FIX.model);
  } else if (!model.known) {
    fail(
      `Codex ${environment.version} starts a thread with the model "${model.id}", which is not among the ${model.models.length} models this Codex lists. ` +
        "A turn on a model the binary does not know failed with modelNotFound on Codex 0.171.0, so a run without --model is expected to fail here in the same way.",
      FIX.model,
    );
  }
  return finish();
}
