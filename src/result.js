// The result document every command prints, and how an outcome maps to an exit code.
//
// This shape is the public contract of codex-bridge. A field may be added under the same
// `schema` value: a reader ignores what it does not know, and the README's field table lists
// every field. A field that is removed or renamed, or whose meaning changes, comes with a new value.

export const RESULT_SCHEMA = "codex-bridge/run-result/1";

/** Exit codes (documented in README). 0 is the only "task succeeded" code. */
export const EXIT = {
  completed: 0,
  taskFailed: 1,
  usage: 2,
  environment: 3,
  timeout: 4,
  stopped: 5,
  runNotFound: 6,
};

export const FINAL_STATES = ["completed", "failed", "stopped", "timeout"];

/** Maps a turn outcome to the run `state` and process exit code. */
export function classifyOutcome({ resultType, stopReason }) {
  if (stopReason === "timeout") return { state: "timeout", ok: false, exitCode: EXIT.timeout };
  if (stopReason === "stopped" || resultType === "cancelled") {
    return { state: "stopped", ok: false, exitCode: EXIT.stopped };
  }
  if (resultType === "success") return { state: "completed", ok: true, exitCode: EXIT.completed };
  return { state: "failed", ok: false, exitCode: EXIT.taskFailed };
}

export function exitCodeForState(state) {
  return (
    {
      completed: EXIT.completed,
      failed: EXIT.taskFailed,
      timeout: EXIT.timeout,
      stopped: EXIT.stopped,
    }[state] ?? EXIT.taskFailed
  );
}

const HINTS = {
  usage: "Run `codex-bridge --help` for the exact syntax.",
  environment:
    "Run `codex-bridge doctor`. It must find the Codex app-server and a signed-in account; sign in to Codex once if it does not.",
  // The last lines of the server's stderr are the end of the message itself (BridgeError.fromExit, src/protocol.js).
  "agent-exit": "The last lines Codex wrote on stderr end the message. Run `codex-bridge doctor` if Codex keeps exiting.",
  // A task that ran out of its own --timeout is not an error document: it is a result with stopReason "timeout".
  // A `wait` that ran out of its --timeout brings its own hint, since the run goes on. This is what is left:
  // the app-server did not answer a request of the bridge.
  timeout: "The Codex app-server did not answer a request of the bridge in time. Run `codex-bridge doctor`, then the task again.",
  spawn: "Run `codex-bridge doctor` to check how the Codex app-server is started.",
};

/**
 * Error document printed for failures that happen outside a turn. `hint` replaces the one that goes with
 * the kind, for a kind that can be reached in more than one way.
 */
export function errorDocument(error, { kind, exitCode, runId = null, hint } = {}) {
  const resolvedKind = kind ?? error?.kind ?? "bridge";
  const exit =
    exitCode ??
    {
      usage: EXIT.usage,
      environment: EXIT.environment,
      timeout: EXIT.timeout,
      "run-not-found": EXIT.runNotFound,
    }[resolvedKind] ??
    EXIT.taskFailed;
  return {
    schema: RESULT_SCHEMA,
    runId,
    state: resolvedKind === "timeout" ? "timeout" : "failed",
    ok: false,
    resultType: "failed",
    exitCode: exit,
    response: "",
    error: {
      kind: resolvedKind,
      message: error?.message ?? String(error),
      code: error?.code ?? null,
      data: error?.data ?? null,
    },
    hint: hint ?? HINTS[resolvedKind] ?? HINTS[error?.kind] ?? null,
  };
}
