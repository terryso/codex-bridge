// Finds the Codex binary the bridge starts, and its version.
//
// The bridge is the host of `codex app-server`, so it needs a `codex` executable. This is the only module
// that knows where installations live. It reads paths and versions and nothing else. The app-server loads
// its own config and login from CODEX_HOME (default ~/.codex), which the bridge only reports.

import { execFileSync } from "node:child_process";
import { existsSync as fsExistsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { BridgeError } from "../protocol.js";

/** The `codex` executable inside the desktop app bundle, relative to the `.app` directory. */
export const CODEX_APP_RELATIVE = "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

/** Where the app-server reads its config and login: $CODEX_HOME, else ~/.codex. Read once, when this module loads. */
export const CODEX_HOME = codexHomeDir({ env: process.env, home: homedir() });

// A binary that hangs on `--version` must not hang the bridge.
const VERSION_TIMEOUT_MS = 5_000;

const APP_NAMES = ["Codex.app", "ChatGPT.app"];

const NOT_FOUND =
  "Codex was not found. Looked for a binary named by CODEX_BRIDGE_CODEX, the Codex desktop app bundle, codex " +
  "on PATH and ~/.local/bin/codex. Install the Codex desktop app or the codex CLI, or set CODEX_BRIDGE_CODEX.";

/** "codex-cli 0.171.0" → "0.171.0", "codex-cli 0.174.0-alpha.17" → "0.174.0-alpha.17"; null for anything else. */
export function parseCodexVersion(text) {
  // Only the first line counts, so that whatever a binary prints after its version line is not read.
  const match = typeof text === "string" ? /^codex-cli (\d[0-9A-Za-z.+-]*)$/.exec(text.split(/\r?\n/, 1)[0].trim()) : null;
  return match ? match[1] : null;
}

/**
 * Every Codex binary that exists on this machine, best first. `app` is the `.app` a bundled binary came
 * from, and null for the others.
 *
 * `io` is the outside world, for tests to replace piece by piece: `existsSync(path)`, `isFile(path)`,
 * `findOnPath(name, env)` and `runVersion(bin)`, a synchronous function that returns what `<bin> --version`
 * printed or throws.
 *
 * Why this order. Measured 2026-12-12 on a machine with three installs of three versions: the standalone
 * CLI 0.171.0, the desktop app's bundled 0.177.1 and a Cursor extension's 0.174.0-alpha.17. The user's
 * ~/.codex/config.toml follows the desktop app, so its default model became one that the CLI 0.171.0 does
 * not know. The same default run failed with `modelNotFound` on 0.171.0 (.audit/proto/m1.ndjson) and
 * completed on 0.177.1 (.audit/proto/m1b.ndjson). Every install reads that one config, so the binary the
 * desktop app keeps in step with it goes first. `codex` is on PATH only in an interactive shell there,
 * which is why ~/.local/bin/codex is also looked at on its own.
 */
export function codexCandidates({ env = process.env, home = homedir(), platform = process.platform, io = {} } = {}) {
  const { existsSync, isFile, findOnPath } = resolveIo(io, platform);
  const candidates = [];
  const add = (bin, source, app = null) => candidates.push({ bin, source, app });

  // What was pointed at on purpose is what runs.
  const explicit = env.CODEX_BRIDGE_CODEX?.trim();
  if (explicit && isFile(explicit)) add(explicit, "env");

  // The bundle layout is macOS's (measured: ChatGPT.app holding codex-cli 0.177.1 on darwin). No install on
  // another platform was seen. The lookup is still made on linux, so darwin and linux have bundled-app
  // candidates and every other platform has none.
  if (platform === "darwin" || platform === "linux") {
    // An explicit CODEX_APP replaces the default locations. It is not tried first.
    const named = env.CODEX_APP?.trim();
    const apps = named
      ? [named]
      : APP_NAMES.flatMap((name) => [join("/Applications", name), join(home, "Applications", name)]);
    const app = apps.find((candidate) => existsSync(join(candidate, CODEX_APP_RELATIVE)));
    if (app) add(join(app, CODEX_APP_RELATIVE), "app-bundle", app);
  }

  const onPath = findOnPath("codex", env);
  if (onPath) add(onPath, "path");

  const known = join(home, ".local", "bin", "codex");
  if (isFile(known)) add(known, "known-path");

  return candidates;
}

/**
 * The binary the bridge starts: the first candidate whose `--version` answers, with that version and the
 * whole candidate list. Later candidates are not run. Rejects with BridgeError of kind "environment" when
 * there is none.
 */
export async function locateCodex({ env = process.env, home = homedir(), platform = process.platform, io = {} } = {}) {
  const candidates = codexCandidates({ env, home, platform, io });
  const { runVersion } = resolveIo(io, platform);
  for (const candidate of candidates) {
    const version = versionOf(candidate.bin, runVersion);
    if (version) {
      return { bin: candidate.bin, source: candidate.source, version, app: candidate.app, candidates };
    }
  }
  throw new BridgeError(NOT_FOUND, { kind: "environment" });
}

/**
 * What the doctor prints: every candidate with the version it gave (null when it gave none), the Codex
 * home, and what is wrong. Unlike locateCodex it runs every candidate and it never throws.
 */
export function inspectEnvironment({ env = process.env, home = homedir(), platform = process.platform, io = {} } = {}) {
  const { runVersion } = resolveIo(io, platform);
  const failures = [];
  const candidates = codexCandidates({ env, home, platform, io }).map((candidate) => {
    const version = versionOf(candidate.bin, runVersion);
    if (!version) failures.push(`no version from ${candidate.bin}`);
    return { ...candidate, version };
  });
  const first = candidates.find((candidate) => candidate.version) ?? null;
  return {
    found: first !== null,
    bin: first?.bin ?? null,
    source: first?.source ?? null,
    version: first?.version ?? null,
    app: first?.app ?? null,
    candidates,
    codexHome: codexHomeDir({ env, home }),
    problems: first ? failures : [NOT_FOUND, ...failures],
  };
}

function codexHomeDir({ env, home }) {
  return env.CODEX_HOME?.trim() || join(home, ".codex");
}

/** The real outside world, with whatever `io` supplies put in its place. */
function resolveIo(io, platform) {
  const isFile = io.isFile ?? isFileOnDisk;
  return {
    existsSync: io.existsSync ?? fsExistsSync,
    isFile,
    findOnPath: io.findOnPath ?? ((name, env) => findOnPath(name, env, platform, isFile)),
    runVersion: io.runVersion ?? runVersion,
  };
}

function isFileOnDisk(path) {
  // A path that cannot be stat'ed at all (a looping symlink, an overlong name) is as unusable as a missing
  // one. Answering false instead of throwing is what keeps inspectEnvironment from throwing.
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/** Same lookup as zcode-bridge's findOnPath: the first directory on PATH that holds a file of that name. */
function findOnPath(name, env, platform, isFile) {
  const extensions = platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    // An empty entry is the current directory. It is skipped so that ./codex is never picked up.
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = join(dir, name + extension);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Whether `bin` is a script and not an executable: the fake of the tests, or a Codex installed as a Node launcher. The same test the driver makes (launchOf in driver.js). */
const isScript = (bin) => /\.[cm]?js$/i.test(bin);

function runVersion(bin) {
  // Synchronous, because inspectEnvironment hands back its report without a promise and shares this probe.
  // An args array and no shell mean the file is exec'd as it is, with no command line for a shell to read.
  // stdin is closed so nothing waits on input. stderr is captured, so what a binary prints there never
  // reaches the bridge's own output.
  // A script goes through the Node that runs the bridge, as the driver starts it. It need not carry the
  // execute bit, and its shebang does not decide which `node` runs it.
  const command = isScript(bin) ? process.execPath : bin;
  const args = command === bin ? ["--version"] : [bin, "--version"];
  return execFileSync(command, args, {
    encoding: "utf8",
    timeout: VERSION_TIMEOUT_MS,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The version a candidate prints, or null when it cannot run or does not print one. */
function versionOf(bin, runVersion) {
  try {
    return parseCodexVersion(runVersion(bin));
  } catch {
    return null;
  }
}
