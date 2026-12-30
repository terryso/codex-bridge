// Minimal dependency-free argument parser: `--opt value`, `--opt=value`, `--flag`, `--`.

import { MODES } from "./codex/driver.js";
import { BridgeError } from "./protocol.js";

const GLOBAL_FLAGS = { "--debug": "debug", "--compact": "compact" };

export function parseArgs(argv, { valueOptions = {}, flagOptions = {}, command = "codex-bridge" } = {}) {
  const options = {};
  const positionals = [];
  const seen = new Set();
  let duplicate = false;
  // An option with a positional before it and another after it: `run fix the --quiet flag`.
  // Parsing cannot tell whether the words around it were meant as text.
  let optionAfterText = null;
  let straddling = null;

  const fail = (message) => {
    throw new BridgeError(message, { kind: "usage" });
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      const equal = token.indexOf("=");
      const name = equal > 0 ? token.slice(0, equal) : token;
      if (valueOptions[name]) {
        let value;
        if (equal > 0) value = token.slice(equal + 1);
        else {
          index += 1;
          if (index >= argv.length || argv[index].startsWith("--")) fail(`${name} needs a value`);
          value = argv[index];
        }
        options[valueOptions[name]] = value;
      } else if (name in flagOptions || name in GLOBAL_FLAGS) {
        if (equal > 0) fail(`${name} is a flag and takes no value`);
        options[flagOptions[name] ?? GLOBAL_FLAGS[name]] = true;
      } else {
        fail(`Unknown option "${name}" for ${command}.`);
      }
      if (seen.has(name)) duplicate = true;
      seen.add(name);
      optionAfterText ??= positionals.length ? name : null;
      continue;
    }
    positionals.push(token);
    straddling ??= optionAfterText;
  }
  return { options, positionals, seen, straddling, duplicate };
}

const VALUE_OPTIONS = {
  "--cwd": "cwd",
  "--mode": "mode",
  "--session": "sessionId",
  "--model": "model",
  "--thought-level": "thoughtLevel",
  "--approve-once": "approveOnce",
  "--permission-policy": "permissionPolicy",
  "--approvals-reviewer": "approvalsReviewer",
  "--timeout": "timeout",
  "--interaction-timeout": "interactionTimeout",
  "--file": "file",
};

const FLAG_OPTIONS = {
  "--interactive": "interactive",
  "--record-wire": "recordWire",
  "--quiet": "quiet",
  "--debug": "debug",
  "--compact": "compact",
};

/** Parses the options shared by `run` and `start`. */
export function parseTaskArgs(argv, command) {
  const { options, positionals, straddling, duplicate } = parseArgs(argv, { valueOptions: VALUE_OPTIONS, flagOptions: FLAG_OPTIONS, command });
  if (straddling) {
    // Left alone, the option would be taken as an option and the words around it as a shorter
    // task: `run fix the --quiet flag` ran "fix the flag" and exited 0 (measured 2026-12-11).
    // An option that takes a value counts too when text follows that value (`run fix the --mode
    // plan thing`): the value may have been meant as text.
    throw new BridgeError(
      `The task text has words on both sides of the option "${straddling}", so it is unclear whether they are text or options. `
        + `Pass the text as one quoted argument, with --file <path>, or with "-"; or put the options before the text.`,
      { kind: "usage" },
    );
  }
  if (options.file && positionals.length) {
    throw new BridgeError(`Pass the task either as text or with --file, not both.`, { kind: "usage" });
  }
  let timeoutMs;
  let interactionTimeoutMs;
  if (options.approveOnce !== undefined && (duplicate || !options.interactive || options.mode !== "build" ||
      options.approvalsReviewer !== "user" || !options.cwd || options.sessionId !== undefined)) {
    throw new BridgeError("--approve-once requires a new --interactive task with --mode build, --approvals-reviewer user, explicit --cwd and no duplicate options.", { kind: "usage" });
  }
  if (options.interactionTimeout !== undefined && !options.interactive) {
    throw new BridgeError("--interaction-timeout requires --interactive.", { kind: "usage" });
  }
  if (options.interactive) {
    if (options.permissionPolicy !== undefined) {
      throw new BridgeError("Choose either --interactive or --permission-policy.", { kind: "usage" });
    }
    const seconds = Number(options.interactionTimeout ?? 300);
    if (!(seconds > 0 && seconds <= 86400)) {
      throw new BridgeError("--interaction-timeout must be positive and at most 86400 seconds.", { kind: "usage" });
    }
    interactionTimeoutMs = Math.ceil(seconds * 1000);
  }
  if (options.timeout !== undefined) {
    const seconds = Number(options.timeout);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new BridgeError(`--timeout expects seconds (0 = no limit), got "${options.timeout}"`, { kind: "usage" });
    }
    timeoutMs = Math.round(seconds * 1000);
  }
  // The names and their order come from where each one is decided (src/codex/driver.js), so the help, this
  // message and the library's say the same list.
  if (options.mode !== undefined && !Object.hasOwn(MODES, options.mode)) {
    throw new BridgeError(`Unknown --mode "${options.mode}". Expected one of: ${Object.keys(MODES).join(", ")}`, { kind: "usage" });
  }
  // Which levels exist is the model's to say: measured on Codex 0.171.0 with one account, six of
  // its eight models take low, medium, high, xhigh, max and ultra, and two have no ultra. So only
  // that there is a value is checked here.
  if (options.thoughtLevel !== undefined && !options.thoughtLevel.trim()) {
    throw new BridgeError(`--thought-level needs a value`, { kind: "usage" });
  }
  return {
    text: positionals.length ? positionals.join(" ") : undefined,
    file: options.file,
    cwd: options.cwd,
    mode: options.mode,
    sessionId: options.sessionId,
    model: options.model,
    thoughtLevel: options.thoughtLevel,
    permissionPolicy: options.permissionPolicy,
    ...(options.approveOnce !== undefined ? { approveOnce: options.approveOnce } : {}),
    ...(options.interactive ? { interactive: true, interactionTimeoutMs } : {}),
    // Its value is checked with the rest of the request (validateRequest in bridge.js): the library takes it too.
    approvalsReviewer: options.approvalsReviewer,
    timeoutMs,
    recordWire: options.recordWire,
    quiet: options.quiet,
    debug: options.debug,
    compact: options.compact,
  };
}
