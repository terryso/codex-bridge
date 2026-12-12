import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { insistOnFake } from "../fixtures/insist-on-fake.mjs";
import { locateCodex } from "../../src/codex/locate.js";

const FAKE = fileURLToPath(new URL("../fixtures/fake-codex.mjs", import.meta.url));
const realHome = homedir();
/** What the guard says of an environment: "" when it accepts it. */
const verdict = (env) => {
  try {
    insistOnFake(env, { realHome });
    return "";
  } catch (error) {
    return error.message;
  }
};

test("the guard refuses an environment that could lead the bridge to the real Codex", () => {
  // What a scratch script hands over when it copies the shell's environment and changes nothing.
  const message = verdict({ HOME: realHome, PATH: "/usr/bin:/bin" });
  assert.match(message, /Refusing to start/);
  assert.match(message, /CODEX_BRIDGE_CODEX does not name the fake app-server/);
  assert.match(message, /HOME is the real home/);
  assert.match(verdict(undefined), /does not name the fake/);

  // A path that is not the fake, even one that exists and answers nothing like codex.
  const other = fileURLToPath(new URL("../../package.json", import.meta.url));
  assert.match(verdict({ HOME: "/nowhere", CODEX_BRIDGE_CODEX: other }), /does not name the fake/);
  assert.doesNotMatch(verdict({ HOME: "/nowhere", CODEX_BRIDGE_CODEX: other }), /HOME is the real home/);

  // The real home is no problem when the records are sent somewhere else.
  assert.equal(verdict({ HOME: realHome, CODEX_BRIDGE_CODEX: FAKE, CODEX_BRIDGE_HOME: "/nowhere/bridge" }), "");

  // The end-to-end switch is the one sanctioned way to start real Codex, and it is not for a guarded script.
  assert.match(verdict({ HOME: "/nowhere", CODEX_BRIDGE_CODEX: FAKE, CODEX_BRIDGE_E2E: "1" }), /CODEX_BRIDGE_E2E is 1/);
});

test("the guard accepts the fake, through a symlink too, and that environment really picks the fake", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: join(root, "home"), PATH: "/usr/bin:/bin", CODEX_BRIDGE_CODEX: FAKE };
  assert.equal(insistOnFake(env, { realHome }), FAKE);

  const link = join(root, "fake-by-another-name.mjs");
  symlinkSync(FAKE, link);
  assert.equal(insistOnFake({ ...env, CODEX_BRIDGE_CODEX: link }, { realHome }), FAKE);

  // What the bridge does with an environment the guard accepted: the fake is picked, so no other Codex is
  // started, whoever's home and app bundle are on the machine.
  const located = await locateCodex({ env: { ...env, HOME: realHome }, home: realHome });
  assert.deepEqual([located.source, located.bin, located.version], ["env", FAKE, "0.0.0-fake"]);
});
