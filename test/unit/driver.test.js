import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostPolicy, permissionWarnings } from "../../src/codex/host.js";
import { createItemTracker } from "../../src/codex/items.js";
import {
  CLIENT_NAME,
  CLIENT_TITLE,
  MODES,
  connectAppServer,
  interruptTurn,
  listModels,
  listThreads,
  openThread,
  readAccount,
  runTurn,
  startAppServer,
} from "../../src/codex/driver.js";

// Every test here runs the real driver against test/fixtures/fake-codex.mjs over a real pipe. The fake
// is a `.mjs` path, so the driver starts it with the Node that runs the tests. No test starts Codex.

const FAKE = fileURLToPath(new URL("../fixtures/fake-codex.mjs", import.meta.url));
const EMAIL = "acct-email-5f3a@example.invalid";
const USER_ID = "acct-user-91cd";
/** What the fake warns about at the start of every turn, as the real server does (log-turn-0.171.0.ndjson L15). */
const WARNING = "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.";
const COMMENTARY = "I’ll create the file and run it with the required Python 3 interpreter.";
const ANSWER = "Created `hello.py` and ran it; the output was `hello`.";
/** Measured on a new thread: two requests of 33793 and 33837 tokens (log-turn-0.171.0.ndjson L90, L110). */
const ECHO_USAGE = { modelRequestCount: 2, inputTokens: 67515, outputTokens: 115, cacheReadTokens: 47360, cacheWriteTokens: 0, reasoningOutputTokens: 0, totalTokens: 67630 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Whether a process still exists. A signal of 0 asks that and nothing more. */
const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-driver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * One fake app-server over a real pipe, with every event the bridge emitted and every message the fake
 * received. What the fake received is what the real server would receive.
 */
async function server(t, { env = {}, recordWire = false, requestTimeoutMs } = {}) {
  const cwd = workspace(t);
  const events = [];
  const onEvent = (type, data) => events.push({ type, data });
  const log = join(cwd, "fake.log");
  const client = await startAppServer({
    bin: FAKE,
    cwd,
    version: "9.9.9-test",
    recordWire,
    requestTimeoutMs,
    onEvent,
    env: { ...process.env, FAKE_CODEX_LOG: log, ...env },
  });
  t.after(() => client.close({ timeoutMs: 1_000 }));
  // The client writes a `jsonrpc` member on every frame (src/protocol.js). It is transport, not a parameter.
  const received = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const { jsonrpc, ...message } = JSON.parse(line);
        return message;
      });
  /** The parameters of every request the bridge sent for `method`, in order. */
  const requests = (method) => received().filter((message) => message.method === method).map((message) => message.params);
  /** What the bridge answered to the requests the fake sent it, in order. */
  const answers = () => received().filter((message) => message.method === undefined);
  return { client, cwd, events, onEvent, received, requests, answers };
}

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

/** Opens a thread on `server`, runs one turn on it, and returns what the caller gets. */
async function play(server, text, { mode, open = {}, policy, ...options } = {}) {
  const host = createHostPolicy({ onEvent: server.onEvent, ...policy });
  const opened = await within(15_000, openThread(server.client, { cwd: server.cwd, mode, ...open }));
  const turn = await within(15_000, runTurn(server.client, { threadId: opened.threadId, text, inputId: "input-1", mode, policy: host, record: host.record, onEvent: server.onEvent, ...options }));
  return { opened, turn, record: host.record };
}

const input = (text) => [{ type: "text", text, text_elements: [] }];

test("startAppServer shakes hands as codex-bridge and tells the server it was initialized", async (t) => {
  const s = await server(t);
  // The fake writes a message to its log once it has read it, and that can be after the handshake was
  // answered (measured 2026-12-12: red in 2 of 10 runs of the whole suite, with one line in the log).
  for (let waited = 0; s.received().length < 2 && waited < 3_000; waited += 20) await sleep(20);
  assert.deepEqual(s.received().slice(0, 2), [
    {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "codex-bridge", title: "codex-bridge", version: "9.9.9-test" }, capabilities: { experimentalApi: true, requestAttestation: false } },
    },
    { method: "initialized" },
  ]);
  assert.equal(CLIENT_NAME, "codex-bridge");
  assert.equal(CLIENT_TITLE, "codex-bridge");
  // The name is what Codex records as the thread's originator (log-turn-0.171.0.ndjson L12).
  await openThread(s.client, { cwd: s.cwd });
  assert.equal((await listThreads(s.client, { cwd: s.cwd }))[0].originator, "codex-bridge");
});

test("a binary that cannot start is a spawn error, and so is one that dies before the handshake", async (t) => {
  const root = workspace(t);
  await assert.rejects(startAppServer({ bin: join(root, "no-such-codex"), cwd: root }), { kind: "spawn" });
  const dying = join(root, "dies-at-once.mjs");
  writeFileSync(dying, "process.stderr.write('this is not a server\\n'); process.exit(7);\n");
  await assert.rejects(startAppServer({ bin: dying, cwd: root }), { kind: "spawn", message: /exited with code 7/ });
  await assert.rejects(connectAppServer({ bin: dying, cwd: root }), { kind: "spawn" });
});

test("a request the server never answers fails after requestTimeoutMs", async (t) => {
  // slow-start acts before any task text exists, so the fake takes it from the environment.
  const s = await server(t, { env: { FAKE_CODEX_SCENARIO: "scenario:slow-start 10000" }, requestTimeoutMs: 200 });
  await assert.rejects(openThread(s.client, { cwd: s.cwd }), { kind: "timeout", message: /did not answer "thread\/start" within 200 ms/ });
});

test("connectAppServer reports what the server said about itself, on a client the caller can still ask things", async (t) => {
  const root = workspace(t);
  const pidFile = join(root, "fake.pid");
  const { client, handshake } = await connectAppServer({ bin: FAKE, cwd: root, version: "9.9.9-test", env: { ...process.env, FAKE_CODEX_PIDFILE: pidFile } });
  assert.deepEqual(Object.keys(handshake).sort(), ["codexHome", "platformFamily", "platformOs", "userAgent"]);
  assert.match(handshake.userAgent, /codex-bridge\/0\.0\.0-fake .* \(codex-bridge; 9\.9\.9-test\)/);
  // What `doctor` does next: it asks the same server, so it starts one and not two.
  assert.equal((await readAccount(client)).authMode, null);
  await client.close();
  // The server is gone once the caller closes the client, not only asked to go.
  const pid = Number(readFileSync(pidFile, "utf8"));
  for (let waited = 0; isRunning(pid) && waited < 3_000; waited += 20) await sleep(20);
  assert.ok(!isRunning(pid), `the server (pid ${pid}) is still running after the handshake`);
});

test("thread/start carries what a mode means, and nothing else", async (t) => {
  const s = await server(t);
  const startParams = async (options) => {
    await openThread(s.client, { cwd: s.cwd, ...options });
    return s.requests("thread/start").at(-1);
  };
  const guarded = await startParams({ mode: "guarded" });
  assert.deepEqual(guarded, { cwd: s.cwd, ephemeral: false, approvalPolicy: "on-request", sandbox: "workspace-write" });
  // Codex has no policy that tells edit from guarded.
  assert.deepEqual(await startParams({ mode: "edit" }), guarded);
  assert.deepEqual(await startParams({ mode: "build" }), { cwd: s.cwd, ephemeral: false, approvalPolicy: "untrusted", sandbox: "workspace-write" });
  assert.deepEqual(await startParams({ mode: "yolo" }), { cwd: s.cwd, ephemeral: false, approvalPolicy: "never", sandbox: "danger-full-access" });
  assert.deepEqual(await startParams({ mode: "plan" }), { cwd: s.cwd, ephemeral: false, approvalPolicy: "on-request", sandbox: "read-only" });
  // Without a mode nothing is forced.
  assert.deepEqual(await startParams({}), { cwd: s.cwd, ephemeral: false });
  // thread/start takes no effort (docs/protocol.md §2): a thought level is not sent here.
  assert.deepEqual(await startParams({ model: "fake-model-max", thoughtLevel: "xhigh" }), { cwd: s.cwd, ephemeral: false, model: "fake-model-max" });
  // The reviewer is passed only when the caller gives one.
  assert.deepEqual(await startParams({ approvalsReviewer: "user" }), { cwd: s.cwd, ephemeral: false, approvalsReviewer: "user" });
  await assert.rejects(startParams({ mode: "yolo!" }), { kind: "usage", message: /Unknown mode "yolo!"/ });
  assert.deepEqual(Object.keys(MODES).sort(), ["build", "edit", "guarded", "plan", "yolo"]);
  assert.deepEqual(MODES.edit, MODES.guarded);
});

test("openThread returns the settings Codex says the thread runs with", async (t) => {
  const s = await server(t);
  const opened = await openThread(s.client, { cwd: s.cwd, mode: "build", model: "fake-model-max" });
  assert.deepEqual(opened, {
    threadId: opened.threadId,
    threadStatus: "idle",
    continued: false,
    title: "",
    inPlanMode: false,
    needsReadOnly: false,
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    model: "fake-model-max",
    modelProvider: "fake",
    reasoningEffort: "medium",
    notes: [],
  });
  assert.match(opened.threadId, /^th-/);
  // Who reviews the thread's approvals is returned as it came, and is not also a note: the bridge warns once.
  const reviewed = await openThread(s.client, { cwd: s.cwd, approvalsReviewer: "auto_review" });
  assert.deepEqual([reviewed.approvalsReviewer, reviewed.notes], ["auto_review", []]);
});

test("a thought level goes out with the turn as effort, and the task text as the input", async (t) => {
  const s = await server(t);
  const chosen = await play(s, "scenario:echo", { open: { thoughtLevel: "xhigh", model: "fake-model-max" } });
  assert.deepEqual(s.requests("turn/start"), [{ threadId: chosen.opened.threadId, input: input("scenario:echo"), effort: "xhigh" }]);
  assert.equal(chosen.turn.inputId, "input-1");
  // Without a level none is sent, and a later turn still carries the one that was chosen.
  await runTurn(s.client, { threadId: chosen.opened.threadId, text: "again" });
  assert.equal(s.requests("turn/start").at(-1).effort, "xhigh");
  const plain = await play(s, "say hi");
  assert.deepEqual(s.requests("turn/start").at(-1), { threadId: plain.opened.threadId, input: input("say hi") });
});

test("a plan turn asks for plan mode on the turn, with the thread's model and effort", async (t) => {
  const s = await server(t);
  const plan = "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.";
  const { turn } = await play(s, `scenario:plan ${plan}`, { mode: "plan", open: { model: "fake-model-max", thoughtLevel: "high" } });
  assert.deepEqual(s.requests("thread/start")[0], { cwd: s.cwd, ephemeral: false, approvalPolicy: "on-request", sandbox: "read-only", model: "fake-model-max" });
  assert.deepEqual(s.requests("turn/start")[0], {
    threadId: turn.threadId,
    input: input(`scenario:plan ${plan}`),
    effort: "high",
    collaborationMode: { mode: "plan", settings: { model: "fake-model-max", reasoning_effort: "high", developer_instructions: null } },
  });
  // No final message in a plan turn: the plan is the answer.
  assert.equal(turn.response, plan);
  assert.deepEqual(turn.transcript.map((entry) => [entry.type, entry.text]), [
    ["userMessage", `scenario:plan ${plan}`],
    ["plan", plan],
  ]);
  // No other mode asks for a collaboration mode on a thread that is not in plan mode.
  await play(s, "scenario:echo", { mode: "yolo" });
  assert.equal("collaborationMode" in s.requests("turn/start").at(-1), false);
  // The turn that planned left its thread in plan mode. The next turn of that thread plans too, whatever its
  // text, and asks for nothing (measured, m11-plan-persist.ndjson L115-L169).
  const policy = createHostPolicy({ onEvent: s.onEvent });
  const turnOf = (text, mode) => runTurn(s.client, { threadId: turn.threadId, text, mode, policy, record: policy.record, onEvent: s.onEvent });
  const still = await turnOf("scenario:file note.txt");
  assert.deepEqual(still.transcript.map((entry) => entry.type), ["userMessage", "plan"]);
  // A mode given for a thread in plan mode is said on the turn, and the turn runs what it was asked (L364-L391).
  const out = await turnOf("scenario:file note.txt", "guarded");
  assert.deepEqual(s.requests("turn/start").at(-1).collaborationMode, { mode: "default", settings: { model: "fake-model-max", reasoning_effort: "high", developer_instructions: null } });
  assert.deepEqual([out.toolCalls.map((call) => call.status), existsSync(join(s.cwd, "note.txt"))], [["completed"], true]);
  // The driver says of a thread whether it was in plan mode as it was opened.
  assert.deepEqual([(await openThread(s.client, { cwd: s.cwd, threadId: turn.threadId })).inPlanMode, (await openThread(s.client, { cwd: s.cwd })).inPlanMode], [false, false]);
  // A plan turn needs a thread the driver opened, or it does not know the model to plan with.
  await assert.rejects(runTurn(s.client, { threadId: "th-never-opened", text: "plan", mode: "plan" }), { kind: "usage", message: /open thread th-never-opened with openThread first/ });
  await assert.rejects(runTurn(s.client, { threadId: "th-never-opened", text: "x", mode: "plan!" }), { kind: "usage" });
});

test("a plain turn comes back as a summary with its answer, its use and its transcript", async (t) => {
  const s = await server(t);
  const { turn, opened } = await play(s, "scenario:echo");
  assert.deepEqual(
    Object.keys(turn).sort(),
    ["durationMs", "error", "inputId", "notes", "response", "resultType", "stopReason", "threadId", "toolCalls", "transcript", "turnCount", "turnId", "turnStatus", "usage"].sort(),
  );
  assert.equal(turn.threadId, opened.threadId);
  assert.equal(typeof turn.turnId, "string");
  assert.deepEqual([turn.turnStatus, turn.resultType, turn.stopReason, turn.error, turn.turnCount], ["completed", "success", null, null, 1]);
  assert.equal(turn.response, ANSWER);
  // The turn's own use: the sum of what its two requests used, which is what the thread used so far.
  assert.deepEqual(turn.usage, ECHO_USAGE);
  assert.deepEqual(turn.toolCalls, []);
  assert.deepEqual(
    turn.transcript.map((entry) => [entry.type, entry.text, entry.phase ?? null, entry.questions ?? null]),
    [
      ["userMessage", "scenario:echo", null, null],
      ["agentMessage", COMMENTARY, "commentary", null],
      ["agentMessage", ANSWER, "final_answer", null],
    ],
  );
  for (const entry of turn.transcript) {
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.startedAtMs, "number");
    assert.equal(typeof entry.completedAtMs, "number");
  }
  // The warning arrived after turn/start was sent and before it was answered (log-turn L14-L27).
  assert.deepEqual(turn.notes, [WARNING]);
  assert.ok(turn.durationMs >= 0);
});

test("events say what the turn did while it went: the turn, the text, each tool, and Codex's warnings", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:file made.txt");
  const command = "/bin/zsh -lc \"printf 'hi' > made.txt && cat made.txt\"";
  // The title is the agent's command; the login shell Codex ran it through stays out of it (measured, log-turn L86).
  const title = "printf 'hi' > made.txt && cat made.txt";
  assert.deepEqual(
    s.events.map((event) => event.type),
    ["turn.started", "warning", "text.delta", "tool.start", "tool.end", "text.delta"],
  );
  assert.deepEqual(s.events[0].data, { turnId: turn.turnId });
  assert.deepEqual(s.events[1].data, { message: WARNING });
  assert.equal(
    s.events.filter((event) => event.type === "text.delta").map((event) => event.data.delta).join(""),
    "I’ll create `made.txt` with a shell command and verify its contents.Created `made.txt` containing exactly `hi`.",
  );
  const start = s.events.find((event) => event.type === "tool.start").data;
  assert.deepEqual(start, { toolCallId: turn.toolCalls[0].toolCallId, tool: "shell", title, success: null, output: null, durationMs: null });
  assert.deepEqual(s.events.find((event) => event.type === "tool.end").data, { toolCallId: start.toolCallId, tool: "shell", title, success: true, output: "hi\n", durationMs: 0 });
  assert.deepEqual(turn.toolCalls, [{ toolCallId: start.toolCallId, tool: "shell", title, input: { command, cwd: s.cwd }, output: "hi\n", status: "completed", durationMs: 0, agentType: null }]);
  // The side effect happened where the thread runs.
  assert.ok(existsSync(join(s.cwd, "made.txt")));
});

test("every kind of tool item becomes one toolCalls entry, in completion order", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:tools");
  const calls = turn.toolCalls;
  assert.deepEqual(
    calls.map((call) => [call.tool, call.title]),
    [
      ["shell", "printf 'hi' > note.txt && cat note.txt"],
      ["shell", "false"],
      ["apply_patch", "a.txt, src/b.txt"],
      ["docs/search", "search"],
      ["docs/fetch", "fetch"],
      ["web_search", "codex app-server protocol"],
      ["image_view", "/tmp/shot.png"],
      ["bridge/lookup", "lookup"],
      ["bridge/lookup", "lookup"],
      ["spawnAgent", "spawnAgent"],
      ["subAgentActivity", "subAgentActivity"],
      ["sleep", "sleep"],
    ],
  );
  assert.deepEqual(
    calls.map((call) => [call.status, call.output]),
    [
      ["completed", "hi\n"],
      ["error", ""],
      // A file change has no output of its own: its status word is what it has.
      ["completed", "completed"],
      ['completed', '{"content":[{"type":"text","text":"found 3 pages"}],"structuredContent":null,"_meta":null}'],
      ["error", '{"message":"server is down"}'],
      ["completed", null],
      ["completed", null],
      ["completed", '[{"type":"inputText","text":"42"}]'],
      // A dynamic tool is judged by its success, not by its status word.
      ["error", '[{"type":"inputText","text":"not found"}]'],
      ["completed", null],
      ["completed", null],
      ["completed", null],
    ],
  );
  assert.deepEqual(
    calls.map((call) => call.input),
    [
      { command: "/bin/zsh -lc \"printf 'hi' > note.txt && cat note.txt\"", cwd: s.cwd },
      { command: "false", cwd: s.cwd },
      { changes: [
        { path: "a.txt", kind: { type: "add" }, diff: "+hello\n" },
        { path: "src/b.txt", kind: { type: "update", move_path: null }, diff: "-old\n+new\n" },
      ] },
      { query: "app-server protocol" },
      { url: "https://example.invalid" },
      { query: "codex app-server protocol" },
      { path: "/tmp/shot.png" },
      { key: "answer" },
      { key: "missing" },
      null,
      null,
      { durationMs: 1500 },
    ],
  );
  // The item's own duration when it has one (0 is a value), the difference of its timestamps when it
  // has none (7 ms apart in the fake), and the requested length for a sleep.
  assert.deepEqual([calls[0].durationMs, calls[1].durationMs, calls[3].durationMs, calls[7].durationMs, calls[11].durationMs], [0, 7, 12, 3, 1500]);
  for (const call of calls.slice(4)) assert.ok(Number.isInteger(call.durationMs) && call.durationMs > 0, `${call.tool} has no duration`);
  assert.ok(calls.every((call) => typeof call.toolCallId === "string" && call.agentType === null));
  // The transcript holds every item of the turn, the tool calls among them.
  assert.deepEqual(turn.transcript.map((entry) => entry.type), [
    "userMessage",
    "reasoning",
    "commandExecution",
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "mcpToolCall",
    "webSearch",
    "imageView",
    "dynamicToolCall",
    "dynamicToolCall",
    "collabAgentToolCall",
    "subAgentActivity",
    "sleep",
    "contextCompaction",
    "agentMessage",
  ]);
  assert.equal(turn.transcript[1].text, "The user asked for every tool.");
  assert.deepEqual(turn.transcript[3].toolCallId, calls[1].toolCallId);

  // A finished item whose status word the bridge has not heard of counts as completed, and a call with
  // nothing to show is titled by its tool.
  const tracker = createItemTracker();
  tracker.complete({ type: "commandExecution", id: "exec_x", command: "ls", cwd: "/w", status: "aWordYetUnknown", startedAtMs: 1, completedAtMs: 2 });
  tracker.complete({ type: "fileChange", id: "patch_x", changes: [], status: "completed", startedAtMs: 1, completedAtMs: 2 });
  assert.deepEqual(
    tracker.finish().toolCalls.map((call) => [call.tool, call.title, call.status, call.durationMs]),
    [["shell", "ls", "completed", 1], ["apply_patch", "apply_patch", "completed", 1]],
  );

  // Calls that overlap are reported in the order they ended, not the order they began.
  const overlapping = createItemTracker();
  overlapping.start({ type: "commandExecution", id: "exec_a", command: "sleep 2", status: "inProgress", startedAtMs: 1 });
  overlapping.start({ type: "webSearch", id: "ws_b", query: "codex", status: "inProgress", startedAtMs: 2 });
  overlapping.complete({ type: "webSearch", id: "ws_b", query: "codex", status: "completed", startedAtMs: 2, completedAtMs: 3 });
  overlapping.complete({ type: "commandExecution", id: "exec_a", command: "sleep 2", status: "completed", startedAtMs: 1, completedAtMs: 9 });
  assert.deepEqual(
    overlapping.finish().toolCalls.map((call) => [call.toolCallId, call.durationMs]),
    [["ws_b", 1], ["exec_a", 8]],
  );

  // The title of a command is its first line, and 80 characters at most. The login shell Codex wraps a
  // command in is left off, with either kind of quote (measured, log-turn L86 and m1b.ndjson); inside
  // double quotes the shell's escapes come back as the characters the agent wrote (measured, L86). A
  // command that is not wrapped keeps its first words, whatever they are.
  const titled = createItemTracker();
  const wrapped = [
    ["exec_t", "echo hi\nand a second line"],
    ["exec_u", `echo ${"x".repeat(100)}`],
    ["exec_v", "/bin/zsh -lc \"printf 'print(\\\"hello\\\")\\\\n' > hello.py\npython3 hello.py\""],
    ["exec_w", "/bin/zsh -lc 'rm -rf build'"],
    ["exec_x", "/bin/zsh -lc \"printf 'hi' > note.txt && cat note.txt\""],
    ["exec_y", "/usr/bin/zsh -lc 'make test'"],
    ["exec_z", "/bin/zsh -lc ls"],
  ];
  for (const [id, command] of wrapped) {
    titled.complete({ type: "commandExecution", id, command, cwd: "/w", status: "completed", startedAtMs: 1, completedAtMs: 2 });
  }
  assert.deepEqual(
    titled.finish().toolCalls.map((call) => call.title),
    ["echo hi", `echo ${"x".repeat(75)}`, `printf 'print("hello")\\n' > hello.py`, "rm -rf build", "printf 'hi' > note.txt && cat note.txt", "make test", "ls"],
  );
});

test("an async question is recorded and left alone: the answer is the message after it", async (t) => {
  const s = await server(t);
  const { turn, record } = await play(s, "scenario:async-question 10");
  const questions = [{ title: "What should the new file be named?", options: ["a.py", "b.py"] }];
  assert.equal(turn.response, "I chose `a.py` and created it as an empty file.");
  const asked = turn.transcript.find((entry) => entry.questions);
  assert.deepEqual([asked.type, asked.phase, asked.questions], ["agentMessage", "final_answer", questions]);
  assert.deepEqual(record.questions, [{ requestId: asked.id, threadId: turn.threadId, kind: "asyncQuestion", toolName: "request_user_input", questions, resolution: "unattended" }]);
  assert.deepEqual(s.events.filter((event) => event.type === "question").map((event) => event.data), record.questions);
  assert.deepEqual(turn.toolCalls.map((call) => [call.tool, call.status]), [["sleep", "completed"], ["shell", "completed"]]);
});

test("a failed turn is a result and not a throw", async (t) => {
  const s = await server(t);
  const failed = await play(s, "scenario:fail");
  assert.deepEqual([failed.turn.turnStatus, failed.turn.resultType, failed.turn.stopReason, failed.turn.response], ["failed", "failed", null, ""]);
  // Codex's own code, a string. It has no token use to report.
  assert.deepEqual(failed.turn.error, { message: "You've hit your usage limit. Try again at 7pm.", code: "usageLimitExceeded", data: null });
  assert.equal(failed.turn.usage.modelRequestCount, 0);
  assert.deepEqual(failed.turn.notes, [
    WARNING,
    "Model metadata for `fake-model` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.",
    "Codex is ignoring 1 unrecognized configuration setting.",
  ]);
  // An object code becomes JSON, and the error's details travel with it.
  const detailed = await play(s, "scenario:fail object");
  assert.deepEqual(detailed.turn.error, {
    message: "Connection failed.",
    code: '{"httpConnectionFailed":{"httpStatusCode":502}}',
    data: { additionalDetails: "Retry in 5 seconds.", misalignment: null },
  });
});

test("an error Codex retries on its own is a note, and every request it made counts", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:retry");
  assert.deepEqual([turn.turnStatus, turn.resultType, turn.error, turn.response], ["completed", "success", null, "The retry went through."]);
  assert.deepEqual(turn.notes, [WARNING, "Codex is retrying after an error: Connection reset by peer"]);
  assert.deepEqual(turn.usage, { modelRequestCount: 3, inputTokens: 3000, outputTokens: 300, cacheReadTokens: 1200, cacheWriteTokens: 180, reasoningOutputTokens: 200, totalTokens: 3300 });
});

test("what belongs to another turn or to another thread is left out", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:noise");
  const summary = JSON.stringify(turn);
  for (const foreign of ["Another turn", "Another thread", "not this turn's text", "999999", "failed"]) {
    assert.ok(!summary.includes(foreign), `"${foreign}" is in the summary`);
  }
  // A warning for another thread names no turn: the thread alone keeps it out.
  assert.ok(!summary.includes("warned"), "another thread's warning is in the summary");
  assert.deepEqual(
    turn.transcript.map((entry) => entry.text),
    ["scenario:noise", COMMENTARY, ANSWER],
  );
  assert.deepEqual(turn.usage, ECHO_USAGE);
  assert.deepEqual(turn.notes, [WARNING]);
  // The other turn's end, a failure, did not end this one.
  assert.equal(turn.turnStatus, "completed");
});

test("a timeout interrupts the turn, and a running item is closed as interrupted with the output gathered so far", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:hang", { timeoutMs: 150 });
  assert.deepEqual([turn.turnStatus, turn.resultType, turn.stopReason, turn.error], ["interrupted", "cancelled", "timeout", null]);
  // No message was a final answer, so the answer is the last message of any phase.
  assert.equal(turn.response, "I’ll run the command in the foreground and wait for it to finish.");
  // The command never got its item/completed (m6b-interrupt-running.ndjson L86): its output is what its delta brought.
  assert.deepEqual(
    turn.toolCalls.map((call) => [call.tool, call.status, call.output, call.durationMs]),
    [["shell", "interrupted", "waiting\n", null]],
  );
  assert.deepEqual(turn.transcript.at(-1).status, "interrupted");
  // An item closed by the bridge has no recorded end.
  assert.deepEqual([turn.transcript.at(-1).completedAtMs, typeof turn.transcript.at(-1).startedAtMs], [null, "number"]);
  assert.deepEqual(s.requests("turn/interrupt"), [{ threadId: turn.threadId, turnId: turn.turnId }]);
  const types = s.events.map((event) => event.type);
  assert.ok(types.includes("timeout"), `events: ${types.join(", ")}`);
  assert.ok(types.indexOf("timeout") < types.indexOf("tool.end"));
  // The closed item's end is reported last.
  assert.deepEqual(s.events.at(-1), { type: "tool.end", data: { toolCallId: turn.toolCalls[0].toolCallId, tool: "shell", title: "sleep 45 && echo SLEEP_DONE", success: false, output: "waiting\n", durationMs: null } });
});

test("an abort stops the turn", async (t) => {
  const s = await server(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const { turn } = await play(s, "scenario:hang", { signal: controller.signal });
  assert.deepEqual([turn.turnStatus, turn.resultType, turn.stopReason], ["interrupted", "cancelled", "stopped"]);
  assert.deepEqual(s.requests("turn/interrupt"), [{ threadId: turn.threadId, turnId: turn.turnId }]);
});

test("a task aborted before it was sent is not started", async (t) => {
  const s = await server(t);
  const controller = new AbortController();
  controller.abort();
  const { turn } = await play(s, "scenario:echo", { signal: controller.signal });
  assert.deepEqual([turn.turnId, turn.turnStatus, turn.resultType, turn.stopReason, turn.turnCount, turn.inputId], [null, null, "cancelled", "stopped", 0, "input-1"]);
  assert.deepEqual(turn.usage.modelRequestCount, 0);
  assert.deepEqual(s.requests("turn/start"), []);
});

test("an answer still arriving when the turn is stopped is the response, with what had arrived", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:hang-message", { timeoutMs: 150 });
  assert.deepEqual([turn.turnStatus, turn.resultType, turn.stopReason], ["interrupted", "cancelled", "timeout"]);
  const partial = "The file is in place and the tests ";
  assert.equal(turn.response, partial);
  // The message never got its item/completed, so it has no recorded end.
  const last = turn.transcript.at(-1);
  assert.deepEqual([last.type, last.text, last.phase, last.completedAtMs, typeof last.startedAtMs], ["agentMessage", partial, "final_answer", null, "number"]);

  // A message that had started and brought no text yet is not an answer: the one before it stays.
  const bare = await play(s, "scenario:hang-message bare", { timeoutMs: 150 });
  assert.equal(bare.turn.response, "I’ll write up what I found.");
  const started = bare.turn.transcript.at(-1);
  assert.deepEqual([started.type, "text" in started, started.completedAtMs], ["agentMessage", false, null]);
});

test("the response is the last final answer, not a commentary that came after it", async (t) => {
  const s = await server(t);
  const { turn } = await play(s, "scenario:hang-tail", { timeoutMs: 150 });
  assert.deepEqual([turn.response, turn.resultType, turn.stopReason], ["Done: the file is in place.", "cancelled", "timeout"]);
  // The commentary is in the transcript as far as it had got, with no recorded end.
  const last = turn.transcript.at(-1);
  assert.deepEqual([last.type, last.text, last.phase, last.completedAtMs], ["agentMessage", "One more thing: ", "commentary", null]);
});

test("an async question nobody answered is not the response: the message before it is", async (t) => {
  const s = await server(t);
  const { turn, record } = await play(s, "scenario:hang-question", { timeoutMs: 150 });
  assert.equal(turn.response, "I’ll check the notes first.");
  assert.deepEqual(record.questions.map((entry) => [entry.kind, entry.toolName, entry.resolution]), [["asyncQuestion", "request_user_input", "unattended"]]);
});

test("a turn whose first frames arrive in the same chunk as the answer to turn/start is read whole", async (t) => {
  const s = await server(t);
  // The client handles a chunk line by line, before the await of turn/start resumes (src/protocol.js), so
  // these frames reach the bridge while the turn's id is still unknown.
  const { turn } = await play(s, "scenario:burst");
  assert.deepEqual(turn.transcript.map((entry) => [entry.type, entry.text]), [
    ["userMessage", "scenario:burst"],
    ["agentMessage", COMMENTARY],
    ["agentMessage", ANSWER],
  ]);
  assert.deepEqual([turn.response, turn.turnStatus, turn.turnCount], [ANSWER, "completed", 1]);
  assert.deepEqual(turn.usage, ECHO_USAGE);
  assert.deepEqual(turn.notes, [WARNING]);
});

test("a stop that lands after the turn ended changes nothing", async (t) => {
  const s = await server(t);
  // The turn finished just before the server read the interrupt, so there was no turn left to interrupt.
  const raced = await play(s, "scenario:finish-first", { timeoutMs: 150 });
  assert.deepEqual([raced.turn.turnStatus, raced.turn.resultType, raced.turn.stopReason, raced.turn.error], ["completed", "success", null, null]);
  assert.equal(raced.turn.response, "The command printed SLEEP_DONE.");
  assert.deepEqual(s.requests("turn/interrupt"), [{ threadId: raced.turn.threadId, turnId: raced.turn.turnId }]);
  assert.ok(!s.events.some((event) => event.type === "stop.failed"), "a stop that was merely late is not a failure");

  // A limit the turn stays within, and an abort after runTurn returned, send no interrupt at all.
  const within = await play(s, "scenario:echo", { timeoutMs: 10_000 });
  const controller = new AbortController();
  const after = await play(s, "scenario:echo", { signal: controller.signal });
  controller.abort();
  await sleep(20);
  assert.deepEqual([within.turn.stopReason, after.turn.stopReason], [null, null]);
  assert.equal(s.requests("turn/interrupt").length, 1);
  // Nor does a turn leave its limit or its abort listener behind: nothing fires after it is over.
  const before = s.events.length;
  const brief = new AbortController();
  const quick = await play(s, "scenario:echo", { timeoutMs: 150, signal: brief.signal });
  assert.equal(quick.turn.stopReason, null);
  assert.equal(getEventListeners(brief.signal, "abort").length, 0);
  await sleep(220);
  assert.deepEqual(
    s.events.slice(before).filter((event) => event.type !== "text.delta").map((event) => event.type),
    ["turn.started", "warning"],
  );
  assert.equal(s.requests("turn/interrupt").length, 1);
  // The server's refusal of the first turn's late interrupt may arrive after that turn was returned. It is
  // still no failure, so it is never reported as one.
  assert.deepEqual(
    s.events.filter((event) => event.type === "stop.failed"),
    [],
  );
});

test("a stop is delivered once, and the first reason is the one kept", async (t) => {
  const s = await server(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  // The abort lands at 30 ms and the limit at 60 ms, both while the turn is still running.
  const { turn } = await play(s, "scenario:fail-stop", { signal: controller.signal, timeoutMs: 60, stopGraceMs: 250 });
  assert.equal(s.requests("turn/interrupt").length, 1);
  assert.deepEqual([turn.stopReason, turn.turnStatus, turn.resultType], ["stopped", null, "cancelled"]);
  assert.deepEqual(turn.error, { message: "The turn did not end within 250 ms after the stop. This is what had arrived by then.", code: null, data: null });
  // The server said it could not stop the turn.
  assert.deepEqual(s.events.filter((event) => event.type === "stop.failed").map((event) => event.data.message), ["internal error: the interrupt was lost"]);
});

test("a server that ignores the interrupt does not keep the bridge waiting past the grace period", async (t) => {
  const s = await server(t);
  const before = Date.now();
  const { turn } = await play(s, "scenario:ignore-stop", { timeoutMs: 50, stopGraceMs: 250 });
  const waited = Date.now() - before;
  assert.deepEqual([turn.stopReason, turn.turnStatus, turn.resultType], ["timeout", null, "cancelled"]);
  assert.equal(s.requests("turn/interrupt").length, 1);
  assert.equal(turn.toolCalls[0].status, "interrupted");
  assert.ok(waited >= 300, `the bridge waited only ${waited} ms`);
  assert.ok(waited < 5_000, `the bridge waited ${waited} ms`);
});

test("a stop that lands while turn/start is still unanswered reaches the turn once it exists", async (t) => {
  const s = await server(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  const { turn } = await play(s, "scenario:slow-turn 250", { signal: controller.signal });
  assert.deepEqual([turn.stopReason, turn.turnStatus, turn.resultType], ["stopped", "interrupted", "cancelled"]);
  assert.deepEqual(s.requests("turn/interrupt"), [{ threadId: turn.threadId, turnId: turn.turnId }]);
  // What arrived before the turn's id was known is not lost.
  assert.deepEqual(turn.notes, [WARNING]);
  assert.deepEqual(turn.transcript.map((entry) => entry.type), ["userMessage", "agentMessage", "commandExecution"]);
  // The wall time runs from sending turn/start, so the slow answer is part of it.
  assert.ok(turn.durationMs >= 200, `the turn took ${turn.durationMs} ms`);
});

test("the server going away mid-turn is an agent-exit error", async (t) => {
  const s = await server(t);
  await assert.rejects(play(s, "scenario:exit"), { kind: "agent-exit", message: /exited with code 7/ });
});

test("a resumed thread is given a mode's settings even when no mode is asked for, and only the first resume of a server takes effect", async (t) => {
  const state = join(workspace(t), "threads.jsonl");
  const first = await server(t, { env: { FAKE_CODEX_STATE: state } });
  const opened = await openThread(first.client, { cwd: first.cwd, mode: "yolo", thoughtLevel: "low" });
  await runTurn(first.client, { threadId: opened.threadId, text: "scenario:echo" });
  await first.client.close();

  // No mode: guarded's two settings, as for a new thread. A resume that names none does not give a thread
  // its own (measured on 0.177.1, docs/protocol.md §9), so nothing is inherited: not yolo from the run before.
  const second = await server(t, { env: { FAKE_CODEX_STATE: state } });
  const kept = await openThread(second.client, { cwd: second.cwd, threadId: opened.threadId });
  assert.deepEqual(second.requests("thread/resume"), [{ threadId: opened.threadId, cwd: second.cwd, approvalPolicy: "on-request", sandbox: "workspace-write", excludeTurns: true }]);
  assert.deepEqual(
    [kept.continued, kept.threadId, kept.approvalPolicy, kept.sandbox.type, kept.model, kept.reasoningEffort, kept.inPlanMode, kept.needsReadOnly, kept.notes],
    [true, opened.threadId, "on-request", "workspaceWrite", "fake-model", "low", false, false, []],
  );
  // The title is the first message when the thread has no name.
  assert.equal(kept.title, "scenario:echo");

  // A second resume in the same server changes nothing (measured): it answers what the first one set.
  const ignored = await openThread(second.client, { cwd: second.cwd, threadId: opened.threadId, mode: "yolo" });
  assert.deepEqual([ignored.approvalPolicy, ignored.sandbox.type], ["on-request", "workspaceWrite"]);
  await second.client.close();

  // From another server, a mode is honored.
  const third = await server(t, { env: { FAKE_CODEX_STATE: state } });
  const changed = await openThread(third.client, { cwd: third.cwd, threadId: opened.threadId, mode: "plan", model: "fake-model-max", approvalsReviewer: "user" });
  assert.deepEqual(third.requests("thread/resume").at(-1), {
    threadId: opened.threadId,
    cwd: third.cwd,
    approvalPolicy: "on-request",
    sandbox: "read-only",
    model: "fake-model-max",
    approvalsReviewer: "user",
    excludeTurns: true,
  });
  assert.deepEqual([changed.approvalPolicy, changed.sandbox.type, changed.model], ["on-request", "readOnly", "fake-model-max"]);

  // A resumed thread reports its last turn's use under that turn's id before the new turn's id is known
  // (m7b.ndjson L27-L30), and its `total` covers the earlier turn. The plan turn plans with the thread's
  // model and the level chosen in the first process. It made two model requests, and its use is their sum
  // (m5b-plan-turn.ndjson L94, L214).
  const turn = await runTurn(third.client, { threadId: opened.threadId, text: "scenario:echo", mode: "plan" });
  assert.deepEqual(turn.usage, {
    modelRequestCount: 2,
    inputTokens: 49528,
    outputTokens: 219,
    cacheReadTokens: 35840,
    cacheWriteTokens: 0,
    reasoningOutputTokens: 8,
    totalTokens: 49747,
  });
  assert.equal(turn.turnStatus, "completed");
  assert.deepEqual(third.requests("turn/start").at(-1).collaborationMode, {
    mode: "plan",
    settings: { model: "fake-model-max", reasoning_effort: "low", developer_instructions: null },
  });
  await third.client.close();

  // The thread now plans. A later server that resumes it without a mode is told so, and that the thread
  // was resumed with guarded's sandbox where a plan run should have a read-only one.
  const fourth = await server(t, { env: { FAKE_CODEX_STATE: state } });
  const planning = await openThread(fourth.client, { cwd: fourth.cwd, threadId: opened.threadId });
  const note = "The resumed thread is in Codex's plan mode, so its turns plan instead of changing files.";
  assert.deepEqual([planning.inPlanMode, planning.needsReadOnly, planning.approvalPolicy, planning.sandbox.type, planning.notes], [true, true, "on-request", "workspaceWrite", [note]]);
  await fourth.client.close();

  // So it is resumed again by another server, with plan's settings. The turn is then the thread's: no mode
  // is passed, plan is not asked for again, and the thread plans.
  const fifth = await server(t, { env: { FAKE_CODEX_STATE: state } });
  const readOnly = await openThread(fifth.client, { cwd: fifth.cwd, threadId: opened.threadId, mode: "plan" });
  assert.deepEqual([readOnly.inPlanMode, readOnly.needsReadOnly, readOnly.approvalPolicy, readOnly.sandbox.type, readOnly.notes], [true, false, "on-request", "readOnly", [note]]);
  const planned = await runTurn(fifth.client, { threadId: opened.threadId, text: "scenario:echo" });
  assert.equal("collaborationMode" in fifth.requests("turn/start").at(-1), false);
  assert.deepEqual(planned.transcript.map((entry) => entry.type), ["userMessage", "plan"]);

  // A mode there is said on the turn, and the turn runs what it was asked.
  const back = await runTurn(fifth.client, { threadId: opened.threadId, text: "scenario:echo", mode: "guarded" });
  assert.deepEqual(fifth.requests("turn/start").at(-1).collaborationMode, {
    mode: "default",
    settings: { model: "fake-model-max", reasoning_effort: "low", developer_instructions: null },
  });
  assert.deepEqual([back.response, back.usage, back.turnStatus], [ANSWER, ECHO_USAGE, "completed"]);
});

test("resuming a thread that does not exist lets Codex's error through", async (t) => {
  const s = await server(t);
  await assert.rejects(openThread(s.client, { cwd: s.cwd, threadId: "th-never-started" }), {
    kind: "protocol",
    code: -32600,
    message: /no rollout found for thread id th-never-started/,
  });
});

test("interruptTurn is refused by Codex when no turn is running", async (t) => {
  const s = await server(t);
  const opened = await openThread(s.client, { cwd: s.cwd });
  await assert.rejects(interruptTurn(s.client, { threadId: opened.threadId, turnId: "turn-none" }), { kind: "protocol", code: -32600, message: /no active turn to interrupt/ });
});

test("an approval reaches the host policy, and its decision is what the server acts on", async (t) => {
  const long = `echo ${"x".repeat(200)}\nsecond line`;
  const refused = "I couldn’t create `note.txt` because the shell command was rejected.";
  const decisions = [
    { policy: { permissionPolicy: "allow" }, by: "policy:allow", decision: "allow", status: "completed", output: "hi", answer: "Created `note.txt` containing exactly `hi`." },
    { policy: { permissionPolicy: "deny" }, by: "policy:deny", decision: "deny", status: "declined", output: null, answer: refused },
    { policy: { permissionPolicy: "allow", onPermission: async () => "deny" }, by: "hook", decision: "deny", status: "declined", output: null, answer: refused },
    { policy: { permissionPolicy: "deny", onPermission: async () => "allow" }, by: "hook", decision: "allow", status: "completed", output: "hi", answer: "Created `note.txt` containing exactly `hi`." },
  ];
  for (const { policy, by, decision, status, output, answer } of decisions) {
    const s = await server(t);
    const asked = [];
    const { turn, record } = await play(s, `scenario:approval The sandbox blocked the write.|${long}`, { policy, mode: "build" });
    // The server received the one-call decision: accept or decline, and nothing else.
    assert.deepEqual(s.answers()[0], { id: 0, result: { decision: decision === "allow" ? "accept" : "decline" } });
    const [call] = turn.toolCalls;
    assert.deepEqual([call.status, call.output], [status, output]);
    // The title is the first line of the command, cut at 80 characters.
    assert.equal(call.title, `echo ${"x".repeat(75)}`);
    assert.equal(turn.response, answer);
    assert.deepEqual([turn.turnStatus, turn.resultType], ["completed", "success"]);
    assert.deepEqual(record.permissions, [
      {
        requestId: 0,
        threadId: turn.threadId,
        kind: "command",
        toolName: "shell",
        reason: "The sandbox blocked the write.",
        command: long,
        cwd: s.cwd,
        itemId: call.toolCallId,
        decision,
        decidedBy: by,
        availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["/bin/zsh", "-lc", long] } }, "cancel"],
      },
    ]);
    assert.deepEqual(s.events.filter((event) => event.type === "permission").map((event) => event.data), record.permissions);
    // Nobody's decision goes unreported. A hook's approval is a person's, and is not repeated.
    assert.equal(permissionWarnings(record.permissions).length, by === "hook" && decision === "allow" ? 0 : 1, by);
  }
});

test("the hook that decides approvals is asked through the pipe", async (t) => {
  const s = await server(t);
  const asked = [];
  const { turn, record } = await play(s, "scenario:approval", {
    policy: {
      onPermission: async (request) => {
        asked.push(request);
        return "deny";
      },
    },
  });
  assert.equal(asked.length, 1);
  assert.deepEqual([asked[0].toolName, asked[0].command, asked[0].cwd, asked[0].threadId], ["shell", "/bin/zsh -lc \"printf 'hi' > note.txt && cat note.txt\"", s.cwd, turn.threadId]);
  assert.equal(record.permissions[0].decidedBy, "hook");
  assert.equal(turn.toolCalls[0].status, "declined");
});

test("a file change, a permissions request and a question reach the host policy the same way", async (t) => {
  for (const permissionPolicy of ["allow", "deny"]) {
    const s = await server(t);
    const allowed = permissionPolicy === "allow";
    const patch = await play(s, "scenario:file-change-approval", { policy: { permissionPolicy } });
    assert.deepEqual(s.answers()[0], { id: 0, result: { decision: allowed ? "accept" : "decline" } });
    assert.deepEqual([patch.turn.toolCalls[0].status, patch.turn.response], [allowed ? "completed" : "declined", allowed ? "Added `notes.txt`." : "I couldn’t add `notes.txt` because the change was rejected."]);
    assert.deepEqual(patch.record.permissions.map((entry) => [entry.kind, entry.toolName, entry.decision]), [["fileChange", "apply_patch", permissionPolicy]]);

    const permissions = await play(s, "scenario:permissions", { policy: { permissionPolicy } });
    const asked = { network: { enabled: true }, fileSystem: { read: ["/etc/hosts"], write: null } };
    assert.deepEqual(s.answers()[1], { id: 1, result: { permissions: allowed ? asked : {}, scope: "turn" } });
    assert.equal(permissions.turn.response, allowed ? "Fetched the index." : "I couldn’t reach the network, so I stopped.");
    assert.deepEqual(permissions.record.permissions.map((entry) => [entry.kind, entry.toolName, entry.decision, entry.reason]), [["permissions", "request_permissions", permissionPolicy, "Allow network access to fetch the package index."]]);
  }
  // request_user_input goes on with empty answers, or with what a hook returns.
  const s = await server(t);
  const quiet = await play(s, "scenario:user-input");
  assert.deepEqual(s.answers()[0], { id: 0, result: { answers: {} } });
  assert.equal(quiet.turn.response, "No answer came, so I chose a.py myself.");
  assert.deepEqual(quiet.record.questions.map((entry) => [entry.kind, entry.toolName, entry.resolution, entry.questions.length]), [["userInput", "request_user_input", "unanswered", 2]]);
  const answer = { answers: { name: { answers: ["a.py"] }, runner: { answers: ["unittest"] } } };
  const hooked = await play(s, "scenario:user-input", { policy: { onUserInput: async () => answer } });
  assert.deepEqual(s.answers()[1], { id: 1, result: answer });
  assert.equal(hooked.turn.response, "Went with the answers I was given.");
  assert.equal(hooked.record.questions[0].resolution, "answered");
});

test("a request the bridge does not serve is answered with -32601 and listed in record.unserved", async (t) => {
  const s = await server(t);
  const first = await play(s, "scenario:unknown-request");
  const second = await play(s, "scenario:unknown-request account/chatgptAuthTokens/refresh");
  const third = await play(s, "scenario:unknown-request attestation/generate");
  assert.deepEqual([first.record.unserved, second.record.unserved, third.record.unserved], [["item/tool/call"], ["account/chatgptAuthTokens/refresh"], ["attestation/generate"]]);
  // Each was refused with -32601, and none got a result.
  assert.deepEqual(
    s.received().filter((message) => message.error).map((message) => [message.id, message.error.code, "result" in message]),
    [
      [0, -32601, false],
      [1, -32601, false],
      [2, -32601, false],
    ],
  );
  assert.deepEqual([first.turn.response, second.turn.resultType, third.turn.resultType], ["The bridge answered item/tool/call with code -32601.", "success", "success"]);
  // Without a host policy the turn still ends: the client itself refuses what it has no handler for.
  const opened = await openThread(s.client, { cwd: s.cwd });
  const bare = await runTurn(s.client, { threadId: opened.threadId, text: "scenario:unknown-request" });
  assert.deepEqual([bare.resultType, bare.response], ["success", "The bridge answered item/tool/call with code -32601."]);
});

test("a host policy answers for exactly the turn it was given for, and nothing of a turn outlives it", async (t) => {
  const s = await server(t);
  const opened = await openThread(s.client, { cwd: s.cwd, mode: "build" });
  const first = createHostPolicy({ permissionPolicy: "allow", onEvent: s.onEvent });
  await runTurn(s.client, { threadId: opened.threadId, text: "scenario:approval", policy: first, record: first.record, onEvent: s.onEvent });
  assert.deepEqual(s.answers(), [{ id: 0, result: { decision: "accept" } }]);

  // The next turn has no policy. Nobody answers, the client refuses with -32601, and the request is on record.
  const mark = s.events.length;
  const record = { permissions: [], questions: [], unserved: [] };
  const second = await runTurn(s.client, { threadId: opened.threadId, text: "scenario:approval", record, onEvent: s.onEvent });
  assert.deepEqual(s.received().slice(-1).map((message) => [message.id, message.error.code]), [[1, -32601]]);
  assert.deepEqual(record, { permissions: [], questions: [], unserved: ["item/commandExecution/requestApproval"] });
  // The server's own word for the item is failed (docs/protocol.md §4); the bridge's is error.
  assert.deepEqual(second.toolCalls.map((call) => call.status), ["error"]);
  // The first turn left no listener behind: the second turn's events are its own.
  assert.deepEqual(
    s.events.slice(mark).filter((event) => event.type !== "text.delta").map((event) => event.type),
    ["turn.started", "warning", "tool.start", "tool.end"],
  );
});

test("a decision by Codex's own auto_review is recorded as Codex's, with its own warning as a note", async (t) => {
  const guardian = "Automatic review refused the command and will not look at it again.";
  const verdicts = [
    ["approved", ["allow", "codex:auto_review"], "Writes one file inside the workspace.", "completed"],
    ["denied", ["deny", "codex:auto_review"], "The command is destructive.", "declined"],
    // No verdict: the request falls back to the bridge's policy, and that decision is the one recorded.
    ["timedOut", ["allow", "policy:allow"], "The automatic review gave no verdict.", "completed"],
  ];
  for (const [verdict, [decision, decidedBy], reason, status] of verdicts) {
    const s = await server(t);
    const { turn, record } = await play(s, `scenario:auto-review ${verdict}`);
    assert.deepEqual(record.permissions.map((entry) => [entry.decision, entry.decidedBy]), [[decision, decidedBy]], verdict);
    assert.deepEqual([record.permissions[0].toolName, record.permissions[0].reason, record.permissions[0].itemId], ["shell", reason, turn.toolCalls[0].toolCallId]);
    assert.equal(turn.toolCalls[0].status, status);
    // What Codex said to a person during the turn, the reviewer's sentence included.
    assert.deepEqual(turn.notes, verdict === "denied" ? [WARNING, guardian] : [WARNING], verdict);
    assert.deepEqual(s.events.filter((event) => event.type === "permission").map((event) => event.data), record.permissions);
  }
});

test("listThreads follows nextCursor until the limit, newest first, and filters by cwd", async (t) => {
  const s = await server(t, { env: { FAKE_CODEX_THREADS: "140" } });
  const opened = await openThread(s.client, { cwd: s.cwd });
  const threads = await listThreads(s.client, { limit: 150 });
  assert.equal(threads.length, 141);
  // A page is at most 100, so 141 threads take two: 100, then the 50 still missing.
  assert.deepEqual(s.requests("thread/list").map((params) => params.limit), [100, 50]);
  assert.equal(s.requests("thread/list")[1].cursor, "100");
  // Newest first: the thread just opened, then the listed ones from the newest.
  assert.deepEqual([threads[0].sessionId, threads[1].sessionId, threads.at(-1).sessionId], [opened.threadId, "listed-0139", "listed-0000"]);
  assert.deepEqual(threads[1], {
    sessionId: "listed-0139",
    title: "",
    cwd: "/tmp/listed",
    createdAt: 1_700_000_139,
    updatedAt: 1_700_000_139,
    model: "fake-model",
    modelProvider: "fake",
    originator: "codex-bridge",
    source: "vscode",
    status: "idle",
  });
  // The default limit fits one page.
  assert.equal((await listThreads(s.client)).length, 50);
  assert.equal(s.requests("thread/list").length, 3);
  // cwd keeps the threads whose cwd is exactly that path, and that path is what the server is asked for.
  assert.deepEqual((await listThreads(s.client, { cwd: s.cwd })).map((thread) => thread.sessionId), [opened.threadId]);
  assert.equal(s.requests("thread/list").at(-1).cwd, s.cwd);
  // No limit means nothing to ask.
  assert.deepEqual(await listThreads(s.client, { limit: 0 }), []);
  assert.equal(s.requests("thread/list").length, 4);
});

test("what the thread list holds is the bridge's to say, whatever the server hands back", async () => {
  const thread = (id, patch = {}) => ({ id, sessionId: `not-the-id-${id}`, name: null, preview: `preview ${id}`, cwd: "/w", createdAt: 1, updatedAt: 2, model: "m", modelProvider: "p", originator: "o", source: "vscode", status: { type: "notLoaded" }, ...patch });
  // A server that hands back more than it was asked for does not stretch the limit.
  const generous = { request: async () => ({ data: [thread("a"), thread("b"), thread("c")], nextCursor: null }) };
  assert.deepEqual((await listThreads(generous, { limit: 2 })).map((listed) => listed.sessionId), ["a", "b"]);
  // `sessionId` is the id thread/resume takes back, which is the thread's `id` (m7b.ndjson L8).
  assert.deepEqual((await listThreads(generous, { limit: 2 })).map((listed) => [listed.sessionId, listed.status]), [["a", "notLoaded"], ["b", "notLoaded"]]);
  // A source is a name Codex gives, the one a client chose, or another shape kept whole (SessionSource.ts).
  const odd = { request: async () => ({ data: [thread("a", { source: { custom: "my-editor" }, name: "A name somebody gave" }), thread("b", { source: { subagent: "review" } }), thread("c", { source: null })], nextCursor: null }) };
  const [custom, subagent, none] = await listThreads(odd);
  assert.deepEqual([custom.source, custom.title, subagent.source, none.source], ["my-editor", "A name somebody gave", '{"subagent":"review"}', null]);
});

test("readAccount asks for no token and lets only the type and the plan out", async (t) => {
  const signedIn = await server(t, { env: { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` } });
  assert.deepEqual(await readAccount(signedIn.client), { authMode: "chatgpt", planType: "prolite", requiresOpenaiAuth: true });
  assert.deepEqual(signedIn.requests("account/read"), [{ includeToken: false, refreshToken: false }]);
  const signedOut = await server(t);
  assert.deepEqual(await readAccount(signedOut.client), { authMode: null, planType: null, requiresOpenaiAuth: true });
  // Codex names four kinds of account (v2/Account.ts). Each is passed on as it came, where the two the
  // fake can show are not the only ones.
  for (const type of ["apiKey", "amazonBedrock", "gcp", "chatgpt"]) {
    const stub = { request: async () => ({ account: { type, planType: "team" }, requiresOpenaiAuth: false }) };
    assert.deepEqual(await readAccount(stub), { authMode: type, planType: "team", requiresOpenaiAuth: false }, type);
  }
});

test("no event and no record carries the account's email or user id, not even the wire recording", async (t) => {
  const s = await server(t, { env: { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` }, recordWire: true });
  await readAccount(s.client);
  const { turn, record } = await play(s, "scenario:approval", { policy: { permissionPolicy: "deny" }, mode: "build" });
  const everywhere = JSON.stringify([s.events, record, turn, await listThreads(s.client), await listModels(s.client)]);
  assert.ok(!everywhere.includes(EMAIL), "the email reached an event or a record");
  assert.ok(!everywhere.includes(USER_ID), "the user id reached an event or a record");
  // The check above means something only if the identifiers were on the wire and a recording was made.
  const frames = (direction) => s.events.filter((event) => event.type === "wire" && event.data.direction === direction).map((event) => event.data.message);
  const account = frames("in").find((message) => message.result?.account)?.result;
  assert.deepEqual(account, {
    account: { type: "chatgpt", email: "<redacted>", planType: "prolite", workspaceName: "Fake workspace" },
    requiresOpenaiAuth: true,
    userId: "<redacted>",
    workspaceRouting: { chatgptAccountId: "<redacted>", backendOrigin: "https://fake.invalid", accountRoutingOverride: null },
  });
  assert.deepEqual(
    frames("in").find((message) => message.method === "account/updated")?.params,
    { authMode: "chatgpt", planType: "prolite", reason: "workspaceRoutingReady", email: "<redacted>", userId: "<redacted>" },
  );
  assert.ok(frames("out").length > 3);
  // What is not an account identifier is recorded as it came.
  assert.ok(frames("in").some((message) => message.method === "turn/completed" && message.params.turn.status === "completed"));
});

test("listModels asks for the hidden models too, and returns each model with the reasoning levels it takes", async (t) => {
  const s = await server(t);
  // Without the flag the server leaves hidden models out (ModelListParams.ts), so the driver always sends it:
  // a caller that names a hidden model can check it, and one that shows a list can skip what is marked.
  assert.deepEqual(await listModels(s.client), [
    { model: "fake-model", displayName: "Fake Model", isDefault: true, hidden: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
    { model: "fake-model-mini", displayName: "Fake Mini", isDefault: false, hidden: true, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium"] },
    { model: "fake-model-max", displayName: "Fake Max", isDefault: false, hidden: false, defaultReasoningEffort: "xhigh", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
  ]);
  assert.deepEqual(s.requests("model/list"), [{ limit: 100, includeHidden: true }]);
  assert.deepEqual((await listModels({ request: async () => ({ data: [], nextCursor: null }) })), []);
});

test("listModels follows nextCursor when the models do not fit one page", async (t) => {
  const s = await server(t, { env: { FAKE_CODEX_MODELS: "247" } });
  const models = await listModels(s.client);
  assert.equal(models.length, 250);
  // A page is asked for as 100 at a time, each after the cursor the one before gave.
  assert.deepEqual(s.requests("model/list").map((params) => [params.limit, params.cursor ?? null]), [[100, null], [100, "100"], [100, "200"]]);
  assert.equal(models.at(-1).model, "fake-extra-246");
});

test("what the server writes to stderr is passed on as agent.stderr, one event per line", async (t) => {
  const s = await server(t, { env: { FAKE_CODEX_STDERR: "1" } });
  await openThread(s.client, { cwd: s.cwd });
  // stderr is a pipe of its own, so its lines may land a moment after the handshake did.
  for (let waited = 0; !s.events.some((event) => event.type === "agent.stderr") && waited < 2_000; waited += 20) await sleep(20);
  assert.deepEqual(
    s.events.filter((event) => event.type === "agent.stderr").map((event) => event.data),
    [
      { line: "ERROR codex_app_server: Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings." },
      { line: "  user (/fake/.codex/config.toml): `disable_response_storage` is ignored." },
    ],
  );
});

test("a server that does not say which thread or turn it started is a protocol error", async () => {
  // The requests succeed and say nothing: no pipe is needed to see what the bridge makes of that.
  const blind = Object.assign(new EventEmitter(), { request: async () => ({}) });
  await assert.rejects(openThread(blind, { cwd: "/w" }), { kind: "protocol", message: /did not say which thread it opened/ });
  await assert.rejects(within(15_000, runTurn(blind, { threadId: "th_1", text: "say hi" })), { kind: "protocol", message: /did not say which turn it started/ });
});
