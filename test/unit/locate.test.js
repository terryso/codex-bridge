import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BridgeError } from "../../src/protocol.js";
import {
  CODEX_APP_RELATIVE,
  CODEX_HOME,
  codexCandidates,
  inspectEnvironment,
  locateCodex,
  parseCodexVersion,
} from "../../src/codex/locate.js";

/**
 * A throwaway "~" with whichever Codex installs a test asks for. Every binary is a plain file the test
 * wrote, and `io.runVersion` answers for it from `versions`, so nothing is started unless a test says so.
 * The module looks in the real /Applications. `place` keeps what it finds there under the temp directory.
 */
function layout(t) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-locate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "on-path");
  mkdirSync(home);

  const versions = new Map();
  const probed = [];
  const write = (file, content = "#!/bin/sh\n# a stand-in for codex\n") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const place = (file) => file.replace("/Applications", join(root, "Applications"));
  const binary = (file, output) => {
    write(place(file));
    versions.set(file, output);
    return file;
  };
  const install = {
    // `base` defaults to /Applications, as the module will see it.
    app: (version = "0.177.1", name = "ChatGPT.app", base = "/Applications") =>
      binary(join(base, name, CODEX_APP_RELATIVE), `codex-cli ${version}\n`),
    path: (version = "0.171.0") => binary(join(binDir, "codex"), `codex-cli ${version}\n`),
    known: (version = "0.171.0") => binary(join(home, ".local", "bin", "codex"), `codex-cli ${version}\n`),
  };
  const io = {
    existsSync: (file) => existsSync(place(file)),
    runVersion: (bin) => {
      probed.push(bin);
      const output = versions.get(bin);
      // No entry stands for a binary that cannot be started at all.
      if (output === undefined) throw new Error(`spawnSync ${bin} EACCES`);
      return output;
    },
  };
  const options = (extraEnv = {}, platform = "darwin") => ({
    env: { HOME: home, PATH: binDir, ...extraEnv },
    home,
    platform,
    io,
  });
  return { root, home, binDir, binary, install, versions, probed, write, options };
}

/** What a caller is told about the chosen binary. */
const chosen = ({ bin, source, version, app }) => ({ bin, source, version, app });

test("an explicit CODEX_BRIDGE_CODEX outranks the app bundle, PATH and the known path", async (t) => {
  const world = layout(t);
  const bundled = world.install.app();
  const onPath = world.install.path();
  const known = world.install.known();
  const explicit = join(world.root, "elsewhere", "codex");
  world.binary(explicit, "codex-cli 0.180.0\n");
  const options = world.options({ CODEX_BRIDGE_CODEX: explicit });

  assert.deepEqual(codexCandidates(options), [
    { bin: explicit, source: "env", app: null },
    { bin: bundled, source: "app-bundle", app: "/Applications/ChatGPT.app" },
    { bin: onPath, source: "path", app: null },
    { bin: known, source: "known-path", app: null },
  ]);
  const located = await locateCodex(options);
  assert.deepEqual(chosen(located), { bin: explicit, source: "env", version: "0.180.0", app: null });
  // The three it outranked are never started.
  assert.deepEqual(world.probed, [explicit]);
});

test("the binary bundled with the desktop app outranks codex on PATH", async (t) => {
  const world = layout(t);
  const onPath = world.install.path("0.171.0");
  const bundled = world.install.app("0.177.1");

  const located = await locateCodex(world.options());
  assert.deepEqual(chosen(located), {
    bin: bundled,
    source: "app-bundle",
    version: "0.177.1",
    app: "/Applications/ChatGPT.app",
  });
  assert.deepEqual(world.probed, [bundled], "the binary on PATH is not started");
});

test("codex on PATH outranks ~/.local/bin/codex, which works without an interactive shell", async (t) => {
  const world = layout(t);
  const known = world.install.known("0.170.0");
  const onPath = world.install.path("0.171.0");

  const fromPath = await locateCodex(world.options());
  assert.deepEqual(chosen(fromPath), { bin: onPath, source: "path", version: "0.171.0", app: null });

  // ~/.local/bin is on PATH only once a login shell has read its profile.
  rmSync(onPath);
  const fromKnown = await locateCodex(world.options({ PATH: "" }));
  assert.deepEqual(chosen(fromKnown), { bin: known, source: "known-path", version: "0.170.0", app: null });
});

test("CODEX_APP names the app and replaces the default locations", async (t) => {
  const world = layout(t);
  world.install.app("0.177.1");
  const app = join(world.root, "Elsewhere.app");
  const named = join(app, CODEX_APP_RELATIVE);
  world.binary(named, "codex-cli 0.9.0\n");

  const located = await locateCodex(world.options({ CODEX_APP: app }));
  assert.deepEqual(chosen(located), { bin: named, source: "app-bundle", version: "0.9.0", app });

  // A named app without the binary leaves no bundled candidate. The default locations are no fallback.
  const bare = join(world.root, "Bare.app");
  mkdirSync(bare);
  assert.deepEqual(codexCandidates(world.options({ CODEX_APP: bare })), []);
});

test("without CODEX_APP, Codex.app comes before ChatGPT.app and /Applications before ~/Applications", async (t) => {
  const world = layout(t);
  const chatgpt = world.install.app("0.177.1", "ChatGPT.app");
  assert.equal((await locateCodex(world.options())).bin, chatgpt);

  const ownCodex = world.install.app("0.178.0", "Codex.app", join(world.home, "Applications"));
  assert.equal(
    (await locateCodex(world.options())).bin,
    ownCodex,
    "~/Applications/Codex.app outranks /Applications/ChatGPT.app",
  );

  const systemCodex = world.install.app("0.179.0", "Codex.app");
  assert.equal(
    (await locateCodex(world.options())).bin,
    systemCodex,
    "/Applications/Codex.app outranks ~/Applications/Codex.app",
  );
});

test("no Codex anywhere is an environment error that names the three ways to get one", async (t) => {
  const world = layout(t);
  let message;
  await assert.rejects(locateCodex(world.options()), (error) => {
    assert.ok(error instanceof BridgeError, "callers branch on BridgeError.kind");
    assert.equal(error.kind, "environment");
    message = error.message;
    return true;
  });
  assert.match(message, /Looked for /);
  for (const way of ["Codex desktop app", "codex CLI", "CODEX_BRIDGE_CODEX"]) {
    assert.ok(message.includes(way), `the message must name "${way}"`);
  }
  assert.deepEqual(world.probed, []);

  // The doctor gets the same answer as a report.
  assert.deepEqual(inspectEnvironment(world.options()), {
    found: false,
    bin: null,
    source: null,
    version: null,
    app: null,
    candidates: [],
    codexHome: join(world.home, ".codex"),
    problems: [message],
  });
});

test("parseCodexVersion reads a release and a pre-release, and nothing else", () => {
  assert.equal(parseCodexVersion("codex-cli 0.171.0"), "0.171.0");
  assert.equal(parseCodexVersion("codex-cli 0.174.0-alpha.17"), "0.174.0-alpha.17");
  // What a process hands back: a trailing newline, CRLF, and lines after the first.
  assert.equal(parseCodexVersion("codex-cli 0.171.0\n"), "0.171.0");
  assert.equal(parseCodexVersion("codex-cli 0.171.0\r\ncodex-app-server 0.171.0\n"), "0.171.0");
  for (const junk of [
    "",
    "codex-cli",
    "codex-cli ",
    "codex-cli dev",
    "codex 0.171.0",
    "0.171.0",
    "warning: config\ncodex-cli 0.171.0",
    "codex-cli 0.171.0 extra",
    undefined,
    null,
    7,
  ]) {
    assert.equal(parseCodexVersion(junk), null, JSON.stringify(junk));
  }
});

test("a candidate whose version cannot be read is skipped and reported", async (t) => {
  const world = layout(t);
  const bundled = world.install.app();
  const onPath = world.install.path();
  const known = world.install.known("0.170.0");
  world.versions.set(bundled, "codex-cli\n"); // runs, but prints no version
  world.versions.delete(onPath); // does not start

  const located = await locateCodex(world.options());
  assert.deepEqual(chosen(located), { bin: known, source: "known-path", version: "0.170.0", app: null });

  // The doctor runs every candidate and names each one that gave no version.
  world.probed.length = 0;
  const report = inspectEnvironment(world.options());
  assert.deepEqual(chosen(report), { bin: known, source: "known-path", version: "0.170.0", app: null });
  assert.deepEqual(world.probed, [bundled, onPath, known]);
  assert.deepEqual(
    report.candidates.map((candidate) => [candidate.source, candidate.version]),
    [
      ["app-bundle", null],
      ["path", null],
      ["known-path", "0.170.0"],
    ],
  );
  assert.deepEqual(report.problems, [`no version from ${bundled}`, `no version from ${onPath}`]);
});

test("CODEX_HOME names the directory the report shows, and ~/.codex is the default", (t) => {
  const world = layout(t);
  assert.equal(inspectEnvironment(world.options()).codexHome, join(world.home, ".codex"));
  assert.equal(
    inspectEnvironment(world.options({ CODEX_HOME: join(world.root, "elsewhere") })).codexHome,
    join(world.root, "elsewhere"),
  );
  assert.equal(CODEX_HOME, process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
});

test("a path that is missing or not a file is not a candidate", (t) => {
  const world = layout(t);
  // Directories where the binary should be: an app bundle passed as CODEX_BRIDGE_CODEX, and a folder
  // called codex inside a directory on PATH.
  const app = join(world.root, "ChatGPT.app");
  mkdirSync(app);
  mkdirSync(join(world.binDir, "codex"), { recursive: true });
  // The installer's symlink, left pointing at a package that is gone. And one that points at itself, which
  // cannot even be stat'ed.
  if (process.platform !== "win32") {
    mkdirSync(join(world.home, ".local", "bin"), { recursive: true });
    symlinkSync(join(world.root, "removed", "bin", "codex"), join(world.home, ".local", "bin", "codex"));
    symlinkSync(join(world.root, "loop"), join(world.root, "loop"));
  }

  assert.deepEqual(codexCandidates(world.options({ CODEX_BRIDGE_CODEX: app })), []);
  assert.deepEqual(codexCandidates(world.options({ CODEX_BRIDGE_CODEX: join(world.root, "missing", "codex") })), []);
  if (process.platform !== "win32") {
    assert.deepEqual(codexCandidates(world.options({ CODEX_BRIDGE_CODEX: join(world.root, "loop") })), []);
  }
});

test("only darwin and linux look for a bundled app", (t) => {
  const world = layout(t);
  const bundled = world.install.app();
  for (const platform of ["darwin", "linux"]) {
    assert.deepEqual(codexCandidates(world.options({}, platform)).map((candidate) => candidate.bin), [bundled], platform);
  }
  for (const platform of ["win32", "freebsd"]) {
    assert.deepEqual(codexCandidates(world.options({}, platform)), [], platform);
  }
});

test("whatever io supplies answers instead of the disk", async () => {
  const io = {
    existsSync: () => false,
    isFile: () => true,
    findOnPath: () => "/only/in/io/codex",
    runVersion: () => "codex-cli 1.2.3\n",
  };
  const options = {
    env: { CODEX_BRIDGE_CODEX: "/explicit/codex", PATH: "/nothing/here" },
    home: "/home/nobody",
    platform: "darwin",
    io,
  };
  assert.deepEqual(chosen(await locateCodex(options)), {
    bin: "/explicit/codex",
    source: "env",
    version: "1.2.3",
    app: null,
  });
  assert.deepEqual(inspectEnvironment(options).candidates, [
    { bin: "/explicit/codex", source: "env", app: null, version: "1.2.3" },
    { bin: "/only/in/io/codex", source: "path", app: null, version: "1.2.3" },
    { bin: join("/home/nobody", ".local", "bin", "codex"), source: "known-path", app: null, version: "1.2.3" },
  ]);
});

test(
  "the real probe runs <bin> --version without a shell, and skips what cannot answer",
  { skip: process.platform === "win32" || !existsSync("/bin/sh") },
  async (t) => {
    const world = layout(t);
    // The real probe is used below. Only files under the temp directory may be candidates, so the Codex
    // installed on this machine is never started.
    const io = {
      isFile: (file) => file.startsWith(world.root) && Boolean(statSync(file, { throwIfNoEntry: false })?.isFile()),
      existsSync: (file) => file.startsWith(world.root) && existsSync(file),
    };
    const base = { home: world.home, platform: "darwin", io };

    // A space in the directory: a shell would split the path there.
    const script = join(world.root, "with space", "codex");
    world.write(script, '#!/bin/sh\necho "codex-cli 0.0.1"\necho "a second line"\n');
    chmodSync(script, 0o755);
    const located = await locateCodex({ ...base, env: { CODEX_BRIDGE_CODEX: script } });
    assert.deepEqual(chosen(located), { bin: script, source: "env", version: "0.0.1", app: null });

    const locked = join(world.root, "locked");
    world.write(locked, "codex-cli 9.9.9\n"); // a file without the execute bit
    const junk = join(world.binDir, "codex");
    world.write(junk, '#!/bin/sh\necho "not a version"\n');
    chmodSync(junk, 0o755);
    const report = inspectEnvironment({ ...base, env: { CODEX_BRIDGE_CODEX: locked, PATH: world.binDir } });
    assert.equal(report.found, false);
    assert.deepEqual(
      report.candidates.map((candidate) => [candidate.source, candidate.version]),
      [
        ["env", null],
        ["path", null],
      ],
    );
    assert.deepEqual(report.problems.slice(1), [`no version from ${locked}`, `no version from ${junk}`]);
    assert.match(report.problems[0], /Codex was not found/);
  },
);

test(
  "a script is asked for its version through the bridge's own Node, execute bit or not",
  { skip: process.platform === "win32" },
  async (t) => {
    const world = layout(t);
    // The real probe, as in the test above: only files under the temp directory may be candidates.
    const io = {
      isFile: (file) => file.startsWith(world.root) && Boolean(statSync(file, { throwIfNoEntry: false })?.isFile()),
      existsSync: (file) => file.startsWith(world.root) && existsSync(file),
    };
    // Each script writes down the Node that ran it and what it was given, then answers like codex does.
    const seen = join(world.root, "seen.json");
    const scriptOf = (name, load) => {
      const file = join(world.root, "with space", name);
      world.write(
        file,
        `${load}\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify([process.execPath, process.argv.slice(1)]));\nprocess.stdout.write("codex-cli 0.0.2\\n");\n`,
      );
      assert.equal(statSync(file).mode & 0o100, 0, `${name} carries no execute bit`);
      return file;
    };
    for (const [name, load] of [
      ["codex.mjs", 'import { writeFileSync } from "node:fs";'],
      ["codex.js", 'const { writeFileSync } = require("node:fs");'],
      ["codex.cjs", 'const { writeFileSync } = require("node:fs");'],
    ]) {
      const script = scriptOf(name, load);
      const options = { home: world.home, platform: "darwin", io, env: { CODEX_BRIDGE_CODEX: script, PATH: "" } };
      assert.deepEqual(chosen(await locateCodex(options)), { bin: script, source: "env", version: "0.0.2", app: null }, name);
      // The bridge's own Node, the file, and --version: the way the driver starts it.
      assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), [process.execPath, [script, "--version"]], name);
      // The doctor's report asks the same way.
      assert.equal(inspectEnvironment(options).version, "0.0.2", name);
    }
  },
);
