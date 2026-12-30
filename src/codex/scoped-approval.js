import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BridgeError } from "../protocol.js";

// Darwin stat uses lstat by default. Even if the basename changes after
// approval, neither format reads file contents or traverses a final symlink.
const STAT = /^\/usr\/bin\/stat -f (?:%z [A-Za-z0-9_][A-Za-z0-9_-]*\.png|%HT [A-Za-z0-9_][A-Za-z0-9_-]*\.xcresult)$/;

function identity(path, directory) {
  const stat = lstatSync(path, { bigint: true });
  if (directory) {
    if (!stat.isDirectory()) return null;
  } else if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o111n)) return null;
  if (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7022n) || realpathSync.native(path) !== path) return null;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function inspect(cwd, command) {
  if (process.platform !== "darwin" || typeof command !== "string" || !STAT.test(command) ||
      typeof cwd !== "string" || !isAbsolute(cwd) || cwd === "/") return null;
  try {
    const workspace = identity(cwd, true);
    if (!workspace) return null;
    const name = command.split(" ").at(-1);
    const target = identity(join(cwd, name), name.endsWith(".xcresult"));
    return target ? { cwd, command, workspace, target } : null;
  } catch {
    return null;
  }
}

export function createScope(cwd, command) {
  const scope = inspect(cwd, command);
  if (!scope) throw new BridgeError("--approve-once requires a supported macOS stat command and a safe workspace artifact.", { kind: "usage" });
  return scope;
}

export function matchesWorkspace(answer, cwd) {
  return answer.cwd === cwd && answer.thread.cwd === cwd && answer.thread.status?.type === "idle" &&
    answer.approvalsReviewer === "user" && answer.approvalPolicy === "untrusted" &&
    answer.activePermissionProfile === null && isDeepStrictEqual(answer.runtimeWorkspaceRoots, [cwd]) &&
    isDeepStrictEqual(answer.sandbox, {
      type: "workspaceWrite", networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    });
}

// Match both raw frames. A title strips the login shell, and a proposed
// execpolicy amendment alone is only a suggestion about future approvals.
export function matchesScope(scope, message, start) {
  const { cwd, command } = scope;
  const { threadId, turnId, itemId, startedAtMs, availableDecisions } = message.params;
  if (!start || !Number.isSafeInteger(startedAtMs) || startedAtMs <= 0 || !itemId.trim()) return false;
  const commandActions = [{ type: "unknown", command }];
  if (!isDeepStrictEqual(start, {
    threadId, turnId, startedAtMs,
    item: {
      type: "commandExecution", id: itemId, source: "agent", status: "inProgress",
      command, cwd, commandActions, startedAtMs, completedAtMs: null,
      pluginId: null, scriptPath: null, processId: null, aggregatedOutput: null, exitCode: null, durationMs: null,
    },
  })) return false;
  const argv = command.split(" ");
  const option = { acceptWithExecpolicyAmendment: { execpolicy_amendment: argv } };
  if (![["accept"], ["accept", "cancel"], ["accept", option, "cancel"]].some((choices) => isDeepStrictEqual(availableDecisions, choices))) return false;
  return isDeepStrictEqual(message, {
    id: message.id, method: "item/commandExecution/requestApproval",
    params: {
      threadId, turnId, itemId, startedAtMs, kind: "command", environmentId: "local",
      command, cwd, commandActions, proposedExecpolicyAmendment: argv, availableDecisions,
    },
  }) && isDeepStrictEqual(inspect(cwd, command), scope);
}
