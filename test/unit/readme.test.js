import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { HELP, main } from "../../src/cli.js";
import { executeTask } from "../../src/bridge.js";
import { MODES } from "../../src/codex/driver.js";
import { codexCandidates } from "../../src/codex/locate.js";
import { EXIT, RESULT_SCHEMA } from "../../src/result.js";
import { isProcessAlive } from "../../src/runs.js";
import { insistOnFake } from "../fixtures/insist-on-fake.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FAKE = fileURLToPath(new URL("../fixtures/fake-codex.mjs", import.meta.url));
const read = (file) => readFileSync(resolve(ROOT, file), "utf8");
const zh = read("README.md");
const en = read("README.en.md");
const DOCS = readdirSync(resolve(ROOT, "docs"))
  .filter((file) => file.endsWith(".md"))
  .map((file) => `docs/${file}`);
/** The pages written with the READMEs. docs/protocol.md is the measurement record and has its own style. */
const WRITTEN = ["README.md", "README.en.md", ...DOCS.filter((file) => file !== "docs/protocol.md"), "skills/codex-bridge/SKILL.md"];

/**
 * This file starts the bridge in-process, with `executeTask` and `main`. `main` has the bridge look for
 * Codex under the home of this process, so that home is moved for the whole file: nothing started from
 * here can find the desktop app's Codex, whatever environment a test hands over. `REAL_HOME` is kept for
 * the guard, which must still tell the real home from a sandbox.
 */
const REAL_HOME = homedir();
const PROCESS_HOME = mkdtempSync(join(tmpdir(), "codex-bridge-readme-home-"));
process.env.HOME = PROCESS_HOME;
process.on("exit", () => rmSync(PROCESS_HOME, { recursive: true, force: true }));

/** Headings, tables and code blocks of a page, and its prose with the code blocks left out. */
function parse(text) {
  const headings = [];
  const tables = [];
  const codeBlocks = [];
  const prose = [];
  let fence = null;
  let block = null;
  let table = null;
  for (const line of text.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length) {
        codeBlocks.push(block);
        fence = null;
      } else block.body.push(line);
      prose.push("");
      continue;
    }
    if (mark) {
      fence = mark[1];
      block = { lang: mark[2].trim(), body: [] };
      prose.push("");
      continue;
    }
    prose.push(line);
    const heading = /^(#{1,6}) (.*)$/.exec(line);
    if (heading) headings.push({ level: heading[1].length, text: heading[2] });
    if (line.startsWith("|")) {
      if (!table) {
        table = [];
        tables.push(table);
      }
      table.push(line);
    } else table = null;
  }
  return { headings, tables, codeBlocks, prose: prose.join("\n") };
}

// A cell is split on the pipes that are not escaped, so `<allow\|deny>` stays one value.
const cells = (line) => line.replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
const headerOf = (table) => cells(table[0])[0];
/** Rows of a table without its header row and the line under it. */
const rowsOf = (table) => table.slice(2);
const tableWithHeader = (page, names) => {
  const table = page.tables.find((candidate) => names.includes(headerOf(candidate)));
  assert.ok(table, `no table with the header ${names.join(" / ")}`);
  return table;
};
const backticked = (text) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
const jsonOf = (text) => parse(text).codeBlocks.filter((block) => block.lang === "json").map((block) => JSON.parse(block.body.join("\n")));

/**
 * The numbers of the prose and of the code blocks that are not JSON (a comment on a command line counts),
 * with "5 万" and "50,000" written the same way.
 */
function numbers(text) {
  const page = parse(text);
  const code = page.codeBlocks.filter((block) => block.lang !== "json").map((block) => block.body.join("\n")).join("\n");
  const normalized = `${page.prose}\n${code}`
    .replace(/(\d),(\d{3})(?!\d)/g, "$1$2")
    .replace(/(\d+)\s*万/g, (_, value) => String(Number(value) * 10000));
  const counts = new Map();
  for (const number of normalized.match(/\d+(?:\.\d+)?/g) ?? []) counts.set(number, (counts.get(number) ?? 0) + 1);
  return counts;
}

const cli = [read("docs/cli.md"), read("docs/cli.en.md")];
const resultPages = [read("docs/result.md"), read("docs/result.en.md")];
const policyPages = [read("docs/unattended.md"), read("docs/unattended.en.md")];
function section(text, language, [first, last]) {
  const from = text.indexOf(`## ${language === "zh" ? first.zh : first.en}\n`);
  const to = last ? text.indexOf(`## ${language === "zh" ? last.zh : last.en}\n`) : text.length;
  assert.ok(from !== -1 && to > from, `the section ${first.en} was not found`);
  return text.slice(from, to);
}

test("bilingual quickstarts and CLI workflows follow the same structure and state the same numbers", () => {
  for (const [name, [chinese, english]] of [
    ["README", [zh, en]],
    ["CLI", cli],
    ["workflows", [read("docs/workflows.md"), read("docs/workflows.en.md")]],
  ]) {
    const pageZh = parse(chinese);
    const pageEn = parse(english);
    assert.deepEqual(pageEn.headings.map(({ level }) => level), pageZh.headings.map(({ level }) => level), name);
    assert.deepEqual(pageEn.tables.map(rowsOf).map(({ length }) => length), pageZh.tables.map(rowsOf).map(({ length }) => length), name);
    assert.deepEqual(pageEn.codeBlocks.map(({ lang, body }) => [lang, body.length]), pageZh.codeBlocks.map(({ lang, body }) => [lang, body.length]), name);
    const countsZh = numbers(chinese);
    const countsEn = numbers(english);
    const different = [...new Set([...countsZh.keys(), ...countsEn.keys()])]
      .filter((number) => countsZh.get(number) !== countsEn.get(number));
    assert.deepEqual(different, [], `${name}: a number appears a different number of times`);
  }
});

test("bilingual reference pages show the same JSON samples, in the same order", () => {
  for (const [chinese, english] of [
    resultPages,
    policyPages,
    [read("docs/troubleshooting.md"), read("docs/troubleshooting.en.md")],
  ]) {
    const samples = (page) => parse(page).codeBlocks.filter(({ lang }) => lang === "json").map(({ body }) => body);
    assert.deepEqual(samples(english), samples(chinese));
  }
});

/**
 * A home and a working directory of their own, in which the fake is the only Codex there is. The machine
 * this runs on can have a real Codex in its default locations, so the bundle lookup is sent to a path
 * that holds nothing, and the explicit candidate is the fake.
 */
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-readme-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const box = {
    root,
    cwd,
    home: join(root, "home"),
    env: {
      HOME: join(root, "home"),
      PATH: "/usr/bin:/bin",
      CODEX_APP: join(root, "none.app"),
      CODEX_BRIDGE_HOME: join(root, "bridge"),
      CODEX_BRIDGE_CODEX: FAKE,
      // Signed in to the fake, as the samples are: `credentialSources` is `["login"]`.
      FAKE_CODEX_ACCOUNT: "acct-email-5f3a@example.invalid,acct-user-91cd",
      FAKE_CODEX_PIDFILE: join(root, "fake.pid"),
      // The fake writes every thread it starts or resumes here, so a later server can resume one.
      FAKE_CODEX_STATE: join(root, "threads.jsonl"),
    },
  };
  // The rule of AGENTS.md for every script that starts the bridge: the environment the bridge will read
  // names the fake app-server, keeps its records out of the real home, and carries no end-to-end switch.
  insistOnFake(box.env, { realHome: REAL_HOME });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return box;
}

/**
 * One task on the fake over a real pipe, with the real lookup of the binary, as a caller asks for it.
 * `options` is what executeTask takes next to the request (`signal`, `onEvent`): they are not fields of it.
 */
const run = (box, request = {}, options = {}) =>
  executeTask({ text: "scenario:file hello.py", cwd: box.cwd, ...request }, { env: box.env, home: box.home, ...options });

/**
 * `main` in this process, writing into strings, with the environment of the sandbox. With `codex` false
 * the lookup finds nothing, as on a machine without Codex. The guard refuses such an environment by
 * design, so that one call is made safe another way: the home of this process is the sandbox's while it
 * runs, and the real lookup is asked first whether that environment has any candidate at all.
 */
async function command(box, args, { codex = true } = {}) {
  const env = { ...box.env };
  const realHome = process.env.HOME;
  if (codex) insistOnFake(env, { realHome: REAL_HOME });
  if (!codex) {
    delete env.CODEX_BRIDGE_CODEX;
    process.env.HOME = box.home;
    try {
      assert.deepEqual(codexCandidates({ env, home: box.home }), [], "refusing to call main with an environment that has a Codex candidate");
    } catch (error) {
      process.env.HOME = realHome;
      throw error;
    }
  }
  const output = { stdout: "", stderr: "" };
  const io = {
    env,
    stdout: { write: (chunk) => (output.stdout += chunk, true) },
    stderr: { write: (chunk) => (output.stderr += chunk, true) },
    stdin: new PassThrough(),
  };
  try {
    const code = await main([...args, "--compact"], io);
    return { code, document: JSON.parse(output.stdout) };
  } finally {
    process.env.HOME = realHome;
  }
}

/**
 * The fields whose value is the same in every run of the same scenario: the bridge's own words and
 * numbers, not what a run is given by the clock, the directory, or the fake's ids. The rule holds for
 * the fields of the document and of the entries of its arrays, and no deeper: below a `status` can be a
 * path (`files.status`) or a command with a run id in it (`next.status`).
 */
const SAME_EVERY_RUN = new Set([
  "schema", "state", "ok", "exitCode", "resultType", "stopReason", "turnCount", "inputId", "usage",
  "mode", "permissionMode", "planMode", "effectiveMode", "approvalPolicy", "approvalsReviewer", "sandbox", "model",
  "title", "continuedSession", "response", "error", "credentialSources", "hint",
  "type", "phase", "tool", "status", "decision", "decidedBy", "kind", "toolName", "resolution", "source", "app",
  "additions", "deletions", "binary", "toolNames",
]);

/**
 * The field of a sample that differs, named by its path, or null. A field of `SAME_EVERY_RUN` must have
 * the value it has in the fresh document. Another field only has to be there, with the same type. A null
 * on either side agrees with anything, and an array in an excerpt may show only the first entries; with
 * `whole` it must have all of them, and every field must be where the document has it.
 */
function firstDifference(shown, fresh, path = "$", { whole = false, shallow = true } = {}) {
  if (shown === null || fresh === null) return null;
  if (Array.isArray(shown) || Array.isArray(fresh)) {
    if (!Array.isArray(shown) || !Array.isArray(fresh) || (whole ? shown.length !== fresh.length : shown.length > fresh.length)) return path;
    return shown.flatMap((entry, index) => firstDifference(entry, fresh[index], `${path}[${index}]`, { whole, shallow }))[0] ?? null;
  }
  if (typeof shown === "object" && typeof fresh === "object") {
    const shownKeys = Object.keys(shown);
    const freshKeys = Object.keys(fresh);
    // A field the sample has and the document no longer has, or the other way round: the order says which.
    if (whole ? shownKeys.join() !== freshKeys.join() : shownKeys.some((key) => !freshKeys.includes(key))) return `${path} (fields: ${shownKeys.join(", ")})`;
    for (const key of shownKeys) {
      // An array keeps the rule for its entries (`toolCalls[].status`); an object under either ends it.
      const deeper = { whole, shallow: shallow && Array.isArray(shown[key]) };
      const wrong = shallow && SAME_EVERY_RUN.has(key) ? JSON.stringify(shown[key]) !== JSON.stringify(fresh[key]) : firstDifference(shown[key], fresh[key], `${path}.${key}`, deeper) !== null;
      if (wrong) return `${path}.${key}`;
    }
    return null;
  }
  return typeof shown === typeof fresh ? null : path;
}

test("the README doctor and first read-only task work through the launcher with the fake", (t) => {
  const box = sandbox(t);
  const env = { ...box.env, CODEX_BRIDGE_NODE: process.execPath };
  mkdirSync(join(box.cwd, "bin"));
  symlinkSync(resolve(ROOT, "bin/codex-bridge"), join(box.cwd, "bin/codex-bridge"));
  for (const [name, text] of [["README.md", zh], ["README.en.md", en]]) {
    const lines = text.trimEnd().split("\n");
    assert.ok(lines.length >= 75 && lines.length <= 95, name);
    const doctorLine = lines.indexOf("./bin/codex-bridge doctor");
    const runLine = lines.findIndex((line) => line.startsWith("./bin/codex-bridge run "));
    assert.ok(doctorLine >= 14 && doctorLine <= 16, name);
    assert.ok(runLine > doctorLine && runLine <= 22, name);
    const approval = lines.slice(0, runLine).find((line) => line.includes("`--interactive`") &&
      (line.includes("automatically approves") || line.includes("自动批准")));
    assert.ok(approval, `${name}: explain the approval default before the first task`);
    const task = /^\.\/bin\/codex-bridge run "([^"\n]+)" \\$/.exec(lines[runLine]);
    assert.ok(task, `${name}: document a single quoted prompt followed by the task options`);
    const options = lines[runLine + 1].trim();
    assert.equal(options, "--cwd . --mode plan --permission-policy deny --approvals-reviewer user", name);
    assert.equal(lines[runLine + 2], "```", name);
    writeFileSync(join(box.cwd, "README.md"), text);
    const launch = (args) => {
      insistOnFake(env, { realHome: REAL_HOME });
      const subprocess = spawnSync("./bin/codex-bridge", args, { cwd: box.cwd, env, encoding: "utf8", timeout: 10_000 });
      assert.ifError(subprocess.error);
      assert.equal(subprocess.status, 0, subprocess.stderr);
      return JSON.parse(subprocess.stdout);
    };
    const doctor = launch(["doctor"]);
    assert.equal(doctor.ok, true);
    assert.equal(doctor.environment.source, "env");
    assert.equal(doctor.environment.version, "0.0.0-fake");
    const completed = launch(["run", task[1], ...options.split(" ")]);
    assert.equal(completed.schema, RESULT_SCHEMA);
    assert.equal(completed.state, "completed");
    assert.equal(completed.ok, true);
    assert.equal(completed.effectiveMode, "plan");
    assert.equal(completed.sandbox.type, "readOnly");
    assert.equal(completed.approvalsReviewer, "user");
    assert.equal(completed.agent.version, "0.0.0-fake");
    assert.match(completed.response, /Add `greet\(name\)` and tests/);
    assert.deepEqual(completed.fileChanges, []);
  }
});

test("result reference samples show what the program prints now", { timeout: 60_000 }, async (t) => {
  const samples = jsonOf(resultPages[0]);
  // The complete document first, then the excerpts, in the order of the page.
  const producers = [
    // `show <runId>`: the result with `files`, which the command line adds.
    async (box) => {
      box.printed = (await command(box, ["run", "scenario:file hello.py", "--cwd", box.cwd])).document;
      return (await command(box, ["show", box.printed.runId])).document;
    },
    (box) => run(box, { text: "scenario:file-change-approval", permissionPolicy: "deny" }),
    (box) => run(box, { text: "scenario:async-question 5" }),
    (box) => run(box, { text: "scenario:plan", mode: "plan" }),
    (box) => run(box, { text: "scenario:fail" }),
    (box) => run(box, { text: "scenario:fail object" }),
    (box) => run(box, { text: "scenario:hang-message", timeoutMs: 150 }),
    (box) => {
      const controller = new AbortController();
      return run(box, { text: "scenario:hang" }, { signal: controller.signal, onEvent: (type) => type === "turn.started" && controller.abort() });
    },
    async (box) => (await command(box, ["run", "fix", "the", "--quiet", "flag"])).document,
    async (box) => (await command(box, ["run", "list the files", "--cwd", box.cwd, "--quiet"], { codex: false })).document,
    // The documents of `start` and of `status`: one background run stands for both.
    async (box) => {
      box.started = (await command(box, ["start", "scenario:async-question 800", "--cwd", box.cwd])).document;
      t.after(() => {
        try {
          process.kill(box.started.pid, "SIGKILL");
        } catch {
          /* the worker is gone, as it should be */
        }
      });
      return box.started;
    },
    // `status <runId>` of the run that is under way, as a reader asks for it: not in the moment between
    // `start` returning and the worker writing that it runs.
    async (box) => {
      for (let poll = 0; poll < 200; poll++) {
        const { document } = await command(box, ["status", box.started.runId]);
        if (document.state === "running" && document.progress?.length > 0) return document;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail("the worker of `start` was never seen running");
    },
    (box) => box.printed,
  ];
  assert.equal(samples.length, producers.length, "a JSON sample of docs/result.md has no producer here, or one has too many");
  const box = sandbox(t);
  for (const [index, produce] of producers.entries()) {
    const fresh = await produce(box);
    const whole = index === 0 || index === samples.length - 1;
    const wrong = firstDifference(samples[index], fresh, "$", { whole });
    assert.equal(wrong, null, `JSON block ${index + 1} of docs/result.md no longer shows what the program prints: ${wrong}`);
  }
  // The worker of `start` is not left behind.
  await command(box, ["wait", box.started.runId]);
  assert.equal(isProcessAlive(box.started.pid), false, "the worker of `start` is still running");
});

test("the JSON samples of docs/unattended.md show what the program prints now", { timeout: 60_000 }, async (t) => {
  const samples = jsonOf(policyPages[0]);
  const box = sandbox(t);
  // In the order of the page: the reviewer's one warning, a plan thread continued without a mode, and
  // any thread continued without a mode.
  const producers = [
    (env) => run(env, { text: "scenario:echo", approvalsReviewer: "auto_review" }),
    async (env) => {
      const planned = await run(env, { text: "scenario:plan", mode: "plan" });
      return run(env, { sessionId: planned.sessionId, text: "scenario:file note.txt" });
    },
    async (env) => {
      const first = await run(env, { text: "scenario:echo", mode: "yolo", thoughtLevel: "low" });
      return run(env, { sessionId: first.sessionId, text: "scenario:echo" });
    },
  ];
  assert.equal(samples.length, producers.length, "a JSON sample of docs/unattended.md has no producer here, or one has too many");
  for (const [index, produce] of producers.entries()) {
    const fresh = await produce(box);
    const document = Object.fromEntries(Object.keys(samples[index]).map((key) => [key, fresh[key]]));
    const wrong = firstDifference(samples[index], document);
    assert.equal(wrong, null, `JSON block ${index + 1} of docs/unattended.md no longer shows what the program prints: ${wrong}`);
  }
});

test("both result references document the printed and stored fields in wire order", () => {
  for (const [index, language] of ["zh", "en"].entries()) {
    const text = resultPages[index];
    const [complete, ...excerpts] = jsonOf(text);
    const fields = Object.keys(complete);
    const printed = fields.filter((field) => field !== "transcript");
    assert.equal(complete.schema, "codex-bridge/run-result/1");
    assert.deepEqual(Object.keys(excerpts.at(-1)), printed, language);
    assert.deepEqual(excerpts.at(-1), Object.fromEntries(printed.map((field) => [field, complete[field]])), language);
    const heading = language === "zh" ? "字段" : "Field";
    const page = parse(text);
    const detailed = rowsOf(tableWithHeader(page, [heading])).map((row) => backticked(cells(row)[0])[0]);
    assert.deepEqual(detailed, fields, language);
    const summary = section(text, language, [{ zh: "结果文档", en: "The result document" }]);
    const names = rowsOf(tableWithHeader(parse(summary), [heading])).flatMap((row) =>
      backticked(cells(row)[0]).map((name) => name.replace(/\[\]$/, "")));
    assert.deepEqual(names, printed, language);
    const optional = rowsOf(tableWithHeader(page, ["可选字段", "Optional field"])).map((row) => backticked(cells(row)[0])[0]);
    assert.deepEqual(optional, ["deferredQuestions", "taskState", "continuationOf"], language);
  }
});

test("every command, option, exit code and environment variable of the program is in both CLI references, and they name no other", () => {
  const option = /"(--[a-z-]+)":/g;
  const options = new Set([...read("src/args.js").matchAll(option), ...read("src/cli.js").matchAll(option)].map((match) => match[1]));
  const commands = [...read("src/cli.js").split("const COMMANDS = {")[1].split("};")[0].matchAll(/^\s+([a-z]+): command/gm)].map((match) => match[1]);
  const inHelp = [...HELP.matchAll(/^  codex-bridge ([a-z]+) /gm)].map((match) => match[1]);
  // What the program reads in the environment: the shell of the launcher by name, the sources as
  // `env.CODEX_…`. A constant of the code that happens to be spelled like one is not an environment variable.
  const sources = ["bin/codex-bridge", ...readdirSync(resolve(ROOT, "src")).filter((file) => file.endsWith(".js")).map((file) => `src/${file}`), ...readdirSync(resolve(ROOT, "src/codex")).map((file) => `src/codex/${file}`)];
  const variables = new Set(
    sources.flatMap((file) => [...read(file).matchAll(file === "bin/codex-bridge" ? /\bCODEX_[A-Z0-9_]+\b/g : /\benv\.(CODEX_[A-Z0-9_]+)/g)].map((match) => match[1] ?? match[0])),
  );
  assert.ok(options.has("--approvals-reviewer") && options.has("--no-probe") && commands.includes("doctor"), "the sources were read wrong");
  assert.ok(variables.has("CODEX_BRIDGE_CODEX") && variables.has("CODEX_BRIDGE_HOME") && variables.has("CODEX_APP") && variables.has("CODEX_HOME"), "the sources were read wrong");
  assert.deepEqual([...inHelp].sort(), [...commands].sort(), "the help and the commands of the program differ");

  for (const [index, language] of ["zh", "en"].entries()) {
    const text = cli[index];
    const page = parse(text);
    const commandsAndOptions = section(text, language, [{ zh: "命令", en: "Commands" }, { zh: "退出码", en: "Exit codes" }]);
    // Every option the parser takes is documented, between the command table and the exit codes.
    for (const name of options) assert.match(commandsAndOptions, new RegExp(`${name}(?![a-z-])`), `${language}: ${name} is not in the command section`);
    // And every option that section names is one the parser takes.
    const named = new Set([...commandsAndOptions.matchAll(/--[a-z][a-z-]*/g)].map((match) => match[0]));
    assert.deepEqual([...named].filter((name) => !options.has(name)), [], `${language}: the command section names an option the program does not take`);

    const commandRows = rowsOf(tableWithHeader(page, language === "zh" ? ["命令"] : ["Command"]));
    for (const command of commands) assert.ok(commandRows.some((row) => cells(row)[0].startsWith(`\`${command} `)), `${language}: command ${command} has no row`);
    assert.equal(commandRows.length, commands.length, `${language}: a row describes a command the program does not have`);

    const exitRows = rowsOf(tableWithHeader(page, language === "zh" ? ["码"] : ["Code"]));
    const codes = [...new Set(Object.values(EXIT))];
    assert.deepEqual(exitRows.map((row) => cells(row)[0]), codes.map((code) => `\`${code}\``), `${language}: the exit code table is not the program's`);
    // The launcher's own exit code, when it finds no Node.js (bin/codex-bridge).
    assert.match(read("bin/codex-bridge"), /exit 127/);
    assert.ok(section(text, language, [{ zh: "退出码", en: "Exit codes" }, { zh: "配置", en: "Configuration" }]).includes("`127`"), `${language}: exit code 127 is not documented`);

    const configuration = section(text, language, [{ zh: "配置", en: "Configuration" }]);
    for (const name of variables) assert.ok(configuration.includes(`\`${name}\``), `${language}: ${name} is not in the configuration section`);
  }
});

test("the modes are the code's, in the code's order, in both policy and CLI references", () => {
  const names = Object.keys(MODES);
  assert.ok(HELP.includes(names.join(" | ")), "the help does not list the modes in the order of the table that decides what each becomes");
  for (const [index, language] of ["zh", "en"].entries()) {
    const page = parse(policyPages[index]);
    const rows = rowsOf(tableWithHeader(page, ["`--mode`"]));
    assert.deepEqual(rows.map((row) => backticked(cells(row)[0])[0]), names, `${language}: the mode table is not in the order of the code`);
    rows.forEach((row, index) => {
      const [name, policy, sandbox] = cells(row);
      assert.ok(policy.includes(`\`${MODES[names[index]].approvalPolicy}\``), `${language}: ${names[index]} is not shown with the approval policy it becomes`);
      assert.ok(sandbox.includes(`\`${MODES[names[index]].sandbox}\``), `${language}: ${names[index]} is not shown with the sandbox it becomes`);
    });
    // The option that takes a mode names them in the same order.
    const optionRow = rowsOf(tableWithHeader(parse(cli[index]), language === "zh" ? ["选项"] : ["Option"])).find((row) => cells(row)[0] === "`--mode <mode>`");
    assert.ok(optionRow, `${language}: --mode has no row`);
    assert.deepEqual(backticked(cells(optionRow)[1]).filter((name) => names.includes(name)), names, `${language}: the --mode row does not name the modes in the order of the code`);
  }
});

test("both developer pages list the library exports and the required guard", async () => {
  const exported = Object.keys(await import("../../src/index.js")).filter((name) => name !== "runTask");
  const guard = await import("../fixtures/insist-on-fake.mjs");
  assert.equal(typeof guard.insistOnFake, "function");
  for (const [file, start] of [
    ["docs/development.md", "入口还导出了"],
    ["docs/development.en.md", "The entry point also exports"],
  ]) {
    const page = read(file);
    const from = page.indexOf(start);
    assert.ok(from !== -1, file);
    const named = backticked(page.slice(from).split("\n\n")[0]).filter((name) => !name.includes("/"));
    assert.deepEqual([...named].sort(), [...exported].sort(), file);
    assert.ok(page.includes("`test/fixtures/insist-on-fake.mjs`") && page.includes("`insistOnFake(env)`"), file);
  }
});

function anchors(text) {
  const page = parse(text);
  const ids = new Set();
  for (const { text: heading } of page.headings) {
    const slug = heading.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replace(/ /g, "-");
    let id = slug;
    for (let n = 1; ids.has(id); n++) id = `${slug}-${n}`;
    ids.add(id);
  }
  for (const [, id] of page.prose.matchAll(/<a (?:name|id)="([^"]+)"><\/a>/g)) ids.add(id);
  return ids;
}

test("relative links lead to repository files and existing Markdown anchors", () => {
  for (const page of ["README.md", "README.en.md", "AGENTS.md", ...DOCS, "skills/codex-bridge/SKILL.md"]) {
    for (const [, target] of parse(read(page)).prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [file, fragment] = target.split("#");
      const path = file ? resolve(ROOT, dirname(page), decodeURIComponent(file)) : resolve(ROOT, page);
      assert.ok(existsSync(path), `${page}: the link to ${target} leads nowhere`);
      if (fragment && path.endsWith(".md")) {
        assert.ok(anchors(read(path)).has(decodeURIComponent(fragment)), `${page}: the anchor in ${target} is missing`);
      }
    }
  }
});

test("the documentation has no path of one machine, and no e-mail address", () => {
  for (const page of ["README.md", "README.en.md", ...DOCS, "skills/codex-bridge/SKILL.md"]) {
    const text = read(page);
    // The name is joined here so that the repository does not contain it, not even in this test.
    assert.ok(!text.includes(["Cascade", "Projects"].join("")), `${page}: names a directory of one machine`);
    for (const [, area, name] of text.matchAll(/\/(Users|home)\/([^/\s`"'`)，。]+)/g))
      assert.ok(name === "<you>" || name === "me", `${page}: /${area}/${name} is a path of one machine`);
    // One labelled part of the domain is enough (`name@domain.com`); a pattern that asks for two lets
    // the most common address through.
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/, `${page}: holds an e-mail address`);
  }
});

// The wording rules of the pages written with the READMEs. Each entry is a name and a pattern that plain
// technical writing does not need: long dashes, curly quotes, arrows in prose, and a few stock phrases.
const SLOP = [
  ["long dash", /——|—|–/],
  ["ai vocabulary", /\b(additionally|crucial|delve|enhance|foster|landscape|pivotal|showcase|testament|underscore|vibrant|seamless|robust|leverage|utilize|comprehensive|streamline|effortless)\b/i],
  ["serves as", /\b(serves? as|stands as|boasts?|features?)\b/i],
  ["not just but", /\bnot (just|only|merely)\b[^.]{0,40}\bbut\b/i],
  ["metaphor noun", /\b(substrate|wedge|vector|nexus|primitive|harness|paradigm|ratchet|north star|flywheel)\b/i],
  ["chatbot phrase", /\b(I hope this helps|let me know if|feel free to)\b/i],
  ["filler", /\b(in order to|it is important to note that|it's worth noting|it is worth noting)\b/i],
  ["emoji", /\p{Extended_Pictographic}/u],
  ["curly quote", /[“”‘’]/],
  ["zh: a physical verb for thinking", /接住|击穿|拆解|打通|抓住|落地|深耕|赋能|抓手|沉淀|闭环|拉齐|对齐|链路|痛点|颗粒度/],
  ["zh: not A but B", /不是[^。；]{1,40}而是/],
  ["zh: a judgement and a colon", /(很简单|有几个亮点|最让人印象深刻|核心理念|清晰分层|最值得知道|值得知道的|需要注意的是|需要知道的是)[^。；]{0,12}：/],
  ["zh: colloquial metaphor", /手滑|跟着这条链|抢额度|撞(上|套餐|限流)|花(的|了)?(是)?(个人账号|API|套餐|两份)|白等|兜底|兜住|改口|收场|拖着|拖着跑|卡住|摸|踩|扛/],
  ["arrow in prose", /→/],
];

test("the prose of the documentation is plain", () => {
  for (const page of WRITTEN) {
    // Code is left out: it holds names, values and samples, not prose.
    const prose = parse(read(page)).prose.replace(/`[^`]*`/g, " ");
    for (const [label, pattern] of SLOP) {
      const hits = [...prose.matchAll(new RegExp(pattern.source, pattern.flags.includes("u") ? "giu" : "gi"))];
      assert.deepEqual(hits.length, 0, `${page}: ${label} at ${JSON.stringify(prose.slice(Math.max(0, hits[0]?.index ?? 0), (hits[0]?.index ?? 0) + 30))}`);
    }
  }
});

test("the documentation index of each README lists every page under docs/", () => {
  for (const [text, heading] of [[zh, "## 文档"], [en, "## Documentation"]]) {
    const index = text.slice(text.indexOf(`${heading}\n`));
    for (const doc of DOCS) assert.ok(index.includes(`](${doc})`), `the index does not list ${doc}`);
  }
  assert.match(zh.split("\n").slice(0, 4).join("\n"), /\[English\]\(README\.en\.md\)/);
  assert.match(en.split("\n").slice(0, 4).join("\n"), /\[中文\]\(README\.md\)/);
});
