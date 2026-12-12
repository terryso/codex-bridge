// End-to-end tests: these start real Codex tasks through the real launcher, so they need a Codex (the
// one bundled with the desktop app, or the codex CLI), an account signed in to it, and they spend the
// ChatGPT plan's quota.
//
//   CODEX_BRIDGE_E2E=1 npm run test:e2e
//
// Every call runs with a clean environment: Node.js for the launcher, the user's HOME (where Codex
// keeps its login and its configuration), and a bridge home of its own under the temporary directory.
// That is how an external launcher such as another agent invokes the bridge.
//
// What one run of this file spends: 17 real tasks, each a small one (the calls that start a task, counted
// in this file). What a turn costs was not kept for these runs; the one measured turn is in
// docs/protocol.md §14. Every task leaves a thread, and the `sessions` case asserts that the bridge lists them.
//
// What is asserted about Codex is what was measured once by hand; the record of each measurement is in
// docs/protocol.md, and the assertions say so where it can surprise.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP = process.env.CODEX_BRIDGE_E2E === "1" ? false : "set CODEX_BRIDGE_E2E=1 to run (starts real Codex tasks and spends the ChatGPT plan's quota)";

const BIN = fileURLToPath(new URL("../../bin/codex-bridge", import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), "codex-bridge-e2e-"));
const HOME = join(ROOT, "bridge-home");
const WS = join(ROOT, "repo");
mkdirSync(WS, { recursive: true });

const opts = { skip: SKIP, timeout: 420_000 };

/** The environment of an external launcher. Nothing of this shell is in it. */
const CLEAN_ENV = {
  HOME: homedir(),
  USER: process.env.USER,
  LOGNAME: process.env.LOGNAME,
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  TMPDIR: process.env.TMPDIR,
  LANG: "en_US.UTF-8",
  CODEX_BRIDGE_HOME: HOME,
};

function bridge(args, { cwd = WS, input, env = {}, timeoutMs = 400_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, env: { ...CLEAN_ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    // Never leave stdin open: the bridge does not read it unless asked to.
    child.stdin.end(input);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) });
    });
  });
}

const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

/**
 * An account's email or id, or a credential, as it would look in a record of the bridge. The test must
 * not hold the real values, so they are matched by shape. A value the bridge replaced before writing
 * (`"<redacted>"`, for the wire dump) is not a leak.
 */
const IDENTIFIER = /"(?:email|userId|accessToken|refreshToken|chatgptAccountId|accountId)"\s*:\s*"(?!<redacted>")[^"]+"|[\w.+-]+@[\w-]+\.[\w-]+/;
const textOf = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
/** Every file a run left, and whether one of them names an account or carries a credential. */
function leakedIdentifier(result) {
  const dir = result.files.dir;
  for (const name of readdirSync(dir)) {
    if (IDENTIFIER.test(textOf(join(dir, name)))) return name;
  }
  return null;
}
/** A record is for its owner alone: the run's directory is 0700 and every file in it 0600. */
function openModes(result) {
  const dir = result.files.dir;
  return [statSync(dir).mode & 0o777, ...readdirSync(dir).map((name) => statSync(join(dir, name)).mode & 0o777)];
}

const HELLO =
  "Using shell commands only, create a file named hello.py in the current directory containing one line of Python that prints hello, then run it with python3 and tell me its output in one sentence.";
const OK = "Reply with the single word OK. Do not use any tool.";
/** Long enough to be stopped or to time out, and a real command: it has a process that can be looked for. */
const LONG =
  "Run the shell command `sleep 45` in the foreground and wait until it has finished. Do not run it in the background, do not shorten it, and do nothing else beforehand. When it has finished, reply with the single word done.";
const isRunId = (value) => /^\d{8}-\d{6}-[0-9a-f]{6}$/.test(value);
const toolNames = (result) => [...new Set(result.toolCalls.map((call) => call.tool))].sort();

test.after(() => rmSync(ROOT, { recursive: true, force: true }));

let sessionId = null;

test("doctor passes in a clean environment and leaves no thread behind", opts, async (t) => {
  const nowhere = join(ROOT, "doctor-cwd");
  mkdirSync(nowhere);
  const run = await bridge(["doctor"], { cwd: nowhere });
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const report = run.json();
  t.diagnostic(`codex ${report.environment.version} from ${report.environment.source}`);
  assert.equal(report.ok, true);
  assert.deepEqual(report.problems, []);
  assert.equal(report.environment.found, true);
  assert.match(report.environment.version, /^\d+\.\d+\.\d+/);
  assert.ok(["env", "app-bundle", "path", "known-path"].includes(report.environment.source), report.environment.source);
  assert.equal(report.probe.ok, true);
  // The type of the account and nothing else of it.
  assert.ok(["chatgpt", "apiKey"].includes(report.probe.account.authMode), JSON.stringify(report.probe.account));
  assert.deepEqual(Object.keys(report.probe.account).sort(), ["authMode", "planType", "requiresOpenaiAuth"]);
  assert.equal(report.probe.model.known, true, `the default model is not one this Codex lists: ${JSON.stringify(report.probe.model)}`);
  assert.ok(report.probe.model.id && report.probe.model.models.includes(report.probe.model.id));
  assert.equal(IDENTIFIER.test(run.stdout), false, "the report names no account");

  // No model was called and no thread was left: the one doctor opens is ephemeral (docs/protocol.md §9).
  const listed = await bridge(["sessions", "--cwd", nowhere]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(listed.json().sessions, []);

  const offline = await bridge(["doctor", "--no-probe"]);
  assert.equal(offline.code, 0);
  assert.equal(offline.json().probe, null);
});

test("run: a new thread executes a task with a tool and returns one structured result", opts, async () => {
  const run = await bridge(["run", HELLO, "--cwd", WS]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.equal(result.schema, "codex-bridge/run-result/1");
  assert.deepEqual([result.state, result.ok, result.resultType, result.exitCode], ["completed", true, "success", 0]);
  assert.match(result.response, /hello/i);
  assert.deepEqual([result.mode, result.permissionMode, result.planMode, result.effectiveMode], ["guarded", "guarded", false, "guarded"]);
  assert.deepEqual([result.approvalPolicy, result.sandbox.type], ["on-request", "workspaceWrite"]);
  assert.deepEqual([result.continuedSession, result.cwd, result.turnCount], [false, WS, 1]);
  assert.ok(isRunId(result.runId));
  assert.equal(typeof result.turnId, "string");
  assert.equal(typeof result.sessionId, "string");
  assert.equal(result.title, "", "a thread this run started has no name yet");
  assert.ok(result.model.providerId && result.model.modelId, JSON.stringify(result.model));
  assert.equal(typeof result.model.options.reasoningLevel, "string");
  assert.ok(result.durationMs > 0);
  // One turn is at least two model requests: one before the command, one for the answer.
  assert.ok(result.usage.modelRequestCount >= 2, JSON.stringify(result.usage));
  assert.ok(result.usage.inputTokens > 0 && result.usage.outputTokens > 0 && result.usage.totalTokens >= result.usage.inputTokens);
  assert.deepEqual(["login", "api-key"].slice(0, result.credentialSources.length), result.credentialSources, JSON.stringify(result.credentialSources));
  assert.equal(result.subagentUsage, null);
  // Measured each time: the file is written by a shell command, and there is no fileChange item for it.
  assert.ok(result.toolCalls.length >= 1, JSON.stringify(result.toolCalls));
  assert.deepEqual(toolNames(result), ["shell"]);
  assert.ok(result.toolCalls.every((call) => call.status === "completed" && call.title && call.input?.command && call.agentType === null));
  assert.equal(result.fileChanges.length, 1, JSON.stringify(result.fileChanges));
  const [change] = result.fileChanges;
  assert.deepEqual([change.path, change.additions > 0, change.deletions, change.binary, change.toolNames], [join(WS, "hello.py"), true, 0, false, []]);
  assert.equal(existsSync(join(WS, "hello.py")), true, "the task really changed the workspace");
  // A command inside the workspace needs no approval under on-request. If Codex asked for one anyway,
  // it was the bridge's policy that answered, and the record says so.
  assert.ok(result.permissions.every((entry) => entry.toolName === "shell" && entry.decidedBy === "policy:allow"), JSON.stringify(result.permissions));
  assert.deepEqual(result.hostRequestsNotServed, []);
  // The reviewer is the user's own configuration, and the result says which one is at work.
  assert.ok(["user", "auto_review", "guardian_subagent"].includes(result.approvalsReviewer), String(result.approvalsReviewer));
  const reviewerWarnings = result.warnings.filter((warning) => /approvalsReviewer is "/.test(warning));
  assert.equal(reviewerWarnings.length, result.approvalsReviewer === "user" ? 0 : 1, result.warnings.join("\n"));
  assert.equal("transcript" in result, false, "run prints the result without the transcript");

  // Everything needed to audit the run is on disk, and for its owner alone.
  for (const file of ["request", "status", "events", "result", "log"]) assert.ok(existsSync(result.files[file]), file);
  assert.equal(result.files.wire, undefined);
  assert.deepEqual([openModes(result)[0], openModes(result).slice(1).filter((mode) => mode !== 0o600)], [0o700, []]);
  assert.equal(leakedIdentifier(result), null, "no record names an account");
  const shown = (await bridge(["show", result.runId])).json();
  assert.ok(shown.transcript.length >= 3, JSON.stringify(shown.transcript.map((entry) => entry.type)));
  assert.ok(shown.transcript.some((entry) => entry.type === "userMessage" && entry.text.includes("hello.py")));
  assert.ok(shown.transcript.some((entry) => entry.type === "agentMessage" && entry.phase === "final_answer"));
  const log = await bridge(["log", result.runId]);
  assert.match(log.stdout, /session \S+ created · mode guarded · model \S+\/\S+/);
  assert.match(log.stdout, /done in [\d.]+ s · \d+ tool calls? · 1 file changed · [\d,]+ tokens/);
  const events = textOf(result.files.events)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.type === "session" && event.effectiveMode === "guarded"));
  const list = (await bridge(["list"])).json();
  assert.equal(list.runs[0].runId, result.runId);
  assert.equal(list.runs[0].hasResult, true);
  sessionId = result.sessionId;
});

test("run --session: a later process continues the same thread with its context", opts, async () => {
  assert.ok(sessionId, "depends on the previous test");
  const run = await bridge(["run", "What is the name of the script file you created a moment ago? Answer with the file name only.", "--cwd", WS, "--session", sessionId]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.deepEqual([result.sessionId, result.continuedSession, result.mode, result.turnCount], [sessionId, true, null, 1]);
  // No mode was asked for, so the thread runs in guarded, as a new thread would. A resume is never bare:
  // that does not give a thread its own settings (measured, docs/protocol.md §9).
  assert.deepEqual([result.permissionMode, result.planMode, result.effectiveMode], ["guarded", false, "guarded"]);
  assert.equal(result.sandbox.type, "workspaceWrite");
  assert.equal(result.title.includes("hello.py"), true, result.title, "a thread's preview is its first message");
  assert.match(result.response, /hello\.py/);
  assert.equal(existsSync(join(WS, "hello.py")), true);
});

test("plan mode: the plan is the answer, plan stays with the thread, and a mode ends it", opts, async () => {
  const planned = await bridge([
    "run",
    "I would like to add a script goodbye.py in the current directory that prints goodbye. Give me a short implementation plan (at most 3 steps). Do not create any file.",
    "--cwd",
    WS,
    "--mode",
    "plan",
  ]);
  assert.equal(planned.code, 0, planned.stderr || planned.stdout);
  const result = planned.json();
  assert.deepEqual([result.state, result.planMode, result.effectiveMode, result.permissionMode, result.mode], ["completed", true, "plan", "plan", "plan"]);
  assert.deepEqual([result.approvalPolicy, result.sandbox.type], ["on-request", "readOnly"]);
  assert.match(planned.stderr, /mode plan \(read-only; approval policy on-request, sandbox read-only\)/);
  assert.ok(result.response.length > 10, "the plan is the answer: a plan turn has no final message");
  assert.deepEqual(result.fileChanges, []);
  assert.equal(existsSync(join(WS, "goodbye.py")), false, "plan mode must not write files");
  assert.deepEqual(result.permissions, [], "plan with read-only asked for nothing (measured)");

  // A thread that planned once plans every later turn, the first one after a resume too (docs/protocol.md §6).
  const again = await bridge(["run", "In one sentence, restate the first step of the plan you just gave. Do not carry it out.", "--cwd", WS, "--session", result.sessionId]);
  assert.equal(again.code, 0, again.stderr || again.stdout);
  const continued = again.json();
  assert.deepEqual([continued.sessionId, continued.planMode, continued.effectiveMode, continued.mode], [result.sessionId, true, "plan", null]);
  assert.match(continued.warnings.join("\n"), /The resumed thread is in Codex's plan mode, so its turns plan instead of changing files\./);
  assert.match(again.stderr, /mode plan \(read-only; approval policy on-request, sandbox read-only\)/);
  assert.equal(existsSync(join(WS, "goodbye.py")), false);

  // A mode is honored on that thread: the turn says "default" (measured), so this run can change files.
  const out = await bridge([
    "run",
    "Carry out your plan: create goodbye.py in the current directory exactly as planned, run it with python3, and tell me its output in one sentence.",
    "--cwd",
    WS,
    "--session",
    result.sessionId,
    "--mode",
    "guarded",
  ]);
  assert.equal(out.code, 0, out.stderr || out.stdout);
  const implemented = out.json();
  assert.deepEqual([implemented.planMode, implemented.effectiveMode, implemented.permissionMode, implemented.mode], [false, "guarded", "guarded", "guarded"]);
  assert.equal(implemented.sandbox.type, "workspaceWrite");
  assert.match(implemented.warnings.join("\n"), /The resumed thread was in Codex's plan mode\. Mode "guarded" runs this turn out of it, and Codex keeps the thread out of plan mode\./);
  assert.equal(existsSync(join(WS, "goodbye.py")), true, "the mode ended plan mode, so the task ran");
  assert.ok(implemented.fileChanges.some((change) => change.path === join(WS, "goodbye.py")), JSON.stringify(implemented.fileChanges));
  assert.match(implemented.response, /goodbye/i);

  // And the thread stays out of plan mode (measured, §6). Like every continued thread without a mode, it now
  // runs in guarded.
  const later = await bridge(["run", "In one sentence, which file did you just create? Do not run any command.", "--cwd", WS, "--session", result.sessionId]);
  assert.equal(later.code, 0, later.stderr || later.stdout);
  const after = later.json();
  assert.deepEqual([after.planMode, after.effectiveMode, after.permissionMode, after.mode, after.sandbox.type], [false, "guarded", "guarded", null, "workspaceWrite"]);
  assert.equal(after.warnings.some((warning) => /plan mode/.test(warning)), false, after.warnings.join("\n"));
  assert.match(after.response, /goodbye\.py/);
});

test("start / status / log / wait: a task runs in the background and survives its launcher", opts, async () => {
  const started = await bridge(["start", "Create a file named background.txt in the current directory containing the single line from background, then confirm in one sentence.", "--cwd", WS]);
  assert.equal(started.code, 0, started.stderr || started.stdout);
  const { runId, next } = started.json();
  assert.ok(isRunId(runId));
  assert.deepEqual([typeof started.json().state, started.json().sessionId, typeof started.json().pid], ["string", null, "number"]);
  assert.ok(["starting", "running"].includes(started.json().state));

  // The launcher has already exited; poll until the task is done.
  let status;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    status = (await bridge(["status", runId])).json();
    if (status.result || !status.alive) break;
    await sleep(1000);
  }
  assert.ok(status.result, `the background task did not finish in time: ${JSON.stringify({ state: status.state, progress: status.progress })}`);
  assert.deepEqual([status.state, status.alive], ["completed", false]);
  assert.ok(status.progress.length > 0 && status.progress.length <= 15);
  assert.equal(status.result.state, "completed");

  const waited = await bridge(["wait", runId]);
  assert.equal(waited.code, 0);
  const result = waited.json();
  assert.equal(result.runId, runId);
  assert.equal(result.sessionId, status.sessionId);
  assert.equal(existsSync(join(WS, "background.txt")), true);
  assert.match(readFileSync(result.files.log, "utf8"), /done in /);
  const events = textOf(result.files.events);
  assert.match(events, /"type":"session"/);
  assert.equal(leakedIdentifier(result), null);
  assert.deepEqual([openModes(result)[0], openModes(result).slice(1).filter((mode) => mode !== 0o600)], [0o700, []]);
  // `wait` without an id means the latest run.
  assert.equal((await bridge(["wait"])).json().runId, runId);
  assert.equal(next.wait, `codex-bridge wait ${runId}`);
  const followed = await bridge(["log", runId, "--tail", "3"]);
  assert.equal(followed.stdout.trim().split("\n").length, 3, followed.stdout);
});

/** The processes on this machine that run the long command. Compared before and after, since another one may exist. */
const sleepers = () => {
  try {
    return execFileSync("/usr/bin/pgrep", ["-f", "sleep 45"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
};

test("stop: the turn ends as cancelled, with the running command interrupted and gone", opts, async () => {
  const before = new Set(sleepers());
  const started = await bridge(["start", LONG, "--cwd", WS, "--quiet"]);
  const { runId } = started.json();
  // Wait until Codex is actually inside the long command.
  let sawTool = false;
  let status;
  for (let attempt = 0; attempt < 240 && !sawTool; attempt += 1) {
    status = (await bridge(["status", runId])).json();
    sawTool = (status.progress ?? []).some((line) => /▶ shell:/.test(line.line));
    if (!sawTool) {
      assert.equal(Boolean(status.result), false, `the long task ended by itself: ${JSON.stringify(status.result?.response)}`);
      await sleep(1000);
    }
  }
  assert.equal(sawTool, true, "the long-running command never started");

  const stopped = await bridge(["stop", runId]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  const result = stopped.json();
  assert.deepEqual([result.state, result.resultType, result.ok, result.stopReason, result.exitCode], ["stopped", "cancelled", false, "stopped", 5]);
  // Measured: a command that is running when the turn is interrupted gets no item/completed, and the
  // bridge reports it as interrupted.
  assert.ok(result.toolCalls.some((call) => call.tool === "shell" && call.status === "interrupted"), JSON.stringify(result.toolCalls.map((call) => [call.tool, call.status])));
  assert.equal((await bridge(["status", runId])).json().alive, false, "the worker is gone");
  // Stopping something that already finished just returns its result.
  assert.equal((await bridge(["stop", runId])).json().runId, runId);
  assert.equal((await bridge(["wait", runId])).code, 5);
  // Measured: the interrupted command's process is gone.
  let left = [];
  for (let attempt = 0; attempt < 15; attempt += 1) {
    left = sleepers().filter((pid) => !before.has(pid));
    if (left.length === 0) break;
    await sleep(1000);
  }
  assert.deepEqual(left, [], `the interrupted command is still running (pids ${left.join(", ")})`);
});

test("stop right after start: a stop that lands before the turn begins is honored", opts, async () => {
  // No waiting on purpose: `start` returns as soon as the worker is spawned.
  const started = await bridge(["start", LONG, "--cwd", WS, "--quiet"]);
  const { runId } = started.json();
  const askedAt = Date.now();
  const stopped = await bridge(["stop", runId]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  const result = stopped.json();
  assert.deepEqual([result.state, result.resultType, result.ok], ["stopped", "cancelled", false]);
  assert.ok(Date.now() - askedAt < 20_000, "a stop is honored promptly, not after the 30 s kill");
  assert.equal((await bridge(["status", runId])).json().alive, false, "the worker is gone");
});

test("a task that `run` started in its own process is seen by status and wait, and stopped by stop", opts, async () => {
  // `run` records its own pid, and that process is not the worker `start` launches.
  const child = spawn(BIN, ["run", LONG, "--cwd", WS, "--compact", "--quiet"], { cwd: WS, env: CLEAN_ENV, stdio: ["ignore", "pipe", "pipe"] });
  let runOut = "";
  child.stdout.on("data", (chunk) => (runOut += chunk));
  const exited = new Promise((settle) => child.once("close", settle));
  let runId = null;
  for (let attempt = 0; attempt < 40 && runId === null; attempt += 1) {
    const latest = (await bridge(["list", "--limit", "1"])).json().runs[0];
    if (latest?.state === "running") runId = latest.runId;
    else await sleep(500);
  }
  assert.ok(runId, "the run showed up as running");

  assert.equal((await bridge(["status", runId, "--compact"])).json().alive, true, "status sees the process that `run` started");

  const waited = await bridge(["wait", runId, "--timeout", "1", "--compact"]);
  assert.equal(waited.code, 4, waited.stderr || waited.stdout);
  assert.equal(waited.json().error.kind, "timeout");
  assert.match(waited.json().hint, /The run was not stopped\. Call wait again/);
  assert.equal((await bridge(["status", runId, "--compact"])).json().state, "running", "and the record was left alone");

  const stopped = await bridge(["stop", runId, "--compact"]);
  assert.equal(stopped.code, 5, stopped.stderr || stopped.stdout);
  assert.equal(stopped.json().resultType, "cancelled", "the result is the run's own, not a document stop wrote");
  assert.equal(await exited, 5);
  assert.equal(JSON.parse(runOut).runId, runId, "`run` prints the same result");
});

test("run --timeout: a task that runs too long is stopped and reported as a timeout", opts, async () => {
  const run = await bridge(["run", LONG, "--cwd", WS, "--timeout", "30"]);
  assert.equal(run.code, 4, run.stderr || run.stdout);
  const result = run.json();
  assert.deepEqual([result.state, result.resultType, result.ok, result.stopReason, result.exitCode], ["timeout", "cancelled", false, "timeout", 4]);
  assert.match(run.stderr, /timeout after 30 s — stopping the task/);
});

test("build mode with the bridge as reviewer: a refused approval is recorded and the turn goes on; allow approves it", opts, async () => {
  const denied = await bridge([
    "run",
    "Create a file named denied.txt in the current directory containing the single word nope, by running a shell command. If you are not given permission to run it, do not try any other way and do not use any other tool: tell me in one sentence that you could not create it.",
    "--cwd",
    WS,
    "--mode",
    "build",
    "--permission-policy",
    "deny",
    "--approvals-reviewer",
    "user",
  ]);
  assert.equal(denied.code, 0, denied.stderr || denied.stdout);
  const refused = denied.json();
  assert.deepEqual([refused.permissionMode, refused.approvalPolicy, refused.approvalsReviewer], ["build", "untrusted", "user"]);
  // Measured: under untrusted an ordinary command in the workspace is asked first.
  assert.ok(refused.permissions.length >= 1, JSON.stringify(refused));
  assert.ok(refused.permissions.every((entry) => entry.toolName === "shell" && entry.decision === "deny" && entry.decidedBy === "policy:deny" && entry.command), JSON.stringify(refused.permissions));
  assert.ok(refused.toolCalls.some((call) => call.status === "declined"), JSON.stringify(refused.toolCalls.map((call) => [call.tool, call.status])));
  assert.equal(existsSync(join(WS, "denied.txt")), false);
  assert.match(denied.stderr, /permission DENIED: shell — via policy:deny/);
  // The turn still ends with exit code 0, so the refusal is repeated at the top level.
  assert.match(refused.warnings.join("\n"), /nobody could give it, so (it|they) (was|were) refused\..*Refused: shell: .*denied\.txt/);

  const allowed = await bridge([
    "run",
    "Create a file named allowed.txt in the current directory containing the single word yes, by running a shell command, then confirm in one sentence.",
    "--cwd",
    WS,
    "--mode",
    "build",
    "--approvals-reviewer",
    "user",
  ]);
  assert.equal(allowed.code, 0, allowed.stderr || allowed.stdout);
  const approved = allowed.json();
  assert.equal(approved.permissionMode, "build");
  assert.ok(approved.permissions.length >= 1, JSON.stringify(approved));
  assert.ok(approved.permissions.every((entry) => entry.decision === "allow" && entry.decidedBy === "policy:allow"), JSON.stringify(approved.permissions));
  assert.match(approved.warnings.join("\n"), /the policy \(allow\) approved (it|them) without a person\..*Approved: shell: /);
  assert.equal(existsSync(join(WS, "allowed.txt")), true);
  assert.equal(approved.warnings.some((warning) => /approvalsReviewer is "/.test(warning)), false, "the bridge is the reviewer here, so there is nothing to warn about");
});

test("yolo: no sandbox and no approval, and the result says so", opts, async () => {
  const run = await bridge([
    "run",
    "Run this exact shell command in the current directory: printf 'ok\\n' > yolo.txt && cat yolo.txt. Then reply with the command's output only.",
    "--cwd",
    WS,
    "--mode",
    "yolo",
  ]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const result = run.json();
  assert.deepEqual([result.mode, result.permissionMode, result.effectiveMode, result.approvalPolicy, result.sandbox.type], ["yolo", "yolo", "yolo", "never", "dangerFullAccess"]);
  assert.deepEqual(result.permissions, []);
  assert.equal(existsSync(join(WS, "yolo.txt")), true);
  assert.match(result.response, /ok/);
});

test("--quiet, --compact and --record-wire: one line on stdout, nothing on stderr, and no account in any record", opts, async () => {
  const run = await bridge(["run", OK, "--cwd", WS, "--quiet", "--compact", "--record-wire"]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout.trimEnd().split("\n").length, 1, run.stdout);
  const result = run.json();
  assert.equal(result.state, "completed");
  assert.match(result.response, /\bOK\b/);
  assert.ok(existsSync(result.files.wire), JSON.stringify(result.files));
  const wire = textOf(result.files.wire);
  // What the bridge sends carries a `jsonrpc` member (src/protocol.js); what Codex sends does not.
  assert.match(wire, /"dir":"out","jsonrpc":"2\.0","id":\d+,"method":"initialize"/);
  assert.match(wire, /"method":"turn\/start"/);
  assert.match(wire, /"method":"turn\/completed"/);
  // Measured: account/read answers with the email and the user id. The bridge asks for neither the token
  // nor a refresh, and what the answer carries instead is left out of the dump.
  assert.match(wire, /"method":"account\/read","params":\{"includeToken":false,"refreshToken":false\}/);
  assert.equal(leakedIdentifier(result), null, "a record names an account");
});

test("the task can come from a file or from stdin, and --thought-level reaches the turn", opts, async () => {
  const file = join(ROOT, "task.md");
  writeFileSync(file, "Reply with the single word PONG. Do not use any tool.\n");
  const fromFile = await bridge(["run", "--file", file, "--cwd", WS, "--thought-level", "low"]);
  assert.equal(fromFile.code, 0, fromFile.stderr || fromFile.stdout);
  assert.match(fromFile.json().response, /PONG/);
  assert.equal(fromFile.json().model.options.reasoningLevel, "low");

  const fromStdin = await bridge(["run", "-", "--cwd", WS], { input: "Reply with the single word PING. Do not use any tool.\n" });
  assert.equal(fromStdin.code, 0, fromStdin.stderr || fromStdin.stdout);
  assert.match(fromStdin.json().response, /PING/);
});

test("sessions lists the threads these tests created", opts, async () => {
  const run = await bridge(["sessions", "--cwd", WS, "--limit", "20"]);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const { sessions } = run.json();
  assert.ok(sessions.length >= 5, `expected the threads created above, got ${sessions.length}`);
  assert.ok(sessions.some((session) => session.sessionId === sessionId));
  assert.ok(sessions.every((session) => session.cwd === WS && typeof session.title === "string"));
  const shaped = await bridge(["sessions", "--cwd", join(ROOT, "no-such-directory")]);
  assert.equal(shaped.code, 2);
});

test("usage and environment errors are reported without calling a model", opts, async () => {
  const runsBefore = (await bridge(["list", "--limit", "1000"])).json().total;
  for (const [args, message] of [
    [["run"], /No task text/],
    [["run", "hello", "--cwd", WS, "--mode", "turbo"], /Unknown --mode "turbo"\. Expected one of: guarded, build, edit, yolo, plan/],
    [["run", "hello", "--cwd", WS, "--permission-policy", "alow"], /Unknown --permission-policy "alow"/],
    [["run", "hello", "--cwd", WS, "--approvals-reviewer", "nobody"], /Unknown --approvals-reviewer "nobody"/],
    [["run", "fix", "the", "--quiet", "flag"], /words on both sides of the option "--quiet"/],
    [["run", "hello", "--cwd", join(ROOT, "no-such-directory")], /is not an existing directory/],
    [["frobnicate"], /Unknown command "frobnicate"/],
  ]) {
    const run = await bridge(args);
    assert.equal(run.code, 2, `${args.join(" ")}: ${run.stderr || run.stdout}`);
    assert.equal(run.json().error.kind, "usage");
    assert.match(run.json().error.message, message);
  }
  assert.equal((await bridge(["list", "--limit", "1000"])).json().total, runsBefore, "a usage error starts and records nothing");

  for (const args of [["stop", "20261212-000000-ffffff"], ["show", "../../etc"], ["wait", "x"], ["status", "20261212-000000-ffffff"]]) {
    const run = await bridge(args);
    assert.equal(run.code, 6, `${args.join(" ")}: ${run.stderr || run.stdout}`);
    assert.equal(run.json().error.kind, "run-not-found");
  }

  // A thread Codex does not have: its own error, and no model request.
  const missing = await bridge(["run", "Continue.", "--cwd", WS, "--session", "00000000-0000-0000-0000-000000000000"]);
  assert.equal(missing.code, 1, missing.stderr || missing.stdout);
  assert.equal(missing.json().error.kind, "resume-failed");
  assert.match(missing.json().error.message, /no rollout found for thread id 00000000-0000-0000-0000-000000000000/);
});

test("a binary that is no app-server: doctor exits 3 and says why; a run fails as spawn", opts, async () => {
  // Answers `--version` as codex does, and is no app-server.
  const liar = join(ROOT, "codex-liar.mjs");
  writeFileSync(liar, 'if (process.argv.includes("--version")) process.stdout.write("codex-cli 0.0.0-e2e\\n"); else process.exit(3);\n');
  const env = { CODEX_BRIDGE_CODEX: liar };
  const report = await bridge(["doctor"], { env });
  assert.equal(report.code, 3, report.stderr || report.stdout);
  assert.equal(report.json().environment.source, "env", "what was pointed at is what runs");
  assert.match(report.json().problems[0].message, /its app-server did not complete the handshake: .*exited with code 3/);
  assert.match(report.json().problems[0].fix, /CODEX_BRIDGE_CODEX/);

  const run = await bridge(["run", OK, "--cwd", WS], { env });
  assert.equal(run.code, 1, run.stderr || run.stdout);
  assert.equal(run.json().error.kind, "spawn");
  assert.equal((await bridge(["status", run.json().runId])).json().state, "failed");
});
