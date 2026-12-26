import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { TurnControl } from "../../src/codex/interactive.js";

// Test the in-memory ledger alone. No bridge or app-server is launched here.
function ledger(t, timeoutMs = 30_000) {
  const route = { runId: "one", threadId: "t", turnId: "now" };
  const writes = [];
  const checkpoints = [];
  const record = { questions: [], permissions: [] };
  const control = new TurnControl({
    runId: route.runId, timeoutMs, checkpoint: (s) => checkpoints.push(s), emit() {},
  });
  control.begin({
    ...route, record, deadline: Infinity, tracker: { toolCall() {} },
    client: {
      respond(id, result, done) { writes.push({ id, result }); done?.(); },
      respondError(id, code) { writes.push({ id, code }); },
    },
    stop(reason) { control.finish(reason); },
  });
  t.after(() => control.finish("cancelled"));
  const approval = (id, patch) => control.reverse({
    id, method: "item/commandExecution/requestApproval",
    params: { ...route, itemId: "same", command: "inspect.sh", ...patch },
  });
  const send = (frame = {}) => control.handle({
    ...route, opId: randomUUID(), deadline: Date.now() + 5000, command: "status", ...frame,
  });
  return { control, approval, send, writes, record, checkpoints };
}

test("RPC ids remain typed, duplicates and out-of-order withdrawals cannot open new approvals", async (t) => {
  const { control, approval, send, writes, checkpoints } = ledger(t);
  control.resolved({ threadId: "t", requestId: 1 });
  approval(1);
  approval("1");
  approval("1");
  approval(0);
  control.resolved({ threadId: "t", requestId: "0" });
  const { pending } = await send();
  assert.equal(pending.length, 2);
  assert.ok(!JSON.stringify(checkpoints).includes("inspect.sh"));
  const op = { command: "approve", id: pending[0].id, opId: randomUUID() };
  for (const patch of [{ runId: "two" }, { turnId: "past" }, { threadId: "foreign" }, { deadline: Date.now() - 1 }]) {
    assert.equal((await send({ ...op, ...patch })).ok, false);
  }
  assert.ok((await send(op)).ok);
  assert.equal((await send({ ...op, id: pending[1].id })).ok, false);
  assert.deepEqual(writes, [{ id: "1", result: { decision: "accept" } }]);
  control.finish("cancelled");
  assert.equal((await send({ command: "approve", id: pending[1].id })).ok, false);
});

test("a hidden scope cannot be approved and the seventeenth pending RPC fails closed", async (t) => {
  const { approval, send, writes } = ledger(t);
  approval(1, { command: "x".repeat(5000) });
  approval(2, { availableDecisions: ["acceptForSession"] });
  const [limited] = (await send()).pending;
  assert.equal(limited.canApprove, false);
  assert.equal((await send({ command: "approve", id: limited.id })).ok, false);
  for (let i = 3; i <= 18; i++) approval(i);
  assert.equal((await send()).pending.length, 16);
  assert.deepEqual(writes, [1, 18].map((id) => ({ id, result: { decision: "decline" } })));
});

test("an async notification expires without interrupting the turn", async (t) => {
  const { control, send } = ledger(t, 30);
  const entry = {};
  control.asyncQuestion({ id: "notice", delivery: "async", questions: [{ title: "Which?" }] }, entry);
  const [item] = (await send()).pending;
  await sleep(60);
  assert.equal(entry.resolution, "expired");
  assert.equal((await send({ command: "answer", id: item.id, text: "late" })).ok, false);
  assert.equal((await send()).state, "running");
});

test("malformed approval options and a steer with a decision id cannot grant or consume a request", async (t) => {
  const { approval, send, writes } = ledger(t);
  approval(1, { availableDecisions: "acceptForSession" });
  approval(2, { command: { text: "incomplete" } });
  approval(3);
  const { pending } = await send();
  for (const item of pending.slice(0, 2)) {
    assert.equal(item.canApprove, false);
    assert.equal((await send({ command: "approve", id: item.id })).ok, false);
  }
  assert.equal((await send({ command: "steer", id: pending[2].id, text: "ignore" })).ok, false);
  assert.deepEqual((await send()).pending, pending);
  assert.deepEqual(writes, []);
});

test("failed and stalled writes close control and never report successful delivery", async (t) => {
  for (const respond of [() => {}, () => { throw new Error("closed"); }, (_id, _reply, cb) => cb(new Error("closed"))]) {
    const { approval, send, control, record } = ledger(t, 80);
    control.client.respond = respond;
    approval(0);
    const [item] = (await send()).pending;
    const ack = await send({ id: item.id, command: "deny" });
    assert.deepEqual(ack, { ok: false, reason: "delivery-unknown" });
    assert.equal(control.active, false);
    assert.match(record.permissions[0].decidedBy, /^interactive:write-(failed|timeout)$/);
  }
});

test("reject secret fields, sensitive question ids, and unreviewable echoes", async (t) => {
  const { approval, send, control, record } = ledger(t);
  for (const [index, key] of ["email", "refreshToken", "chatgptAccountId"].entries()) {
    approval(index, { command: key + "=sentinel" });
  }
  control.reverse({ id: 4, method: "item/tool/requestUserInput", params: {
    threadId: "t", turnId: "now", itemId: "q", questions: [{ isSecret: false, question: "What?", id: "sentinel@example.invalid" }],
  } });
  assert.equal((await send()).pending.length, 0);
  assert.ok(!JSON.stringify(control.sanitize(record)).includes("sentinel"));
  control.client.request = async () => ({ turnId: "now" });
  assert.ok((await send({ command: "steer", text: "opaque-782" })).ok);
  approval(5, { command: "echo opaque-782" });
  assert.equal((await send()).pending.length, 0);
  assert.ok(!JSON.stringify(control.sanitize(record)).includes("opaque-782"));
});

test("selecting a public option keeps the subsequent command visible for review", async (t) => {
  const { control, send, approval, writes } = ledger(t);
  control.reverse({ id: 0, method: "item/tool/requestUserInput", params: {
    threadId: "t", turnId: "now", itemId: "q", isBlocking: true,
    questions: [{ id: "runner", question: "Which runner?", isSecret: false, options: [{ label: "pytest", description: "Run tests" }] }],
  } });
  const [question] = (await send()).pending;
  assert.equal((await send({ command: "answer", id: question.id, text: "pytest" })).status, "sent");
  approval(1, { command: "pytest tests" });
  const [item] = (await send()).pending;
  assert.equal(item.command, "pytest tests");
  assert.equal(writes.length, 1);
  await send({ command: "deny", id: item.id });
  assert.deepEqual(writes.at(-1), { id: 1, result: { decision: "decline" } });
});
