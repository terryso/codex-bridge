// The driver of `codex app-server`: it starts the server, opens and resumes threads, runs one turn,
// answers what the server asks, and turns the protocol's items into the fields of the result document.
//
// Next to each line that is not obvious stands what it rests on: a recorded run in .audit/proto/ (Codex
// 0.171.0 or 0.177.1), or a place in the openai/codex source as docs/protocol.md cites it.

import { BridgeError, AppServerClient, DEFERRED } from "../protocol.js";
import { asyncQuestionEntry, autoReviewEntry, interactiveHandlers } from "./host.js";
import { createItemTracker, toolEvent } from "./items.js";
import { matchesWorkspace } from "./scoped-approval.js";

/** `clientInfo.name`. It becomes the thread's `originator` (log-turn-0.171.0.ndjson L12). */
export const CLIENT_NAME = "codex-bridge";
export const CLIENT_TITLE = "codex-bridge";

/**
 * How long the bridge waits for the answer to a request it sends. Every such request is control traffic
 * that the real server answers at once. Measured: initialize 54 to 421 ms (m3-untrusted-accept.ndjson
 * L1-L6, log-handshake-0.171.0.ndjson L1-L6), the first thread/start 65 ms to 1.3 s (m3 L8-L12,
 * log-handshake L8-L12), thread/resume 198 ms (m7b.ndjson L8-L26), turn/start 6 to 16 ms (m3 L13-L28,
 * log-turn L14-L27). The slow ones are a server loading config on a warm start; a cold one after an
 * upgrade was not measured and may run migrations, so the bound is about 90 times the slowest warm
 * request. It is also the client's own default, so nothing is set twice. How long a turn runs is not
 * bounded here: `timeoutMs` of runTurn does that.
 */
export const SERVER_REQUEST_TIMEOUT_MS = 120_000;

/**
 * After a stop was delivered, how long the bridge waits for `turn/completed` before it finishes with what
 * it has. The real server ends the turn within 20 ms of turn/interrupt (m6-interrupt.ndjson L88-L94,
 * m6b-interrupt-running.ndjson L88-L94: 18 ms), so this is spent only when something is wrong.
 */
export const STOP_GRACE_MS = 10_000;

/**
 * What each mode becomes in Codex. `approvalPolicy` and `sandbox` go to thread/start or thread/resume.
 * A plan turn is started with `collaborationMode`, a field of turn/start that needs `experimentalApi`
 * (docs/protocol.md §6; measured, m5b-plan-turn.ndjson L13). `edit` and `guarded` are one setting to
 * Codex: it has no policy that tells the two apart. Every row has run on the real server: `plan` as it
 * stands in m11-plan-persist.ndjson L4-L106, `yolo` in L453-L532.
 */
export const MODES = {
  guarded: { approvalPolicy: "on-request", sandbox: "workspace-write", plan: false },
  build: { approvalPolicy: "untrusted", sandbox: "workspace-write", plan: false },
  edit: { approvalPolicy: "on-request", sandbox: "workspace-write", plan: false },
  yolo: { approvalPolicy: "never", sandbox: "danger-full-access", plan: false },
  plan: { approvalPolicy: "on-request", sandbox: "read-only", plan: true },
};

/**
 * The mode a thread runs in when none is asked for. A new thread opens in guarded: nothing stops on a
 * question nobody can answer, and a command Codex wants a person for is on record, which is what makes an
 * unattended run reviewable. A resumed thread gets the same two settings, since a resume that names none
 * does not give the thread its own (openThread). The bridge fills this in for a new thread before anything
 * starts (validateRequest in bridge.js); here it is what a resumed thread is given.
 */
export const DEFAULT_MODE = "guarded";

/** TurnStatus.ts → the bridge's word for how the turn went. */
const RESULT_TYPE = { completed: "success", interrupted: "cancelled", failed: "failed" };

/** The bridge's usage fields, by the member of TokenUsageBreakdown.ts they are summed from. */
const USAGE_FIELD = {
  inputTokens: "inputTokens",
  outputTokens: "outputTokens",
  cacheReadTokens: "cachedInputTokens",
  cacheWriteTokens: "cacheWriteInputTokens",
  reasoningOutputTokens: "reasoningOutputTokens",
  totalTokens: "totalTokens",
};

const zeroUsage = () => ({ modelRequestCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });

/** Keys whose value names an account or carries a credential: `email`, `userId`, `accessToken`, `chatgptAccountId`. */
const PRIVATE_KEY = /(email|token|userid|accountid)$/i;

/**
 * A frame as `--record-wire` may write it. `account/read` answers with the email and the user id
 * (measured, probe2-0.171.0.json), and the answer to a token refresh with a token. A wire dump is a
 * debugging file that gets shared, so the values of such keys are left out of it. The frame itself is
 * not touched: the client still reads the original.
 *
 * A switch is not a credential. `account/read` is asked with `includeToken` and `refreshToken`, two
 * booleans whose names end in "token"; they stay as they are, because seeing that both were false is
 * what a dump is read for (measured in the first end-to-end run: both came out redacted).
 */
export function withoutAccountIdentifiers(value) {
  if (Array.isArray(value)) return value.map(withoutAccountIdentifiers);
  if (value === null || typeof value !== "object") return value;
  if (value.isSecret === true) return { isSecret: true };
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, (key === "answers" || PRIVATE_KEY.test(key)) && typeof inner !== "boolean" ? "<redacted>" : withoutAccountIdentifiers(inner)]),
  );
}

/**
 * What to run for `bin`. The client starts `command` with `args`, so the real binary is `<bin> app-server`:
 * those are the only arguments a handshake and a turn need (docs/protocol.md §1). A path ending in `.js`,
 * `.mjs` or `.cjs` is a script and not an executable: the fake of the unit tests, or a Codex installed as
 * a Node launcher. It runs with the Node that runs the bridge.
 */
const launchOf = (bin) =>
  /\.[cm]?js$/i.test(bin) ? { command: process.execPath, args: [bin, "app-server"] } : { command: bin, args: ["app-server"] };

/**
 * What a thread runs with, kept from openThread for the turns run on it. `thread/start` takes no effort
 * (docs/protocol.md §2) and `collaborationMode` needs the thread's model (m5b-plan-turn.ndjson L13), so
 * both have to wait for turn/start. The client is the key, so two servers never mix their threads.
 */
const threadSettings = new WeakMap();
function settingsOf(client) {
  let settings = threadSettings.get(client);
  if (!settings) threadSettings.set(client, (settings = new Map()));
  return settings;
}

/** Starts the server and shakes hands with it. */
async function connect({ bin, cwd, env, version, onEvent, recordWire = false, interactive = false, requestTimeoutMs = SERVER_REQUEST_TIMEOUT_MS }) {
  const { command, args } = launchOf(bin);
  const client = new AppServerClient({
    command,
    args,
    cwd,
    env,
    requestTimeoutMs,
    onMessage: recordWire ? (direction, message) => {
      // Answers, later echoes and diagnostic errors can all contain control input.
      const frame = interactive
        ? { method: message.method, id: typeof message.id === "number" ? message.id : undefined,
            type: message.error ? "error" : message.result !== undefined ? "result" : message.id == null ? "notification" : "request" }
        : withoutAccountIdentifiers(message);
      onEvent?.("wire", { direction, message: frame });
    } : undefined,
    suppressStderr: interactive,
    onStderrLine: (line) => onEvent?.("agent.stderr", { line }),
  });
  client.start();
  try {
    // experimentalApi opens the experimental fields the bridge sends (docs/protocol.md §1). requestAttestation
    // stays false, so the server never asks for an attestation the bridge could not give. Both as every
    // measured handshake sends them (log-turn-0.171.0.ndjson L1). requiredHumanApproval is left out: it
    // promises a person for humanCommand approvals, and this bridge has none (InitializeCapabilities.ts).
    const initialize = await client.request("initialize", {
      clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: String(version ?? "0.0.0") },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    // Sent as every measured handshake sends it (log-turn L7). The server only logs it.
    client.notify("initialized");
    return { client, initialize };
  } catch (error) {
    await client.close({ timeoutMs: 1_000 });
    // A server that goes away before it answers `initialize` never started, whatever the exit code says.
    if (error.kind === "agent-exit") throw new BridgeError(error.message, { kind: "spawn" });
    throw error;
  }
}

/**
 * Starts `<bin> app-server`, shakes hands with it, and returns the client with what the handshake said.
 * `doctor` asks its questions of this one server, the way a task does, instead of starting a second one
 * for them. The caller closes the client.
 * Rejects with a BridgeError of kind "spawn" when the binary cannot start or dies before the handshake.
 */
export async function connectAppServer(options) {
  const { client, initialize } = await connect(options);
  const { userAgent, codexHome, platformFamily, platformOs } = initialize ?? {};
  return { client, handshake: { userAgent, codexHome, platformFamily, platformOs } };
}

/** Starts `<bin> app-server` and shakes hands with it. Returns the started client. */
export async function startAppServer(options) {
  return (await connect(options)).client;
}

const unknownMode = (mode) =>
  new BridgeError(`Unknown mode "${mode}". Expected one of: ${Object.keys(MODES).join(", ")}`, { kind: "usage" });

/**
 * Starts a thread, or resumes one by `threadId`. What Codex says the thread runs with is returned as it
 * came, so the caller can report the settings that are in effect.
 *
 * A resumed thread is never resumed without its two settings. A resume that names none does not give the
 * thread its own (measured on 0.177.1, docs/protocol.md §9: a thread started with `workspace-write` came
 * back `readOnly`, another came back with what its last resume had been given), so a continued thread that
 * is given no mode gets what a new one gets by default: guarded's.
 */
export async function openThread(client, { cwd, threadId, mode, model, thoughtLevel, approvalsReviewer } = {}) {
  // No mode is a valid ask.
  if (mode !== undefined && !Object.hasOwn(MODES, mode)) throw unknownMode(mode);
  const asked = mode === undefined ? null : MODES[mode];
  // What is named for the thread. For a new thread without a mode nothing is: Codex's own settings apply
  // (the bridge always names one for a new thread).
  const named = asked ?? (threadId ? MODES[DEFAULT_MODE] : null);
  const overrides = {
    ...(named ? { approvalPolicy: named.approvalPolicy, sandbox: named.sandbox } : {}),
    ...(model ? { model } : {}),
    // Only when the caller gives one: otherwise Codex's configured reviewer stays (docs/protocol.md §5).
    ...(approvalsReviewer ? { approvalsReviewer } : {}),
  };
  const answer = threadId
    ? // The whole history is not asked for: it would come back unread, and the server calls that deprecated
      // (m7b.ndjson L11; ThreadResumeParams.ts says to page with thread/turns/list instead).
      // Only the first resume of a thread in a server takes effect (docs/protocol.md §9), so everything the
      // thread is to run with is in this one request.
      await client.request("thread/resume", { threadId, ...(cwd ? { cwd } : {}), ...overrides, excludeTurns: true })
    : // Threads stay on disk (measured, m7a.ndjson L8 with ephemeral false), so a later run can resume one.
      await client.request("thread/start", { cwd, ephemeral: false, ...overrides });
  const thread = answer?.thread;
  if (typeof thread?.id !== "string" || !thread.id.trim()) throw new BridgeError("Codex did not say which thread it opened", { kind: "protocol" });
  if (threadId && thread.id !== threadId) throw new BridgeError("Codex resumed a different thread", { kind: "protocol" });

  // Whether the thread is in Codex's plan mode as it was opened. A thread that planned once plans every
  // later turn, the next one in the same process and the first one after a resume in a new process alike,
  // until a turn names another mode (measured, m11-plan-persist.ndjson L115-L169, L197-L262).
  const inPlanMode = answer.collaborationMode?.mode === "plan";

  // The level the caller asked for goes out with every turn of this thread: `turn/start` is where Codex
  // takes it, for that turn and the later ones (docs/protocol.md §2).
  settingsOf(client).set(thread.id, {
    scopeCwd: !threadId && mode === "build" && approvalsReviewer === "user" && !inPlanMode && matchesWorkspace(answer, cwd) ? cwd : null,
    model: answer.model ?? null,
    effort: thoughtLevel ?? answer.reasoningEffort ?? null,
    askedEffort: thoughtLevel ?? null,
    plan: inPlanMode,
  });

  // Who reviews the approvals is returned as it came (`approvalsReviewer`). It is not also a note: the
  // bridge warns once, for any reviewer that is not the user (reviewerWarning in bridge.js).
  const notes = [];
  if (threadId && inPlanMode) {
    notes.push(
      // The turn says "default" for every mode but plan (runTurn), and that stays with the thread: a later
      // resume says "default" (L364-L438).
      asked && !asked.plan
        ? `The resumed thread was in Codex's plan mode. Mode "${mode}" runs this turn out of it, and Codex keeps the thread out of plan mode.`
        : "The resumed thread is in Codex's plan mode, so its turns plan instead of changing files.",
    );
  }
  return {
    threadId: thread.id,
    threadStatus: thread.status?.type ?? null,
    continued: Boolean(threadId),
    // The name a user gave the thread, else Codex's preview, which is the first message (measured, L197: name null, preview the task).
    title: thread.name || thread.preview || "",
    // What the answer said of the thread's mode as it was opened (see runTurn for what a turn does with it).
    inPlanMode,
    // The thread is in plan mode and no mode was asked for, so it was resumed with guarded's sandbox. A
    // plan run is read-only, and the settings of a resume cannot be known before they are chosen: the
    // caller resumes the thread again from another server, with plan's settings (needsReadOnly).
    needsReadOnly: Boolean(threadId && inPlanMode && !asked),
    approvalPolicy: answer.approvalPolicy ?? null,
    approvalsReviewer: answer.approvalsReviewer ?? null,
    sandbox: answer.sandbox ?? null,
    model: answer.model ?? null,
    // The provider the thread's model is asked from (measured: "openai", m1b.ndjson L12). It is the `providerId` of the result's `model`.
    modelProvider: answer.modelProvider ?? null,
    reasoningEffort: answer.reasoningEffort ?? null,
    notes,
  };
}

/** Asks the server to interrupt a turn. It answers `{}` once the turn's interruption has arrived. */
export function interruptTurn(client, { threadId, turnId }, { timeoutMs = STOP_GRACE_MS } = {}) {
  // Measured: `{}` within 18 ms (m6-interrupt.ndjson L88-L91, m6b-interrupt-running.ndjson L88-L94). Read
  // from the source and not measured: -32600 "no active turn to interrupt" when the turn is over (docs/protocol.md §2).
  return client.request("turn/interrupt", { threadId, turnId }, { timeoutMs });
}

/** `code` is Codex's own `codexErrorInfo` (v2/TurnError.ts): a string stays a string, an object such as {httpConnectionFailed: {…}} becomes JSON. */
function turnError(error) {
  const info = error.codexErrorInfo;
  const details = error.additionalDetails ?? null;
  const misalignment = error.misalignment ?? null;
  return {
    message: error.message ?? "",
    code: info == null ? null : typeof info === "string" ? info : JSON.stringify(info),
    data: details === null && misalignment === null ? null : { additionalDetails: details, misalignment },
  };
}

/**
 * One `thread/tokenUsage/updated`. The turn's own use is the sum of `last` over its updates: `last` is one
 * model request and `total` the whole thread so far (measured, log-turn-0.171.0.ndjson L90, L110).
 */
function addUsage(usage, last) {
  usage.modelRequestCount += 1;
  for (const [field, member] of Object.entries(USAGE_FIELD)) usage[field] += last?.[member] ?? 0;
}

/**
 * Runs one turn on a thread and returns its summary.
 *
 * `mode` names the collaboration mode of the turn when that has to be said: `plan` starts the turn in
 * Codex's plan mode, and any other mode takes a thread that is in plan mode out of it. Without a mode the
 * turn runs in the thread's. A sandbox and an approval policy are the thread's, set by openThread. An
 * unknown name is refused before anything is sent.
 *
 * `policy` is what createHostPolicy returned (or its `handlers` alone); its answers are installed on the
 * client for exactly this turn. `record` is the host's record; what the server asks without a handler is
 * written to its `unserved`, and an async question or Codex's own review to its `questions` and `permissions`.
 * One turn at a time on a client: the handlers are the client's, so a second turn started alongside the
 * first would answer the first one's requests.
 *
 * Three things end the wait: `turn/completed`; the grace period after a stop that the server did not
 * honor; and the server process going away, which throws.
 */
export async function runTurn(
  client,
  { threadId, text, inputId = null, mode, timeoutMs = 0, signal, policy, record, control, onEvent, stopGraceMs = STOP_GRACE_MS },
) {
  if (mode !== undefined && !Object.hasOwn(MODES, mode)) throw unknownMode(mode);
  const emit = (type, data) => onEvent?.(type, data);

  // The stop was asked for before anything was sent (`stop` while the thread was still opening), so there
  // is no turn to interrupt. Nothing is spent on a task nobody waits for.
  if (signal?.aborted) {
    return { threadId, turnId: null, inputId, turnStatus: null, resultType: "cancelled", response: "", error: null, toolCalls: [], usage: zeroUsage(), turnCount: 0, durationMs: 0, transcript: [], notes: [], stopReason: "stopped" };
  }

  const settings = settingsOf(client).get(threadId) ?? {};
  // The shape of the measured request (log-turn L14). `effort` is sent only when the caller chose a level.
  const request = {
    threadId,
    input: [{ type: "text", text, text_elements: [] }],
    ...(settings.askedEffort ? { effort: settings.askedEffort } : {}),
  };
  // A turn without `collaborationMode` runs in whatever mode its thread is in. So `plan` has to name plan,
  // and so does any other mode given for a thread that is in plan mode: resumed with only the two
  // overrides of guarded, the turn planned again and wrote nothing (measured, m11-plan-persist.ndjson
  // L274-L355); with "default" on the turn it ran the command and wrote the file (L364-L391).
  // `settings.model` is a required string (Settings.ts), and the thread's model is the one to plan with (m5b-plan-turn.ndjson L13).
  if (mode === "plan" || (mode !== undefined && settings.plan)) {
    if (!settings.model) throw new BridgeError(`A turn in or out of Codex's plan mode needs the model of its thread: open thread ${threadId} with openThread first.`, { kind: "usage" });
    request.collaborationMode = {
      mode: mode === "plan" ? "plan" : "default",
      settings: { model: settings.model, reasoning_effort: settings.effort ?? null, developer_instructions: null },
    };
    // The mode this turn leaves the thread in, for the next turn on this client: openThread's answer is
    // from before it (measured, L115-L169).
    settings.plan = mode === "plan";
  }

  // The host policy answers the server's requests, and only while this turn runs: a later turn may bring another.
  const handlers = policy?.handlers ?? policy;
  const previousHandlers = client.handlers;
  if (handlers && typeof handlers === "object") client.handlers = handlers;
  const questions = record?.questions ?? policy?.record?.questions ?? [];
  const permissions = record?.permissions ?? policy?.record?.permissions ?? [];
  const unserved = record?.unserved ?? policy?.record?.unserved ?? [];

  const tracker = createItemTracker();
  const usage = zeroUsage();
  const notes = [];
  const queue = []; // Notifications until turn/start has answered and the turn's id is known
  const timers = [];
  const startedAt = Date.now();
  let turnId = null;
  let turn = null; // the Turn of turn/completed
  let stopReason = null; // "timeout" | "stopped": what asked for the stop
  let stopDelivered = false;
  let settled = false;
  let resolveEnd;
  const ended = new Promise((resolve) => {
    resolveEnd = resolve;
  });
  // First one wins: a late turn/completed after the grace period, or an exit after the turn ended, changes nothing.
  const end = (outcome) => {
    if (settled) return;
    settled = true;
    control?.finish(outcome.type === "completed" && turn?.status === "completed" && !stopDelivered ? "completed" : "cancelled");
    resolveEnd(outcome);
  };

  /** A sentence by Codex for a person. It is also said live, so a slow retry does not look like a hang. */
  const note = (message) => {
    if (typeof message !== "string") return;
    notes.push(message);
    emit("warning", { message });
  };
  const emitTool = (type, item, started = false) => {
    const call = item?.id ? tracker.toolCall(item.id) : null;
    if (call) emit(type, toolEvent(call, { started }));
  };

  // Parent-thread observations are authoritative for agent activity, but the actual role
  // and nickname live on Thread, not ThreadItem (generated schema, Codex 0.177.4).
  // Read only the metadata of a child the parent reported, never its conversation.
  const childReads = new Map();
  const readChildMetadata = (id) => {
    if (childReads.has(id) || childReads.size >= 50 || id === threadId) return;
    const pending = client.request("thread/read", { threadId: id, includeTurns: false }, { timeoutMs: 1000 })
      .then(({ thread }) => {
        if (thread?.id !== id) return;
        emit("subagent", { threadId: id, parentThreadId: thread.parentThreadId,
          role: thread.agentRole, nickname: thread.agentNickname });
      })
      .catch(() => { /* Older servers/ephemeral children can have no readable metadata. Unknown stays unknown. */ });
    childReads.set(id, pending);
  };
  const emitSubagents = (item, finished) => {
    if (item?.type === "subAgentActivity" && typeof item.agentThreadId === "string") {
      const state = item.kind === "started" ? "running" : item.kind === "interacted" ? undefined : item.kind;
      emit("subagent", {
        threadId: item.agentThreadId, parentThreadId: threadId,
        path: item.agentPath, state, model: item.model, reasoningEffort: item.reasoningEffort,
        activityKind: item.kind,
      });
      if (finished) readChildMetadata(item.agentThreadId);
    }
    if (item?.type === "collabAgentToolCall") {
      for (const id of item.receiverThreadIds ?? []) {
        if (typeof id !== "string") continue;
        const agent = item.agentsStates?.[id];
        emit("subagent", {
          threadId: id, parentThreadId: item.senderThreadId ?? threadId,
          state: agent?.status, model: item.model, reasoningEffort: item.reasoningEffort,
        });
        if (finished) readChildMetadata(id);
      }
    }
  };

  const handle = (method, params = {}) => {
    if (settled) return;
    // Nothing that belongs to another turn or thread counts. Right after a resumed thread's turn/start a
    // usage update for the previous turn arrives, before the new turn's id is known (m7b.ndjson L27-L30),
    // so every id a notification carries must be this turn's or this thread's. `turn/completed` has no
    // `turnId` of its own and names its turn inside `turn` (TurnCompletedNotification.ts; measured, m6b.ndjson
    // L94). A `warning` carries only the thread and a `configWarning` nothing at all (log-turn L9, L15).
    const turnOf = params.turnId ?? params.turn?.id;
    if ((turnOf != null && turnOf !== turnId) || (params.threadId != null && params.threadId !== threadId)) return;
    if (control && method === "turn/completed" && (params.threadId !== threadId || params.turn?.id !== turnId)) return;
    if (control && method.startsWith("item/") && (params.threadId !== threadId || params.turnId !== turnId)) return;
    const item = params.item;
    switch (method) {
      case "item/started":
        tracker.start(item, params);
        if (item?.type === "collabAgentToolCall") emitSubagents(item, false);
        emitTool("tool.start", item, true);
        return;
      case "item/completed":
        tracker.complete(item);
        emitSubagents(item, true);
        // Async delivery has no RPC id. It can only be followed up as new input.
        if (item?.type === "agentMessage" && item.questions != null) {
          const entry = asyncQuestionEntry(item, threadId);
          if (control && !control.asyncQuestion(item, entry)) return;
          questions.push(entry);
          if (!control || entry.resolution !== "pending") emit("question", entry);
        }
        emitTool("tool.end", item);
        return;
      case "item/agentMessage/delta":
        tracker.delta(params.itemId, params.delta);
        if (!control) emit("text.delta", { delta: params.delta });
        return;
      // Kept only for an item that never completes (items.js).
      case "item/commandExecution/outputDelta":
      case "item/plan/delta":
        tracker.delta(params.itemId, params.delta);
        return;
      case "thread/tokenUsage/updated":
        return addUsage(usage, params.tokenUsage?.last);
      // Sentences of Codex for a person. `guardianWarning` is the auto reviewer's, and the one thing left
      // when it reaches its denial limit (codex-rs/app-server/README.md, "Guardian circuit-breaker errors").
      case "warning":
      case "guardianWarning":
        return note(params.message);
      case "configWarning":
        return note(params.summary);
      case "error":
        // One that Codex will retry is worth a note. The last one comes back as turn.error of turn/completed.
        return params.willRetry ? note(`Codex is retrying after an error: ${params.error?.message ?? ""}`) : undefined;
      case "item/autoApprovalReview/completed": {
        const entry = autoReviewEntry(params);
        if (entry) {
          permissions.push(entry);
          emit("permission", entry);
        }
        return;
      }
      case "serverRequest/resolved":
        return control?.resolved(params);
      case "turn/completed":
        turn = params.turn ?? {};
        return end({ type: "completed" });
      default:
    }
  };

  const onNotification = (method, params) => (turnId ? handle(method, params) : queue.push(() => handle(method, params)));
  if (control) {
    // Requests can arrive in the same read as turn/start, before its promise
    // resolves. Preserve their order relative to withdrawals and completion.
    client.handlers = { ...handlers, ...interactiveHandlers((_params, message) => {
      if (turnId) control.reverse(message);
      else {
        const receivedAt = Date.now();
        queue.push(() => control.reverse(message, receivedAt));
      }
      return DEFERRED;
    }) };
  }
  // A request with no handler gets -32601 from the client. Its name is kept, for hostRequestsNotServed.
  const onReverseRequest = (message) => {
    if (!Object.hasOwn(client.handlers ?? {}, message.method) && !unserved.includes(message.method)) unserved.push(message.method);
  };
  const onExit = (exit) => end({ type: "exit", exit });

  const deliverStop = () => {
    if (stopDelivered || turn) return;
    stopDelivered = true;
    const grace = setTimeout(() => end({ type: "grace" }), stopGraceMs);
    grace.unref?.();
    timers.push(grace);
    interruptTurn(client, { threadId, turnId }, { timeoutMs: stopGraceMs }).catch((error) => {
      // After the turn ended a late refusal of the interrupt is not news: the stop merely landed too late.
      if (settled) return;
      emit("stop.failed", { message: error.message });
    });
    control?.finish(stopReason);
  };
  const requestStop = (reason) => {
    // At most once, and never after the turn ended.
    if (stopReason || turn) return;
    stopReason = reason;
    if (turnId) deliverStop();
  };
  const onAbort = () => requestStop("stopped");

  client.on("notification", onNotification);
  client.on("reverseRequest", onReverseRequest);
  client.on("exit", onExit);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        emit("timeout", { timeoutMs });
        requestStop("timeout");
      }, timeoutMs);
      timer.unref?.();
      timers.push(timer);
    }
    // The listener is on before the request goes out: a `warning` for the turn arrives between the two
    // (log-turn L14-L15, m1.ndjson L13-L15).
    const answer = await client.request("turn/start", request);
    turnId = answer?.turn?.id;
    if (!turnId) throw new BridgeError("Codex did not say which turn it started", { kind: "protocol" });
    if (control && (typeof turnId !== "string" || !turnId.trim() || answer.turn.status !== "inProgress")) {
      throw new BridgeError("No active turn for interactive control", { kind: "protocol" });
    }
    emit("turn.started", { turnId });
    control?.begin({
      threadId, turnId, client, record, tracker, stop: requestStop, deadline: timeoutMs ? startedAt + timeoutMs : Infinity,
      scopeCwd: mode === "build" && !settled && !stopReason && !signal?.aborted ? settings.scopeCwd : null,
    });
    for (const dispatch of queue.splice(0)) dispatch();
    // The stop landed while turn/start was in flight. It reaches the turn that is running now, once.
    if (stopReason) deliverStop();

    const outcome = await ended;
    // Preserve authoritative RPC rejections while closing a completed async turn.
    await control?.drain();
    if (outcome.type === "exit") throw BridgeError.fromExit(outcome.exit, "Codex agent exited before the turn ended");

    // Metadata requests never hold the turn open for more than the short RPC deadline.
    await Promise.allSettled(childReads.values());
    const { toolCalls, transcript, response } = tracker.finish();
    // Items still running were closed by the interrupt. Their end is reported like every other's.
    for (const call of toolCalls) if (call.status === "interrupted") emit("tool.end", toolEvent(call));

    const turnStatus = turn?.status ?? null;
    // A stop that landed after the turn had finished changed nothing, so it is not reported.
    const stopped = stopDelivered && turnStatus !== "completed" && turnStatus !== "failed";
    return {
      threadId,
      turnId,
      inputId,
      turnStatus,
      // No `turn/completed` came (the grace period ran out): Codex said nothing, and the turn counts as cancelled.
      resultType: RESULT_TYPE[turnStatus] ?? "cancelled",
      response,
      error: turn
        ? turn.error
          ? turnError(turn.error)
          : null
        : {
            message: `The turn did not end within ${stopGraceMs} ms after the stop. This is what had arrived by then.`,
            code: null,
            data: null,
          },
      toolCalls,
      usage,
      turnCount: 1,
      // Wall time from sending turn/start to the turn's end. It exists for every way a turn can end.
      durationMs: Date.now() - startedAt,
      transcript,
      notes,
      stopReason: stopped ? stopReason : null,
    };
  } finally {
    control?.finish("cancelled");
    signal?.removeEventListener("abort", onAbort);
    client.off("notification", onNotification);
    client.off("reverseRequest", onReverseRequest);
    client.off("exit", onExit);
    for (const timer of timers) clearTimeout(timer);
    client.handlers = previousHandlers;
  }
}

const listedThread = (thread) => ({
  // The bridge's "session" is a thread: `thread/resume` takes this id back (m7b.ndjson L8).
  sessionId: thread.id ?? null,
  title: thread.name || thread.preview || "",
  cwd: thread.cwd ?? null,
  // Unix seconds, as Codex gives them (v2/Thread.ts).
  createdAt: thread.createdAt ?? null,
  updatedAt: thread.updatedAt ?? null,
  model: thread.model ?? null,
  modelProvider: thread.modelProvider ?? null,
  originator: thread.originator ?? null,
  // A name Codex gives (cli, vscode, exec, mcp, unknown), the one a client chose, or any other shape as it came
  // (SessionSource.ts). Only the first two are listed without a source filter (docs/protocol.md §9).
  source: typeof thread.source === "string" ? thread.source : (thread.source?.custom ?? (thread.source == null ? null : JSON.stringify(thread.source))),
  status: thread.status?.type ?? null,
});

/**
 * Lists threads, newest first. That is the server's own order (sortKey created_at, sortDirection
 * descending; v2/ThreadListParams.ts), so no sort key is passed. `cwd` keeps only the threads whose cwd is
 * exactly that path. Threads the bridge started are listed without a source filter (docs/protocol.md §9).
 */
export async function listThreads(client, { cwd, limit = 50 } = {}) {
  if (!(Number.isInteger(limit) && limit > 0)) return [];
  const threads = [];
  let cursor;
  do {
    // A page is at most 100: asked for 200, the server gave 100 and a cursor (probe2-0.171.0.json).
    const page = await client.request("thread/list", { limit: Math.min(limit - threads.length, 100), ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) });
    const data = page?.data ?? [];
    threads.push(...data);
    // An empty page ends the listing too, so a server that keeps handing out cursors cannot keep the bridge here.
    cursor = data.length > 0 ? (page?.nextCursor ?? null) : null;
  } while (cursor && threads.length < limit);
  return threads.slice(0, limit).map(listedThread);
}

/**
 * What the bridge may know about the signed-in account. The request has both flags false, so no token is
 * asked for and none refreshed (measured with exactly these parameters, probe2.mjs). Of the answer only
 * the account type and the plan leave: never the email, the user id, the workspace or the routing.
 */
export async function readAccount(client) {
  const answer = await client.request("account/read", { includeToken: false, refreshToken: false });
  const account = answer?.account;
  return {
    // apiKey, chatgpt, amazonBedrock or gcp (v2/Account.ts), as Codex says it.
    authMode: typeof account?.type === "string" ? account.type : null,
    planType: typeof account?.planType === "string" ? account.planType : null,
    requiresOpenaiAuth: answer?.requiresOpenaiAuth === true,
  };
}

/**
 * The models the account can use, with the reasoning levels each one takes (Model.ts). Hidden models are
 * asked for too, and come marked `hidden` (ModelListParams.ts: without the flag the server leaves them
 * out), so a caller that names one can check it and one that shows a list can skip it. Measured on
 * 0.177.1 with one account (m13-read-probe.ndjson L6-L11): 13 with the flag, 4 of them hidden; 9 without.
 */
export async function listModels(client) {
  const models = [];
  let cursor;
  do {
    const page = await client.request("model/list", { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) });
    const data = page?.data ?? [];
    models.push(...data);
    cursor = data.length > 0 ? (page?.nextCursor ?? null) : null;
  } while (cursor);
  return models.map((model) => ({
    model: model.model ?? null,
    displayName: model.displayName ?? null,
    isDefault: model.isDefault === true,
    hidden: model.hidden === true,
    defaultReasoningEffort: model.defaultReasoningEffort ?? null,
    supportedReasoningEfforts: (model.supportedReasoningEfforts ?? []).map((option) => (typeof option === "string" ? option : option?.reasoningEffort)),
  }));
}
