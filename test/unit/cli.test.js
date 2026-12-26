// The command line through the real launcher (bin/codex-bridge), in a clean environment, against the fake
// app-server: what a calling program sees. stdout, stderr, the exit code, and the run directory.
//
// Nothing here may start the Codex of this machine (AGENTS.md). The fake is the only candidate the bridge
// can find, and every call through the launcher checks first that CODEX_BRIDGE_CODEX names it.
//
// The four tests that read a record while a worker writes it run `main` in this process instead: they make
// the worker finish between two reads of the command, which cannot be timed from another process.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { HELP, main } from "../../src/cli.js";
import { VERSION } from "../../src/bridge.js";
import { RunStore, isProcessAlive } from "../../src/runs.js";
import { EXIT } from "../../src/result.js";

const BIN = fileURLToPath(new URL("../../bin/codex-bridge", import.meta.url));
const FAKE = fileURLToPath(new URL("../fixtures/fake-codex.mjs", import.meta.url));
const WORKER = fileURLToPath(new URL("../../src/worker.js", import.meta.url));
const EMAIL = "acct-email-5f3a@example.invalid";
const USER_ID = "acct-user-91cd";
const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

// Stand-in processes started below that are not this test's children.
const orphans = [];
after(() => {
  for (const pid of orphans) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

/** Resolves once `condition` holds; fails the test after `ms`. */
async function until(condition, what, ms = 15_000) {
  const limit = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
    await new Promise((settle) => setTimeout(settle, 25));
  }
}

/**
 * A clean environment, as an external launcher hands it over: no Node on PATH (the launcher is told where
 * it is), a home and a bridge home of their own, and no Codex of this machine within reach. The fake is the
 * only candidate.
 */
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-cli-"));
  const ws = join(root, "ws");
  const home = join(root, "home");
  mkdirSync(ws);
  mkdirSync(home);
  const box = {
    root,
    ws,
    home,
    bridgeHome: join(root, "bridge-home"),
    pidFile: join(root, "fake.pid"),
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
      CODEX_BRIDGE_NODE: process.execPath,
      CODEX_BRIDGE_HOME: join(root, "bridge-home"),
      CODEX_BRIDGE_CODEX: FAKE,
      // The default locations hold the Codex of this machine. A bundle that is not there replaces them.
      CODEX_APP: join(root, "none.app"),
      FAKE_CODEX_PIDFILE: join(root, "fake.pid"),
      FAKE_CODEX_LOG: join(root, "fake.log"),
    },
  };
  box.store = new RunStore({ home: box.bridgeHome });
  box.workers = [];
  t.after(() => {
    for (const pid of box.workers) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return box;
}

/** The environment a call is given, once it is certain that no Codex but the fake can come out of it. */
function checkedEnv(box, env) {
  // The rule of AGENTS.md: nothing here starts bin/codex-bridge unless CODEX_BRIDGE_CODEX names the fake.
  if (env.CODEX_BRIDGE_CODEX !== FAKE) throw new Error("refusing to start bin/codex-bridge: CODEX_BRIDGE_CODEX does not name the fake");
  if (env.HOME !== box.home || env.PATH !== "/usr/bin:/bin" || !env.CODEX_APP.startsWith(box.root)) {
    throw new Error("refusing to start bin/codex-bridge: the environment could reach the Codex of this machine");
  }
  return env;
}

/** One call of the real launcher, the way an external program makes it: it waits for the command to end. */
function bridge(box, args, { env = {}, input, timeout = 30_000 } = {}) {
  return spawnSync(BIN, args, { cwd: box.root, env: checkedEnv(box, { ...box.env, ...env }), encoding: "utf8", input, timeout });
}

/** The launcher in a process of its own, for a `run` that is still going while other commands look at it. */
function launch(box, args, env = {}) {
  const child = spawn(BIN, args, { cwd: box.root, env: checkedEnv(box, { ...box.env, ...env }), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const ended = new Promise((settle, reject) => {
    child.once("error", reject);
    child.once("close", (code) => settle({ code, stdout, stderr }));
  });
  return { pid: child.pid, child, ended };
}

/** `main` in this process, writing into strings. */
function inProcess(box, env = box.env) {
  const output = { stdout: "", stderr: "" };
  return {
    output,
    env,
    stdout: { write: (chunk) => (output.stdout += chunk, true) },
    stderr: { write: (chunk) => (output.stderr += chunk, true) },
    stdin: new PassThrough(),
  };
}

const json = (done) => JSON.parse(done.stdout);
const parse = (file) => JSON.parse(readFileSync(file, "utf8"));
const methods = (box) =>
  readFileSync(box.env.FAKE_CODEX_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).method)
    .filter(Boolean);

/** Starts a run in the background and waits until its worker is running the task. */
async function startedRun(box, args, env) {
  const launched = bridge(box, ["start", ...args, "--quiet", "--compact"], env ? { env } : {});
  assert.equal(launched.status, 0, launched.stderr);
  const run = json(launched);
  box.workers.push(run.pid);
  await until(() => box.store.readStatus(run.runId)?.state === "running", `run ${run.runId} to be running`);
  return run;
}

// ---- the launcher itself ------------------------------------------------------------------------

test("--help lists the commands and options that exist, and --version the bridge", (t) => {
  const box = sandbox(t);
  const help = bridge(box, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout, `${HELP}\n`);
  for (const command of ["run", "start", "wait", "status", "log", "stop", "list", "show", "sessions", "doctor"]) {
    assert.match(help.stdout, new RegExp(`^  codex-bridge ${command} `, "m"), command);
  }
  for (const option of ["--cwd", "--mode", "--session", "--model", "--thought-level", "--permission-policy", "--approvals-reviewer", "--timeout", "--record-wire", "--quiet", "--compact", "--debug", "--file", "--limit", "--tail", "--follow", "--no-probe"]) {
    assert.ok(help.stdout.includes(option), option);
  }
  // What zcode-bridge has and this bridge does not.
  assert.doesNotMatch(help.stdout, /mcp|--credential|--no-account-models|--reply-language|--trust-workspace/);
  assert.match(help.stdout, /Exit codes: 0 success \| 1 task failed \| 2 usage \| 3 environment \| 4 timeout \| 5 stopped \| 6 run not found/);
  const version = bridge(box, ["--version"]);
  assert.deepEqual([version.status, version.stdout], [0, `${VERSION}\n`]);
  assert.equal(VERSION, parse(new URL("../../package.json", import.meta.url)).version);
});

test("the launcher says so and exits 127 when it finds no Node.js", (t) => {
  const box = sandbox(t);
  const env = { ...box.env };
  delete env.CODEX_BRIDGE_NODE;
  // PATH is /usr/bin:/bin here, where there is no node.
  const done = spawnSync(BIN, ["--version"], { cwd: box.root, env: checkedEnv(box, env), encoding: "utf8" });
  assert.equal(done.status, 127);
  assert.equal(done.stdout, "");
  assert.match(done.stderr, /no Node\.js runtime found.*CODEX_BRIDGE_NODE/);
});

// ---- usage --------------------------------------------------------------------------------------

test("a usage error is one JSON document on stdout, exit 2, and starts nothing", (t) => {
  const box = sandbox(t);
  const bad = [
    [["frobnicate"], /Unknown command "frobnicate"\. Run codex-bridge --help\./],
    [["mcp", "status"], /Unknown command "mcp"/],
    [["run", "task", "--nope"], /Unknown option "--nope" for run\./],
    [["run"], /No task text/],
    [["run", "   "], /No task text/],
    [["run", "x", "--cwd", "/definitely/not/here"], /--cwd "\/definitely\/not\/here" is not an existing directory/],
    [["run", "x", "--mode", "turbo"], /Unknown --mode "turbo"/],
    [["run", "x", "--permission-policy", "maybe"], /Unknown --permission-policy "maybe"\. Expected: allow, deny/],
    [["run", "x", "--approvals-reviewer", "bot"], /Unknown --approvals-reviewer "bot"\. Expected one of: user, auto_review, guardian_subagent/],
    [["run", "x", "--timeout", "soon"], /--timeout expects seconds/],
    [["run", "x", "--timeout", "-1"], /--timeout expects seconds/],
    [["run", "text", "--file", "/tmp/x"], /not both/],
    [["run", "fix", "the", "--quiet", "flag"], /words on both sides of the option "--quiet"/],
    [["wait", "--timeout", "soon"], /--timeout expects seconds/],
    [["list", "--limit", "0"], /--limit expects an integer/],
    [["list", "--limit", "lots"], /--limit expects an integer/],
    [["sessions", "--limit", "0"], /--limit expects an integer/],
    [["log", "--tail", "0"], /--tail expects an integer between 1 and 1000, got "0"/],
    [["sessions", "--cwd", "/definitely/not/here"], /--cwd "\/definitely\/not\/here" is not an existing directory/],
  ];
  for (const [args, message] of bad) {
    const done = bridge(box, args);
    assert.equal(done.error, undefined, `${args.join(" ")}: ${done.error}`);
    assert.equal(done.status, EXIT.usage, `${args.join(" ")}: ${done.stdout}${done.stderr}`);
    // The whole of stdout is the document.
    const document = JSON.parse(done.stdout);
    assert.deepEqual([document.schema, document.ok, document.exitCode, document.error.kind], ["codex-bridge/run-result/1", false, 2, "usage"], args.join(" "));
    assert.match(document.error.message, message, args.join(" "));
    assert.match(document.hint, /codex-bridge --help/);
    assert.match(done.stderr, /codex-bridge: error:/);
  }
  // `run` and `start` refuse the same requests, and neither leaves a record nor starts the server.
  for (const command of ["run", "start"]) {
    for (const args of [["x", "--approvals-reviewer", ""], ["fix", "the", "--compact", "flag"]]) {
      const done = bridge(box, [command, ...args]);
      assert.deepEqual([done.status, JSON.parse(done.stdout).error.kind], [EXIT.usage, "usage"], `${command} ${args.join(" ")}`);
    }
  }
  assert.deepEqual(box.store.list(), []);
  assert.equal(existsSync(box.pidFile), false, "the app-server was started");
});

test("task text with an option in the middle is refused, not shortened; around the text it stays as it is", (t) => {
  const box = sandbox(t);
  // The options go before the text, so that what the test adds after `--` stays text.
  const textOf = (command, ...words) => box.store.readRequest(json(bridge(box, [command, "--cwd", box.ws, "--quiet", "--compact", ...words])).runId).text;
  assert.equal(textOf("run", "fix", "the", "flag", "--quiet"), "fix the flag");
  assert.equal(textOf("run", "--cwd", box.root, "fix", "the", "flag"), "fix the flag");
  assert.equal(textOf("run", "fix", "the", "--", "--quiet", "flag"), "fix the --quiet flag");
  assert.equal(textOf("run", "fix the --quiet flag"), "fix the --quiet flag");
  // An option with a value takes the word after it, as the README of zcode-bridge says and this one's help says too.
  const swallowed = box.store.readRequest(json(bridge(box, ["run", "fix", "the", "--thought-level", "low", "--cwd", box.ws, "--quiet", "--compact"])).runId);
  assert.deepEqual([swallowed.text, swallowed.thoughtLevel], ["fix the", "low"]);
});

test("task text can come from stdin or a file", (t) => {
  const box = sandbox(t);
  const piped = bridge(box, ["run", "-", "--cwd", box.ws, "--quiet", "--compact"], { input: "  a task from stdin\n" });
  assert.equal(piped.status, 0, piped.stderr);
  // File contents and piped text are passed through unchanged.
  assert.equal(box.store.readRequest(json(piped).runId).text, "  a task from stdin\n");

  const file = join(box.root, "task.md");
  writeFileSync(file, "# Task\n- from a file\n");
  const fromFile = bridge(box, ["run", "--file", file, "--cwd", box.ws, "--quiet", "--compact"]);
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.equal(box.store.readRequest(json(fromFile).runId).text, "# Task\n- from a file\n");
  // `start` reads it the same way, and so does the worker it launches.
  const started = bridge(box, ["start", "--file", file, "--cwd", box.ws, "--quiet", "--compact"]);
  const runId = json(started).runId;
  box.workers.push(json(started).pid);
  assert.equal(box.store.readRequest(runId).text, "# Task\n- from a file\n");
  assert.equal(bridge(box, ["wait", runId, "--compact"]).status, 0);
});

// ---- run, show, list ----------------------------------------------------------------------------

test("run prints one JSON document on stdout and the progress on stderr, exit 0, and keeps a record", (t) => {
  const box = sandbox(t);
  const done = bridge(box, ["run", "scenario:file note.txt", "--cwd", box.ws]);
  assert.equal(done.status, 0, done.stderr);
  const result = JSON.parse(done.stdout);
  assert.deepEqual([result.schema, result.state, result.ok, result.exitCode, result.cwd, result.mode, result.turnCount], ["codex-bridge/run-result/1", "completed", true, 0, box.ws, "guarded", 1]);
  assert.match(result.runId, RUN_ID);
  assert.deepEqual(result.fileChanges.map((change) => [change.path, change.additions, change.deletions, change.toolNames]), [[join(box.ws, "note.txt"), 1, 0, []]]);
  // The progress went to stderr, one line for the session and one that sums the run up.
  assert.match(done.stderr, /^\d\d:\d\d:\d\d session \S+ created · mode guarded · model fake\/fake-model\$medium$/m);
  assert.match(done.stderr, /\d\d:\d\d:\d\d done in \d+\.\d s · 1 tool call · 1 file changed · 40,972 tokens\n$/);
  // The record: the same document in result.json, with the transcript that stdout leaves out, and the status.
  const files = box.store.files(result.runId);
  assert.deepEqual(Object.keys(result.files), ["dir", "request", "status", "events", "result", "log"]);
  assert.deepEqual(result.files, files);
  const { transcript, ...printed } = parse(files.result);
  assert.equal("transcript" in result, false, "run leaves the transcript out of stdout");
  assert.deepEqual(printed, result);
  // The task, a commentary, the command, the answer.
  assert.equal(transcript.length, 4);
  const status = box.store.readStatus(result.runId);
  assert.deepEqual([status.state, status.sessionId, status.mode, status.cwd], ["completed", result.sessionId, "guarded", box.ws]);
  for (const [file, pattern] of [
    [files.log, /done in \d+\.\d s · 1 tool call · 1 file changed · 40,972 tokens/],
    [files.events, /"type":"done"/],
  ]) {
    assert.match(readFileSync(file, "utf8"), pattern);
  }
  // --quiet: nothing on stderr. --compact: the document on one line.
  const quiet = bridge(box, ["run", "scenario:echo", "--cwd", box.ws, "--quiet", "--compact"]);
  assert.deepEqual([quiet.status, quiet.stderr, quiet.stdout.trim().split("\n").length], [0, "", 1]);
});

test("exit 0 for a task that went well, exit 1 for one that failed or whose server went away", (t) => {
  const box = sandbox(t);
  const failed = bridge(box, ["run", "scenario:fail", "--cwd", box.ws, "--quiet", "--compact"]);
  assert.equal(failed.status, EXIT.taskFailed, failed.stderr);
  const failure = json(failed);
  assert.deepEqual([failure.state, failure.ok, failure.exitCode, failure.resultType, failure.error, failure.response], [
    "failed",
    false,
    EXIT.taskFailed,
    "failed",
    // Codex's own error, as it came.
    { message: "You've hit your usage limit. Try again at 7pm.", code: "usageLimitExceeded", data: null },
    "",
  ]);
  assert.equal(box.store.readStatus(failure.runId).state, "failed");

  const crashed = bridge(box, ["run", "scenario:exit", "--cwd", box.ws, "--quiet", "--compact"]);
  assert.equal(crashed.status, EXIT.taskFailed, crashed.stderr);
  assert.deepEqual([json(crashed).state, json(crashed).error.kind], ["failed", "agent-exit"]);
  assert.match(json(crashed).error.message, /exited before the turn ended.*exited with code 7/s);
  // A thread that cannot be continued.
  const resumed = bridge(box, ["run", "scenario:echo", "--session", "th-never-started", "--cwd", box.ws, "--quiet", "--compact"]);
  assert.equal(resumed.status, EXIT.taskFailed, resumed.stderr);
  assert.equal(json(resumed).error.kind, "resume-failed");
});

test("exit 3 when Codex cannot be found: one document with the fix, recorded as a failed run", async (t) => {
  const box = sandbox(t);
  const env = { ...box.env };
  delete env.CODEX_BRIDGE_CODEX;
  // In this process, with the real lookup: the home, the bundle and PATH of the sandbox hold no Codex,
  // so there is nothing to start. `home` comes from HOME, which is the sandbox's for as long as this runs.
  const realHome = process.env.HOME;
  process.env.HOME = box.home;
  t.after(() => {
    process.env.HOME = realHome;
  });
  const io = inProcess(box, env);
  assert.equal(await main(["run", "list the files", "--cwd", box.ws, "--quiet"], io), EXIT.environment);
  const document = JSON.parse(io.output.stdout);
  assert.equal(document.error.kind, "environment");
  assert.match(document.error.message, /Codex was not found/);
  assert.match(document.hint, /codex-bridge doctor/);
  assert.ok(RUN_ID.test(document.runId), "the failure is tied to a run");
  assert.deepEqual([box.store.readStatus(document.runId).state, parse(document.files.result).error.kind], ["failed", "environment"]);
  assert.equal(existsSync(box.pidFile), false);
});

test("show prints the whole record with the transcript; run and wait print the same document without it", (t) => {
  const box = sandbox(t);
  const run = json(bridge(box, ["run", "scenario:tools", "--cwd", box.ws, "--quiet", "--compact"]));
  const stored = parse(box.store.path(run.runId, "result.json"));
  const shown = bridge(box, ["show", run.runId, "--compact"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(json(shown), stored, "show prints result.json as it is");
  assert.deepEqual(stored.transcript.map((entry) => entry.type), [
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
  // Every tool call with its input and its output, and the same ones run printed.
  const { transcript, ...publicDocument } = stored;
  assert.deepEqual(run, publicDocument);
  assert.deepEqual(
    transcript.filter((entry) => entry.toolCallId).map((entry) => [entry.tool, entry.output]),
    run.toolCalls.map((call) => [call.tool, call.output]),
  );
  // show of a run that is not over says how far it got.
  const pending = box.store.create({ text: "still going", cwd: "/tmp" });
  box.store.updateStatus(pending.runId, { state: "running" });
  const notOver = json(bridge(box, ["show", pending.runId, "--compact"]));
  assert.deepEqual([notOver.runId, notOver.state, notOver.alive, notOver.result], [pending.runId, "running", false, null]);
});

test("list is newest first, with --limit, and leaves out what is not a run", (t) => {
  const box = sandbox(t);
  let now = new Date("2026-12-12T10:00:00Z").getTime();
  const store = new RunStore({ home: box.bridgeHome, now: () => new Date((now += 60_000)) });
  const older = store.create({ text: "older", cwd: "/a" });
  const newer = store.create({ text: "newer", cwd: "/b", mode: "plan" });
  store.updateStatus(newer.runId, { state: "completed", sessionId: "th_9" });
  store.writeResult(newer.runId, { state: "completed", ok: true });
  // macOS leaves a .DS_Store wherever a Finder window was opened.
  writeFileSync(join(box.bridgeHome, "runs", ".DS_Store"), "");

  const all = json(bridge(box, ["list", "--compact"]));
  assert.deepEqual(all, {
    runs: [
      { runId: newer.runId, state: "completed", sessionId: "th_9", cwd: "/b", mode: "plan", promptPreview: "newer", createdAt: all.runs[0].createdAt, finishedAt: all.runs[0].finishedAt, lastActivityAt: null, hasResult: true },
      { runId: older.runId, state: "starting", sessionId: null, cwd: "/a", mode: null, promptPreview: "older", createdAt: all.runs[1].createdAt, finishedAt: null, lastActivityAt: null, hasResult: false },
    ],
    total: 2,
  });
  assert.deepEqual(json(bridge(box, ["list", "--limit", "1", "--compact"])).runs.map((entry) => entry.runId), [newer.runId]);
});

test("CODEX_BRIDGE_RETENTION_DAYS says how long finished runs are kept", (t) => {
  const box = sandbox(t);
  const threeDaysAgo = Date.now() - 3 * 86_400_000;
  const store = new RunStore({ home: box.bridgeHome, now: () => new Date(threeDaysAgo) });
  const aged = store.create({ text: "old", cwd: "/tmp" });
  store.updateStatus(aged.runId, { state: "completed", finishedAt: new Date(threeDaysAgo).toISOString() });
  const running = store.create({ text: "never ended", cwd: "/tmp" });
  store.updateStatus(running.runId, { state: "running" });
  assert.deepEqual(json(bridge(box, ["list", "--compact"])).runs.length, 2, "kept for 14 days by default");
  assert.deepEqual(json(bridge(box, ["list", "--compact"], { env: { CODEX_BRIDGE_RETENTION_DAYS: "0" } })).runs.length, 2, "0 keeps everything");
  // A day: the finished run goes, the one that never ended stays.
  assert.deepEqual(json(bridge(box, ["list", "--compact"], { env: { CODEX_BRIDGE_RETENTION_DAYS: "1" } })).runs.map((entry) => entry.runId), [running.runId]);
  assert.equal(existsSync(box.store.dir(aged.runId)), false);
});

// ---- the request --------------------------------------------------------------------------------

test("the record of a request says what was asked for, and a new thread's default is guarded", (t) => {
  const box = sandbox(t);
  const requestOf = (...args) => box.store.readRequest(json(bridge(box, ["run", ...args, "--cwd", box.ws, "--quiet", "--compact"])).runId);
  const fresh = requestOf("scenario:echo");
  assert.deepEqual([fresh.text, fresh.cwd, fresh.mode, fresh.recordWire, fresh.approvalsReviewer], ["scenario:echo", box.ws, "guarded", false, undefined]);
  // A continued thread is not given a mode unless --mode is there; what it then runs with is decided where it is resumed.
  assert.equal(requestOf("x", "--session", "th_1").mode, undefined);
  const planned = requestOf("x", "--session", "th_1", "--mode", "plan");
  assert.equal(planned.mode, "plan");
  assert.equal(requestOf("x", "--mode=build").mode, "build");
  const full = requestOf("x", "--timeout", "90", "--record-wire", "--approvals-reviewer", "auto_review", "--model", "fake-model-max", "--thought-level", "xhigh", "--permission-policy", "deny", "--session", "th_1");
  assert.deepEqual([full.timeoutMs, full.recordWire, full.approvalsReviewer, full.model, full.thoughtLevel, full.permissionPolicy, full.sessionId], [90_000, true, "auto_review", "fake-model-max", "xhigh", "deny", "th_1"]);
  // `list` and `status` show the mode that was asked for.
  assert.deepEqual([json(bridge(box, ["status", planned.runId, "--compact"])).mode, json(bridge(box, ["list", "--limit", "1", "--compact"])).runs[0].mode], ["plan", null], "a run that was given no mode shows none");
});

// ---- background runs ----------------------------------------------------------------------------

test("start returns at once with the run id; wait prints the result and ends with its exit code", async (t) => {
  const box = sandbox(t);
  const started = bridge(box, ["start", "scenario:file made.txt", "--cwd", box.ws, "--mode", "build", "--quiet", "--compact"]);
  assert.equal(started.status, 0, started.stderr);
  const run = json(started);
  assert.match(run.runId, RUN_ID);
  assert.deepEqual(Object.keys(run).sort(), ["cwd", "files", "mode", "next", "pid", "promptPreview", "runId", "sessionId", "state"].sort());
  assert.deepEqual([run.state, run.mode, run.cwd, run.promptPreview, run.sessionId], [run.state, "build", box.ws, "scenario:file made.txt", null]);
  assert.ok(["starting", "running"].includes(run.state));
  assert.equal(isProcessAlive(run.pid), true, "a worker of its own runs the task");
  assert.deepEqual(run.next, {
    wait: `codex-bridge wait ${run.runId}`,
    status: `codex-bridge status ${run.runId}`,
    log: `codex-bridge log ${run.runId} --follow`,
    stop: `codex-bridge stop ${run.runId}`,
  });
  assert.deepEqual(Object.keys(run.files), ["dir", "request", "status", "events", "result", "log"]);

  const waited = bridge(box, ["wait", run.runId, "--compact"]);
  assert.equal(waited.status, EXIT.completed, waited.stderr);
  const stored = parse(box.store.path(run.runId, "result.json"));
  const { transcript, ...printed } = stored;
  assert.deepEqual(json(waited), printed, "wait prints what run prints");
  assert.deepEqual([printed.state, printed.mode, printed.permissionMode, printed.fileChanges.map((change) => change.path)], ["completed", "build", "build", [join(box.ws, "made.txt")]]);
  await until(() => !isProcessAlive(run.pid), "the worker to exit");
  // Without an id, wait, status, show and log take the latest run.
  assert.equal(json(bridge(box, ["wait", "--compact"])).runId, run.runId);
  const status = json(bridge(box, ["status", "--compact"]));
  assert.deepEqual([status.runId, status.state, status.alive, status.result.response, status.progress.length], [run.runId, "completed", false, printed.response, status.progress.length]);
  assert.equal(status.result.schema, "codex-bridge/status-result/1");
  assert.equal(status.result.toolCalls, undefined);
  assert.deepEqual(json(bridge(box, ["status", run.runId, "--full", "--compact"])).result, printed);
  assert.deepEqual(status.projectVerification, { state: "not_run" });
  assert.ok(status.progress.length > 0 && status.progress.length <= 15);
  assert.equal(json(bridge(box, ["show", "--compact"])).transcript.length, transcript.length);
  const log = bridge(box, ["log", "--compact"]);
  assert.equal(log.status, 0);
  assert.match(log.stdout, /\[\d\d:\d\d:\d\d\] session \S+ created · mode build · model fake\/fake-model\$medium\n/);
  assert.match(log.stdout, /\[\d\d:\d\d:\d\d\] done in \d+\.\d s · 1 tool call · 1 file changed · 40,972 tokens\n$/);
  assert.equal(bridge(box, ["log", "--tail", "1"]).stdout.split("\n").filter(Boolean).length, 1, "--tail N prints the last N lines");
});

test("exit 5: stop ends a running task, and its result is what stop prints", async (t) => {
  const box = sandbox(t);
  const run = await startedRun(box, ["scenario:hang", "--cwd", box.ws]);
  // The turn is under way: its command is running.
  await until(() => box.store.readEvents(run.runId).some((event) => event.type === "tool.start"), "the turn to start its command");
  const stopped = bridge(box, ["stop", run.runId, "--compact"]);
  assert.equal(stopped.status, EXIT.stopped, stopped.stderr);
  const result = json(stopped);
  assert.deepEqual([result.state, result.ok, result.exitCode, result.stopReason, result.resultType, result.toolCalls[0].status], ["stopped", false, EXIT.stopped, "stopped", "cancelled", "interrupted"]);
  assert.deepEqual([box.store.readStatus(run.runId).state, parse(box.store.path(run.runId, "result.json")).state], ["stopped", "stopped"]);
  assert.ok(methods(box).includes("turn/interrupt"), "the turn was interrupted, not only abandoned");
  const log = readFileSync(box.store.path(run.runId, "worker.log"), "utf8");
  assert.match(log, /received SIGTERM — stopping the task\n/);
  assert.match(log, /\nfinished: stopped\n$/);
  await until(() => !isProcessAlive(run.pid), "the worker to exit");
  // Once the run is over, stop prints its own result and changes nothing.
  const again = bridge(box, ["stop", run.runId, "--compact"]);
  assert.deepEqual([again.status, json(again).state], [EXIT.stopped, "stopped"]);
  // A run whose process is gone and that has no result is an error, and the record no longer says it is going.
  const lost = box.store.create({ text: "no worker ever started", cwd: "/tmp" });
  box.store.updateStatus(lost.runId, { state: "running", pid: 2147483646 });
  const gone = bridge(box, ["stop", lost.runId, "--compact"]);
  assert.equal(gone.status, EXIT.taskFailed);
  assert.match(json(gone).error.message, /is not running \(state: running\) and has no result/);
  assert.equal(box.store.readStatus(lost.runId).state, "failed");
});

test("SIGINT at a running worker ends the run as stopped too, with the result on record", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  const run = await startedRun(box, ["scenario:hang", "--cwd", box.ws]);
  await until(() => box.store.readEvents(run.runId).some((event) => event.type === "tool.start"), "the turn to start its command");
  // What a terminal sends at Ctrl-C: no command of the bridge is involved.
  process.kill(run.pid, "SIGINT");
  const waited = bridge(box, ["wait", run.runId, "--compact"]);
  assert.equal(waited.status, EXIT.stopped, waited.stderr);
  assert.deepEqual([json(waited).state, json(waited).ok, json(waited).stopReason, json(waited).resultType], ["stopped", false, "stopped", "cancelled"]);
  assert.equal(box.store.readStatus(run.runId).state, "stopped");
  assert.match(readFileSync(box.store.path(run.runId, "worker.log"), "utf8"), /received SIGINT — stopping the task\n/);
  await until(() => !isProcessAlive(run.pid), "the worker to exit");
});

test("exit 4: a run that reaches --timeout ends as timeout, in the foreground and in the background", (t) => {
  const box = sandbox(t);
  const foreground = bridge(box, ["run", "scenario:hang", "--timeout", "0.3", "--cwd", box.ws, "--quiet", "--compact"]);
  assert.equal(foreground.status, EXIT.timeout, foreground.stderr);
  const result = json(foreground);
  assert.deepEqual([result.state, result.ok, result.exitCode, result.stopReason], ["timeout", false, EXIT.timeout, "timeout"]);

  const started = bridge(box, ["start", "scenario:hang", "--timeout", "0.3", "--cwd", box.ws, "--quiet", "--compact"]);
  box.workers.push(json(started).pid);
  const waited = bridge(box, ["wait", json(started).runId, "--compact"]);
  assert.equal(waited.status, EXIT.timeout, waited.stderr);
  assert.equal(json(waited).state, "timeout");
});

test("status and log --follow watch a run while it goes, and the follow ends when the run does", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  // A turn that takes a moment: its sleep is 800 ms.
  const run = await startedRun(box, ["scenario:async-question 800", "--cwd", box.ws]);

  const status = json(bridge(box, ["status", run.runId, "--compact"]));
  assert.deepEqual([status.runId, status.state, status.alive, status.result, status.sessionId], [run.runId, "running", true, null, status.sessionId]);

  const follow = launch(box, ["log", run.runId, "--follow"]);
  const waited = bridge(box, ["wait", run.runId, "--compact"]);
  assert.equal(waited.status, 0, waited.stderr);
  const followed = await follow.ended;
  assert.equal(followed.code, 0, followed.stderr);
  assert.match(followed.stdout, /\[\d\d:\d\d:\d\d\] session \S+ created · mode guarded · model fake\/fake-model\$medium\n/);
  // The question nobody answers is a line of its own, and it does not say it was answered.
  assert.match(followed.stdout, /\[\d\d:\d\d:\d\d\] question asked and left unanswered \(the agent goes on by itself\): What should the new file be named\?\n/);
  assert.doesNotMatch(followed.stdout, /resolved|auto-/);
  assert.match(followed.stdout, /\[\d\d:\d\d:\d\d\] done in \d+\.\d s · 2 tool calls · 92,206 tokens\n$/);
  await until(() => !isProcessAlive(run.pid), "the worker to exit");
});

// ---- a run whose record and its process no longer agree ---------------------------------------------------------------

/** A process with the worker's command line that is not this test's child, so the system reaps it
 *  without the test's help and it does not linger as a zombie. The commands take it for the worker of `runId`. */
function orphanWorker(box, runId) {
  const pidFile = join(box.root, `stand-in-${runId}.pid`);
  execFileSync("/bin/sh", [
    "-c",
    `exec "${process.execPath}" -e "setInterval(() => {}, 1000)" -- "${WORKER}" "${runId}" >/dev/null 2>&1 & echo $! > "${pidFile}"`,
  ]);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  orphans.push(pid);
  return pid;
}

test("status, wait and stop see the process of a run that `run` started", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  // `run` is a process of its own here, as it is for a real caller; its title names the run.
  const running = launch(box, ["run", "scenario:hang", "--cwd", box.ws, "--quiet", "--compact"]);
  t.after(() => running.child.kill("SIGKILL"));
  let runId = null;
  await until(() => {
    runId = box.store.latest();
    return runId !== null && box.store.readStatus(runId)?.state === "running";
  }, "the run to be running");

  assert.equal(json(bridge(box, ["status", runId, "--compact"])).alive, true);
  // It polls twice a second, so a limit of 0.6 s is noticed after about a second.
  const waited = bridge(box, ["wait", runId, "--timeout", "0.6", "--compact"]);
  assert.equal(waited.status, EXIT.timeout, "wait waits for it instead of calling it lost");
  assert.match(json(waited).error.message, /is still running after 1 s\. It keeps running; call wait again\./);
  assert.equal(box.store.readStatus(runId).state, "running", "and the record is left alone");

  const stopped = bridge(box, ["stop", runId, "--compact"]);
  assert.equal(stopped.status, EXIT.stopped, stopped.stderr);
  assert.equal(json(stopped).state, "stopped");
  // The run's own process ends with the same exit code and the same document.
  const ended = await running.ended;
  assert.deepEqual([ended.code, JSON.parse(ended.stdout).state], [EXIT.stopped, "stopped"]);
});

/** A record from a worker that is gone, whose pid some other process has by now. */
async function staleRecord(t, box) {
  // Stands in for whatever process gets the pid after a crash or a reboot.
  const bystander = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  orphans.push(bystander.pid);
  await new Promise((settle) => bystander.once("spawn", settle));
  const run = box.store.create({ text: "left over", cwd: "/tmp" });
  box.store.updateStatus(run.runId, { state: "running", pid: bystander.pid });
  return { run, bystander };
}

test("a live pid is not the worker: another process that has it is neither waited for nor signalled", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  const { run, bystander } = await staleRecord(t, box);
  assert.equal(json(bridge(box, ["status", run.runId, "--compact"])).alive, false);
  const waited = bridge(box, ["wait", run.runId, "--timeout", "1", "--compact"]);
  assert.equal(waited.status, EXIT.taskFailed);
  assert.equal(json(waited).error.kind, "worker-lost");
  assert.match(json(waited).error.message, /pid \d+ now belongs to another process/);
  assert.equal(box.store.readStatus(run.runId).state, "failed");

  const other = await staleRecord(t, box);
  const before = Date.now();
  const stopped = bridge(box, ["stop", other.run.runId, "--compact"]);
  assert.equal(stopped.status, EXIT.taskFailed, stopped.stderr);
  assert.ok(Date.now() - before < 10_000, "nothing was signalled, so there was nothing to wait for");
  assert.equal(json(stopped).error.kind, "bridge");


  // The same words as the worker's command line, but no path that ends with the worker file: not the worker.
  const mimicRun = box.store.create({ text: "left over", cwd: "/tmp" });
  const mimic = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "worker.js", mimicRun.runId], { stdio: "ignore" });
  orphans.push(mimic.pid);
  await new Promise((settle) => mimic.once("spawn", settle));
  box.store.updateStatus(mimicRun.runId, { state: "running", pid: mimic.pid });
  assert.equal(json(bridge(box, ["status", mimicRun.runId, "--compact"])).alive, false);
  assert.equal(bridge(box, ["stop", mimicRun.runId, "--compact"]).status, EXIT.taskFailed);
  assert.equal(isProcessAlive(mimic.pid), true);
  for (const pid of [bystander.pid, other.bystander.pid, mimic.pid]) assert.equal(isProcessAlive(pid), true, `pid ${pid} was signalled`);
});

test("a process with the worker's command line is the worker to every command, from any checkout of the bridge", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  // The registry is one for the whole machine, so the commands of another checkout of the bridge (a clone
  // next to the installed copy, a moved directory) read the runs this one started.
  const run = box.store.create({ text: "stopping", cwd: "/tmp" });
  const pid = orphanWorker(box, run.runId);
  box.store.updateStatus(run.runId, { state: "running", pid });
  assert.equal(json(bridge(box, ["status", run.runId, "--compact"])).alive, true);
  assert.equal(bridge(box, ["wait", run.runId, "--timeout", "0.6", "--compact"]).status, EXIT.timeout, "wait waits for it");
  assert.equal(box.store.readStatus(run.runId).state, "running");
  assert.equal(box.store.readResult(run.runId), null, "and writes nothing over the run");
  // The worker's command line is what is matched, not where the worker file lies: its directory is not compared.
  const fromElsewhere = join(box.root, "second-installation");
  mkdirSync(fromElsewhere);
  execFileSync("/bin/cp", ["-R", fileURLToPath(new URL("../../src", import.meta.url)), join(fromElsewhere, "src")]);
  execFileSync("/bin/cp", [fileURLToPath(new URL("../../package.json", import.meta.url)), fromElsewhere]);
  const second = spawnSync(process.execPath, [join(fromElsewhere, "src", "cli.js"), "status", run.runId, "--compact"], {
    cwd: box.root,
    env: checkedEnv(box, box.env),
    encoding: "utf8",
  });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).alive, true, "the commands of the second installation see the first one's worker");

  // Asked to stop, a worker that exits without a result is said so, and the exit code is the stop's.
  const stopped = bridge(box, ["stop", run.runId, "--compact"]);
  assert.equal(stopped.status, EXIT.stopped, stopped.stderr);
  assert.equal(json(stopped).error.kind, "stopped");
  assert.match(json(stopped).error.message, /asked to stop.*exited without writing a result/);
  assert.equal(box.store.readStatus(run.runId).state, "failed");
});

test("a status file that is a JSON array is an error for every command that reads it", (t) => {
  const box = sandbox(t);
  const run = box.store.create({ text: "damaged", cwd: "/tmp" });
  // An array is a JSON value and not an object with a state and a pid, as far as every command is concerned.
  writeFileSync(box.store.path(run.runId, "status.json"), "[]\n");
  for (const command of [["status", run.runId], ["show", run.runId], ["stop", run.runId], ["wait", run.runId], ["log", run.runId, "--follow"]]) {
    const done = bridge(box, command);
    assert.equal(done.error, undefined, `${command.join(" ")} did not return on its own: ${done.error}`);
    assert.equal(done.status, EXIT.taskFailed, `${command.join(" ")}: ${done.stdout}${done.stderr}`);
    assert.equal(JSON.parse(done.stdout).error.kind, "bridge", command.join(" "));
    assert.match(JSON.parse(done.stdout).error.message, /status\.json of run .* is not readable as a JSON object/, command.join(" "));
  }
  // "null" and a file that is not JSON are the same case.
  for (const content of ["null\n", "{not json"]) {
    writeFileSync(box.store.path(run.runId, "status.json"), content);
    assert.match(json(bridge(box, ["status", run.runId, "--compact"])).error.message, /not readable as a JSON object/, JSON.stringify(content));
  }
});

test("a run marked finished that has no result ends wait and log --follow", (t) => {
  const box = sandbox(t);
  const run = box.store.create({ text: "result lost", cwd: "/tmp" });
  box.store.updateStatus(run.runId, { state: "completed", finishedAt: new Date().toISOString() });
  const waited = bridge(box, ["wait", run.runId, "--compact"]);
  assert.equal(waited.error, undefined, "wait returned on its own");
  assert.equal(waited.status, EXIT.taskFailed);
  assert.match(json(waited).error.message, /Run .* is marked completed but has no result: .*result\.json is missing or not readable\./);
  const followed = bridge(box, ["log", run.runId, "--follow"]);
  assert.equal(followed.error, undefined, "log --follow returned on its own");
  assert.equal(followed.status, 1);
  assert.match(followed.stdout, /codex-bridge: Run .* is marked completed but has no result/);
  // A worker that is gone without a result ends them too, each with its own answer.
  const lost = box.store.create({ text: "orphaned", cwd: "/tmp" });
  box.store.updateStatus(lost.runId, { state: "running", pid: 2147483646 });
  const lostWait = bridge(box, ["wait", lost.runId, "--compact"]);
  assert.deepEqual([lostWait.status, json(lostWait).error.kind], [EXIT.taskFailed, "worker-lost"]);
  assert.match(json(lostWait).error.message, /has no process running it: the process that ran it exited without writing a result\. See .*worker\.log/);
  assert.equal(box.store.readStatus(lost.runId).state, "failed", "the record no longer says the run is going");
  const unfollowed = box.store.create({ text: "orphaned too", cwd: "/tmp" });
  box.store.updateStatus(unfollowed.runId, { state: "running", pid: 2147483646 });
  const lostLog = bridge(box, ["log", unfollowed.runId, "--follow"]);
  assert.equal(lostLog.error, undefined, "log --follow returned on its own");
  assert.deepEqual([lostLog.status, lostLog.stdout], [1, "codex-bridge: the process that ran it exited without writing a result\n"]);
});

// A worker can write its result, mark the run finished and exit while a command is between its read of
// result.json and its next look at the process. That look takes a `ps` call. On zcode-bridge, which this code
// is ported from, the commands used to conclude from the earlier read: `wait` answered worker-lost (measured
// 2026-12-11, 4 of 80 background runs) and `stop` wrote its error document over the result (12 of 12).

/** The frame that called the function named `patched`, as `new Error().stack` lists it. */
const callerOf = (stack, depth) => stack[stack.findIndex((line) => line.includes("patched")) + depth] ?? "";

test("wait reads the result again before it calls a finished run resultless", async (t) => {
  const box = sandbox(t);
  const run = box.store.create({ text: "finished in between", cwd: "/tmp" });
  box.store.updateStatus(run.runId, { state: "running" });
  // The worker finishes after `wait` read result.json and before it reads status.json.
  const real = { runId: run.runId, state: "completed", ok: true, exitCode: 0, response: "real" };
  const original = RunStore.prototype.readStatus;
  let fired = false;
  // Only the status read of the wait loop: every command reads every status once before, in cleanup.
  RunStore.prototype.readStatus = function patched(runId) {
    const caller = callerOf(new Error().stack.split("\n"), 2);
    if (!fired && runId === run.runId && caller.includes("commandWait")) {
      fired = true;
      this.writeResult(runId, real);
      this.updateStatus(runId, { state: "completed", finishedAt: new Date().toISOString() });
    }
    return original.call(this, runId);
  };
  t.after(() => {
    RunStore.prototype.readStatus = original;
  });

  const io = inProcess(box);
  assert.equal(await main(["wait", run.runId, "--compact"], io), 0);
  assert.equal(fired, true, "the worker finished between the two reads");
  assert.equal(JSON.parse(io.output.stdout).response, "real");
});

test("wait does not call a run lost when its worker wrote the result during the check", async (t) => {
  const box = sandbox(t);
  const run = box.store.create({ text: "finishing", cwd: "/tmp" });
  // A pid that is dead, as the worker's is by the time of the probe.
  box.store.updateStatus(run.runId, { state: "running", pid: 2147483646 });
  const real = { runId: run.runId, state: "completed", ok: true, exitCode: 0, response: "real" };
  const original = RunStore.prototype.readStatus;
  // The status read returns what the file said, and the worker finishes before it returns.
  RunStore.prototype.readStatus = function patched(runId) {
    const snapshot = original.call(this, runId);
    if (snapshot.state === "running" && runId === run.runId && callerOf(new Error().stack.split("\n"), 2).includes("commandWait")) {
      this.writeResult(runId, real);
      this.updateStatus(runId, { state: "completed", finishedAt: new Date().toISOString() });
    }
    return snapshot;
  };
  t.after(() => {
    RunStore.prototype.readStatus = original;
  });

  const io = inProcess(box);
  assert.equal(await main(["wait", run.runId, "--compact"], io), 0);
  assert.equal(JSON.parse(io.output.stdout).response, "real");
  assert.equal(box.store.readStatus(run.runId).state, "completed", "the record was not rewritten as a failure");
});

/** Lets `command` read that there is no result, then has the worker of `runId` write `real` and exit. */
function workerFinishesDuringTheProbe(t, run, pid, real, command) {
  const original = RunStore.prototype.readResult;
  let fired = false;
  RunStore.prototype.readResult = function patched(runId) {
    const value = original.call(this, runId);
    if (!fired && runId === run.runId && value === null && callerOf(new Error().stack.split("\n"), 1).includes(command)) {
      fired = true;
      this.writeResult(runId, real);
      this.updateStatus(runId, { state: real.state, finishedAt: new Date().toISOString() });
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* stop's SIGTERM got there first */
      }
      for (let waited = 0; isProcessAlive(pid) && waited < 3000; waited += 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    return value;
  };
  t.after(() => {
    RunStore.prototype.readResult = original;
  });
  return () => fired;
}

test("stop reports the result the worker wrote while stop was looking at the process", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  const run = box.store.create({ text: "stopping", cwd: "/tmp" });
  const pid = orphanWorker(box, run.runId);
  box.store.updateStatus(run.runId, { state: "running", pid });
  const real = { runId: run.runId, state: "stopped", ok: false, exitCode: EXIT.stopped, response: "real" };
  const fired = workerFinishesDuringTheProbe(t, run, pid, real, "commandStop");

  const io = inProcess(box);
  assert.equal(await main(["stop", run.runId, "--compact"], io), EXIT.stopped);
  assert.equal(fired(), true, "the worker finished between the read and the probe");
  const document = JSON.parse(io.output.stdout);
  assert.deepEqual([document.state, document.response], ["stopped", "real"]);
  assert.equal(parse(box.store.path(run.runId, "result.json")).response, "real", "no error document was written over it");
});

test("log --follow ends quietly when the worker wrote the result during the check", { timeout: 60_000 }, async (t) => {
  const box = sandbox(t);
  const run = box.store.create({ text: "stopping", cwd: "/tmp" });
  const pid = orphanWorker(box, run.runId);
  box.store.updateStatus(run.runId, { state: "running", pid });
  const real = { runId: run.runId, state: "completed", ok: true, exitCode: 0, response: "real" };
  const fired = workerFinishesDuringTheProbe(t, run, pid, real, "commandLog");

  const io = inProcess(box);
  assert.equal(await main(["log", run.runId, "--follow"], io), 0);
  assert.equal(fired(), true, "the worker finished between the read and the probe");
  assert.doesNotMatch(io.output.stdout, /exited without writing a result/);
  assert.doesNotMatch(io.output.stdout, /marked completed but has no result/);
});

// ---- records ------------------------------------------------------------------------------------

test("--record-wire adds wire.ndjson to the run's files, and every record is for its owner alone", (t) => {
  const box = sandbox(t);
  box.env.FAKE_CODEX_ACCOUNT = `${EMAIL},${USER_ID}`;
  const done = bridge(box, ["run", "scenario:approval", "--mode", "build", "--cwd", box.ws, "--record-wire", "--quiet", "--compact"]);
  assert.equal(done.status, 0, done.stderr);
  const result = json(done);
  assert.deepEqual(Object.keys(result.files), ["dir", "request", "status", "events", "result", "log", "wire"]);
  const wire = readFileSync(result.files.wire, "utf8");
  // The identifiers were on the wire and are left out of the dump; the rest of the frames is there.
  assert.ok(wire.includes('"email":"<redacted>"') && wire.includes('"userId":"<redacted>"'));
  assert.ok(wire.includes('"method":"turn/start"') && wire.includes('"method":"item/commandExecution/requestApproval"'));
  for (const record of [wire, done.stdout, done.stderr, ...["request", "status", "events", "result", "log"].map((name) => readFileSync(result.files[name], "utf8"))]) {
    assert.equal(record.includes(EMAIL) || record.includes(USER_ID), false, "an account identifier is in a record");
  }
  for (const file of Object.values(result.files).filter((path) => path !== result.files.dir)) {
    assert.equal(statSync(file).mode & 0o777, 0o600, file);
  }
  assert.equal(statSync(result.files.dir).mode & 0o777, 0o700);

  // The same for a background run, whose worker writes the files.
  const started = json(bridge(box, ["start", "scenario:echo", "--cwd", box.ws, "--record-wire", "--quiet", "--compact"]));
  box.workers.push(started.pid);
  assert.equal(bridge(box, ["wait", started.runId, "--compact"]).status, 0);
  const files = box.store.files(started.runId);
  assert.deepEqual(Object.keys(files), ["dir", "request", "status", "events", "result", "log", "wire"]);
  for (const file of Object.values(files).filter((path) => path !== files.dir)) {
    assert.equal(statSync(file).mode & 0o777, 0o600, file);
  }
  assert.equal(readFileSync(files.wire, "utf8").includes(EMAIL), false);
  // Without the flag there is no dump.
  const plain = json(bridge(box, ["run", "scenario:echo", "--cwd", box.ws, "--quiet", "--compact"]));
  assert.deepEqual(Object.keys(plain.files), ["dir", "request", "status", "events", "result", "log"]);
});

test("a run id of any other shape is a run that was not found: exit 6, and nothing outside the registry is touched", (t) => {
  const box = sandbox(t);
  // Where "../outside" leads from the registry: next to its runs directory. The record there is one that a
  // run id made up with "../" used to reach, and `wait` and `stop` wrote into.
  const outside = join(box.bridgeHome, "outside");
  mkdirSync(outside, { recursive: true });
  const outsideStatus = join(outside, "status.json");
  writeFileSync(outsideStatus, JSON.stringify({ runId: "outside", state: "running", pid: process.pid }));
  const before = statSync(outsideStatus).mtimeMs;
  // "" too: it is an id that was given, not the absence of one.
  const traversal = join("20261211-010000-000001", "..", "..", "outside");
  const commands = [
    // Every shape, for one command; the one that leads out of the registry, for each of the others.
    ...["../outside", traversal, "/etc", "..", "latest", ""].map((id) => ["status", id]),
    ...["show", "stop", "wait", "log"].map((name) => [name, traversal]),
    ["wait", "../outside", "--timeout", "1"],
    ["log", "../outside", "--follow"],
  ];
  for (const argv of commands) {
    const done = bridge(box, argv);
    assert.equal(done.status, EXIT.runNotFound, argv.join(" "));
    assert.equal(JSON.parse(done.stdout).error.kind, "run-not-found", argv.join(" "));
    assert.ok(JSON.parse(done.stdout).error.message.startsWith("Run not found: "), argv.join(" "));
    assert.match(JSON.parse(done.stdout).error.message, /A run id looks like 20261208-231500-a1b2c3; codex-bridge list shows them\.$/, argv.join(" "));
  }
  assert.match(json(bridge(box, ["status", "../outside", "--compact"])).error.message, /^Run not found: \.\.\/outside\. A run id looks like 20261208-231500-a1b2c3; codex-bridge list shows them\.$/);
  assert.equal(existsSync(join(outside, "result.json")), false, "no result was written outside the registry");
  assert.equal(statSync(outsideStatus).mtimeMs, before, "and the record there was not changed");
  // With no run at all, the answer says that.
  for (const command of [["wait"], ["status"], ["log"], ["stop"], ["show"]]) {
    assert.match(json(bridge(box, command)).error.message, /^Run not found \(there are no runs yet\)\.$/);
  }
  // The worker, which takes a run id of its own, refuses one too.
  const worker = spawnSync(process.execPath, [WORKER, "../outside"], { cwd: box.root, env: box.env, encoding: "utf8" });
  assert.equal(worker.status, EXIT.usage, worker.stderr);
  assert.match(worker.stderr, /usage: codex-bridge worker\.js <runId>/);
});

// ---- sessions and doctor ------------------------------------------------------------------------

test("sessions lists Codex threads through a server of its own, and starts no task", (t) => {
  const box = sandbox(t);
  box.env.FAKE_CODEX_THREADS = "3";
  const done = bridge(box, ["sessions", "--limit", "2", "--compact"]);
  assert.equal(done.status, 0, done.stderr);
  const document = JSON.parse(done.stdout);
  assert.deepEqual([document.total, document.sessions.map((session) => session.sessionId)], [2, ["listed-0002", "listed-0001"]]);
  assert.deepEqual(Object.keys(document.sessions[0]).sort(), ["createdAt", "cwd", "model", "modelProvider", "originator", "sessionId", "source", "status", "title", "updatedAt"].sort());
  // Only a list was asked for: no thread, no turn, no run.
  assert.deepEqual([...new Set(methods(box))], ["initialize", "initialized", "thread/list"]);
  assert.deepEqual(box.store.list(), []);
  // --cwd is passed on to Codex as it was given, and keeps the threads of that directory alone.
  const ofDirectory = bridge(box, ["sessions", "--cwd", box.ws, "--compact"]);
  assert.equal(JSON.parse(ofDirectory.stdout).total, 0, "none of the listed threads runs in that directory");
  const listed = readFileSync(box.env.FAKE_CODEX_LOG, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // The handshake is the client's first request, so this one is its second.
  assert.deepEqual(listed.at(-1), { jsonrpc: "2.0", id: 2, method: "thread/list", params: { limit: 50, cwd: box.ws } });
});

test("doctor checks the environment, then the app-server and the account, and exits 3 when something is wrong", (t) => {
  const box = sandbox(t);
  const offline = bridge(box, ["doctor", "--no-probe"]);
  assert.equal(offline.status, 0, offline.stdout);
  const report = JSON.parse(offline.stdout);
  assert.deepEqual([report.ok, report.probe, report.problems, report.bridge.version], [true, null, [], VERSION]);
  assert.deepEqual(report.environment, {
    found: true,
    bin: FAKE,
    source: "env",
    version: "0.0.0-fake",
    app: null,
    candidates: [{ bin: FAKE, source: "env", app: null, version: "0.0.0-fake" }],
    codexHome: join(box.home, ".codex"),
    problems: [],
  });
  assert.equal(report.bridge.runsDir, join(box.bridgeHome, "runs"));
  assert.equal(existsSync(box.pidFile), false, "--no-probe starts nothing");
  // Signed in to the fake: the probe passes, costs no tokens, and leaves nothing running.
  const online = bridge(box, ["doctor", "--compact"], { env: { FAKE_CODEX_ACCOUNT: `${EMAIL},${USER_ID}` } });
  assert.equal(online.status, 0, online.stdout);
  const probe = JSON.parse(online.stdout).probe;
  assert.deepEqual([probe.ok, probe.account, probe.model.known, probe.model.id], [true, { authMode: "chatgpt", planType: "prolite", requiresOpenaiAuth: true }, true, "fake-model"]);
  assert.deepEqual([...new Set(methods(box))].filter((method) => method !== "initialized"), ["initialize", "account/read", "thread/start", "model/list"]);
  assert.equal(online.stdout.includes(EMAIL) || online.stdout.includes(USER_ID), false, "the report names no account");

  // Signed out: the probe says so, and it is an environment problem.
  const signedOut = bridge(box, ["doctor", "--compact"]);
  assert.equal(signedOut.status, EXIT.environment, signedOut.stdout);
  const out = JSON.parse(signedOut.stdout);
  assert.deepEqual([out.ok, out.probe.account.authMode, out.problems.length], [false, null, 1]);
  assert.match(out.problems[0].message, /no account signed in/);
  assert.match(out.problems[0].fix, /Sign in to Codex once/);
});

test("status is bounded by counts instead of full tool outputs and preserves --full", (t) => {
  const box = sandbox(t);
  const run = box.store.create({ cwd: box.ws, text: "synthetic" });
  const large = { schema: "codex-bridge/run-result/1", state: "completed", ok: true, exitCode: 0,
    response: "R".repeat(100000), toolCalls: [{ status: "error", output: "T".repeat(200000) }],
    warnings: ["blocked"], permissions: [{ decision: "deny" }], fileChanges: [] };
  box.store.writeResult(run.runId, large);
  box.store.updateStatus(run.runId, { state: "completed" });
  box.store.appendEvents(run.runId, [{ type: "warning", t: new Date().toISOString(), message: "W".repeat(10000) }]);
  const compact = bridge(box, ["status", run.runId]);
  assert.equal(compact.status, 0);
  assert.ok(compact.stdout.length < 5000);
  assert.equal(json(compact).result.failedToolCallCount, 1);
  assert.equal(json(compact).result.deniedPermissionCount, 1);
  assert.deepEqual(json(bridge(box, ["status", run.runId, "--full"])).result, large);
});

test("project gate is independent of turn success and never implicitly executes model text", (t) => {
  const box = sandbox(t);
  const run = box.store.create({ cwd: box.ws, text: "synthetic" });
  const result = { state: "completed", ok: true, exitCode: 0, response: "tests pass" };
  box.store.writeResult(run.runId, result);
  box.store.updateStatus(run.runId, { state: "completed" });
  const gate = (script) => bridge(box, ["verify", run.runId, "--", process.execPath, "-e", script]);
  const initial = json(bridge(box, ["status", run.runId]));
  assert.equal(initial.projectVerification.state, "not_run");
  const failed = gate("console.log('failure evidence'); process.exit(3)");
  assert.equal(failed.status, 1);
  assert.equal(json(failed).modelOutcome.ok, true);
  assert.equal(json(failed).projectVerification.state, "failed");
  assert.equal(json(failed).projectVerification.exitCode, 3);
  assert.match(readFileSync(json(failed).projectVerification.log, "utf8"), /failure evidence/);
  const passed = gate("console.log(process.cwd())");
  assert.equal(passed.status, 0);
  assert.equal(json(passed).projectVerification.state, "passed");
  assert.equal(readFileSync(json(passed).projectVerification.log, "utf8").trim(), realpathSync(box.ws));
  assert.equal(json(bridge(box, ["status", run.runId])).projectVerification.state, "passed");
  assert.deepEqual(box.store.readResult(run.runId), result);
  assert.equal(existsSync(box.pidFile), false, "no app-server was started");
});

test("worker session survives interruption and missing checkpoint", async (t) => {
  const box = sandbox(t);
  const run = await startedRun(box, ["scenario:hang", "--cwd", box.ws]);
  await until(() => box.store.readEvents(run.runId).some(e => e.type === "turn.started"), "turn started");
  const live = json(bridge(box, ["status", run.runId]));
  assert.equal(live.alive, true);
  assert.ok(live.sessionId);
  assert.ok(live.turnId);
  assert.ok(live.lastActivityAt);
  process.kill(run.pid, "SIGKILL");
  await until(() => !isProcessAlive(run.pid), "worker killed");
  rmSync(box.store.path(run.runId, "activity.json"), { force: true });
  const lost = json(bridge(box, ["status", run.runId]));
  assert.equal(lost.alive, false);
  assert.equal(lost.sessionId, live.sessionId);
});

test("status preserves observed child role and never equates spawn success with child completion", (t) => {
  const box = sandbox(t);
  const result = json(bridge(box, ["run", "scenario:tools", "--cwd", box.ws, "--quiet"]));
  const status = json(bridge(box, ["status", result.runId]));
  assert.ok(status.subagents.length >= 2);
  assert.ok(status.subagents.some((agent) => agent.role === "reviewer" && agent.nickname === "TestReviewer"));
  assert.ok(status.subagents.some((agent) => agent.state === "running"));
  assert.ok(!status.subagents.some((agent) => agent.state === "completed"));
});
