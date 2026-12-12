import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, parseTaskArgs } from "../../src/args.js";
import { classifyOutcome, errorDocument, exitCodeForState, EXIT } from "../../src/result.js";
import { BridgeError } from "../../src/protocol.js";

test("parseArgs supports --opt value, --opt=value, flags, -- and positionals", () => {
  const parsed = parseArgs(
    ["--cwd=/tmp/a b", "--mode", "plan", "--quiet", "do the thing", "--", "--not-an-option"],
    { valueOptions: { "--cwd": "cwd", "--mode": "mode" }, flagOptions: { "--quiet": "quiet" }, command: "run" },
  );
  assert.deepEqual(parsed.options, { cwd: "/tmp/a b", mode: "plan", quiet: true });
  assert.deepEqual(parsed.positionals, ["do the thing", "--not-an-option"]);
  assert.deepEqual([...parsed.seen], ["--cwd", "--mode", "--quiet"]);
});

test("parseArgs rejects unknown options and value-less options", () => {
  const spec = { valueOptions: { "--cwd": "cwd" }, command: "run" };
  assert.throws(() => parseArgs(["--nope"], spec), { kind: "usage", message: /Unknown option "--nope"/ });
  assert.throws(() => parseArgs(["--cwd"], spec), { kind: "usage", message: /--cwd needs a value/ });
  assert.throws(() => parseArgs(["--cwd", "--mode"], spec), /--cwd needs a value/);
});

test("--debug and --compact are accepted on every command", () => {
  const parsed = parseArgs(["--debug", "--compact"], { command: "doctor" });
  assert.deepEqual(parsed.options, { debug: true, compact: true });
});

test("parseTaskArgs derives the request fields", () => {
  const parsed = parseTaskArgs([
    "fix", "the", "test",
    "--mode=build", "--timeout", "90", "--record-wire", "--session", "th_1",
    "--thought-level", "xhigh", "--permission-policy", "deny", "--approvals-reviewer", "auto_review", "--model", "gpt-x",
    "--cwd", "/repo",
  ]);
  assert.equal(parsed.text, "fix the test");
  assert.equal(parsed.mode, "build");
  assert.equal(parsed.timeoutMs, 90_000);
  assert.equal(parsed.recordWire, true);
  assert.equal(parsed.quiet, undefined);
  assert.equal(parsed.sessionId, "th_1");
  assert.equal(parsed.thoughtLevel, "xhigh");
  assert.equal(parsed.permissionPolicy, "deny");
  assert.equal(parsed.approvalsReviewer, "auto_review");
  assert.equal(parsed.model, "gpt-x");
  assert.equal(parsed.cwd, "/repo");

  const fromFile = parseTaskArgs(["--file", "/tmp/task.md", "--compact"]);
  assert.equal(fromFile.text, undefined);
  assert.equal(fromFile.file, "/tmp/task.md");
  assert.equal(fromFile.compact, true);

  const defaults = parseTaskArgs([]);
  assert.equal(defaults.text, undefined);
  assert.equal(defaults.mode, undefined, "without --mode the default is applied later");
  assert.equal(defaults.timeoutMs, undefined);
  // Not sent unless given: Codex keeps its configured reviewer (docs/protocol.md §5).
  assert.equal(defaults.approvalsReviewer, undefined);
  assert.equal(parseTaskArgs(["--approvals-reviewer=guardian_subagent"]).approvalsReviewer, "guardian_subagent");
});

test("parseTaskArgs rejects bad timeouts and mixed text sources", () => {
  assert.throws(() => parseTaskArgs(["--timeout", "soon"]), { kind: "usage" });
  assert.throws(() => parseTaskArgs(["--timeout", "-1"]), { kind: "usage" });
  assert.throws(() => parseTaskArgs(["some text", "--file", "/tmp/task.md"]), /not both/);
});

test("a flag with words on both sides of it is refused; an option with a value takes the next word", () => {
  // Left alone, the task text would silently shrink: `run fix the --quiet flag` ran "fix the flag".
  assert.throws(() => parseTaskArgs(["fix", "the", "--quiet", "flag"]), { kind: "usage", message: /both sides of the option "--quiet"/ });
  assert.equal(parseTaskArgs(["fix", "the", "--quiet"]).text, "fix the", "a flag after the text is an option");
  assert.equal(parseTaskArgs(["--quiet", "fix", "the", "flag"]).text, "fix the flag", "options before the text leave it alone");
  assert.equal(parseTaskArgs(["fix", "the", "--mode", "plan"]).text, "fix the", "the word after an option is its value");
  assert.equal(parseTaskArgs(["fix", "the", "--mode=plan"]).text, "fix the");
  assert.equal(parseTaskArgs(["fix", "the", "--", "--quiet", "flag"]).text, "fix the --quiet flag", "after -- every word is text");
  // Text after that value leaves it unclear whether the value was meant as text, so that is refused too.
  for (const argv of [["fix", "the", "--mode", "plan", "thing"], ["fix", "the", "--mode=plan", "thing"]]) {
    assert.throws(() => parseTaskArgs(argv), { kind: "usage", message: /both sides of the option "--mode"/ }, argv.join(" "));
  }
});

test("--mode takes the five names and nothing else", () => {
  for (const mode of ["plan", "build", "edit", "yolo", "guarded"]) {
    assert.equal(parseTaskArgs(["--mode", mode]).mode, mode);
  }
  for (const mode of ["PLAN", "auto", "yolo ", ""]) {
    // The message quotes what was given, as it was given.
    assert.throws(
      () => parseTaskArgs(["--mode", mode]),
      (error) => error.kind === "usage" && /Unknown --mode/.test(error.message) && error.message.includes(JSON.stringify(mode)),
      JSON.stringify(mode),
    );
  }
});

test("--thought-level takes any value but an empty one: which ones exist is the model's to say", () => {
  for (const level of ["low", "ultra", "one-that-comes-later"]) {
    assert.equal(parseTaskArgs(["--thought-level", level]).thoughtLevel, level);
  }
  for (const argv of [["--thought-level", ""], ["--thought-level", " "], ["--thought-level="]]) {
    assert.throws(() => parseTaskArgs(argv), { kind: "usage", message: /--thought-level needs a value/ }, argv.join(" "));
  }
});

test("the options of features codex-bridge does not have are refused", () => {
  for (const option of ["--credential", "--mcp-config", "--no-user-mcp", "--no-workspace-mcp", "--no-account-models", "--trust-workspace-mcp", "--reply-language"]) {
    // Without a command name, the message names the bridge.
    assert.throws(() => parseTaskArgs([option, "x"]), { kind: "usage", message: new RegExp(`^Unknown option "${option}" for codex-bridge\\.$`) }, option);
  }
});

test("classifyOutcome maps outcomes to states and exit codes", () => {
  // The exit codes are the contract with calling programs (documented in README).
  assert.deepEqual(EXIT, { completed: 0, taskFailed: 1, usage: 2, environment: 3, timeout: 4, stopped: 5, runNotFound: 6 });
  assert.deepEqual(classifyOutcome({ resultType: "success" }), { state: "completed", ok: true, exitCode: 0 });
  assert.equal(classifyOutcome({ resultType: "cancelled" }).state, "stopped");
  assert.equal(classifyOutcome({ resultType: "cancelled", stopReason: "timeout" }).state, "timeout");
  assert.equal(classifyOutcome({ resultType: "cancelled", stopReason: "timeout" }).exitCode, EXIT.timeout);
  assert.equal(classifyOutcome({ resultType: "error_max_turns" }).exitCode, EXIT.taskFailed);
  assert.equal(classifyOutcome({ resultType: "interrupted" }).ok, false);
  assert.equal(exitCodeForState("stopped"), EXIT.stopped);
});

test("errorDocument carries kind, hint and exit code", () => {
  const usage = errorDocument(new BridgeError("bad args", { kind: "usage" }));
  assert.equal(usage.schema, "codex-bridge/run-result/1", "the document names itself after this bridge");
  assert.equal(usage.exitCode, EXIT.usage);
  assert.equal(usage.state, "failed");
  assert.match(usage.hint, /codex-bridge --help/);
  const environment = errorDocument(new Error("no codex"), { kind: "environment" });
  assert.equal(environment.exitCode, EXIT.environment);
  assert.match(environment.hint, /codex-bridge doctor/);
  assert.equal(errorDocument(new Error("x"), { kind: "timeout" }).state, "timeout");
  assert.equal(errorDocument(new Error("x")).exitCode, EXIT.taskFailed);
});
