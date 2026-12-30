// Host-side answers to the requests Codex sends its host while a turn runs.
//
// codex-bridge plays the part of the desktop app, without the window. Where that app shows a person a
// dialog, this module answers for somebody who is not there:
//
//   item/commandExecution/requestApproval   approve this one call, or refuse it: by policy, or through onPermission
//   item/fileChange/requestApproval         the same for a patch
//   item/tool/requestUserInput              request_user_input: go on with empty answers, or with what onUserInput returns
//   item/permissions/requestApproval        grant what was asked for this turn, or nothing
//   mcpServer/elicitation/request           an MCP server's form: decline
//
// Every other request is answered with -32601 by the client itself (src/protocol.js): the bridge registers
// no dynamic tools and supplies no tokens. Those requests arrive during a turn, and `runTurn` writes
// their names into `record.unserved`.
//
// A refusal does not change how the turn ends. Codex hands the agent "rejected by user" and goes on
// (docs/protocol.md §5; measured in m3b-untrusted-decline.ndjson: the item ended declined and the turn
// completed). So each decision is also recorded, for the result's warnings (permissionWarnings).

import { BridgeError } from "../protocol.js";

/**
 * The bridge's reason for refusing a request. Codex's approval answers carry a `decision` and nothing
 * else (v2/CommandExecutionRequestApprovalResponse.ts, v2/FileChangeRequestApprovalResponse.ts, in the
 * 0.171.0 and the 0.177.1 bindings alike), so there is no member this sentence could travel in, and a
 * refusal reaches the agent as Codex's own "rejected by user". The sentence is here for a caller that
 * puts it where the agent does read: the task text.
 */
export const UNATTENDED_DENY_REASON =
  "Nobody is attending this run, so no person can approve this request: take another route, or state plainly what you could not do and why.";

export const PERMISSION_POLICIES = ["allow", "deny"];

/**
 * The name a tool has in the bridge's records, by the kind of call Codex's auto review looked at
 * (v2/GuardianApprovalReviewAction.ts: seven kinds, the same in 0.171.0 and 0.177.1). The seventh, an MCP
 * tool, is named by its server and itself.
 */
const AUTO_REVIEW_TOOL = {
  command: "shell",
  execve: "shell",
  writeStdin: "shell",
  applyPatch: "apply_patch",
  networkAccess: "network_access",
  requestPermissions: "request_permissions",
};

/** How many calls one warning names before it only counts the rest. */
const LISTED_CALLS = 8;
/** Longest command repeated in a warning; `permissions[]` has every command whole. */
const PREVIEW_CHARS = 120;

/** `shell: rm -rf build`, `apply_patch`, or just the tool name. */
function describeCall(entry) {
  const command = typeof entry.command === "string" ? entry.command.trim() : "";
  if (!command) return String(entry.toolName ?? "tool");
  const flat = command.replace(/\s+/g, " ");
  return `${entry.toolName}: ${flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat}`;
}

const calls = (count) => `${count} tool call${count === 1 ? "" : "s"}`;

function listCalls(entries) {
  const listed = entries.slice(0, LISTED_CALLS).map(describeCall).join("; ");
  const rest = entries.length - LISTED_CALLS;
  return rest > 0 ? `${listed}; and ${rest} more in permissions[]` : listed;
}

/** `Codex's reason: "…". `, the first two reasons quoted, or nothing when Codex gave none. */
function reasonsOf(entries) {
  const reasons = [...new Set(entries.map((entry) => String(entry.reason ?? "").trim()).filter(Boolean))];
  if (reasons.length === 0) return "";
  const quoted = reasons.slice(0, 2).map((reason) => `"${reason}"`).join(", ");
  return `${reasons.length === 1 ? "Codex's reason" : "Codex's reasons"}: ${quoted}${reasons.length > 2 ? ` and ${reasons.length - 2} more` : ""}. `;
}

/**
 * One warning per kind of decision that nobody made, so a caller that reads only the top-level fields of
 * a result still learns that Codex asked.
 *
 * The list matters as much as the fact. A refused step leaves the turn a success (measured in
 * m3b-untrusted-decline.ndjson: the agent went on, said what it could not do, and the turn completed),
 * and an approved one is an action Codex itself wanted a person for.
 *
 * A decision that came back through `onPermission` was a person's and is not repeated, with one
 * exception: a refusal explains a step that is missing from the result.
 */
export function permissionWarnings(permissions) {
  const warnings = [];
  const refusedHere = permissions.filter((entry) => entry.decision === "deny" && String(entry.decidedBy).startsWith("policy:"));
  const refusedByHook = permissions.filter((entry) => entry.decision === "deny" && entry.decidedBy === "hook");
  const approvedHere = permissions.filter((entry) => entry.decision === "allow" && entry.decidedBy === "policy:allow");
  const once = permissions.find((entry) => String(entry.decidedBy).startsWith("policy:once"));
  const reviewed = permissions.filter((entry) => entry.decidedBy === "codex:auto_review");

  if (refusedHere.length) {
    const one = refusedHere.length === 1;
    warnings.push(
      `Unattended run: Codex asked for approval before ${calls(refusedHere.length)} and nobody could give it, so ${one ? "it was" : "they were"} refused. ` +
        "Codex tells the agent only that a person rejected the request, so the agent got no reason and may stop instead of trying another way. " +
        "The task may be incomplete; read the response before treating this run as complete. " +
        `Refused: ${listCalls(refusedHere)}.`,
    );
  }
  if (refusedByHook.length) warnings.push(`onPermission refused ${calls(refusedByHook.length)}: ${listCalls(refusedByHook)}.`);
  if (approvedHere.length) {
    warnings.push(
      `Unattended run: Codex asked for approval before ${calls(approvedHere.length)} and the policy (allow) approved ${approvedHere.length === 1 ? "it" : "them"} without a person. ` +
        reasonsOf(approvedHere) +
        `Approved: ${listCalls(approvedHere)}.`,
    );
  }
  if (once) warnings.push(once.decidedBy === "policy:once"
    ? `--approve-once approved one command without waiting for a person: ${describeCall(once)}.`
    : `--approve-once attempted an approval but delivery is unknown: ${describeCall(once)}.`);
  if (reviewed.length) {
    const approved = reviewed.filter((entry) => entry.decision === "allow");
    const refused = reviewed.filter((entry) => entry.decision === "deny");
    const tally = [approved.length > 0 && `approved ${calls(approved.length)}`, refused.length > 0 && `refused ${calls(refused.length)}`].filter(Boolean).join(" and ");
    const lists = [approved.length > 0 && `Approved: ${listCalls(approved)}.`, refused.length > 0 && `Refused: ${listCalls(refused)}.`].filter(Boolean).join(" ");
    warnings.push(`Codex's auto_review decided ${calls(reviewed.length)} without a person: it ${tally}. ${reasonsOf(reviewed)}${lists}`);
  }
  return warnings;
}

/**
 * An async question. It is an agentMessage with `delivery: "async"` and `questions`, sent before the real
 * final answer (measured, m9-userinput.ndjson L93-L94). Nobody answers it: the agent goes on by itself.
 */
export function asyncQuestionEntry(item, threadId) {
  return {
    requestId: item.id,
    threadId,
    kind: "asyncQuestion",
    // The same tool as item/tool/requestUserInput asks through, delivered without waiting (m9-userinput.ndjson L13, L93).
    toolName: "request_user_input",
    questions: item.questions ?? [],
    resolution: "unattended",
  };
}

/**
 * Codex's own reviewer decided: `item/autoApprovalReview/completed`
 * (v2/ItemGuardianApprovalReviewCompletedNotification.ts). An approved or denied review is its verdict.
 * An aborted one is no verdict but ends the call declined all the same (read in the source of 0.171.0, not
 * measured: codex-rs/app-server/src/bespoke_event_handling.rs completes the item as Declined for Denied
 * and for Aborted), so it is a refusal on record. A review that timed out gave nothing: the request then
 * falls back to the host (docs/protocol.md §5), whose own entry follows. Nothing is added to what the
 * payload says.
 */
export function autoReviewEntry(params) {
  const status = params.review?.status;
  if (status !== "approved" && status !== "denied" && status !== "aborted") return null;
  const action = params.action ?? {};
  return {
    requestId: params.reviewId ?? null,
    threadId: params.threadId ?? null,
    kind: action.type ?? null,
    toolName: action.type === "mcpToolCall" ? [action.server, action.toolName].filter(Boolean).join("/") : (AUTO_REVIEW_TOOL[action.type] ?? action.type ?? null),
    reason: params.review.rationale ?? null,
    // An execve review has no command line: the program and its arguments are the call.
    command: action.type === "execve" ? [action.program, ...(action.argv ?? [])].filter(Boolean).join(" ") || null : (action.command ?? null),
    cwd: action.cwd ?? null,
    itemId: params.targetItemId ?? null,
    decision: status === "approved" ? "allow" : "deny",
    decidedBy: "codex:auto_review",
    availableDecisions: null,
  };
}

/** What the bridge writes down about one approval request, before a decision is added. */
function approvalRequest({ requestId, params, kind, toolName, command, cwd, grantRoot }) {
  return {
    requestId,
    threadId: params.threadId ?? null,
    kind,
    toolName,
    reason: params.reason ?? null,
    command,
    cwd,
    itemId: params.itemId ?? null,
    grantRoot,
    availableDecisions: params.availableDecisions ?? null,
  };
}

/** The entry as it is recorded: without `grantRoot`, which only the hook reads. */
const recorded = (request, decision, decidedBy) => {
  const { grantRoot, ...entry } = request;
  return { ...entry, decision, decidedBy };
};

/**
 * Creates the handler table for AppServerClient plus the shared record of what was decided.
 * Hooks are optional; without them the policy applies. A `permissionPolicy` that is not one of the two
 * names is refused here, before a turn can ask for anything: left alone it would be a run that declines
 * every request, which reads like a task that could not rather than like a typo.
 */
export function createHostPolicy({ permissionPolicy = "allow", onPermission, onUserInput, onEvent } = {}) {
  if (!PERMISSION_POLICIES.includes(permissionPolicy)) {
    throw new BridgeError(`Unknown permissionPolicy "${permissionPolicy}". Expected one of: ${PERMISSION_POLICIES.join(", ")}`, { kind: "usage" });
  }
  const record = { permissions: [], questions: [], unserved: [] };

  const decide = async (request) => {
    let decision = permissionPolicy === "allow" ? "allow" : "deny";
    let decidedBy = `policy:${decision}`;
    if (onPermission) {
      decidedBy = "hook";
      try {
        decision = (await onPermission(request)) === "allow" ? "allow" : "deny";
      } catch (error) {
        // A hook that throws has approved nothing. Refused here, the request ends declined and on record;
        // left to throw, it would become an error answer, which Codex turns into "approval request failed".
        decision = "deny";
        onEvent?.("warning", { message: `onPermission failed for ${request.toolName}: ${error.message}. The request was refused.` });
      }
    }
    const entry = recorded(request, decision, decidedBy);
    record.permissions.push(entry);
    onEvent?.("permission", entry);
    return decision;
  };

  const answer = (decision, allow, refuse) => (decision === "allow" ? allow : refuse);

  const handlers = {
    // Measured: `decline` is accepted although availableDecisions does not offer it (m3b-untrusted-decline.ndjson L98-L99).
    // Never `cancel`, `acceptForSession` or an amendment: the bridge approves this one call and writes no rule that outlives it.
    "item/commandExecution/requestApproval": async (params, message) => {
      const request = approvalRequest({
        requestId: message.id,
        params,
        // `kind` is the three kinds of command review, always present (v2/CommandExecutionRequestApprovalParams.ts).
        kind: params.kind ?? null,
        toolName: "shell",
        command: params.command ?? null,
        cwd: params.cwd ?? null,
      });
      return { decision: answer(await decide(request), "accept", "decline") };
    },

    "item/fileChange/requestApproval": async (params, message) => {
      const request = approvalRequest({ requestId: message.id, params, kind: "fileChange", toolName: "apply_patch", command: null, cwd: null, grantRoot: params.grantRoot ?? null });
      return { decision: answer(await decide(request), "accept", "decline") };
    },

    // An empty `answers` is a legal answer and the turn goes on (docs/protocol.md §4).
    "item/tool/requestUserInput": async (params, message) => {
      let response = { answers: {} };
      const secret = params.questions?.some?.((question) => question?.isSecret);
      let resolution = secret ? "unsupported" : "unanswered";
      if (onUserInput && !secret) {
        try {
          // The hook returns the whole answer, in the protocol's shape: { answers: { <question id>: { answers: [...] } } }.
          const answered = await onUserInput({ threadId: params.threadId ?? null, questions: params.questions ?? [], isBlocking: params.isBlocking ?? null });
          // A hook that gives nothing left the questions as they were.
          if (answered != null) {
            response = answered;
            resolution = "answered";
          }
        } catch (error) {
          onEvent?.("warning", { message: `onUserInput failed: ${error.message}. The questions were left unanswered.` });
        }
      }
      const entry = { requestId: message.id, threadId: params.threadId ?? null, kind: "userInput", toolName: "request_user_input", questions: secret ? [] : params.questions ?? [], resolution };
      record.questions.push(entry);
      onEvent?.("question", entry);
      return response;
    },

    // The empty profile grants nothing (docs/protocol.md §4). `turn` is the narrowest scope there is.
    // What is granted is sent without its null members: the request carries `network: null` for a profile
    // that asks for none (RequestPermissionProfile.ts), and the granted shape has both members optional
    // (GrantedPermissionProfile.ts). A null where a profile belongs may read as a malformed answer, which
    // counts as no grant. Not measured on the real server.
    "item/permissions/requestApproval": async (params, message) => {
      const request = approvalRequest({ requestId: message.id, params, kind: "permissions", toolName: "request_permissions", command: null, cwd: params.cwd ?? null });
      const asked = Object.fromEntries(Object.entries(params.permissions ?? {}).filter(([, value]) => value != null));
      return { permissions: answer(await decide(request), asked, {}), scope: "turn" };
    },

    "mcpServer/elicitation/request": async (params, message) => {
      const entry = { requestId: message.id, threadId: params.threadId ?? null, kind: "elicitation", toolName: params.serverName ?? null, questions: [], resolution: "declined" };
      record.questions.push(entry);
      onEvent?.("question", entry);
      return { action: "decline", content: null, _meta: null };
    },
  };

  return { handlers, record };
}

// Only these four methods can be deferred to the owner. An interactive handler
// must never fall back to the unattended "allow" default, even during startup.
export function interactiveHandlers(reverse) {
  return {
    "item/tool/requestUserInput": reverse,
    "item/commandExecution/requestApproval": reverse,
    "item/fileChange/requestApproval": reverse,
    "item/permissions/requestApproval": reverse,
  };
}

/** Expose exactly the scope the caller is asked to approve. No session grant or rule mutation. */
export function interactiveApproval({ id, method, params }, changes) {
  const profile = method === "item/permissions/requestApproval";
  const patch = method === "item/fileChange/requestApproval";
  const request = approvalRequest({
    requestId: id, params,
    kind: profile ? "permissions" : patch ? "fileChange" : params.kind ?? "command",
    toolName: profile ? "request_permissions" : patch ? "apply_patch" : "shell",
    command: params.command ?? null, cwd: params.cwd ?? null, grantRoot: params.grantRoot,
  });
  const permissions = Object.fromEntries(Object.entries(params.permissions ?? {}).filter(([, value]) => value != null));
  const once = params.availableDecisions == null ||
    (Array.isArray(params.availableDecisions) && params.availableDecisions.includes("accept"));
  const canApprove = once && (profile
    ? Object.keys(permissions).length > 0 && Object.entries(permissions).every(([key, value]) =>
        ["network", "fileSystem"].includes(key) && typeof value === "object" && !Array.isArray(value))
    : patch
      // FileChangeRequestApprovalParams.ts describes grantRoot as a possible
      // session-wide grant. Only enable a fully visible, one-off patch here.
      ? params.grantRoot == null && Array.isArray(changes) && changes.length > 0 &&
        changes.every((change) => typeof change?.path === "string" && typeof change.diff === "string")
      : ["command", "humanCommand"].includes(request.kind) && typeof request.command === "string" && !!request.command.trim());
  return {
    view: {
      toolName: request.toolName, approvalKind: request.kind,
      command: request.command, cwd: request.cwd, reason: request.reason, canApprove,
      environmentId: params.environmentId, networkApprovalContext: params.networkApprovalContext,
      additionalPermissions: params.additionalPermissions, grantRoot: params.grantRoot,
      ...(patch ? { changes } : {}),
      ...(profile ? { permissions, scope: "turn" } : {}),
    },
    reply: (allow) => profile ? { permissions: allow ? permissions : {}, scope: "turn" } : { decision: allow ? "accept" : "decline" },
    entry: (allow, source) => recorded(request, allow ? "allow" : "deny", source),
  };
}
