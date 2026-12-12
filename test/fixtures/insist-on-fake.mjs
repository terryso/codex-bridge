// For every script that starts the bridge in any way and must not reach the real Codex: the launcher,
// main(), executeTask, or the driver's own functions, once or in a loop. Call it before anything else,
// with the environment the bridge is going to read.
//
//   import { insistOnFake } from "../test/fixtures/insist-on-fake.mjs";
//   insistOnFake(env);
//
// It throws unless that environment names the fake app-server, keeps its records out of the user's
// registry, and does not carry the end-to-end switch. With such an environment the lookup picks the fake
// before any other Codex (src/codex/locate.js: what CODEX_BRIDGE_CODEX names is tried first), so the real
// one cannot be started by mistake.
//
// A rule in AGENTS.md was not enough. On 2026-12-12 a scratch script called main() in-process with a
// copied environment and no HOME of its own: the lookup found the desktop app's Codex and started one real
// turn on the user's ChatGPT plan. It failed after 20.6 s and left no thread behind.

import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));

/** Whether two paths name the same file. One that is not there names nothing. */
const same = (a, b) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/**
 * Throws when `env` could lead the bridge to the real Codex or into the user's run registry. Returns the
 * path of the fake otherwise.
 *
 * `realHome` is the home whose registry and Codex must stay untouched (the process's own, unless a test
 * says otherwise).
 */
export function insistOnFake(env = process.env, { realHome = homedir() } = {}) {
  const problems = [];
  if (!env?.CODEX_BRIDGE_CODEX || !same(env.CODEX_BRIDGE_CODEX, FAKE)) {
    problems.push(`CODEX_BRIDGE_CODEX does not name the fake app-server, ${FAKE}: the lookup would pick the Codex of this machine`);
  }
  // The run records go to ~/.codex-bridge unless CODEX_BRIDGE_HOME says otherwise.
  if (env?.HOME && same(env.HOME, realHome) && !env?.CODEX_BRIDGE_HOME?.trim()) {
    problems.push("HOME is the real home and CODEX_BRIDGE_HOME is not set: the run records would go into the user's registry");
  }
  if (env?.CODEX_BRIDGE_E2E === "1") {
    problems.push("CODEX_BRIDGE_E2E is 1: that is the end-to-end suite's switch, and it starts real Codex tasks");
  }
  if (problems.length) throw new Error(`Refusing to start the bridge in a script that must not reach the real Codex:\n  - ${problems.join("\n  - ")}`);
  return FAKE;
}

/** An environment the guard accepts: the fake, a home under the temporary directory, and nothing else of this shell. */
export function fakeEnvironment(extra = {}) {
  return {
    HOME: join(tmpdir(), "codex-bridge-fake-home"),
    PATH: "/usr/bin:/bin",
    CODEX_BRIDGE_CODEX: FAKE,
    ...extra,
  };
}
