import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore, bridgeHome, createRunId, isProcessAlive, isRunId, preview, processArgs } from "../../src/runs.js";
import { createApprovalMeter } from "../../src/owner.js";
import { watchRun } from "../../src/watch.js";
import { createReporter, describeEvent, formatModel, formatTokens } from "../../src/reporter.js";

function storeWithClock(t) {
  const home = mkdtempSync(join(tmpdir(), "codex-bridge-runs-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let now = new Date("2026-12-08T10:00:00Z").getTime();
  const store = new RunStore({ home, now: () => new Date((now += 1000)) });
  return { home, store, advance: (ms) => (now += ms) };
}

test("createRunId is sortable and unique", () => {
  const id = createRunId(new Date(2026, 11, 8, 23, 5, 9));
  assert.match(id, /^20261208-230509-[0-9a-f]{6}$/);
  assert.notEqual(createRunId(), createRunId());
});

test("bridgeHome honours CODEX_BRIDGE_HOME", () => {
  assert.equal(bridgeHome({ CODEX_BRIDGE_HOME: " /custom " }), "/custom");
  assert.match(bridgeHome({}), /\.codex-bridge$/);
});

test("a run directory holds request, status, events and result", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "do the thing", cwd: "/repo", mode: "yolo" });
  assert.equal(store.readStatus(run.runId).state, "starting");
  assert.equal(store.readRequest(run.runId).text, "do the thing");
  assert.equal(store.readRequest(run.runId).runId, run.runId);
  assert.equal(store.readStatus(run.runId).promptPreview, "do the thing");
  assert.equal(store.readResult(run.runId), null);

  const updated = store.updateStatus(run.runId, { state: "running", pid: 4242, sessionId: "sess_1" });
  assert.equal(updated.state, "running");
  assert.equal(updated.cwd, "/repo", "patches merge, they do not replace");
  assert.equal(updated.pid, 4242);
  assert.equal(store.updateStatus("20990101-000000-abcdef", {}), null, "a run that does not exist is no error");

  // An id of another shape is refused before it becomes a path: with "../" in it, the record
  // that was reached lay outside the registry.
  assert.throws(() => store.readStatus("../outside"), /Not a run id/);
  assert.throws(() => store.path("../outside", "result.json"), /Not a run id/);
  assert.equal(store.exists("../outside"), false);

  // Callers find every artifact through `files`; the raw protocol dump only exists with --record-wire.
  assert.deepEqual(Object.keys(run.files), ["dir", "request", "status", "events", "result", "log"]);
  writeFileSync(join(run.files.dir, "wire.ndjson"), "{}\n");
  assert.equal(store.files(run.runId).wire, join(run.files.dir, "wire.ndjson"));

  store.appendEvents(run.runId, [{ t: "1", type: "tool.start", tool: "Write" }]);
  store.appendEvents(run.runId, [{ t: "2", type: "tool.end", tool: "Write" }]);
  assert.equal(store.readEvents(run.runId).length, 2);
  assert.equal(store.readEvents(run.runId, { tail: 1 })[0].type, "tool.end");

  // A half-written last line is not an event yet; the complete lines before it still are.
  appendFileSync(run.files.events, '{"t":"3","type":"text","text":"par');
  assert.equal(store.readEvents(run.runId).length, 2);

  store.appendLog(run.runId, "hello");
  store.appendLog(run.runId, "world\n");
  assert.equal(readFileSync(run.files.log, "utf8"), "hello\nworld\n");

  store.writeResult(run.runId, { state: "completed", ok: true });
  assert.deepEqual(store.readResult(run.runId), { state: "completed", ok: true });
  assert.equal(store.exists(run.runId), true);
  assert.equal(store.exists("missing"), false);

  // The registry holds prompts, tool inputs and outputs: the owner alone may read them.
  for (const file of [run.files.request, run.files.status, run.files.events, run.files.result, run.files.log]) {
    assert.equal(statSync(file).mode & 0o777, 0o600, file);
  }
  assert.equal(statSync(run.files.dir).mode & 0o777, 0o700);
  assert.equal(statSync(store.runsDir).mode & 0o777, 0o700);
});

test("only the shape of a run id is a run id", (t) => {
  const { store } = storeWithClock(t);
  // Every record path is built from it, so "../x" and friends must never get that far. The date
  // in it is not read: any digits in that place make a run id.
  assert.equal(isRunId("20261208-231500-a1b2c3"), true);
  assert.equal(isRunId("20261308-231500-a1b2c3"), true);
  for (const bad of ["../outside", "20261208-231500-A1B2C3", "20261208-231500-a1b2c", "20261208-231500-a1b2c3x", "20261208-231500-a1b2c3/runs", "", 20261208, null, undefined]) {
    assert.equal(isRunId(bad), false, JSON.stringify(bad) ?? String(bad));
  }
  for (const bad of ["../outside", "", "x", "20261208-231500-A1B2C3"]) {
    assert.throws(() => store.dir(bad), { kind: "usage" }, JSON.stringify(bad));
    assert.equal(store.exists(bad), false);
  }
});

test("list is newest first and cleanup only removes old, finished runs", (t) => {
  const { store, advance } = storeWithClock(t);
  const older = store.create({ text: "older", cwd: "/a" });
  advance(60_000);
  const newer = store.create({ text: "newer", cwd: "/b" });
  const running = store.create({ text: "still running", cwd: "/c" });
  assert.deepEqual(
    store.list().map((run) => run.runId),
    [running.runId, newer.runId, older.runId],
  );
  assert.equal(store.latest(), running.runId);

  store.updateStatus(older.runId, { state: "completed", finishedAt: store.now().toISOString() });
  store.writeResult(older.runId, { state: "completed", ok: true });
  assert.equal(store.list().find((run) => run.runId === older.runId).hasResult, true);

  assert.equal(store.cleanup({ retentionDays: 14 }), 0, "nothing is old enough yet");
  advance(20 * 86_400_000);
  assert.equal(store.cleanup({ retentionDays: 14 }), 1, "only the finished, expired run goes");
  assert.equal(store.exists(older.runId), false);
  assert.equal(store.exists(newer.runId), true, "unfinished runs are never cleaned up");
  assert.equal(store.exists(running.runId), true);
  assert.equal(store.cleanup({ retentionDays: 0 }), 0, "0 disables cleanup");
});

test("isProcessAlive and preview behave", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(2147483646), false);
  // To the system, 0 and -1 name a whole process group, and null and a string name nothing.
  for (const pid of [null, 0, -1, "1234"]) {
    assert.equal(isProcessAlive(pid), false, String(pid));
  }
  assert.equal(preview("  a   task\nwith   spaces  "), "a task with spaces");
  assert.equal(preview("x".repeat(200)).length, 120);
  assert.equal(preview(undefined), "");
});

test("processArgs says what a live process is, and nothing of one that is gone", () => {
  // A pid alone does not say which process it is: the commands recognize a run's process by this.
  assert.match(processArgs(process.pid), /node/);
  assert.equal(processArgs(process.pid).includes("\n"), false, "one process, one line");
  assert.equal(processArgs(2147483646), null);
});

test("the reporter coalesces text, persists curated events and formats readable lines", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const log = [];
  const progress = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    log: (line) => log.push(line),
    progress: (line) => progress.push(line),
  });
  reporter.onEvent("session", { threadId: "th_1", continued: false, approvalPolicy: "on-request", sandbox: "workspace-write", planMode: false, effectiveMode: "guarded", model: { providerId: "openai", modelId: "gpt-x", options: { reasoningLevel: "xhigh" } } });
  reporter.onEvent("turn.started", { threadId: "th_1", turnId: "turn_1" });
  reporter.onEvent("text.delta", { delta: "Hello " });
  reporter.onEvent("text.delta", { delta: "世界" });
  reporter.onEvent("tool.start", { toolCallId: "c1", tool: "shell", title: "npm test", input: { command: "npm test" } });
  reporter.onEvent("tool.end", { toolCallId: "c1", tool: "shell", title: "npm test", success: true, output: "ok", durationMs: 12 });
  reporter.onEvent("permission", { requestId: "req_1", threadId: "th_1", kind: "command", toolName: "shell", reason: "runs outside the sandbox", decision: "deny", decidedBy: "policy:deny" });
  reporter.onEvent("question", { requestId: "ask_1", threadId: "th_1", kind: "question", toolName: "request_user_input", questions: [{ question: "Which color?" }], resolution: "declined" });
  reporter.onEvent("warning", { message: "skipped a server" });
  reporter.onEvent("agent.stderr", { line: "codex 0.171.0 starting" });
  reporter.onEvent("some/rawNotification", { noisy: true });
  // The result of a completed run, as executeTask hands it back: the counts are read off it.
  reporter.finish({
    state: "completed",
    ok: true,
    exitCode: 0,
    durationMs: 1500,
    toolCalls: [{ tool: "shell" }],
    fileChanges: [{ path: "/w/a.txt" }, { path: "/w/b.txt" }],
    usage: { totalTokens: 67_630 },
    error: null,
  });

  const types = store.readEvents(run.runId).map((event) => event.type);
  assert.deepEqual(types, ["session", "turn.started", "tool.start", "tool.end", "permission", "question", "warning", "text", "done"]);
  assert.equal(store.readEvents(run.runId).find((event) => event.type === "text").text, "Hello 世界", "deltas are merged into one text event");
  const { t: at, ...last } = store.readEvents(run.runId).at(-1);
  assert.deepEqual(last, { type: "done", state: "completed", ok: true, exitCode: 0, durationMs: 1500, toolCallCount: 1, fileChangeCount: 2, totalTokens: 67_630 }, "the summary event is what the vocabulary says, no more");
  assert.ok(Number.isFinite(Date.parse(at)), "and it is stamped");

  assert.deepEqual(progress, [
    "session th_1 created · mode guarded · model openai/gpt-x$xhigh",
    "▶ shell: npm test",
    "✓ shell · ok · 12 ms",
    "permission DENIED: shell — via policy:deny",
    "question declined (nobody is attending): Which color?",
    "warning: skipped a server",
    "done in 1.5 s · 1 tool call · 2 files changed · 67,630 tokens",
  ]);
  // What was said goes to both; the agent's stderr goes to the log only.
  assert.deepEqual(log, [...progress.slice(0, 6), "[agent] codex 0.171.0 starting", progress[6]]);
  assert.equal(describeEvent("turn.started", { threadId: "th_1", turnId: "turn_9" }), null, "it follows the session line");
});

test("the wire dump records every frame as it came, and none of it becomes an event", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const wire = [];
  const progress = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    progress: (line) => progress.push(line),
    appendWire: (line) => wire.push(line),
  });
  // The busiest frames of a measured turn: a piece of the answer's text, and an MCP server starting.
  const delta = { direction: "in", message: { method: "item/agentMessage/delta", params: { itemId: "item_1", delta: "hel" } } };
  reporter.onEvent("wire", delta);
  reporter.onEvent("wire", { direction: "out", message: { jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId: "th_1" } } });
  reporter.onEvent("wire", { direction: "in", message: { method: "mcpServer/startupStatus/updated", params: { threadId: "th_1" } } });
  reporter.onEvent("wire", delta);

  const dumped = wire.map((line) => JSON.parse(line));
  assert.deepEqual(dumped.map((frame) => [frame.dir, frame.method, frame.id]), [
    ["in", "item/agentMessage/delta", undefined],
    ["out", "turn/start", 3],
    ["in", "mcpServer/startupStatus/updated", undefined],
    ["in", "item/agentMessage/delta", undefined],
  ]);
  assert.equal(dumped[1].params.threadId, "th_1", "a frame is kept whole");
  assert.ok(dumped.every((frame) => Number.isInteger(frame.t)), "each line says when it was seen");
  assert.deepEqual(store.readEvents(run.runId), []);
  assert.deepEqual(progress, []);
});

test("the reporter spells out plan mode, and the events of dropped features are no events", (t) => {
  const { store } = storeWithClock(t);
  const run = store.create({ text: "x", cwd: "/repo" });
  const progress = [];
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(run.runId, events),
    progress: (line) => progress.push(line),
  });
  reporter.onEvent("session", { threadId: "th_1", continued: false, approvalPolicy: "on-request", sandbox: "read-only", planMode: true, effectiveMode: "plan", model: { providerId: "openai", modelId: "gpt-x" } });
  assert.equal(progress[0], "session th_1 created · mode plan (read-only; approval policy on-request, sandbox read-only) · model openai/gpt-x");
  reporter.onEvent("mcp", { message: "a notice" });
  reporter.onEvent("account", { answered: false, providerId: "openai" });
  reporter.onEvent("quota", { source: "plan", code: 1308 });
  reporter.onEvent("background.failed", { message: "boom" });
  reporter.onEvent("model.retry", { reason: "rate_limited" });
  reporter.onEvent("messages.failed", { message: "boom" });
  assert.deepEqual(store.readEvents(run.runId).map((event) => event.type), ["session"], "nothing else was kept");
  assert.equal(progress.length, 1, "and nothing else was said");
  // A plan session continued without plan is reported as what it now is: plain guarded.
  assert.equal(
    describeEvent("session", { threadId: "th_1", continued: true, approvalPolicy: "on-request", sandbox: "workspace-write", planMode: false, effectiveMode: "guarded", model: { providerId: "openai", modelId: "gpt-x" } }),
    "session th_1 resumed · mode guarded · model openai/gpt-x",
  );
});

test("reporter formatting helpers", () => {
  assert.equal(formatModel({ providerId: "openai", modelId: "gpt-x" }), "openai/gpt-x");
  assert.equal(formatModel({ modelId: "gpt-x", options: { reasoningLevel: "low" } }), "?/gpt-x$low");
  assert.equal(formatModel(undefined), "unknown");
  assert.equal(formatTokens(1234), "1,234");
  assert.equal(formatTokens(null), "—");
  // The last line of a run says what it took and what it did.
  assert.equal(describeEvent("done", { state: "completed", durationMs: 500 }), "done in 0.5 s · — tokens");
  assert.equal(describeEvent("done", { state: "completed", durationMs: 12_340, toolCallCount: 1, fileChangeCount: 2, totalTokens: 1_234_567 }), "done in 12.3 s · 1 tool call · 2 files changed · 1,234,567 tokens");
  assert.equal(describeEvent("done", { state: "completed", durationMs: 12_340, toolCallCount: 3, fileChangeCount: 1, totalTokens: 5 }), "done in 12.3 s · 3 tool calls · 1 file changed · 5 tokens");
  assert.equal(describeEvent("done", { state: "failed", durationMs: 120, message: "boom" }), "finished as failed after 0.1 s — boom");
  assert.equal(describeEvent("done", { state: "stopped" }), "finished as stopped after 0.0 s");
  // Nobody is attending: the line says how a question ended, and never that it was answered when it was not.
  for (const [entry, line] of [
    [{ kind: "userInput", resolution: "unanswered", questions: [{ question: "a.py or b.py?" }] }, "question left unanswered (nobody is attending): a.py or b.py?"],
    [{ kind: "userInput", resolution: "answered", questions: [{ question: "a.py or b.py?" }] }, "question answered through onUserInput: a.py or b.py?"],
    [{ kind: "asyncQuestion", resolution: "unattended", questions: [{ title: "Which notes?" }] }, "question asked and left unanswered (the agent goes on by itself): Which notes?"],
    [{ kind: "elicitation", resolution: "declined", toolName: "docs" }, "question declined (nobody is attending): form of MCP server docs"],
  ]) {
    assert.equal(describeEvent("question", entry), line);
    assert.doesNotMatch(describeEvent("question", entry), /resolved|auto-/);
  }
  assert.equal(describeEvent("timeout", { timeoutMs: 90_000 }), "timeout after 90 s — stopping the task");
  assert.equal(describeEvent("stop.failed", { message: "no turn" }), "could not stop cleanly: no turn");
  // A call that failed does not get the mark of one that went well.
  assert.equal(describeEvent("tool.end", { tool: "apply_patch", success: false, durationMs: null }), "✗ apply_patch · failed · ? ms");
  assert.equal(describeEvent("tool.start", { tool: "shell", title: "shell" }), "▶ shell", "a title that repeats the tool is left out");
});

test("watch detects a pending request added and removed between snapshots and rechecks worker loss", async (t) => {
  const { store } = storeWithClock(t);
  const { runId } = store.create({ interactive: true, text: "private" });
  const read = (cursor, ownerAlive = () => true) => watchRun(store, runId, { cursor, ownerAlive, timeoutMs: 0 });
  const before = await read();
  const item = { kind: "approval", id: "977e2a4d-3b45-4819-9e80-1d97355665bd", expiresAt: new Date(Date.now() + 30000).toISOString() };
  store.updateStatus(runId, { state: "running", pid: 123, controlActive: true, pending: [item] });
  store.updateStatus(runId, { pending: [] });
  const after = await read(before.cursor);
  assert.deepEqual([after.reason, after.pending], ["changed", []]);
  store.updateStatus(runId, { pending: [] });
  assert.equal((await read(after.cursor)).reason, "timeout");
  const end = await read(after.cursor, () => {
    store.writeResult(runId, { runId, state: "stopped", response: "private" });
    return false;
  });
  assert.deepEqual([end.reason, end.state, end.pending], ["terminal", "stopped", []]);
  assert.doesNotMatch(JSON.stringify(end), /private/);
});

test("watch follows pre-revision owners and suppresses expired requests", async (t) => {
  const { store } = storeWithClock(t);
  const { runId, files } = store.create({ interactive: true });
  const read = (cursor) => watchRun(store, runId, { cursor, ownerAlive: () => true, timeoutMs: 0 });
  const write = (pending) => writeFileSync(files.status, JSON.stringify({
    runId, state: "running", pid: 123, interactive: true, controlActive: true, pending,
  }));
  write([]);
  const before = await read();
  const item = { kind: "asyncQuestion", id: "977e2a4d-3b45-4819-9e80-1d97355665bd" };
  write([{ ...item, expiresAt: new Date(Date.now() + 30000).toISOString() }]);
  const next = await read(before.cursor);
  assert.deepEqual([next.reason, next.pending], ["changed", [item]]);
  write([{ ...item, expiresAt: new Date(0).toISOString() }]);
  const expired = await read(next.cursor);
  assert.deepEqual([expired.reason, expired.pending], ["changed", []]);
});

test("the approval meter integrates the pending count and the union of wait intervals", () => {
  const measure = createApprovalMeter();
  const a = { kind: "approval", id: "a" };
  const b = { kind: "approval", id: "b" };
  const q = { kind: "userInput", id: "q" };
  measure([q], 0);
  measure([a, q], 10);
  measure([a, b, q], 30);
  measure([b, q, a], 40);
  measure([b, q], 50);
  measure([q], 90);
  measure([{ kind: "approval", id: "c" }], 120);
  assert.deepEqual(measure([], 130), { count: 3, cumulativeMs: 110, wallMs: 90 });
});

test("terminal watch omits unknown timings and never forwards unrecognized fields", async (t) => {
  const { store } = storeWithClock(t);
  const { runId } = store.create({ interactive: true });
  const read = () => watchRun(store, runId, { timeoutMs: 0 });
  store.writeResult(runId, { runId, state: "completed" });
  assert.equal("approvalWait" in await read(), false);
  const expected = { count: 1, cumulativeMs: 11, wallMs: 11 };
  for (const patch of [{ count: -1 }, { count: "private" }, { wallMs: 22 }, { cumulativeMs: null }]) {
    store.updateStatus(runId, { approvalWait: { ...expected, ...patch } });
    assert.equal("approvalWait" in await read(), false);
  }
  store.updateStatus(runId, { approvalWait: { ...expected, extra: "private" } });
  assert.deepEqual((await read()).approvalWait, expected);
});
