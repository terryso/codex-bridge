import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRunId } from "../../src/runs.js";
import { listenControl, sendControl } from "../../src/control-socket.js";

test("control endpoints are exclusive, check ownership before sending, and close cleanly", async (t) => {
  const runId = createRunId();
  const dir = `/tmp/codex-bridge-${process.getuid()}-${runId}`;
  const seen = [];
  const close = await listenControl(runId, ({ opId }) => {
    seen.push(opId);
    return { ok: true };
  });
  try {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(`${dir}/ipc`).mode & 0o777, 0o600);
    await assert.rejects(listenControl(runId, () => {}), { code: "EEXIST" });
    await assert.rejects(sendControl({ runId: "../bad" }), { kind: "control-unavailable" });
    chmodSync(dir, 0o755);
    await assert.rejects(sendControl({ runId }), { kind: "control-unavailable" });
    chmodSync(dir, 0o700);
    const replies = await Promise.all([sendControl({ runId }), sendControl({ runId })]);
    assert.equal(new Set(seen).size, 2);
    assert.equal(seen.length, 2);
    for (const reply of replies) assert.ok(reply.ok && seen.includes(reply.opId));
    await assert.rejects(sendControl({ runId, text: "x".repeat(65536) }), { kind: "control-unavailable" });
    assert.equal(seen.length, 2);
  } finally {
    await close();
  }
  assert.equal(existsSync(dir), false);
  await assert.rejects(sendControl({ runId }), { kind: "control-unavailable" });
});
