// Whole-chain tests: the real executeTask over a real pipe against the fake app-server
// (test/fixtures/fake-codex.mjs), with the working directory measured by the real src/worktree.js. What a
// caller hands in, what reaches the server, and what comes back in the result document. No test starts Codex.

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  VERSION,
  credentialSources,
  diagnose,
  executeTask,
  fetchSessions,
  publicToolCalls,
  validateRequest,
  withToolNames,
} from "../../src/bridge.js";
import { runTask } from "../../src/index.js";
import { BridgeError } from "../../src/protocol.js";
import { createReporter } from "../../src/reporter.js";
import { EXIT } from "../../src/result.js";
import { connectAppServer } from "../../src/codex/driver.js";
import { diffWorktree, snapshotWorktree } from "../../src/worktree.js";

const FAKE = fileURLToPath(new URL("../fixtures/fake-codex.mjs", import.meta.url));
const EMAIL = "acct-email-5f3a@example.invalid";
const USER_ID = "acct-user-91cd";
/** What the fake warns about at the start of every turn, as the real server does (log-turn-0.171.0.ndjson L15). */
const WARNING = "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.";
const COMMENTARY = "I’ll create the file and run it with the required Python 3 interpreter.";
const ANSWER = "Created `hello.py` and ran it; the output was `hello`.";
/** Measured on a new thread: two requests of 33793 and 33837 tokens (log-turn-0.171.0.ndjson L90, L110). */
const ECHO_USAGE = { modelRequestCount: 2, inputTokens: 67515, outputTokens: 115, cacheReadTokens: 47360, cacheWriteTokens: 0, reasoningOutputTokens: 0, totalTokens: 67630 };
const PLAN_NOTE = "The resumed thread is in Codex's plan mode, so its turns plan instead of changing files.";
const LEFT_PLAN_NOTE = 'The resumed thread was in Codex\'s plan mode. Mode "guarded" runs this turn out of it, and Codex keeps the thread out of plan mode.';
/** The plan the fake writes when a turn plans and the text did not bring one (the plan scenario's default). */
const PLAN_TEXT = "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.";
const REVIEWER_WARNING =
  "Unattended run: this thread's approvalsReviewer is \"auto_review\", so Codex's own reviewer decides the approval requests it has a verdict for, and the bridge is asked for none of them. " +
  "--permission-policy and permissions[] cover only the requests that reviewer leaves open. " +
  "Pass --approvals-reviewer user to have every request decided by the bridge and on record.";
const REFUSED =
  "Unattended run: Codex asked for approval before 1 tool call and nobody could give it, so it was refused. " +
  "Codex tells the agent only that a person rejected the request, so the agent got no reason and may stop instead of trying another way. " +
  "The task may be incomplete; read the response before treating this run as complete. " +
  'Refused: shell: /bin/zsh -lc "printf \'hi\' > note.txt && cat note.txt".';
const WORKSPACE_WRITE = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const SANDBOX = { "read-only": { type: "readOnly", networkAccess: false }, "workspace-write": WORKSPACE_WRITE, "danger-full-access": { type: "dangerFullAccess" } };
/** What locating Codex comes back with when the fake stands for it. */
const located = { bin: FAKE, source: "env", version: "0.0.0-fake", app: null };
const input = (text) => [{ type: "text", text, text_elements: [] }];
const zeroUsage = () => ({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });

/** Whether a process still exists. A signal of 0 asks that and nothing more. */
const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/**
 * `promise`, or a failure if it has not settled in `ms`. A wait that never ends is a failure too, and in the
 * plain test command it would only hang the run.
 */
function within(ms, promise) {
  let timer;
  const tooLate = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
  });
  return Promise.race([promise, tooLate]).finally(() => clearTimeout(timer));
}

/**
 * A throwaway home and a working directory that is not in a git repository. Every app-server the fake starts
 * writes its process id down, so a test can see each one go. A server that outlives its test fails that
 * test, and is killed.
 */
function sandbox(t, env = {}) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-chain-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const box = {
    root,
    cwd,
    home: join(root, "home"),
    env: {
      HOME: join(root, "home"),
      PATH: "/usr/bin:/bin",
      // The default locations hold the Codex of this machine. A bundle that is not there replaces them.
      CODEX_APP: join(root, "none.app"),
      CODEX_BRIDGE_HOME: join(root, "bridge"),
      FAKE_CODEX_LOG: join(root, "fake.log"),
      FAKE_CODEX_PIDFILE: join(root, "fake.pid"),
      ...env,
    },
  };
  /** The process ids of every app-server the fake started in this sandbox. */
  const pids = () =>
    readdirSync(root)
      .filter((name) => name.endsWith(".pid"))
      .flatMap((file) => {
        const text = readFileSync(join(root, file), "utf8").trim();
        // A file that is still being written reads as empty. 0 would name a process group, never a server.
        return /^\d+$/.test(text) && Number(text) > 0 ? [Number(text)] : [];
      });
  box.serversStarted = () => pids().length;
  /** The app-servers of this sandbox that are running right now. */
  box.running = () => pids().filter(isRunning);
  box.serverGone = async () => {
    for (let waited = 0; box.running().length && waited < 3_000; waited += 20) await new Promise((settle) => setTimeout(settle, 20));
    return box.running().length === 0;
  };
  t.after(() => {
    const left = box.running();
    for (const pid of left) process.kill(pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(left, [], "an app-server was left running");
  });
  return box;
}

/** Every message the fake received, as the real server would receive it. */
const received = (box) =>
  readFileSync(box.env.FAKE_CODEX_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { jsonrpc, ...message } = JSON.parse(line);
      return message;
    });
/** The parameters of every request the bridge sent for `method`, in order. */
const requests = (box, method) => received(box).filter((message) => message.method === method).map((message) => message.params);

/** One task on the fake over a real pipe, as a caller asks for it. */
function run(box, request = {}, { onEvent, signal, io = {} } = {}) {
  // A pid file of its own: a test with two servers sees each one go.
  const env = { ...box.env, FAKE_CODEX_PIDFILE: join(box.root, `fake-${box.serversStarted() + 1}.pid`) };
  return within(
    20_000,
    executeTask({ text: "scenario:echo", cwd: box.cwd, ...request }, { env, home: box.home, onEvent, signal, io: { locate: async () => located, ...io } }),
  );
}

const walkNote = (box) => `${box.cwd} is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.`;

/** A thread as another client left it on disk, for the fake's state file: one record, given back by its id. */
function leftByAnotherClient(box, id, fields) {
  appendFileSync(
    box.env.FAKE_CODEX_STATE,
    `${JSON.stringify({
      id,
      cwd: box.cwd,
      preview: "A thread the desktop app started",
      name: null,
      model: "fake-model",
      reasoningEffort: "medium",
      approvalsReviewer: "user",
      collaborationMode: { mode: "default", settings: { model: "fake-model", reasoning_effort: "medium", developer_instructions: null } },
      lastTurnId: null,
      tokens: zeroUsage(),
      createdAt: 1,
      updatedAt: 1,
      ...fields,
    })}\n`,
  );
  return id;
}

// ---- the document --------------------------------------------------------------------------------

test("a new thread runs in guarded, and the result says field by field what the turn said", async (t) => {
  const box = sandbox(t, { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  const events = [];
  const result = await run(box, { runId: "run-1" }, { onEvent: (type, data) => events.push({ type, data }) });

  const expected = {
    schema: "codex-bridge/run-result/1",
    runId: "run-1",
    state: "completed",
    ok: true,
    exitCode: EXIT.completed,
    resultType: "success",
    // A thread and a turn of their own, for a later `--session`.
    sessionId: (value) => assert.match(value, /^th-/),
    turnId: (value) => assert.match(value, /^turn-/),
    // Codex's turn/start takes no id from the caller (v2/TurnStartParams.ts).
    inputId: null,
    turnCount: 1,
    durationMs: (value) => assert.ok(Number.isInteger(value) && value >= 0, String(value)),
    usage: ECHO_USAGE,
    subagentUsage: null,
    toolCalls: [],
    fileChanges: [],
    response: ANSWER,
    error: null,
    stopReason: null,
    // A thread that has not been named has no title yet.
    title: "",
    continuedSession: false,
    cwd: box.cwd,
    mode: "guarded",
    permissionMode: "guarded",
    planMode: false,
    effectiveMode: "guarded",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: WORKSPACE_WRITE,
    model: { providerId: "fake", modelId: "fake-model", options: { reasoningLevel: "medium" } },
    transcript: (value) =>
      assert.deepEqual(
        value.map((entry) => [entry.type, entry.text, entry.phase ?? null, typeof entry.id === "string", Number.isInteger(entry.startedAtMs), Number.isInteger(entry.completedAtMs)]),
        [
          ["userMessage", "scenario:echo", null, true, true, true],
          ["agentMessage", COMMENTARY, "commentary", true, true, true],
          ["agentMessage", ANSWER, "final_answer", true, true, true],
        ],
      ),
    permissions: [],
    questions: [],
    warnings: [walkNote(box), WARNING],
    credentialSources: ["login"],
    hostRequestsNotServed: [],
    agent: { source: "env", cli: FAKE, version: "0.0.0-fake", app: null },
  };
  // Every field, and no other: the document is the contract with calling programs.
  assert.deepEqual(Object.keys(result), Object.keys(expected));
  for (const [field, want] of Object.entries(expected)) {
    if (typeof want === "function") want(result[field]);
    else assert.deepEqual(result[field], want, field);
  }

  // What reached the server, in the order a task sends it.
  const sent = received(box);
  assert.deepEqual(sent[0], {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "codex-bridge", title: "codex-bridge", version: VERSION }, capabilities: { experimentalApi: true, requestAttestation: false } },
  });
  assert.deepEqual(
    sent.slice(0, 5).map((message) => message.method),
    ["initialize", "initialized", "account/read", "thread/start", "turn/start"],
  );
  // No token is ever asked for (AGENTS.md).
  assert.deepEqual(requests(box, "account/read"), [{ includeToken: false, refreshToken: false }]);
  assert.deepEqual(requests(box, "thread/start"), [{ cwd: box.cwd, ephemeral: false, approvalPolicy: "on-request", sandbox: "workspace-write" }]);
  assert.deepEqual(requests(box, "turn/start"), [{ threadId: result.sessionId, input: input("scenario:echo") }]);

  // The events of the run: the directory's note, then the thread, then the turn.
  assert.deepEqual(
    events.map((event) => event.type),
    ["warning", "session", "turn.started", "warning", "text.delta", "text.delta", "text.delta", "text.delta"],
  );
  assert.deepEqual(events.filter((event) => event.type === "warning").map((event) => event.data.message), [walkNote(box), WARNING]);
  assert.deepEqual(events.find((event) => event.type === "session").data, {
    threadId: result.sessionId,
    continued: false,
    permissionMode: "guarded",
    planMode: false,
    effectiveMode: "guarded",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    approvalsReviewer: "user",
    model: { providerId: "fake", modelId: "fake-model", options: { reasoningLevel: "medium" } },
  });
});

test("the log of a run: what the thread is, then what it did, then one line that sums it up", async (t) => {
  const box = sandbox(t);
  const log = [];
  const progress = [];
  const reporter = createReporter({ log: (line) => log.push(line), progress: (line) => progress.push(line) });
  const result = await run(box, { text: "scenario:file note.txt" }, { onEvent: reporter.onEvent });
  reporter.finish(result);
  assert.equal(progress.length, 6, progress.join("\n"));
  assert.deepEqual(progress.slice(0, 5), [
    `warning: ${walkNote(box)}`,
    `session ${result.sessionId} created · mode guarded · model fake/fake-model$medium`,
    `warning: ${WARNING}`,
    "▶ shell: printf 'hi' > note.txt && cat note.txt",
    "✓ shell · ok · 0 ms",
  ]);
  assert.match(progress[5], /^done in \d+\.\d s · 1 tool call · 1 file changed · 40,972 tokens$/);
  assert.deepEqual(log, progress, "what is said is also written to the run's log");

  // A plan run says that it is one.
  const lines = [];
  const planned = createReporter({ progress: (line) => lines.push(line) });
  const plan = await run(box, { text: "scenario:plan 1. Do it.", mode: "plan" }, { onEvent: planned.onEvent });
  planned.finish(plan);
  assert.equal(lines[1], `session ${plan.sessionId} created · mode plan (read-only; approval policy on-request, sandbox read-only) · model fake/fake-model$medium`);
  assert.match(lines.at(-1), /^done in \d+\.\d s · 49,747 tokens$/, "a plan turn calls no tool and writes no file");
});

// ---- the working directory ----------------------------------------------------------------------

test("the directory is measured before the server can change it, and again once the server is gone", async (t) => {
  const box = sandbox(t);
  const order = [];
  const io = {
    locate: async () => {
      order.push("locate");
      return located;
    },
    snapshot: async (...args) => {
      order.push("snapshot");
      return snapshotWorktree(...args);
    },
    diff: async (before) => {
      order.push("diff");
      assert.deepEqual(box.running(), [], "the app-server was still running when the change was measured");
      return diffWorktree(before);
    },
  };
  // The first frame on the wire is the server being there.
  const result = await run(box, { text: "scenario:file note.txt", recordWire: true }, {
    io,
    onEvent: (type) => {
      if (type === "wire") order.includes("server") || order.push("server");
      else order.push(type);
    },
  });
  assert.deepEqual(order.slice(0, 5), ["locate", "snapshot", "warning", "server", "session"]);
  assert.equal(order.at(-1), "diff");
  // The side effect happened in the thread's cwd, and only that file is a change.
  assert.deepEqual(
    result.fileChanges.map((change) => [change.path, change.additions, change.deletions, change.binary, change.toolNames]),
    [[join(box.cwd, "note.txt"), 1, 0, false, []]],
  );
  assert.deepEqual(result.toolCalls, [
    {
      toolCallId: result.toolCalls[0].toolCallId,
      tool: "shell",
      title: "printf 'hi' > note.txt && cat note.txt",
      input: { command: "/bin/zsh -lc \"printf 'hi' > note.txt && cat note.txt\"", cwd: box.cwd },
      output: "hi\n",
      status: "completed",
      durationMs: 0,
      agentType: null,
    },
  ]);
  assert.equal(await box.serverGone(), true, "executeTask leaves no app-server behind");
});

test("a file a fileChange item names was written by apply_patch, and a file a shell command wrote by nothing the protocol names", async (t) => {
  const box = sandbox(t);
  // The fake asks about the patch and does not write the file itself: it lands as the approval is decided.
  const result = await run(box, { text: "scenario:file-change-approval" }, { onEvent: (type) => type === "permission" && writeFileSync(join(box.cwd, "notes.txt"), "hello\n") });
  assert.deepEqual(result.fileChanges, [{ path: join(box.cwd, "notes.txt"), additions: 1, deletions: 0, binary: false, toolNames: ["apply_patch"] }]);
  assert.deepEqual(
    [result.permissions[0].kind, result.permissions[0].toolName, result.permissions[0].decision, result.permissions[0].decidedBy],
    ["fileChange", "apply_patch", "allow", "policy:allow"],
  );
  assert.deepEqual(result.toolCalls.map((call) => [call.tool, call.status]), [["apply_patch", "completed"]]);
  // An approval given by the policy is on record in the warnings too.
  assert.equal(
    result.warnings.at(-1),
    'Unattended run: Codex asked for approval before 1 tool call and the policy (allow) approved it without a person. Codex\'s reason: "Allow adding a file in the workspace?". Approved: apply_patch.',
  );

  // The matching itself. A patch's paths are absolute or relative to the thread's cwd, and a rename names
  // where the file went; a patch that was refused wrote nothing.
  const change = (path) => ({ path, additions: 1, deletions: 0, binary: false, toolNames: [] });
  const changes = [change("/w/a.txt"), change("/w/src/b.txt"), change("/w/renamed.txt"), change("/w/src/old.txt"), change("/w/made-by-shell.txt")];
  const patch = (status, paths) => ({ tool: "apply_patch", status, input: { changes: paths } });
  const paths = [{ path: "a.txt" }, { path: "/w/src/b.txt" }, { path: "src/old.txt", kind: { type: "update", move_path: "renamed.txt" } }];
  assert.deepEqual(
    withToolNames(changes, [patch("completed", paths), { tool: "shell", status: "completed", input: { changes: paths } }], "/w").map((entry) => entry.toolNames),
    [["apply_patch"], ["apply_patch"], ["apply_patch"], ["apply_patch"], []],
  );
  for (const status of ["declined", "error", "interrupted"]) {
    assert.deepEqual(withToolNames(changes, [patch(status, paths)], "/w").map((entry) => entry.toolNames), [[], [], [], [], []], status);
  }
  assert.deepEqual(withToolNames([], [], "/w"), []);
});

test("a tool output is cut in toolCalls and whole in the transcript", async (t) => {
  const box = sandbox(t);
  const result = await run(box, { text: "scenario:tools" });
  // The transcript's entry of a call is the call itself, as the driver made it, with everything it carries.
  for (const call of result.toolCalls) {
    const entry = result.transcript.find((item) => item.toolCallId === call.toolCallId);
    assert.deepEqual({ type: entry.type, startedAtMs: entry.startedAtMs, completedAtMs: entry.completedAtMs, ...call }, entry, call.tool);
  }
  assert.deepEqual(result.toolCalls.map((call) => call.tool), [
    "shell",
    "shell",
    "apply_patch",
    "docs/search",
    "docs/fetch",
    "web_search",
    "image_view",
    "bridge/lookup",
    "bridge/lookup",
    "spawnAgent",
    "subAgentActivity",
    "sleep",
  ]);

  // The cut itself: the fake has no tool output long enough to show it, so the function is asked directly.
  const long = "0123456789".repeat(600);
  const calls = [{ toolCallId: "c1", tool: "shell", output: long }, { toolCallId: "c2", tool: "shell", output: "x".repeat(4_000) }, { toolCallId: "c3", output: null }];
  const cut = publicToolCalls(calls);
  assert.equal(cut[0].output.length < long.length, true);
  assert.match(cut[0].output, /^0123456789(?:0123456789){399}\n…\[truncated 2000 chars; the transcript of the run has all of it\]$/);
  assert.equal(cut[1], calls[1], "an output of exactly the limit is left alone");
  assert.equal(cut[2], calls[2]);
  assert.equal(calls[0].output, long, "the call itself is not touched: the transcript reads it");
});

// ---- the thread and its settings ----------------------------------------------------------------

test("each mode is what the thread is started with, and comes back under the name that was asked for", async (t) => {
  const box = sandbox(t);
  for (const [mode, approvalPolicy, sandbox] of [
    ["guarded", "on-request", "workspace-write"],
    ["edit", "on-request", "workspace-write"],
    ["build", "untrusted", "workspace-write"],
    ["yolo", "never", "danger-full-access"],
  ]) {
    const result = await run(box, { mode });
    assert.deepEqual(requests(box, "thread/start").at(-1), { cwd: box.cwd, ephemeral: false, approvalPolicy, sandbox }, mode);
    // edit and guarded are one setting to Codex: the thread's own word for it is the one that was asked for.
    assert.deepEqual(
      [result.mode, result.permissionMode, result.planMode, result.effectiveMode, result.approvalPolicy, result.sandbox],
      [mode, mode, false, mode, approvalPolicy, SANDBOX[sandbox]],
      mode,
    );
  }
});

test("a plan run asks for plan on the turn, and the plan is the answer", async (t) => {
  const box = sandbox(t);
  const plan = "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Run the tests.";
  const events = [];
  const result = await run(box, { text: `scenario:plan ${plan}`, mode: "plan" }, { onEvent: (type, data) => events.push({ type, data }) });
  assert.deepEqual(requests(box, "thread/start"), [{ cwd: box.cwd, ephemeral: false, approvalPolicy: "on-request", sandbox: "read-only" }]);
  assert.deepEqual(requests(box, "turn/start")[0].collaborationMode, {
    mode: "plan",
    settings: { model: "fake-model", reasoning_effort: "medium", developer_instructions: null },
  });
  assert.deepEqual([result.response, result.resultType, result.state], [plan, "success", "completed"], "a plan turn ends completed with a plan and no final message (m5b-plan-turn.ndjson)");
  assert.deepEqual([result.mode, result.permissionMode, result.planMode, result.effectiveMode, result.sandbox], ["plan", "plan", true, "plan", SANDBOX["read-only"]]);
  assert.deepEqual(result.fileChanges, [], "nothing was written");
  assert.equal(events.find((event) => event.type === "session").data.planMode, true);
});

test("--model and --thought-level reach the thread and the turn, and the result's model is what was asked for", async (t) => {
  const box = sandbox(t);
  const result = await run(box, { model: "fake-model-max", thoughtLevel: "xhigh" });
  assert.deepEqual(requests(box, "thread/start")[0], { cwd: box.cwd, ephemeral: false, approvalPolicy: "on-request", sandbox: "workspace-write", model: "fake-model-max" });
  // thread/start takes no effort: it goes out with the turn (docs/protocol.md §2).
  assert.deepEqual(requests(box, "turn/start")[0], { threadId: result.sessionId, input: input("scenario:echo"), effort: "xhigh" });
  assert.deepEqual(result.model, { providerId: "fake", modelId: "fake-model-max", options: { reasoningLevel: "xhigh" } });
});

test("--approvals-reviewer is sent only when it is given, and a reviewer that is not the user is warned about", async (t) => {
  const explicit = sandbox(t);
  const none = await run(explicit);
  assert.equal("approvalsReviewer" in requests(explicit, "thread/start")[0], false, "Codex's configured reviewer stays");
  assert.equal(none.approvalsReviewer, "user");
  assert.equal(none.warnings.some((warning) => /approvalsReviewer/.test(warning)), false);

  const user = await run(explicit, { approvalsReviewer: "user" });
  assert.deepEqual(requests(explicit, "thread/start").at(-1).approvalsReviewer, "user");
  assert.equal(user.warnings.some((warning) => /approvalsReviewer/.test(warning)), false, "the bridge decides everything, nothing to warn about");

  const reviewed = sandbox(t);
  const auto = await run(reviewed, { approvalsReviewer: "auto_review" });
  assert.deepEqual(requests(reviewed, "thread/start")[0].approvalsReviewer, "auto_review");
  assert.equal(auto.approvalsReviewer, "auto_review");
  // Said once, for any reviewer that is not the user.
  assert.deepEqual(auto.warnings.slice(1), [WARNING, REVIEWER_WARNING]);
  assert.equal(auto.permissions.length, 0);

  // The old name of auto_review goes out as it was given, and is reported as the thread says it.
  const old = await run(reviewed, { approvalsReviewer: "guardian_subagent" });
  assert.equal(old.approvalsReviewer, "guardian_subagent");
  assert.deepEqual(old.warnings.slice(1), [WARNING, REVIEWER_WARNING.replace("auto_review", "guardian_subagent")]);
});

test("a continued thread without a mode gets guarded's settings, as a new thread does: the result says which, and that no mode was asked for", async (t) => {
  const box = sandbox(t);
  // The fake writes every thread it starts or resumes here, and a later server resumes from it.
  box.env.FAKE_CODEX_STATE = join(box.root, "threads.jsonl");
  const first = await run(box, { mode: "yolo", thoughtLevel: "low" });
  const second = await run(box, { sessionId: first.sessionId });
  // A resume is never bare (measured on 0.177.1: it does not give a thread its own settings), and a mode
  // is not inherited: not yolo from the run before.
  assert.deepEqual(requests(box, "thread/resume"), [{ threadId: first.sessionId, cwd: box.cwd, approvalPolicy: "on-request", sandbox: "workspace-write", excludeTurns: true }]);
  assert.equal(requests(box, "thread/start").length, 1, "no second thread");
  assert.deepEqual(
    [second.continuedSession, second.sessionId, second.mode, second.permissionMode, second.planMode, second.effectiveMode, second.approvalPolicy, second.approvalsReviewer, second.sandbox],
    [true, first.sessionId, null, "guarded", false, "guarded", "on-request", "user", SANDBOX["workspace-write"]],
  );
  // What the thread had: its model, the level chosen in the first run, and its first message as the title.
  assert.deepEqual(second.model, { providerId: "fake", modelId: "fake-model", options: { reasoningLevel: "low" } });
  assert.equal(second.title, "scenario:echo");
  // What every run without a mode gets, so there is nothing to warn about.
  assert.deepEqual(second.warnings, [walkNote(box), WARNING]);

  // With a mode, that mode's settings are sent.
  const third = await run(box, { sessionId: first.sessionId, mode: "plan" });
  assert.deepEqual(requests(box, "thread/resume").at(-1), { threadId: first.sessionId, cwd: box.cwd, approvalPolicy: "on-request", sandbox: "read-only", excludeTurns: true });
  assert.deepEqual([third.mode, third.permissionMode, third.planMode, third.effectiveMode], ["plan", "plan", true, "plan"]);
});

test("a thread resumed in plan mode plans this run too, read-only, and the result says so instead of claiming a mode", async (t) => {
  const box = sandbox(t);
  box.env.FAKE_CODEX_STATE = join(box.root, "threads.jsonl");
  const planned = await run(box, { text: `scenario:plan ${PLAN_TEXT}`, mode: "plan" });
  const again = await run(box, { sessionId: planned.sessionId, text: "scenario:file note.txt" });
  assert.deepEqual(again.warnings, [walkNote(box), WARNING, PLAN_NOTE]);
  assert.deepEqual([again.mode, again.planMode, again.effectiveMode, again.permissionMode, again.approvalPolicy, again.sandbox], [null, true, "plan", "plan", "on-request", SANDBOX["read-only"]]);
  // The thread is in plan mode, so this turn planned however the task read, and wrote nothing (measured for
  // the first turn after a resume in a new process: m11-plan-persist.ndjson L197-L262).
  assert.deepEqual([again.response, again.fileChanges, again.toolCalls], [PLAN_TEXT, [], []]);
  // No mode was given, so the thread was first resumed with guarded's settings. It turned out to be in plan
  // mode, where a run is read-only, and only the first resume of a server takes effect (measured,
  // docs/protocol.md §9): that server was closed, and another resumed the thread with plan's settings.
  assert.deepEqual(requests(box, "thread/resume").slice(-2), [
    { threadId: planned.sessionId, cwd: box.cwd, approvalPolicy: "on-request", sandbox: "workspace-write", excludeTurns: true },
    { threadId: planned.sessionId, cwd: box.cwd, approvalPolicy: "on-request", sandbox: "read-only", excludeTurns: true },
  ]);
  assert.deepEqual(requests(box, "turn/start").at(-1), { threadId: planned.sessionId, input: input("scenario:file note.txt") }, "and plan was not asked for again: the thread is in it by itself");

  // A mode is honored on that thread. The two overrides alone left it planning (measured, L274-L355), so
  // the turn says "default" (L364-L391), the task runs, and this is no plan run.
  const out = await run(box, { sessionId: planned.sessionId, text: "scenario:file note.txt", mode: "guarded" });
  assert.deepEqual(requests(box, "thread/resume").at(-1), { threadId: planned.sessionId, cwd: box.cwd, approvalPolicy: "on-request", sandbox: "workspace-write", excludeTurns: true });
  assert.deepEqual(requests(box, "turn/start").at(-1).collaborationMode, { mode: "default", settings: { model: "fake-model", reasoning_effort: "medium", developer_instructions: null } });
  assert.deepEqual([out.mode, out.planMode, out.effectiveMode, out.permissionMode], ["guarded", false, "guarded", "guarded"]);
  assert.deepEqual([out.toolCalls.map((call) => [call.tool, call.status]), out.fileChanges.map((change) => change.path)], [[["shell", "completed"]], [join(box.cwd, "note.txt")]]);
  assert.ok(out.warnings.includes(LEFT_PLAN_NOTE), out.warnings.join("\n"));
  assert.equal(out.warnings.includes(PLAN_NOTE), false, "the one note or the other, by whether a mode was given");
  // The thread is out of plan mode from then on (measured, L422-L438). The next run without a mode is no plan
  // run, and gets guarded's settings like any other.
  const later = await run(box, { sessionId: planned.sessionId, text: "scenario:file note.txt" });
  assert.deepEqual([later.planMode, later.effectiveMode, later.permissionMode, later.mode, later.approvalPolicy, later.sandbox], [false, "guarded", "guarded", null, "on-request", SANDBOX["workspace-write"]]);
  assert.equal("collaborationMode" in requests(box, "turn/start").at(-1), false);
  assert.deepEqual(requests(box, "thread/resume").at(-1), { threadId: planned.sessionId, cwd: box.cwd, approvalPolicy: "on-request", sandbox: "workspace-write", excludeTurns: true });
  assert.deepEqual(later.warnings, [walkNote(box), WARNING]);
});

test("settings that are no mode of the bridge come back as Codex's own two words, and a read-only thread is not a plan", async (t) => {
  const sandboxPolicy = { type: "externalNetworkAccess", networkAccess: true };
  // A Codex that reports a thread in words the bridge has no mode for, whatever it was asked for. The real
  // one was not seen doing this; the bridge reports what it is told and does not bend it to a mode's name.
  const odd = sandbox(t, { FAKE_CODEX_SETTINGS: JSON.stringify({ approvalPolicy: "granular", sandbox: sandboxPolicy }) });
  odd.env.FAKE_CODEX_STATE = join(odd.root, "threads.jsonl");
  const custom = await run(odd, { sessionId: leftByAnotherClient(odd, "th-granular") });
  assert.deepEqual([custom.permissionMode, custom.planMode, custom.effectiveMode, custom.mode], ["granular/externalNetworkAccess", false, "granular/externalNetworkAccess", null]);
  assert.deepEqual([custom.approvalPolicy, custom.sandbox], ["granular", sandboxPolicy], "exactly as the thread reported them");
  assert.equal(custom.title, "A thread the desktop app started");

  const tight = sandbox(t, { FAKE_CODEX_SETTINGS: JSON.stringify({ approvalPolicy: "on-request", sandbox: { type: "readOnly", networkAccess: false } }) });
  tight.env.FAKE_CODEX_STATE = join(tight.root, "threads.jsonl");
  const readOnly = await run(tight, { sessionId: leftByAnotherClient(tight, "th-readonly") });
  assert.deepEqual([readOnly.permissionMode, readOnly.planMode, readOnly.effectiveMode], ["on-request/readOnly", false, "on-request/readOnly"]);
});

test("runTask opens a new thread in guarded, and gives a continued one the same settings when no mode is asked for", async (t) => {
  const box = sandbox(t);
  box.env.FAKE_CODEX_STATE = join(box.root, "threads.jsonl");
  const fresh = await within(20_000, runTask({ text: "scenario:echo", cwd: box.cwd }, { env: box.env, home: box.home, io: { locate: async () => located } }));
  assert.deepEqual([fresh.mode, fresh.permissionMode, fresh.effectiveMode], ["guarded", "guarded", "guarded"]);
  await within(20_000, runTask({ text: "scenario:echo", cwd: box.cwd, mode: "yolo" }, { env: box.env, home: box.home, io: { locate: async () => located } }));
  const continued = await within(20_000, runTask({ text: "scenario:echo", cwd: box.cwd, sessionId: fresh.sessionId }, { env: box.env, home: box.home, io: { locate: async () => located } }));
  assert.deepEqual([continued.mode, continued.permissionMode, continued.continuedSession], [null, "guarded", true]);
});

test("the library answers to its package name, and to no path under it that is not exported", async () => {
  // package.json names src/index.js as the package: the name resolves inside this repository and wherever
  // the package is installed. Without "exports" it was ERR_MODULE_NOT_FOUND (measured 2026-12-12).
  const byName = await import("codex-bridge");
  assert.equal(byName.runTask, runTask, "one module, reached by name and by path");
  assert.deepEqual(Object.keys(byName).sort(), Object.keys(await import("../../src/index.js")).sort());
});

// ---- warnings -----------------------------------------------------------------------------------

test("credentialSources names the account the run's requests went through", async (t) => {
  const signedIn = sandbox(t, { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  assert.deepEqual((await run(signedIn)).credentialSources, ["login"]);
  // A run that made no model request names none, signed in or not.
  assert.deepEqual((await run(signedIn, { text: "scenario:fail" })).credentialSources, []);
  assert.deepEqual((await run(sandbox(t))).credentialSources, [], "nobody is signed in");

  // The kinds of account Codex names (v2/Account.ts), the two the fake cannot show included.
  const turn = { usage: { modelRequestCount: 1 } };
  for (const [authMode, sources] of [
    ["apiKey", ["api-key"]],
    ["amazonBedrock", ["amazonBedrock"]],
    ["gcp", ["gcp"]],
    ["aTypeYetUnknown", ["aTypeYetUnknown"]],
    [null, []],
    [undefined, []],
  ]) {
    assert.deepEqual(credentialSources({ authMode }, turn), sources, String(authMode));
  }
  assert.deepEqual(credentialSources({ authMode: "apiKey" }, { usage: { modelRequestCount: 0 } }), []);
  assert.deepEqual(credentialSources(null, turn), []);

  // Only the type of the account leaves readAccount: the result and the events hold nothing else of it.
  const events = [];
  const result = await run(signedIn, {}, { onEvent: (type, data) => events.push({ type, data }) });
  for (const record of [JSON.stringify(result), JSON.stringify(events)]) {
    assert.equal(record.includes(EMAIL), false, "the email is in a record");
    assert.equal(record.includes(USER_ID), false, "the user id is in a record");
  }
});

test("warnings come in a fixed order: the directory, the turn, the thread, the reviewer, then what was decided on the caller's behalf", async (t) => {
  const box = sandbox(t);
  for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(box.cwd, name), `${name}\n`);
  const result = await run(
    box,
    { text: "scenario:approval", mode: "build", permissionPolicy: "deny", approvalsReviewer: "auto_review" },
    {
      // The directory measured by the real functions, with its list cut so that they have something to
      // say, and a file that appears during the turn beyond the cut.
      io: { snapshot: (dir) => snapshotWorktree(dir, { maxFiles: 2 }) },
      onEvent: (type) => type === "turn.started" && writeFileSync(join(box.cwd, "0-new.txt"), "new\n"),
    },
  );
  assert.deepEqual(result.warnings, [
    walkNote(box),
    "The file list was cut at 2 files, so files beyond that are not measured.",
    "Files found only after the run are not reported: the list was cut at 2 files before the run, and they may just have been beyond the cut.",
    WARNING,
    REVIEWER_WARNING,
    REFUSED,
  ]);
  // Each one but the last was also said while it was found. What was decided on the caller's behalf is said
  // as it happens, one `permission` event per request, and summed up here.
  const said = [];
  await run(box, { text: "scenario:approval", mode: "build", permissionPolicy: "deny", approvalsReviewer: "auto_review" }, { onEvent: (type, data) => type === "warning" && said.push(data.message) });
  assert.deepEqual(said, [walkNote(box), REVIEWER_WARNING, WARNING]);
});

// ---- requests from the server -------------------------------------------------------------------

test("an approval reaches the policy or the hook, and what was decided is in permissions and in warnings", async (t) => {
  const asked = [];
  const box = sandbox(t);
  const allowed = await run(box, { text: "scenario:approval The sandbox blocked the write.|echo x", mode: "build" });
  assert.deepEqual([allowed.permissions[0].decision, allowed.permissions[0].decidedBy, allowed.toolCalls[0].status], ["allow", "policy:allow", "completed"]);
  assert.equal(
    allowed.warnings.at(-1),
    'Unattended run: Codex asked for approval before 1 tool call and the policy (allow) approved it without a person. Codex\'s reason: "The sandbox blocked the write.". Approved: shell: echo x.',
  );

  const refused = await run(box, { text: "scenario:approval", mode: "build", permissionPolicy: "deny" });
  assert.deepEqual([refused.state, refused.ok, refused.exitCode], ["completed", true, 0], "a refusal does not fail the turn (m3b-untrusted-decline.ndjson)");
  assert.equal(refused.warnings.at(-1), REFUSED);
  assert.deepEqual([refused.toolCalls[0].status, refused.toolCalls[0].output], ["declined", null]);
  assert.equal(refused.response, "I couldn’t create `note.txt` because the shell command was rejected.");

  const hooked = await run(box, { text: "scenario:approval", mode: "build", onPermission: async (request) => (asked.push(request), "deny") });
  assert.deepEqual([hooked.permissions[0].decision, hooked.permissions[0].decidedBy], ["deny", "hook"]);
  // A person's refusal is reported in its own words, since it explains a step that is missing.
  assert.deepEqual(hooked.warnings, [walkNote(box), WARNING, 'onPermission refused 1 tool call: shell: /bin/zsh -lc "printf \'hi\' > note.txt && cat note.txt".']);
  assert.deepEqual([asked.length, asked[0].toolName, asked[0].threadId, asked[0].cwd], [1, "shell", hooked.sessionId, box.cwd]);
});

test("questions: request_user_input is answered by the hook or left empty, and an async question is left alone", async (t) => {
  const box = sandbox(t);
  const events = [];
  const quiet = await run(box, { text: "scenario:user-input" }, { onEvent: (type, data) => events.push({ type, data }) });
  assert.equal(quiet.response, "No answer came, so I chose a.py myself.");
  assert.deepEqual([quiet.questions[0].kind, quiet.questions[0].toolName, quiet.questions[0].resolution, quiet.questions[0].questions.length], ["userInput", "request_user_input", "unanswered", 2]);
  assert.deepEqual(events.filter((event) => event.type === "question").map((event) => event.data), quiet.questions);
  const prompts = [];
  const answer = { answers: { name: { answers: ["a.py"] } } };
  const answered = await run(box, {
    text: "scenario:user-input",
    onUserInput: async (ask) => (prompts.push(ask), answer),
  });
  assert.equal(answered.response, "Went with the answers I was given.");
  assert.equal(answered.questions[0].resolution, "answered");
  assert.deepEqual([prompts.length, prompts[0].questions.length, prompts[0].isBlocking, prompts[0].threadId], [1, 2, true, answered.sessionId]);

  const asyncBox = sandbox(t);
  const asked = await run(asyncBox, { text: "scenario:async-question 5" });
  assert.deepEqual([asked.questions[0].kind, asked.questions[0].resolution, asked.questions[0].toolName], ["asyncQuestion", "unattended", "request_user_input"]);
  assert.deepEqual(asked.questions[0].questions, [{ title: "What should the new file be named?", options: ["a.py", "b.py"] }]);
  assert.equal(asked.response, "I chose `a.py` and created it as an empty file.", "the answer is the message after the question");
});

test("a request the bridge has no answer for is refused and listed", async (t) => {
  const box = sandbox(t);
  const result = await run(box, { text: "scenario:unknown-request account/chatgptAuthTokens/refresh" });
  assert.deepEqual(result.hostRequestsNotServed, ["account/chatgptAuthTokens/refresh"]);
  assert.equal(result.response, "The bridge answered account/chatgptAuthTokens/refresh with code -32601.");
  assert.deepEqual([result.state, result.exitCode], ["completed", EXIT.completed], "the turn goes on");
});

test("a decision of Codex's own reviewer is recorded as Codex's, with its sentence among the warnings", async (t) => {
  const box = sandbox(t);
  const approved = await run(box, { text: "scenario:auto-review approved", approvalsReviewer: "auto_review" });
  assert.deepEqual([approved.permissions[0].decision, approved.permissions[0].decidedBy], ["allow", "codex:auto_review"]);
  assert.equal(
    approved.warnings.at(-1),
    'Codex\'s auto_review decided 1 tool call without a person: it approved 1 tool call. Codex\'s reason: "Writes one file inside the workspace.". Approved: shell: /bin/zsh -lc "printf \'hi\' > note.txt".',
  );
  const denied = await run(box, { text: "scenario:auto-review denied", approvalsReviewer: "auto_review" });
  assert.deepEqual([denied.permissions[0].decision, denied.toolCalls[0].status], ["deny", "declined"]);
  assert.equal(denied.warnings[2], "Automatic review refused the command and will not look at it again.");
  // No verdict: the request falls back to the bridge, and that decision is the one on record.
  const fallback = await run(box, { text: "scenario:auto-review timedOut", approvalsReviewer: "auto_review", permissionPolicy: "deny" });
  assert.deepEqual([fallback.permissions[0].decidedBy, fallback.toolCalls[0].status], ["policy:deny", "declined"]);
});

// ---- record wire ---------------------------------------------------------------------------------

test("--record-wire leaves the account's identifiers out of the dump, and out of every other record", async (t) => {
  const box = sandbox(t, { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  const lines = [];
  const events = [];
  const reporter = createReporter({ appendWire: (line) => lines.push(line) });
  const result = await run(box, { text: "scenario:approval", mode: "build", permissionPolicy: "deny", recordWire: true }, { onEvent: (type, data) => (reporter.onEvent(type, data), events.push({ type, data })) });
  const frames = lines.map((line) => JSON.parse(line));
  // The identifiers were on the wire, and the dump shows where each one was.
  const account = frames.find((frame) => frame.dir === "in" && frame.result?.account)?.result;
  assert.deepEqual(account, {
    account: { type: "chatgpt", email: "<redacted>", planType: "prolite", workspaceName: "Fake workspace" },
    requiresOpenaiAuth: true,
    userId: "<redacted>",
    workspaceRouting: { chatgptAccountId: "<redacted>", backendOrigin: "https://fake.invalid", accountRoutingOverride: null },
  });
  assert.deepEqual(frames.find((frame) => frame.method === "account/updated")?.params, {
    authMode: "chatgpt",
    planType: "prolite",
    reason: "workspaceRoutingReady",
    email: "<redacted>",
    userId: "<redacted>",
  });
  assert.ok(frames.some((frame) => frame.dir === "out" && frame.method === "turn/start"), "the bridge's own frames are recorded too");
  // The two switches of the bridge's own question are not credentials, and stay readable: the dump is
  // where to see that no token was asked for.
  assert.deepEqual(frames.find((frame) => frame.dir === "out" && frame.method === "account/read")?.params, { includeToken: false, refreshToken: false });
  for (const record of [lines.join(""), JSON.stringify(events), JSON.stringify(result)]) {
    assert.equal(record.includes(EMAIL), false, "the email is in a record");
    assert.equal(record.includes(USER_ID), false, "the user id is in a record");
  }
  // Without the flag no frame is emitted.
  const plain = sandbox(t, { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  const types = new Set();
  await run(plain, {}, { onEvent: (type) => types.add(type) });
  assert.equal(types.has("wire"), false);
});

// ---- how a run ends -----------------------------------------------------------------------------

test("a stop ends the run as stopped: the turn is interrupted, and a stop before the turn starts sends nothing", async (t) => {
  const box = sandbox(t);
  const controller = new AbortController();
  const stopped = await run(box, { text: "scenario:hang" }, { signal: controller.signal, onEvent: (type) => type === "turn.started" && controller.abort() });
  assert.deepEqual([stopped.state, stopped.ok, stopped.exitCode, stopped.stopReason, stopped.resultType, stopped.turnCount], ["stopped", false, EXIT.stopped, "stopped", "cancelled", 1]);
  assert.deepEqual(requests(box, "turn/interrupt"), [{ threadId: stopped.sessionId, turnId: stopped.turnId }]);
  assert.deepEqual(stopped.toolCalls.map((call) => [call.tool, call.status]), [["shell", "interrupted"]]);
  assert.equal(stopped.fileChanges.length, 0);
  assert.equal(await box.serverGone(), true);

  // Aborted before executeTask was called: no turn is started, so there is nothing to interrupt.
  const before = new AbortController();
  before.abort();
  const unsent = await run(box, { text: "scenario:echo" }, { signal: before.signal });
  assert.deepEqual([unsent.state, unsent.exitCode, unsent.turnCount, unsent.turnId, unsent.response], ["stopped", EXIT.stopped, 0, null, ""]);
  assert.equal(requests(box, "turn/start").length, 1, "the first run's alone");
});

test("a stop that lands while the thread is opening reaches no turn: nothing is sent", async (t) => {
  // slow-start acts before any task text exists, so the fake takes it from the environment.
  const box = sandbox(t, { FAKE_CODEX_SCENARIO: "scenario:slow-start 400" });
  const controller = new AbortController();
  const result = await run(box, {}, { signal: controller.signal, onEvent: (type) => type === "session" && controller.abort() });
  assert.deepEqual([result.state, result.exitCode, result.turnCount, result.turnId], ["stopped", EXIT.stopped, 0, null]);
  assert.deepEqual(requests(box, "turn/start"), []);
  assert.deepEqual(requests(box, "turn/interrupt"), []);
});

test("a timeout ends the run as timeout, and what had arrived is the response", async (t) => {
  const box = sandbox(t);
  const result = await run(box, { text: "scenario:hang-message", timeoutMs: 150 });
  assert.deepEqual([result.state, result.ok, result.exitCode, result.stopReason, result.resultType], ["timeout", false, EXIT.timeout, "timeout", "cancelled"]);
  assert.equal(result.response, "The file is in place and the tests ");
});

test("every scenario of the fake runs through the whole path", async (t) => {
  const box = sandbox(t, { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  const completed = ["completed", true, EXIT.completed, "success", null];
  const timeout = ["timeout", false, EXIT.timeout, "cancelled", "timeout"];
  const cases = [
    ["scenario:echo", {}, completed],
    ["scenario:tools", {}, completed],
    ["scenario:file", {}, completed],
    ["scenario:approval", { mode: "build" }, completed],
    ["scenario:file-change-approval", {}, completed],
    ["scenario:permissions", {}, completed],
    ["scenario:permissions", { permissionPolicy: "deny" }, completed],
    ["scenario:user-input", {}, completed],
    ["scenario:async-question 5", {}, completed],
    ["scenario:plan Make a plan.", { mode: "plan" }, completed],
    ["scenario:fail", {}, ["failed", false, EXIT.taskFailed, "failed", null]],
    ["scenario:fail object", {}, ["failed", false, EXIT.taskFailed, "failed", null]],
    ["scenario:retry", {}, completed],
    ["scenario:noise", {}, completed],
    ["scenario:auto-review approved", {}, completed],
    ["scenario:auto-review denied", {}, completed],
    ["scenario:auto-review timedOut", {}, completed],
    ["scenario:unknown-request", {}, completed],
    ["scenario:burst", {}, completed],
    ["scenario:hang", { timeoutMs: 150 }, timeout],
    ["scenario:hang-message", { timeoutMs: 150 }, timeout],
    ["scenario:hang-message bare", { timeoutMs: 150 }, timeout],
    ["scenario:hang-tail", { timeoutMs: 150 }, timeout],
    ["scenario:hang-question", { timeoutMs: 150 }, timeout],
    ["scenario:finish-first", { timeoutMs: 150 }, completed],
    // A server that does not honor the interrupt keeps the bridge waiting only for the grace period.
    ["scenario:ignore-stop", { timeoutMs: 50 }, timeout],
  ];
  for (const [text, request, [state, ok, exitCode, resultType, stopReason]] of cases) {
    const result = await run(box, { text, ...request }, { io: { stopGraceMs: 300 } });
    assert.deepEqual([result.state, result.ok, result.exitCode, result.resultType, result.stopReason], [state, ok, exitCode, resultType, stopReason], text);
    assert.equal(await box.serverGone(), true, `${text}: the app-server is still running`);
  }

  // The two that need the caller's stop.
  const aborted = new AbortController();
  const failStop = await run(box, { text: "scenario:fail-stop", timeoutMs: 80 }, {
    io: { stopGraceMs: 300 },
    signal: aborted.signal,
    onEvent: (type, data) => type === "turn.started" && aborted.abort(),
  });
  assert.deepEqual([failStop.state, failStop.exitCode, failStop.stopReason], ["stopped", EXIT.stopped, "stopped"]);
  const slow = new AbortController();
  const slowTurn = await run(box, { text: "scenario:slow-turn 250" }, {
    // The stop lands after turn/start was sent and before it was answered.
    onEvent: (type, data) => type === "warning" && data.message === WARNING && slow.abort(),
    signal: slow.signal,
  });
  assert.deepEqual([slowTurn.state, slowTurn.resultType, slowTurn.stopReason], ["stopped", "cancelled", "stopped"]);
  assert.deepEqual(requests(box, "turn/interrupt").at(-1), { threadId: slowTurn.sessionId, turnId: slowTurn.turnId });
});

test("a failed turn is a result with Codex's own error, and a retry Codex made itself is only a warning", async (t) => {
  const box = sandbox(t);
  const failed = await run(box, { text: "scenario:fail" });
  assert.deepEqual([failed.state, failed.ok, failed.exitCode, failed.resultType, failed.error], [
    "failed",
    false,
    EXIT.taskFailed,
    "failed",
    { message: "You've hit your usage limit. Try again at 7pm.", code: "usageLimitExceeded", data: null },
  ]);
  assert.deepEqual(failed.warnings.slice(1), [
    WARNING,
    "Model metadata for `fake-model` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.",
    "Codex is ignoring 1 unrecognized configuration setting.",
  ]);
  const retried = await run(box, { text: "scenario:retry" });
  assert.deepEqual([retried.state, retried.error, retried.warnings.slice(1)], ["completed", null, [WARNING, "Codex is retrying after an error: Connection reset by peer"]]);
});

test("a thread that cannot be resumed is resume-failed, with Codex's words as they came", async (t) => {
  const box = sandbox(t);
  await assert.rejects(run(box, { sessionId: "th-never-started" }), (error) => {
    assert.ok(error instanceof BridgeError, "callers branch on BridgeError.kind");
    assert.equal(error.kind, "resume-failed");
    assert.equal(error.message, "Could not continue thread th-never-started: no rollout found for thread id th-never-started");
    assert.deepEqual([error.code, error.data], [-32600, undefined]);
    return true;
  });
  assert.deepEqual(requests(box, "turn/start"), []);
  assert.equal(await box.serverGone(), true);
});

test("a server that goes away mid-turn fails the run as agent-exit, and is not left running", async (t) => {
  const box = sandbox(t);
  await assert.rejects(run(box, { text: "scenario:exit" }), { kind: "agent-exit", message: /exited before the turn ended.*exited with code 7/s });
  assert.equal(await box.serverGone(), true);
});

// ---- the request --------------------------------------------------------------------------------

test("validateRequest refuses what cannot run, as usage, and executeTask starts nothing for it", async (t) => {
  const box = sandbox(t);
  const base = { text: "x", cwd: box.cwd };
  // The request as the task reads it.
  const fresh = validateRequest(base);
  assert.deepEqual([fresh.cwd, fresh.mode], [box.cwd, "guarded"]);
  assert.equal(validateRequest({ ...base, sessionId: "th_1" }).mode, undefined, "a continued thread is given no mode here: what it runs with is decided where it is resumed");
  assert.equal(validateRequest({ ...base, sessionId: "th_1", mode: "plan" }).mode, "plan");
  assert.equal(validateRequest({ ...base, cwd: undefined, mode: null }).mode, "guarded", "null is no mode");

  const file = join(box.root, "a-file");
  writeFileSync(file, "");
  for (const [request, message] of [
    [{ ...base, text: "   " }, /No task text given/],
    [{ ...base, text: undefined }, /No task text given/],
    [{ ...base, mode: "turbo" }, /Unknown --mode "turbo". Expected one of: guarded, build, edit, yolo, plan/],
    [{ ...base, permissionPolicy: "maybe" }, /Unknown --permission-policy "maybe". Expected: allow, deny/],
    [{ ...base, approvalsReviewer: "bot" }, /Unknown --approvals-reviewer "bot". Expected one of: user, auto_review, guardian_subagent/],
    [{ ...base, approvalsReviewer: "" }, /Unknown --approvals-reviewer ""/],
    [{ ...base, timeoutMs: -1 }, /--timeout expects milliseconds \(0 = no limit\), got "-1"/],
    [{ ...base, timeoutMs: "soon" }, /--timeout expects milliseconds/],
    [{ ...base, cwd: "/definitely/not/here" }, /--cwd "\/definitely\/not\/here" is not an existing directory/],
    [{ ...base, cwd: file }, /is not an existing directory/],
  ]) {
    assert.throws(() => validateRequest(request), (error) => error.kind === "usage" && message.test(error.message), JSON.stringify(request));
    await assert.rejects(run(box, request), { kind: "usage" });
  }
  // Everything it takes is still allowed.
  for (const request of [{ ...base, timeoutMs: 0 }, { ...base, timeoutMs: 90_000.5 }, { ...base, approvalsReviewer: "guardian_subagent" }, { ...base, permissionPolicy: undefined }]) {
    assert.equal(validateRequest(request).text, "x");
  }
  assert.equal(box.serversStarted(), 0, "no app-server was started");
});

test("a Codex that cannot be found is an environment error, and nothing is started", async (t) => {
  const box = sandbox(t);
  // The real lookup, in an environment where there is no Codex at all.
  await assert.rejects(within(20_000, executeTask({ text: "scenario:echo", cwd: box.cwd }, { env: box.env, home: box.home })), (error) => {
    assert.equal(error.kind, "environment");
    assert.match(error.message, /Codex was not found/);
    return true;
  });
  assert.equal(box.serversStarted(), 0);
});

// ---- doctor and sessions ------------------------------------------------------------------------

test("diagnose reports the environment and starts nothing without the probe, nor when there is no Codex", async (t) => {
  const missing = sandbox(t);
  const none = await diagnose({ env: missing.env, home: missing.home });
  assert.equal(none.ok, false);
  assert.deepEqual([none.probe, none.environment.found, none.environment.candidates], [null, false, []]);
  assert.equal(none.problems.length, 1);
  assert.match(none.problems[0].message, /Codex was not found/);
  assert.match(none.problems[0].fix, /CODEX_BRIDGE_CODEX/);
  assert.equal(missing.serversStarted(), 0);

  const box = sandbox(t, { CODEX_BRIDGE_CODEX: FAKE });
  const offline = await diagnose({ env: box.env, home: box.home, probe: false });
  assert.deepEqual(offline, {
    ok: true,
    bridge: { version: VERSION, node: process.version, nodePath: process.execPath, runsDir: join(box.root, "bridge", "runs") },
    environment: { found: true, bin: FAKE, source: "env", version: "0.0.0-fake", app: null, candidates: [{ bin: FAKE, source: "env", app: null, version: "0.0.0-fake" }], codexHome: join(box.home, ".codex"), problems: [] },
    probe: null,
    problems: [],
  });
  assert.equal(box.serversStarted(), 0, "--no-probe starts nothing");
});

test("diagnose probes the handshake, the account and the default model, calls no model, and leaves no server", async (t) => {
  const box = sandbox(t, { CODEX_BRIDGE_CODEX: FAKE, FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  const report = await diagnose({ env: box.env, home: box.home, cwd: box.cwd });
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.deepEqual(
    { ...report.bridge, runsDir: report.bridge.runsDir.replace(box.root, "<root>") },
    { version: VERSION, node: process.version, nodePath: process.execPath, runsDir: "<root>/bridge/runs" },
  );
  assert.equal(report.environment.codexHome, join(box.home, ".codex"));
  assert.deepEqual(
    { ...report.probe, durationMs: typeof report.probe.durationMs },
    {
      ok: true,
      durationMs: "number",
      handshake: { userAgent: `codex-bridge/0.0.0-fake (${process.platform}) unknown (codex-bridge; ${VERSION})`, codexHome: "/fake/.codex", platformFamily: "unix", platformOs: "macos" },
      // The type and the plan, and nothing else of the account (AGENTS.md).
      account: { authMode: "chatgpt", planType: "prolite", requiresOpenaiAuth: true },
      model: { id: "fake-model", provider: "fake", reasoningEffort: "medium", known: true, models: ["fake-model", "fake-model-mini", "fake-model-max"] },
    },
  );
  assert.deepEqual(report.problems, []);
  // The model was asked for with a thread that leaves nothing behind, and no turn was started.
  assert.deepEqual(requests(box, "thread/start"), [{ cwd: box.cwd, ephemeral: true }]);
  assert.deepEqual(requests(box, "account/read"), [{ includeToken: false, refreshToken: false }]);
  assert.deepEqual(requests(box, "model/list"), [{ limit: 100, includeHidden: true }]);
  assert.deepEqual(requests(box, "turn/start"), []);
  assert.equal(received(box).filter((message) => message.method === "initialize").length, 1, "one server answers the handshake and the questions after it");
  assert.equal(box.serversStarted(), 1);
  assert.equal(await box.serverGone(), true);
  const printed = JSON.stringify(report);
  assert.equal(printed.includes(EMAIL) || printed.includes(USER_ID), false, "the report names no account");
});

test("diagnose says when nobody is signed in, and when this Codex does not know its own default model", async (t) => {
  const signedOut = sandbox(t, { CODEX_BRIDGE_CODEX: FAKE });
  const out = await diagnose({ env: signedOut.env, home: signedOut.home, cwd: signedOut.cwd });
  assert.equal(out.ok, false);
  assert.deepEqual(out.probe.account, { authMode: null, planType: null, requiresOpenaiAuth: true });
  assert.match(out.problems[0].message, /no account signed in/);

  // A provider that brings its own key needs no account, so the same answer is no problem then.
  const keyed = sandbox(t, { CODEX_BRIDGE_CODEX: FAKE });
  const keyReport = await diagnose({
    env: keyed.env,
    home: keyed.home,
    io: { connect: withAnswer("account/read", () => ({ account: null, requiresOpenaiAuth: false })) },
  });
  assert.deepEqual([keyReport.ok, keyReport.problems], [true, []]);

  // Measured (.audit/proto/m1.ndjson, Codex 0.171.0): a thread starts with the model set in the
  // configuration, while model/list of that binary lists others and not it (the name is in the log, not
  // here: it is a setting of the machine the measurement ran on). The handshake says nothing of it; the
  // turn fails with modelNotFound.
  const unknown = sandbox(t, { CODEX_BRIDGE_CODEX: FAKE, FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` });
  const blind = await diagnose({
    env: unknown.env,
    home: unknown.home,
    cwd: unknown.cwd,
    io: { connect: withAnswer("thread/start", (answer) => ({ ...answer, model: "configured-model", reasoningEffort: "high" })) },
  });
  assert.equal(blind.ok, false);
  assert.deepEqual(blind.probe.model, { id: "configured-model", provider: "fake", reasoningEffort: "high", known: false, models: ["fake-model", "fake-model-mini", "fake-model-max"] });
  assert.equal(blind.problems.length, 1);
  assert.match(blind.problems[0].message, /starts a thread with the model "configured-model", which is not among the 3 models this Codex lists.*modelNotFound.*run without --model is expected to fail/);
  assert.match(blind.problems[0].fix, /--model.*CODEX_BRIDGE_CODEX/);
  assert.equal(await unknown.serverGone(), true);
});

test("diagnose does not throw: a binary that answers --version and no handshake, and a server that answers nothing", async (t) => {
  const box = sandbox(t);
  // Answers like codex does, and is no app-server.
  const liar = join(box.root, "codex.mjs");
  writeFileSync(liar, 'if (process.argv.includes("--version")) process.stdout.write("codex-cli 0.0.9\\n"); else process.exit(3);\n');
  const muted = await diagnose({ env: { ...box.env, CODEX_BRIDGE_CODEX: liar }, home: box.home, cwd: box.cwd });
  assert.equal(muted.ok, false);
  assert.match(muted.probe.handshake.error, /exited with code 3/);
  assert.match(muted.problems[0].message, /Codex was found \(.*codex\.mjs, version 0\.0\.9\), but its app-server did not complete the handshake/);
  assert.deepEqual([muted.probe.account, muted.probe.model], [null, null]);

  // A server up and gone silent: each question becomes a problem, and the report still comes back.
  const silent = await diagnose({
    env: box.env,
    home: box.home,
    cwd: box.cwd,
    io: {
      inspect: () => ({ ...muted.environment, bin: FAKE, version: "0.0.0-fake", found: true, problems: [] }),
      connect: async () => ({
        handshake: { userAgent: "codex/0", codexHome: "/c", platformFamily: "unix", platformOs: "macos" },
        client: { request: async () => { throw new BridgeError("no answer", { kind: "timeout" }); }, close: async () => {} },
      }),
    },
  });
  assert.equal(silent.ok, false);
  assert.deepEqual(silent.problems.map((problem) => problem.message), [
    "Codex did not say whether an account is signed in: no answer",
    "The model a thread starts with could not be read: no answer",
  ]);
  assert.equal(silent.probe.handshake.error, undefined);
});

test("fetchSessions lists threads through a short-lived server and asks for no turn", async (t) => {
  const box = sandbox(t, { CODEX_BRIDGE_CODEX: FAKE, FAKE_CODEX_THREADS: "3" });
  const sessions = await fetchSessions({ cwd: "/tmp/listed", limit: 2, env: box.env, home: box.home });
  assert.deepEqual(sessions, [
    { sessionId: "listed-0002", title: "", cwd: "/tmp/listed", createdAt: 1_700_000_002, updatedAt: 1_700_000_002, model: "fake-model", modelProvider: "fake", originator: "codex-bridge", source: "vscode", status: "idle" },
    { sessionId: "listed-0001", title: "", cwd: "/tmp/listed", createdAt: 1_700_000_001, updatedAt: 1_700_000_001, model: "fake-model", modelProvider: "fake", originator: "codex-bridge", source: "vscode", status: "idle" },
  ]);
  assert.deepEqual(requests(box, "thread/list"), [{ limit: 2, cwd: "/tmp/listed" }]);
  // Without a working directory every thread is listed, newest first, by the default limit.
  assert.deepEqual((await fetchSessions({ env: box.env, home: box.home })).map((thread) => thread.sessionId), ["listed-0002", "listed-0001", "listed-0000"]);
  assert.deepEqual(requests(box, "thread/list").at(-1), { limit: 50 });
  assert.deepEqual(await fetchSessions({ cwd: box.cwd, env: box.env, home: box.home }), []);
  assert.deepEqual(requests(box, "thread/start"), [], "costs no tokens: no thread, no turn");
  assert.deepEqual(requests(box, "turn/start"), []);
  assert.equal(await box.serverGone(), true);
});

/**
 * The driver's connectAppServer against the fake, over a real pipe, with the answer to one request replaced
 * by what `patch` makes of it. For what the fake cannot show: an account of another kind, a default model
 * its own list has not got.
 */
function withAnswer(method, patch) {
  return async (options) => {
    const { client, handshake } = await connectAppServer(options);
    const request = client.request.bind(client);
    client.request = async (name, params, rest) =>
      name === method ? patch(await request(name, params, rest)) : request(name, params, rest);
    return { client, handshake };
  };
}
