import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRequest } from "../../src/bridge.js";
import { createScope, matchesScope } from "../../src/codex/scoped-approval.js";
import { TurnControl } from "../../src/codex/interactive.js";
import { createItemTracker } from "../../src/codex/items.js";

const mac = { skip: process.platform !== "darwin" };
const command = "/usr/bin/stat -f %z Export.png";
function workspace(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "bridge-scope-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { mode: 0o700 });
  writeFileSync(join(cwd, "Export.png"), "synthetic", { mode: 0o600 });
  return cwd;
}

function probe(cwd) {
  const route = { threadId: "thread", turnId: "turn", startedAtMs: Date.now() };
  const input = { command, cwd, commandActions: [{ type: "unknown", command }] };
  const item = {
    ...input, type: "commandExecution", id: "item", startedAtMs: route.startedAtMs, completedAtMs: null,
    source: "agent", status: "inProgress", pluginId: null, scriptPath: null, processId: null,
    aggregatedOutput: null, exitCode: null, durationMs: null,
  };
  const params = {
    ...route, ...input, itemId: item.id, kind: "command", environmentId: "local",
    proposedExecpolicyAmendment: command.split(" "), availableDecisions: ["accept", "cancel"],
  };
  return { start: { ...route, item }, message: { id: 0, method: "item/commandExecution/requestApproval", params } };
}

test("no operator can turn a script, shell expression or unrelated command into an artifact probe", (t) => {
  const cwd = workspace(t);
  assert.throws(() => validateRequest({ text: "task", cwd, approveOnce: command }), { kind: "usage" });
  writeFileSync(join(cwd, "test.sh"), "exit 0");
  for (const unsafe of [
    "sh test.sh", "./test.sh", "npm test", "/usr/bin/xcrun simctl delete all", "git push --force",
    "codesign -s key Export.png", "deploy", "cat .env", "security find-generic-password", "rm Export.png",
    ...[" | cat", " && other", "; other", " <file", " >file", " $(other)", " `other`", "\nother", "\n", " &"].map((s) => command + s),
    ...["../Export.png", "./Export.png", "-L.png", ".env", "a b.png", "*.png", "a\\b.png", "a$(id).png"].map((s) => "/usr/bin/stat -f %z " + s),
  ]) assert.throws(() => createScope(cwd, unsafe), { kind: "usage" });
});

test("a single matching display string, reason or amendment cannot authorize a different operation", mac, (t) => {
  const cwd = workspace(t);
  const scope = createScope(cwd, command);
  const { start, message } = probe(cwd);
  const { params } = message;
  assert.equal(matchesScope(scope, message, start), true);
  for (const patch of [
    { command: command + "; other" }, { cwd: cwd + "/." }, { cwd: "../workspace" }, { kind: "humanCommand" },
    { kind: "writeStdin" }, { environmentId: "remote" }, { reason: command }, { grantRoot: "/" },
    { startedAtMs: 1 }, { turnId: "old" }, { threadId: "foreign" }, { itemId: "other" },
    { proposedExecpolicyAmendment: ["/bin/zsh", "-lc", command] }, { availableDecisions: ["acceptForSession"] },
    { commandActions: [{ type: "unknown", command: "other" }] }, { networkApprovalContext: {} },
    { additionalPermissions: { network: { enabled: true } } }, { unknown: true },
  ]) assert.equal(matchesScope(scope, { ...message, params: { ...params, ...patch } }, start), false, JSON.stringify(patch));
  for (const patch of [{ command: "other" }, { scriptPath: "test.sh" }, { cwd: "/" }, { status: "completed" }]) {
    assert.equal(matchesScope(scope, message, { ...start, item: { ...start.item, ...patch } }), false);
  }
  assert.equal(matchesScope(scope, { ...message, method: "item/fileChange/requestApproval" }, start), false);
});

test("scope rejects hard links, executables, writable exports and workspace replacement", mac, (t) => {
  const cwd = workspace(t);
  const scope = createScope(cwd, command);
  const file = join(cwd, "Export.png");
  const { message, start } = probe(cwd);
  for (const mode of [0o700, 0o622]) {
    chmodSync(file, mode);
    assert.equal(matchesScope(scope, message, start), false);
  }
  chmodSync(file, 0o600);
  linkSync(file, join(cwd, "other.png"));
  assert.throws(() => createScope(cwd, command), { kind: "usage" });
  unlinkSync(join(cwd, "other.png"));
  const moved = cwd + "-old";
  renameSync(cwd, moved);
  mkdirSync(cwd);
  renameSync(join(moved, "Export.png"), file);
  assert.equal(matchesScope(scope, message, start), false);
  renameSync(cwd, moved + "-new");
  symlinkSync(moved + "-new", cwd);
  assert.throws(() => createScope(cwd, command), { kind: "usage" });
  assert.equal(matchesScope(scope, message, start), false);
});

test("stale routes, expiry, withdrawals and repeated item ids never produce a second decision", mac, async (t) => {
  const cwd = workspace(t);
  for (const variant of ["ok", "late", "expired", "withdraw", "end", "complete", "resolved", "finished", "duplicate", "wrong-turn", "retry", "output", "write-error"]) {
    const replies = [];
    const record = { permissions: [] };
    const control = new TurnControl({ runId: "run", scope: createScope(cwd, command), timeoutMs: 5000, emit() {}, checkpoint() {} });
    const tracker = createItemTracker();
    const { start, message } = probe(cwd);
    const { item, threadId, turnId } = start;
    const client = {
      respond(id, result, done) { replies.push([id, result.decision]); done?.(variant === "write-error" ? new Error() : null); },
      respondError() {},
    };
    control.begin({ threadId, turnId, tracker, record, client, scopeCwd: cwd,
      deadline: variant === "expired" ? Date.now() - 1 : Infinity, stop: (reason) => control.finish(reason) });
    tracker.start(item, start);
    if (variant === "resolved") control.resolved({ threadId, requestId: 0 });
    if (variant === "finished") tracker.complete(item);
    if (variant === "duplicate") tracker.start(item, start);
    if (variant === "wrong-turn") message.params.turnId = "past";
    if (variant === "retry") control.reverse({ ...message, id: "first", params: { ...message.params, reason: "elevation" } });
    if (variant === "output") tracker.delta(item.id, "already started");
    const sent = control.reverse(message, Date.now() - (variant === "late" ? 6000 : 0));
    if (variant === "withdraw") control.resolved({ threadId, requestId: 0 });
    if (variant === "end") control.finish("completed");
    if (variant === "complete") tracker.complete(item);
    await sent;
    if (variant === "late") assert.equal(control.active, false);
    control.reverse(message);
    control.finish("cancelled");
    assert.deepEqual(replies, ["ok", "write-error"].includes(variant) ? [[0, "accept"]] : variant === "late" ? [[0, "decline"]] : [], variant);
    if (variant === "write-error") assert.equal(record.permissions[0].decidedBy, "policy:once:write-failed");
  }
});
