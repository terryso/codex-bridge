// Library entry point for programmatic use from Node (>= 20).
//
//   import { runTask } from "codex-bridge";
//   const result = await runTask({ text: "Summarize the failing tests", cwd: "/path/to/repo" });
//   console.log(result.response);
//
// The name resolves through the package's "exports" (package.json), so it works where the package is
// installed, and inside this repository (measured 2026-12-12: test/unit/bridge.test.js imports it so).
//
// The CLI in src/cli.js is a thin wrapper around the same functions.

// `export … from` below does not bind the name in this module, and runTask calls it.
import { executeTask } from "./bridge.js";

export { BridgeError, AppServerClient, LineSplitter } from "./protocol.js";
export { executeTask, validateRequest, diagnose, fetchSessions, VERSION } from "./bridge.js";
export {
  CLIENT_NAME,
  DEFAULT_MODE,
  MODES,
  connectAppServer,
  interruptTurn,
  listModels,
  listThreads,
  openThread,
  readAccount,
  runTurn,
  startAppServer,
  withoutAccountIdentifiers,
} from "./codex/driver.js";
export { createHostPolicy, permissionWarnings } from "./codex/host.js";
export { locateCodex, inspectEnvironment } from "./codex/locate.js";
export { snapshotWorktree, diffWorktree } from "./worktree.js";
export { RESULT_SCHEMA, EXIT, classifyOutcome, errorDocument } from "./result.js";
export { RunStore, bridgeHome } from "./runs.js";

/**
 * Runs one task in a new or existing Codex thread and resolves with the result document, the same
 * one the command line prints, with the whole `transcript`. Rejects with a BridgeError for usage
 * and environment problems and when the server goes away mid-turn; a turn that fails resolves
 * normally with `ok: false`.
 *
 * One run is one turn. Whether Codex ends a turn before the sub-agents it started are done was not
 * measured (docs/protocol.md §13): the bridge waits for the turn and for nothing else.
 *
 * @param object.text         Task prompt.
 * @param object.cwd          Workspace directory (default: process.cwd()).
 * @param object.sessionId    Continue this thread instead of starting one. The id is a run's `sessionId`.
 * @param object.mode         guarded | build | edit | yolo | plan. A new thread opens in guarded when
 *                            none is given: the sandbox holds, and every approval Codex asks for is
 *                            decided by the bridge and on record in `permissions` and `warnings`.
 *                            A continued thread is given no mode of its last run. Without one it runs
 *                            with guarded's settings, so pass the mode again to keep another one. A
 *                            thread in plan mode keeps planning until a mode other than plan is given.
 * @param object.model        Model id as Codex names it. Honored on a continued thread too.
 * @param object.thoughtLevel Reasoning effort of the run's model, one that model takes.
 * @param object.permissionPolicy  "allow" | "deny" for the approvals Codex sends (default: allow).
 * @param object.approvalsReviewer  "user" | "auto_review" | "guardian_subagent". Left to Codex when not given.
 * @param object.onPermission async (request) => "allow" | "deny" — relay approvals to a human.
 * @param object.onUserInput  async ({ threadId, questions, isBlocking }) => { answers } — relay a question.
 *                            Without it the turn goes on with empty answers.
 * @param object.timeoutMs    Stop the task after this many milliseconds (0 or none = no limit).
 * @param object.recordWire   Also emit "wire" events, one per protocol frame, account identifiers left out.
 * @param object.signal       AbortSignal; aborting stops the task gracefully. An abort that lands
 *                            after the turn has ended changes nothing: the result is the turn's own.
 * @param object.onEvent      (type, data) => void — progress events (session, tool.start, tool.end, text.delta, …).
 * @param options.env         Environment the app-server and the Codex lookup read (default: process.env).
 * @param options.home        Home directory to look for Codex under (default: os.homedir()).
 */
export async function runTask(object, options) {
  return executeTask({ permissionPolicy: "allow", ...object }, options);
}
