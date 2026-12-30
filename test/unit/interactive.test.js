// CLI integration, including separate clients, the detached worker and a real stdio pipe to the fake.
// Nothing in this suite uses a Codex installation or the user's registry.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fakeEnvironment, insistOnFake } from "../fixtures/insist-on-fake.mjs";

const BIN = fileURLToPath(new URL("../../bin/codex-bridge", import.meta.url));

function invoke(env, cwd, args, input) {
  insistOnFake(env);
  return new Promise((resolve, reject) => {
    const child = execFile(BIN, args, { env, cwd, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) return reject(error);
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(input);
  });
}

function sandbox(t, { capture = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-controls-"));
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const env = fakeEnvironment({
    HOME: root, CODEX_APP: join(root, "missing.app"), CODEX_BRIDGE_NODE: process.execPath,
    CODEX_BRIDGE_HOME: join(root, "records"), TMPDIR: tmpdir(),
    FAKE_CODEX_ACCOUNT: "test-783@example.invalid,user-95013",
    FAKE_CODEX_STATE: join(root, "threads.ndjson"),
    ...(capture ? { FAKE_CODEX_LOG: join(root, "received.ndjson") } : {}),
  });
  const outputs = [];
  const live = new Set();
  async function cli(args, input, expected = 0) {
    const { code, stdout, stderr } = await invoke(env, cwd, args, input);
    outputs.push(stdout, stderr);
    const doc = JSON.parse(stdout); // A progress line or a second JSON document breaks this.
    if (expected === "refused") assert.notEqual(code, 0, stdout);
    else if (expected === "race") assert.equal(doc.ok, code === 0);
    else assert.equal(code, expected, stderr || stdout);
    if (code) assert.equal(doc.ok, false);
    if (args[0] === "start" && !code) live.add(doc.runId);
    if (args[0] === "stop" || (args[0] === "wait" && code === 0)) live.delete(doc.runId);
    return doc;
  }
  t.after(async () => {
    // Ask only this test's own runs to stop, even when an assertion failed halfway through.
    for (const id of live) await invoke(env, cwd, ["stop", id]);
    rmSync(root, { recursive: true, force: true });
  });
  const start = (scenario, ...options) => cli(["start", "scenario:" + scenario, "--interactive", "--timeout", "30", ...options]);
  async function status(id, ready = () => true) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (!id) {
        id = (await cli(["list"])).runs[0]?.runId;
        if (id) live.add(id);
      }
      if (id) {
        const current = await cli(["status", id]);
        if (ready(current)) return current;
        if (Date.now() > deadline) assert.fail("unexpected status " + JSON.stringify(current));
      }
      if (Date.now() > deadline) assert.fail("no running task");
      await sleep(30);
    }
  }
  const frames = () => readFileSync(env.FAKE_CODEX_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  function checkPrivate(runId, ...markers) {
    const dir = join(env.CODEX_BRIDGE_HOME, "runs", runId);
    const files = readdirSync(dir, { withFileTypes: true }).filter((file) => file.isFile());
    const text = [...outputs, ...files.map((file) => readFileSync(join(dir, file.name), "utf8"))].join("\n");
    for (const marker of [...env.FAKE_CODEX_ACCOUNT.split(","), ...markers]) {
      assert.equal(text.includes(marker), false, "control or account data appeared in CLI output or records");
    }
  }
  return { cli, start, status, frames, checkPrivate, env, cwd: realpathSync.native(cwd) };
}

const pending = (count) => (s) => s.pending?.length === count && Boolean(s.turnId);

test("watch wakes for a new approval, replays without sending, and stays terminal", async (t) => {
  const { cli, start, status, frames, checkPrivate, env } = sandbox(t);
  env.FAKE_CODEX_SCENARIO = "scenario:slow-start 750";
  const { runId, files } = await start("approval private-command-931", "--record-wire");
  const watch = (...args) => cli(["watch", runId, "--json", "--compact", ...args]);
  const before = await watch("--timeout", "0");
  assert.equal(before.reason, "timeout");
  assert.equal(before.terminal, false);
  assert.deepEqual(before.pending, []);
  const [first, second] = await Promise.all([watch(), watch("--cursor", before.cursor)]);
  const s = await status(runId, pending(1));
  const id = s.pending[0].id;
  assert.equal("pendingRevision" in s, false);
  assert.deepEqual(first, {
    schema: "codex-bridge/watch/1", runId, cursor: first.cursor, reason: "pending",
    state: "waiting_for_approval", pending: [{ id, kind: "approval" }], terminal: false,
  });
  assert.deepEqual(second, { ...first, reason: "changed" });
  assert.notEqual(before.cursor, first.cursor);
  const line = readFileSync(files.events, "utf8").split("\n").find((line) => line.includes('"action":"pending"'));
  assert.ok(line);
  appendFileSync(files.events, line + "\n");
  assert.deepEqual(await watch(), first);
  assert.deepEqual(await watch("--cursor", before.cursor), second);
  assert.deepEqual(await watch("--cursor", first.cursor, "--timeout", "0.08"), { ...first, reason: "timeout" });
  assert.equal(frames().some((f) => f.result?.decision), false);
  const next = watch("--cursor", first.cursor);
  await cli(["deny", runId, id]);
  const wake = await next;
  assert.deepEqual(wake.pending, []);
  const end = wake.terminal ? wake : await watch("--cursor", wake.cursor);
  assert.deepEqual([end.terminal, end.state, end.reason], [true, "completed", "terminal"]);
  assert.deepEqual(await watch("--cursor", first.cursor), end);
  assert.deepEqual(await watch("--cursor", end.cursor), end);
  assert.ok(!JSON.stringify(end).includes("private-command-931"));
  const result = await cli(["wait", runId]);
  assert.equal(result.schema, "codex-bridge/run-result/1");
  assert.equal("cursor" in result, false);
  await cli(["approve", runId, id], undefined, "refused");
  assert.deepEqual(frames().filter((f) => f.result?.decision).map((f) => f.result), [{ decision: "decline" }]);
  checkPrivate(runId);
});

test("watch coalesces mixed requests and never revives an old pending set", async (t) => {
  const { cli, start, status, frames } = sandbox(t);
  const { runId } = await start("parallel");
  const s = await status(runId, pending(2));
  const first = await cli(["watch", runId, "--json"]);
  assert.deepEqual(first.pending, s.pending.map(({ id, kind }) => ({ id, kind })));
  const [question, approval] = first.pending;
  await cli(["deny", runId, approval.id]);
  const changed = await cli(["watch", runId, "--json", "--cursor", first.cursor]);
  assert.deepEqual([changed.reason, changed.state, changed.pending], ["changed", "waiting_for_input", [question]]);
  await cli(["answer", runId, question.id], "reply-134");
  await cli(["wait", runId]);
  const final = await cli(["watch", runId, "--json", "--cursor", first.cursor]);
  assert.deepEqual([final.terminal, final.pending], [true, []]);
  assert.equal(frames().filter((f) => f.result?.answers).length, 1);
  assert.doesNotMatch(JSON.stringify(final), /reply-134|Which file|pwd/);
});

test("watch validates run and cursor, and keeps completed async input separate", async (t) => {
  const { cli, start } = sandbox(t);
  const { runId } = await start("async-terminal");
  await cli(["wait", runId]);
  const end = await cli(["watch", runId, "--json"]);
  assert.deepEqual([end.terminal, end.pending, end.state, end.taskState], [true, [], "completed", "waiting_for_input"]);
  assert.doesNotMatch(JSON.stringify(end), /fictitious|Alpha/);
  const other = await cli(["run", "scenario:echo"]);
  for (const args of [[], [runId], ["--json"], ["--json", "../private-value"], [runId, "--json", "extra"],
    [runId, "--json", "--cursor", "private-value"], [other.runId, "--json", "--cursor", end.cursor],
    ...["-1", "301", "NaN", ""].map((value) => [runId, "--json", "--timeout", value])]) {
    const doc = await cli(["watch", ...args], undefined, 2);
    assert.equal(doc.error.kind, "usage");
    assert.doesNotMatch(JSON.stringify(doc), /private-value/);
  }
  assert.equal((await cli(["watch", other.runId, "--json"])).state, "completed");
});

test("run keeps one RPC open until the last answer, including concurrent duplicate answers", async (t) => {
  const { cli, status, frames, checkPrivate } = sandbox(t);
  const running = cli(["run", "scenario:user-input", "--interactive", "--record-wire", "--timeout", "30"]);
  const s = await status(null, pending(2));
  const { runId, sessionId, turnId } = s;
  assert.equal(s.state, "waiting_for_input");
  const name = s.pending.find((item) => /named/.test(item.question));
  const runner = s.pending.find((item) => /runner/.test(item.question));
  for (const item of [name, runner]) {
    assert.deepEqual([item.kind, item.threadId, item.turnId], ["userInput", sessionId, turnId]);
    assert.ok(Date.parse(item.expiresAt) > Date.now());
  }
  assert.deepEqual((await status(runId)).pending, s.pending);
  await cli(["approve", runId, name.id], undefined, "refused");
  await cli(["answer", runId, "bogus"], "no", "refused");
  await cli(["answer", runId, name.id], "   ", "refused");
  const race = await Promise.all([1, 2].map(() => cli(["answer", runId, runner.id], "pytest", "race")));
  assert.deepEqual(race.map((doc) => doc.ok).sort(), [false, true]);
  assert.equal(race.find((doc) => doc.ok).status, "staged");
  assert.deepEqual((await status(runId)).pending.map((item) => item.id), [name.id]);
  assert.equal(frames().some((frame) => frame.result?.answers), false);
  const ack = await cli(["answer", runId, name.id, "-"], "chosen-457.py");
  assert.deepEqual([ack.ok, ack.runId, ack.turnId, ack.status], [true, runId, turnId, "sent"]);
  const result = await running;
  assert.deepEqual([result.runId, result.sessionId, result.turnId, result.turnCount], [runId, sessionId, turnId, 1]);
  assert.equal(result.questions[0].resolution, "answered");
  assert.deepEqual(frames().filter((frame) => frame.result?.answers).map(({ id, result }) => [id, result.answers]), [
    [0, { runner: { answers: ["pytest"] }, name: { answers: ["chosen-457.py"] } }],
  ]);
  assert.equal(frames().filter((frame) => frame.method === "turn/start").length, 1);
  await cli(["answer", runId, name.id], "too late", "refused");
  assert.deepEqual((await status(runId)).pending, []);
  checkPrivate(runId, "chosen-457.py");
});

test("start routes simultaneous requests by run, thread, turn, request and command kind", async (t) => {
  const { cli, start, status, frames } = sandbox(t);
  const { runId } = await start("parallel");
  const s = await status(runId, pending(2));
  assert.equal(s.state, "waiting_for_approval");
  const approval = s.pending.find((item) => item.kind === "approval");
  const question = s.pending.find((item) => item.kind === "userInput");
  assert.deepEqual([approval.toolName, approval.command, question.question], ["shell", "pwd", "Which file?"]);
  const other = await start("approval");
  const otherApproval = (await status(other.runId, pending(1))).pending[0];
  await cli(["approve", other.runId, approval.id], undefined, "refused");
  await cli(["answer", runId, approval.id], "allow", "refused");
  const race = await Promise.all(["approve", "deny"].map((cmd) => cli([cmd, runId, approval.id], undefined, "race")));
  assert.deepEqual(race.map((doc) => doc.ok).sort(), [false, true]);
  assert.equal(race.find((doc) => doc.ok).status, "sent");
  assert.equal((await status(runId, pending(1))).state, "waiting_for_input");
  await cli(["answer", runId, question.id], "notes.txt");
  const result = await cli(["wait", runId]);
  const decision = race[0].ok ? "allow" : "deny";
  assert.ok(result.permissions.some((entry) => entry.command === "pwd" && entry.decision === decision && entry.decidedBy === "interactive"));
  assert.deepEqual(frames().filter((frame) => frame.result?.decision === "accept").map((frame) => frame.id), decision === "allow" ? [3] : []);
  assert.deepEqual(frames().filter((frame) => frame.result?.answers).map((frame) => frame.id), [2]);
  assert.equal((await cli(["approve", other.runId, otherApproval.id])).status, "sent");
  assert.equal((await cli(["wait", other.runId])).permissions[0].decision, "allow");
  assert.deepEqual(frames().at(-1).result, { decision: "accept" });
});

test("permission grants have turn scope only and a refused patch stays refused", async (t) => {
  const { cli, start, status, frames } = sandbox(t);
  const profile = await start("permissions");
  const [permission] = (await status(profile.runId, pending(1))).pending;
  assert.equal(permission.permissions.network.enabled, true);
  await cli(["approve", profile.runId, permission.id]);
  await cli(["wait", profile.runId]);
  assert.deepEqual(frames().at(-1).result, { scope: "turn", permissions: permission.permissions });
  const patch = await start("file-change-approval");
  const [change] = (await status(patch.runId, pending(1))).pending;
  assert.equal(change.toolName, "apply_patch");
  assert.equal(change.canApprove, false);
  assert.ok(change.grantRoot);
  await cli(["approve", patch.runId, change.id], undefined, "refused");
  await cli(["deny", patch.runId, change.id]);
  const result = await cli(["wait", patch.runId]);
  assert.equal(result.permissions[0].decision, "deny");
  assert.deepEqual(frames().at(-1).result, { decision: "decline" });
  const once = await start("file-change-approval once");
  const [single] = (await status(once.runId, pending(1))).pending;
  assert.equal(single.canApprove, true);
  assert.equal(single.changes[0].path, "notes.txt");
  await cli(["approve", once.runId, single.id]);
  await cli(["wait", once.runId]);
  assert.deepEqual(frames().at(-1).result, { decision: "accept" });
});

test("serverRequest/resolved withdraws only the matching pending question", async (t) => {
  const { cli, start, status } = sandbox(t);
  const { runId } = await start("parallel cancel");
  const s = await status(runId, pending(2));
  const approval = s.pending.find((item) => item.kind === "approval");
  const question = s.pending.find((item) => item.kind === "userInput");
  await cli(["deny", runId, approval.id]);
  assert.equal((await status(runId, pending(0))).state, "running");
  await cli(["answer", runId, question.id], "withdrawn", "refused");
  await cli(["stop", runId], undefined, 5);
});

test("a wait deadline leaves approval open, its own deadline interrupts without granting", async (t) => {
  const { cli, start, status, frames } = sandbox(t);
  const { runId } = await start("approval", "--interaction-timeout", "2");
  const [approval] = (await status(runId, pending(1))).pending;
  await cli(["wait", runId, "--timeout", "0.01"], undefined, 4);
  assert.equal((await status(runId)).state, "waiting_for_approval");
  const result = await cli(["wait", runId], undefined, 4);
  const ended = await cli(["watch", runId, "--json"]);
  assert.deepEqual([ended.terminal, ended.state, ended.pending], [true, "timeout", []]);
  assert.equal(ended.approvalWait.count, 1);
  assert.ok(ended.approvalWait.wallMs > 0);
  assert.equal(result.stopReason, "timeout");
  await cli(["approve", runId, approval.id], undefined, "refused");
  assert.equal(frames().filter((frame) => frame.method === "turn/interrupt").length, 1);
  assert.equal(frames().some((frame) => frame.result?.decision === "accept"), false);
  assert.deepEqual((await status(runId)).pending, []);
});

test("stop and task timeout discard partially answered requests", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  const { runId } = await start("user-input", "--record-wire");
  const questions = (await status(runId, pending(2))).pending;
  const first = questions.find((item) => /named/.test(item.question));
  const second = questions.find((item) => /runner/.test(item.question));
  await cli(["answer", runId, first.id], "partial-449");
  await cli(["stop", runId], undefined, 5);
  await cli(["answer", runId, second.id], "too late", "refused");
  assert.deepEqual((await status(runId)).pending, []);
  checkPrivate(runId, "partial-449");
  const result = await cli(["run", "scenario:user-input", "--interactive", "--timeout", "0.4"], undefined, 4);
  assert.equal(result.stopReason, "timeout");
  assert.equal(frames().filter((frame) => frame.method === "turn/interrupt").length, 2);
});

test("a dead worker cannot receive approvals or leave actionable pending entries", async (t) => {
  const { cli, start, status } = sandbox(t);
  const { runId, pid } = await start("approval");
  const s = await status(runId, pending(1));
  assert.equal(s.pid, pid);
  process.kill(pid, "SIGKILL");
  const lost = await status(runId, (s) => !s.alive);
  assert.deepEqual(lost.pending, []);
  await cli(["approve", runId, s.pending[0].id], undefined, "refused");
  const loss = await cli(["watch", runId, "--json"]);
  assert.equal("approvalWait" in loss, false);
  assert.deepEqual([loss.reason, loss.error.kind, loss.pending], ["terminal", "worker-lost", []]);
  assert.equal((await cli(["wait", runId], undefined, 1)).error.kind, "worker-lost");
  assert.deepEqual(await cli(["watch", runId, "--json", "--cursor", loss.cursor]), loss);
});

test("an async question accepts a steer, never a reverse RPC or a new turn", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  const { runId } = await start("hang-question", "--record-wire");
  const s = await status(runId, pending(1));
  assert.equal(s.state, "running");
  const [question] = s.pending;
  assert.equal(question.kind, "asyncQuestion");
  const ack = await cli(["answer", runId, question.id], "choice-239");
  assert.deepEqual([ack.ok, ack.runId, ack.turnId, ack.status], [true, runId, s.turnId, "accepted"]);
  await cli(["answer", runId, question.id], "duplicate", "refused");
  assert.deepEqual((await status(runId)).pending, []);
  assert.equal((await cli(["steer", runId], "clarify-506")).status, "accepted");
  const result = await cli(["stop", runId], undefined, 5);
  assert.equal(result.questions[0].resolution, "steer_accepted");
  const calls = frames().filter((frame) => frame.method === "turn/steer");
  assert.equal(calls.length, 2);
  for (const [i, { params }] of calls.entries()) {
    assert.deepEqual([params.threadId, params.expectedTurnId], [s.sessionId, s.turnId]);
    assert.equal(params.input[0].type, "text");
    assert.ok(params.input[0].text.includes(["choice-239", "clarify-506"][i]));
    assert.deepEqual(params.input[0].text_elements, []);
  }
  assert.equal(frames().filter((frame) => frame.method === "turn/start").length, 1);
  assert.equal(frames().some((frame) => frame.result?.answers), false);
  checkPrivate(runId, "choice-239", "clarify-506");
});

test("steer requires a matching ack before completion and never retries", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  for (const mode of ["", "late", "reject", "unsupported", "mismatch"]) {
    const { runId } = await start("steer " + mode, "--record-wire");
    const s = await status(runId, pending(0));
    const ack = await cli(["steer", runId, "-"], "note-126", mode ? "refused" : 0);
    if (!mode) assert.deepEqual([ack.ok, ack.status, ack.turnId], [true, "accepted", s.turnId]);
    else assert.equal(ack.error.kind, { late: "delivery-unknown", reject: "steer-rejected", unsupported: "steer-unsupported", mismatch: "ack-mismatch" }[mode]);
    if (mode && mode !== "late") await cli(["stop", runId], undefined, 5);
    else await cli(["wait", runId]);
    await cli(["steer", runId], "too late", "refused");
    checkPrivate(runId, "note-126");
  }
  assert.equal(frames().filter((frame) => frame.method === "turn/steer").length, 5);
});

test("secret inputs are unsupported and never recorded, even with --record-wire", async (t) => {
  const { cli, checkPrivate } = sandbox(t, { capture: false });
  const result = await cli(["run", "scenario:secret-input", "--interactive", "--record-wire", "--timeout", "5"]);
  assert.equal(result.questions[0].resolution, "unsupported");
  checkPrivate(result.runId, "secret-question-81293");
  const unattended = await cli(["run", "scenario:secret-input", "--record-wire", "--timeout", "5"]);
  checkPrivate(unattended.runId, "secret-question-81293");
});

test("unacknowledged steer stops waiting without retry and app-server exit closes control", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  for (const mode of ["no-ack", "exit"]) {
    const { runId } = await start("steer " + mode, "--record-wire");
    await status(runId, (s) => s.controlActive && !!s.turnId);
    const response = await cli(["steer", runId], "private-931", "refused");
    assert.equal(response.error.kind, "delivery-unknown");
    if (mode === "exit") assert.equal((await cli(["wait", runId], undefined, 1)).error.kind, "agent-exit");
    else await cli(["stop", runId], undefined, 5);
    assert.equal((await status(runId)).controlActive, false);
    checkPrivate(runId, "private-931");
  }
  assert.equal(frames().filter((frame) => frame.method === "turn/steer").length, 2);
});

test("invalid input never reaches Codex, and a partial batch expires on its original deadline", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  const { runId } = await start("user-input", "--interaction-timeout", "2", "--record-wire");
  const [a, b] = (await status(runId, pending(2))).pending;
  const args = ["answer", runId, a.id];
  await cli([...args, "--debug", "mistaken-argv-735"], undefined, 2);
  await cli(args, "refreshToken=credential-19", 2);
  await cli(args, "x".repeat(8193), 2);
  assert.equal((await cli(args, "in-memory-123")).status, "staged");
  assert.equal((await status(runId)).pending[0].expiresAt, b.expiresAt);
  const result = await cli(["wait", runId], undefined, 4);
  assert.equal(result.questions[0].resolution, "timeout");
  assert.equal(frames().some((frame) => Object.keys(frame.result?.answers ?? {}).length), false);
  checkPrivate(runId, "mistaken-argv-735", "credential-19", "in-memory-123");
});

test("control requires explicit opt-in and never changes unattended policy", async (t) => {
  const { cli, status } = sandbox(t);
  for (const args of [
    ["run", "task", "--interaction-timeout", "4"],
    ["start", "task", "--interactive", "--interaction-timeout", "0"],
    ["run", "task", "--interactive", "--permission-policy", "allow"],
    ["approve"], ["steer"], ["answer", "../x", "y"],
  ]) await cli(args, undefined, "refused");
  assert.equal((await cli(["run", "scenario:approval"])).permissions[0].decidedBy, "policy:allow");
  assert.equal((await cli(["run", "scenario:user-input"])).questions[0].resolution, "unanswered");
  const { runId } = await cli(["start", "scenario:hang", "--timeout", "30"]);
  await status(runId, (s) => Boolean(s.turnId));
  await cli(["steer", runId], "not interactive", "refused");
  await cli(["stop", runId], undefined, 5);
});

test("completed 0.180.0-alpha.5.1 async notification is durable; explicit new turn consumes unique answer once", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  const { runId } = await start("async-terminal", "--mode", "plan", "--record-wire");
  const original = await cli(["wait", runId]);
  const ended = await status(runId, (s) => !s.alive && Boolean(s.result));
  assert.equal(original.state, "completed");
  assert.equal(ended.state, "waiting_for_input");
  assert.equal(ended.turnState, "completed");
  assert.deepEqual(ended.pending, []);
  const [q] = ended.deferredQuestions;
  assert.equal(q.disposition, "awaiting_continuation");
  assert.equal(q.question, "Which fictitious title?");
  assert.equal(q.turnId, original.turnId);
  await cli(["answer", runId, q.id], "fake-choice-239", "refused");
  assert.equal(frames().filter((f) => f.method === "turn/start").length, 1);
  const answers = await Promise.all([
    cli(["continue", runId, q.id], "fake-choice-239", "race"),
    cli(["continue", runId, q.id], "fake-choice-239", "race"),
  ]);
  assert.equal(answers.filter((x) => x.ok).length, 1);
  const continued = answers.find((x) => x.ok);
  assert.equal(continued.sessionId, original.sessionId);
  assert.notEqual(continued.turnId, original.turnId);
  assert.ok(JSON.stringify(continued).includes("CONTINUATION_PROOF_731"));
  assert.equal(frames().filter((f) => f.method === "turn/start").length, 2);
  assert.equal(frames().filter((f) => f.method === "turn/steer").length, 0);
  const final = await status(runId);
  assert.equal(final.continuation.continuationRunId, continued.runId);
  assert.equal(final.continuation.continuationTurnId, continued.turnId);
  checkPrivate(runId, "fake-choice-239");
  checkPrivate(continued.runId, "fake-choice-239");
});

test("inactive-turn rejection preserves question; completion-before-ACK remains non-actionable", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  for (const mode of ["reject", "late"]) {
    const { runId } = await start("async-race " + mode, "--record-wire");
    const live = await status(runId, pending(1));
    const q = live.pending[0];
    await cli(["answer", runId, q.id], "fake-choice-239", "refused");
    await cli(["wait", runId]);
    const ended = await status(runId, (s) => !s.alive && Boolean(s.result));
    assert.equal(ended.deferredQuestions[0].id, q.id);
    assert.equal(ended.deferredQuestions[0].disposition, mode === "reject" ? "awaiting_continuation" : "delivery_unknown");
    await cli(["answer", runId, q.id], "fake-choice-239", "refused");
    if (mode === "late") await cli(["continue", runId, q.id], "fake-choice-239", "refused");
    checkPrivate(runId, "fake-choice-239");
  }
  assert.equal(frames().filter((f) => f.method === "turn/start").length, 2);
  assert.equal(frames().filter((f) => f.method === "turn/steer").length, 2);
  assert.equal(frames().some((f) => f.result?.answers), false);
});

test("active async notification steers exact turn and the unique proof is model output", async (t) => {
  const { cli, start, status, frames, checkPrivate } = sandbox(t);
  const { runId } = await start("async-active", "--record-wire");
  const live = await status(runId, pending(1));
  const ack = await cli(["answer", runId, live.pending[0].id], "fake-choice-239");
  assert.equal(ack.turnId, live.turnId);
  const result = await cli(["wait", runId]);
  assert.ok(JSON.stringify(result).includes("ACTIVE_PROOF_731"));
  assert.deepEqual(result.deferredQuestions, []);
  assert.equal(frames().filter((f) => f.method === "turn/start").length, 1);
  assert.deepEqual(frames().filter((f) => f.method === "turn/steer").map((f) => [f.params.threadId, f.params.expectedTurnId]), [[live.sessionId, live.turnId]]);
  checkPrivate(runId, "fake-choice-239");
});

test("explicit continuation refuses a thread advanced elsewhere before any new turn", async (t) => {
  const { cli, start, status, frames } = sandbox(t);
  const { runId } = await start("async-terminal", "--record-wire");
  const original = await cli(["wait", runId]);
  const ended = await status(runId, (s) => !s.alive && Boolean(s.result));
  await cli(["run", "scenario:echo", "--session", original.sessionId]);
  const [q] = ended.deferredQuestions;
  const rejected = await cli(["continue", runId, q.id], "fake-choice-239", "refused");
  assert.equal(rejected.error.kind, "continuation-unavailable");
  assert.equal(frames().filter((f) => f.method === "turn/start").length, 2);
  assert.equal(frames().filter((f) => f.method === "turn/steer").length, 0);
});

const statExport = "/usr/bin/stat -f %z F1.png";
function probeOptions(cwd, command = statExport) {
  return ["--cwd", cwd, "--mode", "build", "--approvals-reviewer", "user", "--approve-once", command];
}

test("the same probe waits by default, gets one scoped accept, then waits again", { skip: process.platform !== "darwin" }, async (t) => {
  const { cwd, cli, start, frames, checkPrivate } = sandbox(t);
  writeFileSync(join(cwd, "F1.png"), "fake-export");
  const args = probeOptions(cwd);
  const plain = await start("probe", ...args.slice(0, -2));
  const before = await cli(["watch", plain.runId, "--json"]);
  assert.equal(before.pending[0].kind, "approval");
  await cli(["deny", plain.runId, before.pending[0].id]);
  assert.equal((await cli(["wait", plain.runId])).permissions[0].decidedBy, "interactive");

  const { runId, files } = await start("probe repeat", ...args, "--record-wire");
  assert.doesNotMatch(readFileSync(files.request, "utf8"), /F1.png|approveOnce|scope/);
  const after = await cli(["watch", runId, "--json", "--timeout", "5"]);
  assert.equal(after.pending.length, 1, JSON.stringify(after));
  assert.deepEqual(frames().filter((f) => f.result?.decision).map((f) => f.result), [{ decision: "decline" }, { decision: "accept" }]);
  await cli(["deny", runId, after.pending[0].id]);
  const result = await cli(["wait", runId]);
  assert.deepEqual(result.permissions.map((p) => [p.requestId, p.decision, p.decidedBy]), [[0, "allow", "policy:once"], [1, "deny", "interactive"]]);
  assert.ok(result.warnings.some((s) => s.includes("--approve-once")));
  assert.equal((await cli(["watch", runId, "--json"])).approvalWait.count, 1);
  assert.equal(frames().filter((f) => f.result?.decision).length, 3);
  checkPrivate(runId);
});

test("foreground scoped approval needs the exact test artifact and active thread settings", { skip: process.platform !== "darwin" }, async (t) => {
  const { cwd, cli, env } = sandbox(t);
  mkdirSync(join(cwd, "F1.xcresult"));
  const args = ["run", "scenario:probe result", "--interactive", "--interaction-timeout", "1",
    ...probeOptions(cwd, "/usr/bin/stat -f %HT F1.xcresult")];
  const result = await cli(args);
  assert.deepEqual(result.permissions.map((p) => p.decidedBy), ["policy:once"]);
  assert.deepEqual((await cli(["watch", result.runId, "--json"])).approvalWait, { count: 0, cumulativeMs: 0, wallMs: 0 });
  env.FAKE_CODEX_SETTINGS = JSON.stringify({ sandbox: { type: "dangerFullAccess" } });
  const changed = await cli(args, undefined, 4);
  assert.equal(changed.permissions[0].decision, "deny");
});

test("forged argv, swapped files and symlinks stay interactive", { skip: process.platform !== "darwin" }, async (t) => {
  const { cwd, cli, start, frames } = sandbox(t);
  const target = join(cwd, "F1.png");
  writeFileSync(target, "fake-export");
  for (const variant of ["forged", "replaced", "symlink"]) {
    const { runId } = await start(variant === "forged" ? "probe forged" : "probe hold", ...probeOptions(cwd));
    const watch = () => cli(["watch", runId, "--json", "--timeout", "5"]);
    if (variant !== "forged") {
      const [question] = (await watch()).pending;
      const saved = join(cwd, variant + ".png");
      renameSync(target, saved);
      if (variant === "replaced") writeFileSync(target, "replacement");
      else symlinkSync(saved, target);
      await cli(["answer", runId, question.id], "ready");
    }
    const [approval] = (await watch()).pending;
    assert.equal(approval.kind, "approval");
    await cli(["deny", runId, approval.id]);
    assert.equal((await cli(["wait", runId])).permissions[0].decision, "deny");
  }
  assert.equal(frames().some((f) => f.result?.decision === "accept"), false);
});

test("invalid scope never starts a task or echoes the rejected command", async (t) => {
  const { cwd, cli } = sandbox(t);
  writeFileSync(join(cwd, "F1.png"), "fake-export");
  const alias = join(cwd, "alias");
  symlinkSync(cwd, alias);
  const args = probeOptions(cwd);
  for (const options of [
    args, ["--interactive", ...args, "--session", "past"],
    ["--interactive", ...args, "--approve-once", statExport],
    ["--interactive", ...probeOptions(alias)], ["--interactive", ...probeOptions(cwd + "/.")],
    ["--interactive", ...probeOptions(cwd, "sh private-value.sh")],
  ]) {
    const failure = await cli(["start", "scenario:probe", ...options], undefined, 2);
    assert.equal(failure.error.kind, "usage");
    assert.doesNotMatch(JSON.stringify(failure), /private-value/);
  }
  assert.equal((await cli(["list"])).total, 0);
});

test("a scoped probe withdrawn in the turn/start batch sends no decision", { skip: process.platform !== "darwin" }, async (t) => {
  const { cwd, cli, frames } = sandbox(t);
  writeFileSync(join(cwd, "F1.png"), "fake-export");
  const result = await cli(["run", "scenario:probe withdraw", "--interactive", ...probeOptions(cwd)]);
  assert.equal(result.permissions[0].decidedBy, "interactive:withdrawn");
  assert.equal(frames().some((frame) => frame.result?.decision), false);
});

test("approval time counts simultaneous requests once each and excludes question-only time", async (t) => {
  const { cli, start, status, frames } = sandbox(t);
  const { runId } = await start("parallel overlap");
  const s = await status(runId, pending(3));
  const approvals = s.pending.filter(({ kind }) => kind === "approval");
  assert.equal(approvals.length, 2);
  const live = await cli(["watch", runId, "--json"]);
  assert.equal("approvalWait" in live, false);
  await cli(["deny", runId, approvals[1].id]);
  await cli(["deny", runId, approvals[0].id]);
  const [question] = (await cli(["watch", runId, "--json"])).pending;
  assert.equal(question.kind, "userInput");
  await cli(["answer", runId, question.id], "ready");
  const done = await cli(["wait", runId]);
  assert.equal("approvalWait" in done, false);
  assert.equal("approvalWait" in await status(runId), false);
  assert.equal("approvalWait" in await cli(["show", runId]), false);
  const final = await cli(["watch", runId, "--json"]);
  const { count, cumulativeMs, wallMs } = final.approvalWait;
  assert.equal(count, 2);
  assert.ok(wallMs > 0 && cumulativeMs > wallMs && cumulativeMs <= 2 * wallMs + 1);
  assert.deepEqual(await cli(["watch", runId, "--json", "--cursor", final.cursor]), final);
  assert.equal(frames().filter((f) => f.result?.decision).length, count);
});
