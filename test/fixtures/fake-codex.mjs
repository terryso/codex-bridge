#!/usr/bin/env node
// A fake `codex app-server` for unit tests. It speaks the same JSON-RPC protocol over stdio as the
// real one (openai/codex, `codex app-server`) and never calls a model or the network, so the real
// driver (src/codex/driver.js) runs over a real pipe.
//
//   node fake-codex.mjs --version      prints `codex-cli 0.0.0-fake`
//   node fake-codex.mjs app-server     serves the protocol, one JSON message per line on stdout
//
// Message order and shapes follow the recorded runs in .audit/proto/*.ndjson (Codex 0.171.0 and
// 0.177.1) and the generated bindings. Like the real server, the fake writes no `jsonrpc` member,
// answers -32600 "Not initialized" to every request before `initialize`, and numbers the requests it
// sends from 0.
//
// The scenario of a turn is the first word of the task text, written `scenario:<name>`; what follows
// is the scenario's argument. Any other text runs `echo`.
//
//   echo                        a commentary message and a final one, with two token usage updates
//   tools                       one item of every kind the driver maps, then a final message
//   file <name>                 a commandExecution that creates <name> in the thread's cwd, then a final message
//   approval [<reason>|]<command>
//                               a commandExecution waits for item/commandExecution/requestApproval. On accept the
//                               item ends completed; on decline it ends declined with no exit code and no output
//                               (m3-untrusted-accept.ndjson, m3b-untrusted-decline.ndjson)
//   file-change-approval [once] a fileChange waits for approval, "once" omits grantRoot
//   permissions                 the model asks for more permissions: item/permissions/requestApproval
//   user-input                  item/tool/requestUserInput with two questions, isBlocking true
//   secret-input                a blocking question the host must never expose
//   probe [repeat|forged|result|hold|withdraw]   synthetic direct stat request. No program is executed.
//   parallel [cancel|overlap]   wrong routes, then a question and one approval or two overlapping approvals.
//                               With cancel the server withdraws the question after the approval
//   steer [reject|unsupported|mismatch|late|no-ack|exit]
//                               wait for turn/steer. "late" delivers an ack after turn/completed
//   async-question [<ms>]       an agentMessage with delivery "async" and questions, a sleep item, then the final
//                               message (m9-userinput.ndjson). The real sleep lasted 30 s; <ms> is this one's length
//   plan [<text>]               a plan item with text and no final message (m5b-plan-turn.ndjson). This is also
//                               what every turn of a thread in plan mode runs, whatever its text (m11-plan-persist.ndjson)
//   fail [<object>]             warning, configWarning, error with willRetry false, turn/completed failed. The
//                               argument "object" fails with an object code (httpConnectionFailed) and details
//   retry                       error with willRetry true, then three usage updates and completed
//   noise                       items, usage and an error that belong to other turns and threads, then echo
//   auto-review <approved|denied|timedOut>
//                               item/autoApprovalReview/completed decides a command; with no verdict the host is asked
//   unknown-request [<method>]  the server sends a request the bridge does not serve (default item/tool/call)
//   hang                        a command runs until turn/interrupt. The turn then ends interrupted and the running
//                               item never gets item/completed (m6b-interrupt-running.ndjson)
//   hang-message [bare]         like hang, but a final answer is still arriving when the turn is interrupted.
//                               Not measured: m6b interrupted a command. `bare`: the message has started and
//                               brought no text yet
//   hang-tail                   a complete answer, then a commentary still arriving when the turn is interrupted
//   hang-question               like hang, after an async question that nobody answered
//   burst                       like echo, but the answer to turn/start and the frames up to its first pause go
//                               out in one write, so the bridge reads them in one chunk
//   slow-turn <ms>              like hang, but turn/start itself answers only after <ms>
//   finish-first                like hang, but the turn finishes just as the interrupt arrives, so the interrupt
//                               gets -32600 "no active turn to interrupt"
//   ignore-stop                 turn/interrupt is neither answered nor honored: a wedged server
//   fail-stop                   turn/interrupt is answered with -32603 and the turn runs on
//   exit                        the process exits with code 7 in the middle of the turn
//   slow-start <ms>             thread/start answers after <ms>. It acts before any task text exists, so it is named
//                               in FAKE_CODEX_SCENARIO
//   resume-missing              thread/resume of a thread the fake never started answers -32600 "no rollout found for
//                               thread id ...". It too acts before a turn: pass a thread id the fake never gave out
//
// Environment:
//   FAKE_CODEX_LOG       a file. Every message the fake receives is appended to it, one JSON per line.
//   FAKE_CODEX_ACCOUNT   "<email>,<userId>": two sentinels that `account/updated` and `account/read` then
//                        carry as `email` and `userId`. Tests assert they reach no event and no record.
//   FAKE_CODEX_STATE     a file. Threads started here are appended to it, so a later process can resume them.
//                        A resume writes the thread down with what the resume named, only the first resume of
//                        a thread in one server takes effect, and a resume that names no sandbox does not give
//                        the thread its own (as measured on 0.177.1, docs/protocol.md §9; see thread/resume).
//   FAKE_CODEX_SETTINGS  a JSON object: what every thread/start and thread/resume answer then says of the
//                        approvalPolicy and the sandbox, whatever was asked. For a Codex that reports a
//                        thread's settings in other words than the bridge's modes name.
//   FAKE_CODEX_THREADS   how many threads besides its own `thread/list` offers, oldest first.
//   FAKE_CODEX_MODELS    how many models to offer besides its own three, so a listing takes several pages.
//   FAKE_CODEX_STDERR    any value: write two lines to stderr as it starts, as the real server does (log-turn L2-L4)
//   FAKE_CODEX_PIDFILE   a file. The fake writes its process id there as it starts, so a test can see it exit
//   FAKE_CODEX_SCENARIO  `scenario:<name> <arg>` for a scenario that acts before any task text.

import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// What the real CLI answers to `codex --version`.
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.0.0-fake\n");
  process.exit(0);
}

const LOG = process.env.FAKE_CODEX_LOG;
const [ACCOUNT_EMAIL, ACCOUNT_USER_ID] = (process.env.FAKE_CODEX_ACCOUNT ?? "").split(",");
const STATE = process.env.FAKE_CODEX_STATE;
const SETTINGS = JSON.parse(process.env.FAKE_CODEX_SETTINGS ?? "null");
const LISTED_THREADS = Number(process.env.FAKE_CODEX_THREADS ?? 0);
const [, PRE_TURN_NAME, PRE_TURN_ARG = ""] = /^scenario:([\w-]+)(?:\s+(\S*))?$/.exec((process.env.FAKE_CODEX_SCENARIO ?? "").trim()) ?? [];
const MODEL = "fake-model";
/** `modelContextWindow` as the real server reports it (log-turn-0.171.0.ndjson L90). */
const WINDOW = 828_400;
const CONFIG_WARNING = "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uid = (prefix) => `${prefix}-${randomUUID().slice(0, 8)}`;
let outbox = null; // While it is an array, frames wait in it instead of going out (the `burst` scenario).
const send = (message) => {
  const frame = `${JSON.stringify(message)}\n`;
  if (outbox) outbox.push(frame);
  else process.stdout.write(frame);
};
const flushOutbox = () => {
  process.stdout.write(outbox.join(""));
  outbox = null;
};
const reply = (requestId, result) => send({ id: requestId, result });
const fail = (requestId, code, message, data) => send({ id: requestId, error: { code, message, ...(data === undefined ? {} : { data }) } });
const notify = (method, params) => send({ method, params });
const zeroUsage = () => ({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });
const addUsage = (a, b) => Object.fromEntries(Object.keys(a).map((key) => [key, a[key] + (b[key] ?? 0)]));
const turnError = (message, codexErrorInfo) => ({ message, codexErrorInfo, additionalDetails: null, misalignment: null });
const finalAnswer = (text) => ({ phase: "final_answer", text });
const commentary = (text) => ({ phase: "commentary", text });

let initialized = false;
let clientName = "unknown";
let nextReverseId = 0; // The real server numbers its own requests from 0 (m3-untrusted-accept.ndjson L93).
const reverseAnswers = new Map(); // reverse request id → (answer) => void
const threads = new Map(); // threadId → what the fake knows about the thread
const activeTurns = new Map(); // threadId → { turnId, answerInterrupt, onInterrupt, interruptRequestId }
let clock = Date.now(); // Item times come from a clock only the fake moves, so no two items share a millisecond.
const tick = (ms = 1) => (clock += ms);

// SandboxPolicy.ts, keyed by the SandboxMode a thread is started with. The workspaceWrite fields are
// measured (log-turn-0.171.0.ndjson L12).
const SANDBOX = {
  "read-only": { type: "readOnly", networkAccess: false },
  "workspace-write": { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  "danger-full-access": { type: "dangerFullAccess" },
};

// Enough of Model.ts for what the bridge reads.
const efforts = (...reasoningEfforts) => reasoningEfforts.map((effort) => ({ reasoningEffort: effort, description: "" }));
const MODELS = [
  { model: "fake-model", displayName: "Fake Model", hidden: false, isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: efforts("low", "medium", "high", "xhigh") },
  { model: "fake-model-mini", displayName: "Fake Mini", hidden: true, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: efforts("low", "medium") },
  { model: "fake-model-max", displayName: "Fake Max", hidden: false, isDefault: false, defaultReasoningEffort: "xhigh", supportedReasoningEfforts: efforts("low", "medium", "high", "xhigh") },
  // FAKE_CODEX_MODELS more, so a listing needs more than one page.
  ...Array.from({ length: Number(process.env.FAKE_CODEX_MODELS ?? 0) }, (_, index) => ({
    model: `fake-extra-${index}`,
    displayName: `Extra ${index}`,
    hidden: index % 2 === 1,
    isDefault: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: efforts("low", "medium"),
  })),
];

// What the real server writes to stderr as it starts (log-turn-0.171.0.ndjson L2-L4), when asked for.
if (process.env.FAKE_CODEX_STDERR) {
  process.stderr.write(
    "ERROR codex_app_server: Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.\n" +
      "  user (/fake/.codex/config.toml): `disable_response_storage` is ignored.\n",
  );
}
// Its own process id, for a test that checks the bridge closed the server.
if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, `${process.pid}\n`);

/** As m3b-untrusted-decline.ndjson L105 has it. Noise to the bridge; here so the stream looks real. */
const RATE_LIMITS = {
  rateLimits: {
    limitId: "codex",
    limitName: null,
    normalModelSlug: null,
    primary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: 1797652878 },
    secondary: null,
    credits: { hasCredits: true, unlimited: false, balance: "59495.3205160000" },
    individualLimit: null,
    spendControlReached: null,
    planType: "prolite",
    rateLimitReachedType: null,
  },
};

// ---------------------------------------------------------------- threads

/** The overrides `thread/start` and `thread/resume` take (ThreadStartParams.ts, ThreadResumeParams.ts). */
function applyOverrides(thread, params) {
  if (params.model != null) thread.model = params.model;
  if (params.approvalPolicy != null) thread.approvalPolicy = params.approvalPolicy;
  if (params.approvalsReviewer != null) thread.approvalsReviewer = params.approvalsReviewer;
  if (params.sandbox != null) thread.sandbox = SANDBOX[params.sandbox];
  if (params.cwd != null) thread.cwd = params.cwd;
}

function newThread(params) {
  const now = Math.floor(clock / 1000);
  const thread = {
    id: uid("th"),
    cwd: params.cwd ?? process.cwd(),
    preview: "",
    name: null,
    model: MODEL,
    reasoningEffort: "medium",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: SANDBOX["workspace-write"],
    collaborationMode: { mode: "default", settings: { model: MODEL, reasoning_effort: "medium", developer_instructions: null } },
    lastTurnId: null,
    tokens: zeroUsage(),
    createdAt: now,
    updatedAt: now,
    resumed: false,
  };
  applyOverrides(thread, params);
  thread.collaborationMode.settings.model = thread.model;
  return thread;
}

function threadView(thread) {
  const { id, preview, name, model, reasoningEffort, createdAt, updatedAt, cwd } = thread;
  return {
    id,
    environments: null,
    extra: null,
    sessionId: id,
    forkedFromId: null,
    attachedToThreadId: null,
    parentThreadId: null,
    preview,
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: "paginated",
    modelProvider: "fake",
    model,
    reasoningEffort,
    createdAt,
    updatedAt,
    recencyAt: createdAt,
    status: { type: "idle" },
    path: null,
    cwd,
    cliVersion: "0.0.0-fake",
    // `clientInfo.name` becomes the thread's originator (log-turn-0.171.0.ndjson L12).
    originator: clientName,
    source: "vscode",
    canAcceptDirectInput: true,
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name,
    turns: [],
  };
}

const threadAnswer = (thread) => ({
  thread: threadView(thread),
  model: thread.model,
  modelProvider: "fake",
  serviceTier: "default",
  disabledPluginIds: [],
  cwd: thread.cwd,
  runtimeWorkspaceRoots: [thread.cwd],
  instructionSources: [],
  approvalPolicy: thread.approvalPolicy,
  approvalsReviewer: thread.approvalsReviewer,
  sandbox: thread.sandbox,
  activePermissionProfile: null,
  reasoningEffort: thread.reasoningEffort,
  collaborationMode: thread.collaborationMode,
  multiAgentMode: "explicitRequestOnly",
  // What FAKE_CODEX_SETTINGS names is reported in place of what the thread runs with.
  ...(SETTINGS?.approvalPolicy ? { approvalPolicy: SETTINGS.approvalPolicy } : {}),
  ...(SETTINGS?.sandbox ? { sandbox: SETTINGS.sandbox } : {}),
});

// A thread is written down as it runs: at its start, at each resume with what the resume named, and after
// each of its turns.
const persistedFields = ({ id, cwd, preview, name, model, reasoningEffort, approvalPolicy, approvalsReviewer, sandbox, collaborationMode, lastTurnId, lastTurnStatus, tokens, createdAt, updatedAt }) => ({
  id, cwd, preview, name, model, reasoningEffort, approvalPolicy, approvalsReviewer, sandbox, collaborationMode, lastTurnId, lastTurnStatus, tokens, createdAt, updatedAt,
});
const persist = (thread) => {
  if (STATE) appendFileSync(STATE, `${JSON.stringify(persistedFields(thread))}\n`);
};
/** The thread as it was last written down: a thread is written at its start and after each of its turns. */
function persisted(threadId) {
  if (!STATE) return null;
  return readFileSync(STATE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .findLast((thread) => thread.id === threadId) ?? null;
}

function listedThreads() {
  const made = [];
  for (let index = 0; index < LISTED_THREADS; index += 1) {
    const stamp = 1_700_000_000 + index;
    made.push({ ...threadView(newThread({ cwd: "/tmp/listed" })), id: `listed-${String(index).padStart(4, "0")}`, createdAt: stamp, updatedAt: stamp, recencyAt: stamp });
  }
  return made;
}

function accountUpdated() {
  // The measured shape (log-turn-0.171.0.ndjson L44). With FAKE_CODEX_ACCOUNT the two identifiers come
  // along, as a newer server might send them: nothing the bridge emits may then carry them.
  notify("account/updated", {
    authMode: "chatgpt",
    planType: "prolite",
    reason: "workspaceRoutingReady",
    ...(ACCOUNT_EMAIL ? { email: ACCOUNT_EMAIL, userId: ACCOUNT_USER_ID ?? ACCOUNT_EMAIL } : {}),
  });
}

// ---------------------------------------------------------------- one turn

function startItem(ctx, item) {
  const startedAtMs = tick();
  const started = { ...item, startedAtMs, completedAtMs: null };
  notify("item/started", { item: started, threadId: ctx.threadId, turnId: ctx.turnId, startedAtMs });
  return started;
}

function completeItem(ctx, started, patch = {}) {
  const completedAtMs = tick();
  const item = { ...started, ...patch, completedAtMs };
  notify("item/completed", { item, threadId: ctx.threadId, turnId: ctx.turnId, contentTokenCount: null, completedAtMs });
  return item;
}

const commandItem = (ctx, fields) => ({
  type: "commandExecution",
  id: uid("exec"),
  pluginId: null,
  scriptPath: null,
  command: "",
  cwd: ctx.thread.cwd,
  processId: null,
  source: "agent",
  status: "inProgress",
  commandActions: [],
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null,
  ...fields,
});
const agentMessageItem = (fields) => ({ type: "agentMessage", moderation: null, text: "", phase: "commentary", memoryCitation: null, delivery: null, questions: null, ...fields });

/** One assistant message: item/started, its deltas, item/completed with the whole text (log-turn L65-L82). */
function say(ctx, fields, deltas = [fields.text]) {
  const started = startItem(ctx, agentMessageItem({ id: uid("msg"), ...fields }));
  for (const delta of deltas) {
    notify("item/agentMessage/delta", { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, delta });
  }
  return completeItem(ctx, started);
}

function promptItem(ctx) {
  completeItem(ctx, startItem(ctx, { type: "userMessage", id: uid("msg"), clientId: null, content: [{ type: "text", text: ctx.text, text_elements: [] }] }));
}

/** One model request's usage. `total` covers the whole thread, `last` is this request (log-turn L90, L110). */
function usageUpdate(ctx, last) {
  ctx.used = addUsage(ctx.used, last);
  notify("thread/tokenUsage/updated", { threadId: ctx.threadId, turnId: ctx.turnId, tokenUsage: { total: addUsage(ctx.thread.tokens, ctx.used), last, modelContextWindow: WINDOW } });
  notify("account/rateLimits/updated", RATE_LIMITS);
}

function endTurn(ctx, { status, error = null, items = [], itemsView = "notLoaded", threadStatus = "idle" }) {
  if (threadStatus) notify("thread/status/changed", { threadId: ctx.threadId, status: { type: threadStatus } });
  notify("turn/completed", {
    threadId: ctx.threadId,
    turn: {
      id: ctx.turnId,
      rootTurnId: ctx.turnId,
      items,
      itemsView,
      status,
      error,
      startedAt: ctx.startedAt,
      completedAt: Math.floor(clock / 1000),
      durationMs: clock - ctx.startedClock,
    },
  });
  activeTurns.delete(ctx.threadId);
  ctx.thread.tokens = addUsage(ctx.thread.tokens, ctx.used);
  ctx.thread.lastTurnId = ctx.turnId;
  ctx.thread.lastTurnStatus = status;
  ctx.thread.updatedAt = Math.floor(clock / 1000);
  ctx.thread.preview ||= ctx.text;
  // What a later process resumes is the thread as this turn left it.
  persist(ctx.thread);
}

/** A request the fake sends to its host. It waits for the answer as long as the real one does: forever. */
function reverse(method, params) {
  return new Promise((resolve) => {
    const requestId = nextReverseId++;
    const active = activeTurns.get(params.threadId);
    reverseAnswers.set(requestId, (answer) => {
      // A conservative reply racing an interrupt must not produce a second turn/completed.
      if (activeTurns.get(params.threadId) === active) resolve(answer);
    });
    send({ id: requestId, method, params });
  });
}

const waiting = (ctx, activeFlags) => notify("thread/status/changed", { threadId: ctx.threadId, status: { type: "active", activeFlags } });

/**
 * The approval flow of one item that waits for the host: the request, the answer, `serverRequest/resolved`,
 * then the item's end (m3-untrusted-accept.ndjson L92-L97, m3b-untrusted-decline.ndjson L97-L102).
 * Returns the outcome for the item's `status`, or "cancelled" when the answer was `cancel`, which aborts
 * the turn (docs/protocol.md §5; read from the source, not measured).
 */
async function approvalFlow(ctx, { method, requestParams, started, accepted }) {
  waiting(ctx, ["waitingOnApproval"]);
  const answer = await reverse(method, requestParams);
  notify("serverRequest/resolved", { threadId: ctx.threadId, requestId: answer.id });
  waiting(ctx, []);
  if (answer.result?.decision === "accept") {
    completeItem(ctx, started, accepted);
    return "completed";
  }
  // `decline` leaves no exit code and no output (m3b-untrusted-decline.ndjson L102).
  // An error answer refuses the item with "approval request failed" (docs/protocol.md §4; read from the source, not measured).
  completeItem(ctx, started, answer.error ? { status: "failed", aggregatedOutput: "approval request failed", exitCode: -1 } : { status: "declined" });
  return answer.result?.decision === "cancel" ? "cancelled" : answer.error ? "failed" : "declined";
}

/** A command that runs until the host does something about it (m6b-interrupt-running.ndjson L86-L90). */
function hangingCommand(ctx) {
  const started = startItem(
    ctx,
    commandItem(ctx, {
      command: "/bin/zsh -lc 'sleep 45 && echo SLEEP_DONE'",
      processId: "59948",
      source: "unifiedExecStartup",
      commandActions: [{ type: "unknown", command: "sleep 45 && echo SLEEP_DONE" }],
    }),
  );
  notify("item/commandExecution/outputDelta", { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, delta: "waiting\n" });
  usageUpdate(ctx, { totalTokens: 22989, inputTokens: 22860, cachedInputTokens: 11136, cacheWriteInputTokens: 0, outputTokens: 129, reasoningOutputTokens: 0 });
  return started;
}

/** m6b-interrupt-running.ndjson up to L86: the task, a commentary, then the command that never ends. */
function runningCommand(ctx) {
  promptItem(ctx);
  say(ctx, commentary("I’ll run the command in the foreground and wait for it to finish."));
  return hangingCommand(ctx);
}

/** Runs `react(answer, requestId)` when the host's turn/interrupt for this turn arrives. */
function onInterrupt(ctx, react) {
  const active = activeTurns.get(ctx.threadId);
  active.onInterrupt = () => react(active.answerInterrupt, active.interruptRequestId);
}

/**
 * Ends the turn the way the real server does once its interrupt is answered: the turn ends interrupted, and
 * whatever was running gets no item/completed (m6b-interrupt-running.ndjson L88-L94).
 */
const hangUntilInterrupted = (ctx) =>
  new Promise((resolve) =>
    onInterrupt(ctx, (answer) => {
      answer();
      endTurn(ctx, { status: "interrupted" });
      resolve();
    }),
  );

const SCENARIOS = {
  /** log-turn-0.171.0.ndjson without its command: L63-L82, L90, L92-L117. */
  async echo(ctx) {
    promptItem(ctx);
    say(ctx, commentary("I’ll create the file and run it with the required Python 3 interpreter."), ["I’ll create the file ", "and run it."]);
    usageUpdate(ctx, { totalTokens: 33793, inputTokens: 33697, cachedInputTokens: 13696, cacheWriteInputTokens: 0, outputTokens: 96, reasoningOutputTokens: 0 });
    await sleep(2);
    const final = say(ctx, finalAnswer("Created `hello.py` and ran it; the output was `hello`."), ["Created `hello.py` ", "and ran it; the output was `hello`."]);
    usageUpdate(ctx, { totalTokens: 33837, inputTokens: 33818, cachedInputTokens: 33664, cacheWriteInputTokens: 0, outputTokens: 19, reasoningOutputTokens: 0 });
    // `turn.items` is a summary view: only the final message (L117).
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  async tools(ctx) {
    promptItem(ctx);
    const reasoning = startItem(ctx, { type: "reasoning", id: uid("rs"), summary: [], content: [] });
    completeItem(ctx, reasoning, { summary: ["The user asked for every tool."], content: [] });

    completeItem(
      ctx,
      startItem(ctx, commandItem(ctx, { command: "/bin/zsh -lc \"printf 'hi' > note.txt && cat note.txt\"", commandActions: [{ type: "unknown", command: "printf 'hi' > note.txt && cat note.txt" }] })),
      { source: "unifiedExecStartup", processId: "14536", status: "completed", aggregatedOutput: "hi\n", exitCode: 0, durationMs: 0 },
    );
    // No durationMs of its own, and 7 ms between its two timestamps: the bridge has to subtract.
    const failed = startItem(ctx, commandItem(ctx, { command: "false" }));
    tick(6);
    completeItem(ctx, failed, { status: "failed", aggregatedOutput: "", exitCode: 1, durationMs: null });

    completeItem(
      ctx,
      startItem(ctx, {
        type: "fileChange",
        id: uid("patch"),
        status: "inProgress",
        changes: [
          { path: "a.txt", kind: { type: "add" }, diff: "+hello\n" },
          { path: "src/b.txt", kind: { type: "update", move_path: null }, diff: "-old\n+new\n" },
        ],
      }),
      { status: "completed" },
    );

    const mcp = (fields) => ({
      type: "mcpToolCall",
      id: uid("mcp"),
      server: "docs",
      environmentId: null,
      tool: "search",
      status: "inProgress",
      arguments: { query: "app-server protocol" },
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: true,
      result: null,
      error: null,
      durationMs: null,
      ...fields,
    });
    completeItem(
      ctx,
      startItem(ctx, mcp({})),
      { status: "completed", result: { content: [{ type: "text", text: "found 3 pages" }], structuredContent: null, _meta: null }, durationMs: 12 },
    );
    completeItem(ctx, startItem(ctx, mcp({ tool: "fetch", arguments: { url: "https://example.invalid" } })), { status: "failed", error: { message: "server is down" } });

    completeItem(ctx, startItem(ctx, { type: "webSearch", id: uid("ws"), query: "codex app-server protocol", action: { type: "search", query: "codex app-server protocol", queries: null }, results: null }));
    completeItem(ctx, startItem(ctx, { type: "imageView", id: uid("img"), path: "/tmp/shot.png" }));
    const dynamic = (fields) => ({ type: "dynamicToolCall", id: uid("dyn"), namespace: "bridge", tool: "lookup", status: "inProgress", contentItems: null, success: null, durationMs: null, ...fields });
    completeItem(
      ctx,
      startItem(ctx, dynamic({ arguments: { key: "answer" } })),
      { status: "completed", contentItems: [{ type: "inputText", text: "42" }], success: true, durationMs: 3 },
    );
    // A dynamic tool call that went through and did not succeed: its status says completed, its success
    // does not (DynamicToolCallStatus.ts has no "declined", so the success flag is what tells).
    completeItem(
      ctx,
      startItem(ctx, dynamic({ arguments: { key: "missing" } })),
      { status: "completed", contentItems: [{ type: "inputText", text: "not found" }], success: false, durationMs: 1 },
    );
    completeItem(
      ctx,
      startItem(ctx, {
        type: "collabAgentToolCall",
        id: uid("collab"),
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: ctx.threadId,
        receiverThreadIds: [uid("th")],
        prompt: "Summarize the notes.",
        model: null,
        reasoningEffort: null,
        agentsStates: {},
      }),
      { status: "completed" },
    );
    completeItem(ctx, startItem(ctx, { type: "subAgentActivity", id: uid("act"), model: MODEL, reasoningEffort: "low", kind: "started", agentThreadId: uid("th"), agentPath: "/root/child" }));
    completeItem(ctx, startItem(ctx, { type: "sleep", id: uid("call"), durationMs: 1500 }));
    completeItem(ctx, startItem(ctx, { type: "contextCompaction", id: uid("ctx") }));

    usageUpdate(ctx, { totalTokens: 500, inputTokens: 400, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer("Ran every tool once."), ["Ran every tool ", "once."]);
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  async file(ctx) {
    promptItem(ctx);
    const name = ctx.arg || "note.txt";
    say(ctx, commentary(`I’ll create \`${name}\` with a shell command and verify its contents.`));
    const script = `printf 'hi' > ${name} && cat ${name}`;
    const started = startItem(ctx, commandItem(ctx, { command: `/bin/zsh -lc "${script}"`, commandActions: [{ type: "unknown", command: script }] }));
    // The side effect is real, so a test can see that the thread's cwd reached the server.
    writeFileSync(join(ctx.thread.cwd, name), "hi\n");
    notify("item/commandExecution/outputDelta", { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, delta: "hi\n" });
    completeItem(ctx, started, { source: "unifiedExecStartup", processId: "71197", status: "completed", aggregatedOutput: "hi\n", exitCode: 0, durationMs: 0 });
    usageUpdate(ctx, { totalTokens: 20449, inputTokens: 20388, cachedInputTokens: 11136, cacheWriteInputTokens: 0, outputTokens: 61, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer(`Created \`${name}\` containing exactly \`hi\`.`));
    usageUpdate(ctx, { totalTokens: 20523, inputTokens: 20509, cachedInputTokens: 20352, cacheWriteInputTokens: 0, outputTokens: 14, reasoningOutputTokens: 0 });
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  /** m3-untrusted-accept.ndjson L91-L100 on accept, m3b-untrusted-decline.ndjson L96-L105 on decline. */
  async approval(ctx) {
    promptItem(ctx);
    say(ctx, commentary("I’ll create `note.txt` with a shell command and verify its contents."));
    const cut = ctx.arg.indexOf("|");
    const command = cut > 0 ? ctx.arg.slice(cut + 1) : ctx.arg || "/bin/zsh -lc \"printf 'hi' > note.txt && cat note.txt\"";
    const script = command.replace(/^\/bin\/zsh -lc /, "");
    const amendment = ["/bin/zsh", "-lc", script];
    const started = startItem(ctx, commandItem(ctx, { command, commandActions: [{ type: "unknown", command: script }] }));
    const status = await approvalFlow(ctx, {
      method: "item/commandExecution/requestApproval",
      requestParams: {
        kind: "command",
        threadId: ctx.threadId,
        turnId: ctx.turnId,
        itemId: started.id,
        startedAtMs: started.startedAtMs,
        environmentId: "local",
        // `reason` is present only when the model gave one (m10-escalation-decline.ndjson L106).
        ...(cut > 0 ? { reason: ctx.arg.slice(0, cut) } : {}),
        command,
        cwd: ctx.thread.cwd,
        commandActions: started.commandActions,
        proposedExecpolicyAmendment: amendment,
        // No `decline` is offered, and the bridge sends it anyway (measured, m3b L99).
        availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } }, "cancel"],
      },
      started,
      accepted: { source: "unifiedExecStartup", processId: "14536", status: "completed", aggregatedOutput: "hi", exitCode: 0, durationMs: 0 },
    });
    usageUpdate(ctx, { totalTokens: 20449, inputTokens: 20388, cachedInputTokens: 11136, cacheWriteInputTokens: 0, outputTokens: 61, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer(status === "completed" ? "Created `note.txt` containing exactly `hi`." : status === "failed" ? "The command could not run." : "I couldn’t create `note.txt` because the shell command was rejected."));
    usageUpdate(ctx, { totalTokens: 20519, inputTokens: 20500, cachedInputTokens: 20352, cacheWriteInputTokens: 0, outputTokens: 19, reasoningOutputTokens: 0 });
    endTurn(ctx, { status: status === "cancelled" ? "interrupted" : "completed", items: [final], itemsView: "summary" });
  },

  /** FileChangeRequestApprovalParams.ts. Not measured: no recorded run asked about a file change. */
  async "file-change-approval"(ctx) {
    promptItem(ctx);
    const started = startItem(ctx, { type: "fileChange", id: uid("patch"), status: "inProgress", changes: [{ path: "notes.txt", kind: { type: "add" }, diff: "+hello\n" }] });
    const status = await approvalFlow(ctx, {
      method: "item/fileChange/requestApproval",
      requestParams: { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, startedAtMs: started.startedAtMs, reason: "Allow adding a file in the workspace?", grantRoot: ctx.arg === "once" ? null : ctx.thread.cwd },
      started,
      accepted: { status: "completed" },
    });
    usageUpdate(ctx, { totalTokens: 900, inputTokens: 800, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer(status === "completed" ? "Added `notes.txt`." : "I couldn’t add `notes.txt` because the change was rejected."));
    endTurn(ctx, { status: status === "cancelled" ? "interrupted" : "completed", items: [final], itemsView: "summary" });
  },

  /** PermissionsRequestApprovalParams.ts. Not measured. */
  async permissions(ctx) {
    promptItem(ctx);
    waiting(ctx, ["waitingOnApproval"]);
    const answer = await reverse("item/permissions/requestApproval", {
      threadId: ctx.threadId,
      turnId: ctx.turnId,
      itemId: uid("perm"),
      environmentId: "local",
      startedAtMs: tick(),
      cwd: ctx.thread.cwd,
      reason: "Allow network access to fetch the package index.",
      permissions: { network: { enabled: true }, fileSystem: { read: ["/etc/hosts"], write: null } },
    });
    notify("serverRequest/resolved", { threadId: ctx.threadId, requestId: answer.id });
    waiting(ctx, []);
    usageUpdate(ctx, { totalTokens: 700, inputTokens: 600, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer(answer.result?.permissions?.network ? "Fetched the index." : "I couldn’t reach the network, so I stopped."));
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  /** ToolRequestUserInputParams.ts. Not measured: no recorded run asked the host a question. */
  async "user-input"(ctx) {
    promptItem(ctx);
    const answer = await reverse("item/tool/requestUserInput", {
      threadId: ctx.threadId,
      turnId: ctx.turnId,
      itemId: uid("toolu"),
      questions: [
        { id: "name", header: "File name", question: "Should the new file be named a.py or b.py?", isOther: true, isSecret: false, options: [{ label: "a.py", description: "Create a.py" }, { label: "b.py", description: "Create b.py" }] },
        { id: "runner", header: "Tests", question: "Which test runner should the tests use?", isOther: false, isSecret: false, options: [{ label: "unittest", description: "The built-in one" }, { label: "pytest", description: "Needs an install" }] },
      ],
      isBlocking: true,
      autoResolutionMs: null,
    });
    notify("serverRequest/resolved", { threadId: ctx.threadId, requestId: answer.id });
    usageUpdate(ctx, { totalTokens: 800, inputTokens: 700, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer(Object.keys(answer.result?.answers ?? {}).length ? "Went with the answers I was given." : "No answer came, so I chose a.py myself."));
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  async "secret-input"(ctx) {
    const answer = await reverse("item/tool/requestUserInput", {
      threadId: ctx.threadId, turnId: ctx.turnId, itemId: uid("ask"), isBlocking: true,
      questions: [{ id: "private", header: "Secret", question: "secret-question-81293", isOther: true, isSecret: true }],
    });
    endTurn(ctx, { status: Object.keys(answer.result?.answers ?? {}).length ? "failed" : "completed" });
  },

  async probe(ctx) {
    const command = ctx.arg === "result" ? "/usr/bin/stat -f %HT F1.xcresult" : "/usr/bin/stat -f %z F1.png";
    const commandActions = [{ type: "unknown", command }];
    if (ctx.arg === "hold") {
      const input = await reverse("item/tool/requestUserInput", {
        threadId: ctx.threadId, turnId: ctx.turnId, itemId: uid("ask"),
        questions: [{ id: "ready", isSecret: false, question: "Ready?" }],
      });
      notify("serverRequest/resolved", { threadId: ctx.threadId, requestId: input.id });
    }
    for (let i = 0; i < (ctx.arg === "repeat" ? 2 : 1); i++) {
      const started = startItem(ctx, commandItem(ctx, { command, commandActions }));
      const requestId = nextReverseId;
      const decision = approvalFlow(ctx, {
        method: "item/commandExecution/requestApproval", started,
        requestParams: {
          threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, startedAtMs: started.startedAtMs,
          kind: "command", environmentId: "local", cwd: ctx.thread.cwd, command, commandActions,
          proposedExecpolicyAmendment: ctx.arg === "forged" ? ["/bin/sh", "-c", command + "; other"] : command.split(" "),
          availableDecisions: ["accept", "cancel"],
        },
        accepted: { status: "completed", exitCode: 0 },
      });
      if (ctx.arg === "withdraw") {
        reverseAnswers.delete(requestId);
        notify("serverRequest/resolved", { threadId: ctx.threadId, requestId });
        break;
      }
      if (await decision === "cancelled") return;
    }
    endTurn(ctx, { status: "completed" });
  },

  // Synthetic races. Invalid requests must never reach a person or fall back to policy:allow.
  async parallel(ctx) {
    const { threadId, turnId } = ctx;
    const approval = (route, command) => reverse("item/commandExecution/requestApproval", {
      threadId, turnId, itemId: uid("exec"), kind: "command", cwd: ctx.thread.cwd, command, availableDecisions: ["accept", "cancel"], ...route,
    });
    void approval({ threadId: uid("other") }, "wrong-thread");
    void approval({ turnId: uid("past") }, "wrong-turn");
    const requestId = nextReverseId;
    const question = reverse("item/tool/requestUserInput", {
      threadId, turnId, itemId: uid("ask"), isBlocking: true,
      questions: [{ id: "name", header: "File name", question: "Which file?", isOther: true, isSecret: false }],
    });
    notify("serverRequest/resolved", { threadId: uid("other"), requestId });
    if (ctx.arg === "overlap") {
      // Deliver the first RPC twice, with the same protocol id.
      const params = { threadId, turnId, itemId: uid("exec"), kind: "command", cwd: ctx.thread.cwd, command: "pwd" };
      const id = nextReverseId;
      const method = "item/commandExecution/requestApproval";
      const first = reverse(method, params);
      send({ id, method, params });
      const answers = await Promise.all([first, approval({}, "pwd")]);
      for (const answer of answers) notify("serverRequest/resolved", { threadId, requestId: answer.id });
    } else {
      const decision = await approval({}, "pwd");
      notify("serverRequest/resolved", { threadId, requestId: decision.id });
    }
    if (ctx.arg === "cancel") {
      reverseAnswers.delete(requestId);
      notify("serverRequest/resolved", { threadId, requestId });
      return;
    }
    await question;
    notify("serverRequest/resolved", { threadId, requestId });
    endTurn(ctx, { status: "completed" });
  },

  async steer(ctx) {
    runningCommand(ctx);
    await hangUntilInterrupted(ctx);
  },

  /** m9-userinput.ndjson L66-L141. */
  async "async-question"(ctx) {
    promptItem(ctx);
    say(ctx, commentary("I’ll give you 30 seconds to choose, then use `a.py` if you don’t reply."));
    // An async question is an agentMessage: phase final_answer, delivery "async", and questions (L93-L94).
    completeItem(
      ctx,
      startItem(ctx, agentMessageItem({ id: uid("call"), text: "What should the new file be named?\n- a.py\n- b.py", phase: "final_answer", delivery: "async", questions: [{ title: "What should the new file be named?", options: ["a.py", "b.py"] }] })),
    );
    usageUpdate(ctx, { totalTokens: 22973, inputTokens: 22904, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 69, reasoningOutputTokens: 0 });
    const sleeping = startItem(ctx, { type: "sleep", id: uid("call"), durationMs: 30000 });
    await sleep(Number(ctx.arg) || 5);
    tick(29_995);
    completeItem(ctx, sleeping);
    usageUpdate(ctx, { totalTokens: 23010, inputTokens: 22991, cachedInputTokens: 22912, cacheWriteInputTokens: 0, outputTokens: 19, reasoningOutputTokens: 0 });
    completeItem(
      ctx,
      startItem(ctx, commandItem(ctx, { command: "/bin/zsh -lc 'set -C && : > a.py && test -f a.py && test ! -s a.py'", commandActions: [{ type: "unknown", command: "set -C && : > a.py && test -f a.py && test ! -s a.py" }] })),
      { source: "unifiedExecStartup", processId: "6212", status: "completed", aggregatedOutput: "", exitCode: 0, durationMs: 0 },
    );
    usageUpdate(ctx, { totalTokens: 23074, inputTokens: 23033, cachedInputTokens: 22912, cacheWriteInputTokens: 0, outputTokens: 41, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer("I chose `a.py` and created it as an empty file."));
    usageUpdate(ctx, { totalTokens: 23149, inputTokens: 23131, cachedInputTokens: 22912, cacheWriteInputTokens: 0, outputTokens: 18, reasoningOutputTokens: 0 });
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  /** m5b-plan-turn.ndjson L96-L221: the turn ends completed with a plan item and no final message. */
  async plan(ctx) {
    promptItem(ctx);
    // Two model requests, each with its own use: `last` as recorded (L94, L214). The second one's `total` is their sum.
    usageUpdate(ctx, { totalTokens: 24760, inputTokens: 24678, cachedInputTokens: 11136, cacheWriteInputTokens: 0, outputTokens: 82, reasoningOutputTokens: 0 });
    const text = ctx.arg || "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.";
    const started = startItem(ctx, { type: "plan", id: uid("plan"), text: "" });
    for (const delta of text.match(/\S+\s*|\s+/g) ?? []) {
      notify("item/plan/delta", { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, delta });
    }
    completeItem(ctx, started, { text });
    usageUpdate(ctx, { totalTokens: 24987, inputTokens: 24850, cachedInputTokens: 24704, cacheWriteInputTokens: 0, outputTokens: 137, reasoningOutputTokens: 8 });
    endTurn(ctx, { status: "completed", items: [] });
  },

  /** m1.ndjson L15, L27, L66-L68. */
  async fail(ctx) {
    promptItem(ctx);
    notify("warning", { threadId: ctx.threadId, message: "Model metadata for `fake-model` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." });
    notify("configWarning", { summary: "Codex is ignoring 1 unrecognized configuration setting.", details: null });
    await sleep(2);
    // With the argument "object" the code is one of CodexErrorInfo's object variants, and the error has details.
    const error =
      ctx.arg === "object"
        ? { message: "Connection failed.", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } }, additionalDetails: "Retry in 5 seconds.", misalignment: null }
        : turnError("You've hit your usage limit. Try again at 7pm.", "usageLimitExceeded");
    notify("thread/status/changed", { threadId: ctx.threadId, status: { type: "systemError" } });
    notify("error", { error, willRetry: false, threadId: ctx.threadId, turnId: ctx.turnId });
    endTurn(ctx, { status: "failed", error, threadStatus: null });
  },

  async retry(ctx) {
    promptItem(ctx);
    notify("error", {
      error: turnError("Connection reset by peer", { responseStreamConnectionFailed: { httpStatusCode: null } }),
      willRetry: true,
      threadId: ctx.threadId,
      turnId: ctx.turnId,
    });
    await sleep(2);
    for (const last of [
      { totalTokens: 1000, inputTokens: 900, cachedInputTokens: 300, cacheWriteInputTokens: 50, outputTokens: 100, reasoningOutputTokens: 40 },
      { totalTokens: 1100, inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 60, outputTokens: 100, reasoningOutputTokens: 70 },
      { totalTokens: 1200, inputTokens: 1100, cachedInputTokens: 500, cacheWriteInputTokens: 70, outputTokens: 100, reasoningOutputTokens: 90 },
    ]) {
      usageUpdate(ctx, last);
    }
    const final = say(ctx, finalAnswer("The retry went through."));
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  /** What belongs to other turns and to other threads must not count. Every message here is tagged elsewhere. */
  async noise(ctx) {
    const otherTurn = uid("turn");
    const otherThread = uid("th");
    const tagged = (turnId, threadId) => ({ threadId, turnId });
    const item = (fields, patch) => ({ ...agentMessageItem({ id: uid("msg"), ...fields }), startedAtMs: tick(), completedAtMs: null, ...patch });
    notify("item/started", { item: item(commentary("Another turn is talking.")), ...tagged(otherTurn, ctx.threadId), startedAtMs: clock });
    notify("item/agentMessage/delta", { itemId: uid("msg"), delta: "not this turn's text", ...tagged(otherTurn, ctx.threadId) });
    notify("item/completed", { item: item(commentary("Another turn is talking."), { completedAtMs: clock }), ...tagged(otherTurn, ctx.threadId), contentTokenCount: null, completedAtMs: clock });
    notify("item/started", { item: item(commentary("Another thread is talking.")), ...tagged(uid("turn"), otherThread), startedAtMs: clock });
    notify("item/completed", { item: item(commentary("Another thread is talking."), { completedAtMs: clock }), ...tagged(uid("turn"), otherThread), contentTokenCount: null, completedAtMs: clock });
    // A warning names its thread and no turn (WarningNotification.ts): here the thread alone has to rule it out.
    notify("warning", { threadId: otherThread, message: "Another thread is being warned." });
    notify("thread/tokenUsage/updated", { ...tagged(otherTurn, ctx.threadId), tokenUsage: { total: { ...zeroUsage(), totalTokens: 999_999 }, last: { ...zeroUsage(), totalTokens: 999_999 }, modelContextWindow: WINDOW } });
    notify("error", { error: turnError("Another turn failed.", "other"), willRetry: true, ...tagged(otherTurn, ctx.threadId) });
    // A turn names itself only inside `turn`: this notification has no `turnId` of its own (TurnCompletedNotification.ts).
    notify("turn/completed", { threadId: ctx.threadId, turn: { id: otherTurn, rootTurnId: otherTurn, items: [], itemsView: "notLoaded", status: "failed", error: turnError("Another turn failed.", "other"), startedAt: null, completedAt: null, durationMs: null } });
    await SCENARIOS.echo(ctx);
  },

  /** ItemGuardianApprovalReviewCompletedNotification.ts. Not measured: no recorded run used auto_review. */
  async "auto-review"(ctx) {
    promptItem(ctx);
    const verdict = ctx.arg || "approved";
    const command = "/bin/zsh -lc \"printf 'hi' > note.txt\"";
    const started = startItem(ctx, commandItem(ctx, { command, commandActions: [{ type: "unknown", command: "printf 'hi' > note.txt" }] }));
    const review = { threadId: ctx.threadId, turnId: ctx.turnId, startedAtMs: tick(), reviewId: uid("review"), targetItemId: started.id, decisionSource: "agent" };
    const action = { type: "command", source: "shell", command, cwd: ctx.thread.cwd };
    notify("item/autoApprovalReview/started", { ...review, review: { status: "inProgress", riskLevel: null, userAuthorization: null, rationale: null }, action });
    notify("item/autoApprovalReview/completed", {
      ...review,
      completedAtMs: tick(),
      review: { status: verdict, riskLevel: "low", userAuthorization: null, rationale: verdict === "approved" ? "Writes one file inside the workspace." : verdict === "denied" ? "The command is destructive." : null },
      action,
    });
    if (verdict === "approved") {
      completeItem(ctx, started, { source: "unifiedExecStartup", processId: "14536", status: "completed", aggregatedOutput: "hi", exitCode: 0, durationMs: 0 });
    } else if (verdict === "denied") {
      // The reviewer's own sentence for a person (GuardianWarningNotification.ts). The sentence is the fake's:
      // no recorded run carries one.
      notify("guardianWarning", { threadId: ctx.threadId, message: "Automatic review refused the command and will not look at it again." });
      completeItem(ctx, started, { status: "declined" });
    } else {
      // No verdict: the request falls back to the host (docs/protocol.md §5).
      await approvalFlow(ctx, {
        method: "item/commandExecution/requestApproval",
        requestParams: { kind: "command", threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, startedAtMs: started.startedAtMs, environmentId: "local", reason: "The automatic review gave no verdict.", command, cwd: ctx.thread.cwd, commandActions: started.commandActions, availableDecisions: ["accept", "cancel"] },
        started,
        accepted: { source: "unifiedExecStartup", processId: "14536", status: "completed", aggregatedOutput: "hi", exitCode: 0, durationMs: 0 },
      });
    }
    usageUpdate(ctx, { totalTokens: 600, inputTokens: 500, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0 });
    const final = say(ctx, finalAnswer("Done with the reviewed command."));
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  async "unknown-request"(ctx) {
    promptItem(ctx);
    const method = ctx.arg || "item/tool/call";
    const params =
      {
        "item/tool/call": { threadId: ctx.threadId, turnId: ctx.turnId, callId: uid("call"), namespace: "bridge", tool: "lookup", arguments: { key: "answer" } },
        "account/chatgptAuthTokens/refresh": { reason: "unauthorized", previousAccountId: `${ACCOUNT_USER_ID ?? "acct"}-workspace` },
        "attestation/generate": {},
      }[method] ?? { threadId: ctx.threadId, turnId: ctx.turnId };
    const answer = await reverse(method, params);
    notify("serverRequest/resolved", { threadId: ctx.threadId, requestId: answer.id });
    const final = say(ctx, finalAnswer(`The bridge answered ${method} with code ${answer.error?.code ?? "none"}.`));
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  /** m6b-interrupt-running.ndjson L86-L94. Nothing more until the host interrupts. */
  async hang(ctx) {
    runningCommand(ctx);
    await hangUntilInterrupted(ctx);
  },

  /**
   * A final answer still arriving when the turn is interrupted. Not measured: m6b interrupted a command.
   * The argument "bare" stops the turn after the message started and before it brought any text.
   */
  async "hang-message"(ctx) {
    promptItem(ctx);
    say(ctx, commentary("I’ll write up what I found."));
    const started = startItem(ctx, agentMessageItem({ id: uid("msg"), phase: "final_answer", text: "" }));
    if (ctx.arg !== "bare") {
      for (const delta of ["The file is in place ", "and the tests "]) {
        notify("item/agentMessage/delta", { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, delta });
      }
    }
    await hangUntilInterrupted(ctx);
  },

  /** A complete answer, then a commentary that is still arriving when the turn is interrupted. Not measured. */
  async "hang-tail"(ctx) {
    promptItem(ctx);
    say(ctx, finalAnswer("Done: the file is in place."));
    const started = startItem(ctx, agentMessageItem({ id: uid("msg"), phase: "commentary", text: "" }));
    notify("item/agentMessage/delta", { threadId: ctx.threadId, turnId: ctx.turnId, itemId: started.id, delta: "One more thing: " });
    await hangUntilInterrupted(ctx);
  },

  /** An async question nobody answered (m9-userinput.ndjson L93-L94), then a command that never ends. */
  async "hang-question"(ctx) {
    promptItem(ctx);
    say(ctx, commentary("I’ll check the notes first."));
    completeItem(
      ctx,
      startItem(
        ctx,
        agentMessageItem({ id: uid("call"), text: "Which notes should I read?\n- a.md\n- b.md", phase: "final_answer", delivery: "async", questions: [{ title: "Which notes should I read?", options: ["a.md", "b.md"] }] }),
      ),
    );
    hangingCommand(ctx);
    await hangUntilInterrupted(ctx);
  },

  // Redacted 0.180.0-alpha.5.1 async question notification and terminal event.
  async "async-terminal"(ctx) {
    promptItem(ctx);
    completeItem(ctx, startItem(ctx, agentMessageItem({ id: uid("call"),
      text: "Which fictitious title?", phase: "final_answer", delivery: "async",
      questions: [{ title: "Which fictitious title?", options: ["Alpha", "Beta"] }] })));
    endTurn(ctx, { status: "completed" });
  },

  async "async-race"(ctx) {
    promptItem(ctx);
    completeItem(ctx, startItem(ctx, agentMessageItem({ id: uid("call"),
      text: "Which fictitious title?", phase: "final_answer", delivery: "async",
      questions: [{ title: "Which fictitious title?", options: ["Alpha", "Beta"] }] })));
    await hangUntilInterrupted(ctx);
  },

  async "async-active"(ctx) {
    await SCENARIOS["async-race"](ctx);
  },

  async "async-consume"(ctx) {
    promptItem(ctx);
    const final = say(ctx, finalAnswer(ctx.text.includes("fake-choice-239") ? "CONTINUATION_PROOF_731" : "WRONG_CHOICE"));
    endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
  },

  async "finish-first"(ctx) {
    const running = runningCommand(ctx);
    await new Promise((resolve) =>
      onInterrupt(ctx, (answer, requestId) => {
        // The turn ended just before the interrupt was read: its completion is already on the wire, and
        // the interrupt finds no turn (docs/protocol.md §2).
        completeItem(ctx, running, { source: "unifiedExecStartup", processId: "59948", status: "completed", aggregatedOutput: "waiting\nSLEEP_DONE\n", exitCode: 0, durationMs: 45_000 });
        const final = say(ctx, finalAnswer("The command printed SLEEP_DONE."));
        endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
        fail(requestId, -32600, "no active turn to interrupt");
        resolve();
      }),
    );
  },

  async "ignore-stop"(ctx) {
    runningCommand(ctx);
  },

  async "fail-stop"(ctx) {
    runningCommand(ctx);
    // The interrupt is refused and the turn runs on, as a server in trouble might do.
    await new Promise((resolve) =>
      onInterrupt(ctx, (_answer, requestId) => {
        fail(requestId, -32603, "internal error: the interrupt was lost");
        resolve();
      }),
    );
  },

  async exit(ctx) {
    promptItem(ctx);
    say(ctx, commentary("I’ll run the command in the foreground and wait for it to finish."));
    // A pipe write may still be queued: give it a tick before the process goes away.
    await sleep(5);
    process.exit(7);
  },
};

// ---------------------------------------------------------------- requests

const methods = {
  async initialize({ id: requestId, params }) {
    if (initialized) return fail(requestId, -32600, "Already initialized");
    initialized = true;
    clientName = params.clientInfo?.name ?? clientName;
    // The four keys of InitializeResponse.ts; `userAgent` in the measured shape (log-turn-0.171.0.ndjson L6).
    reply(requestId, {
      userAgent: `${clientName}/0.0.0-fake (${process.platform}) unknown (${clientName}; ${params.clientInfo?.version ?? ""})`,
      codexHome: "/fake/.codex",
      platformFamily: "unix",
      platformOs: "macos",
    });
  },

  async "thread/start"({ id: requestId, params }) {
    if (PRE_TURN_NAME === "slow-start") await sleep(Number(PRE_TURN_ARG) || 0);
    const thread = newThread(params);
    threads.set(thread.id, thread);
    // A configWarning names neither a thread nor a turn and arrives before the answer (log-turn L8-L12).
    notify("configWarning", { summary: CONFIG_WARNING, details: null });
    reply(requestId, threadAnswer(thread));
    notify("thread/started", { thread: threadView(thread) });
    accountUpdated();
    if (params.ephemeral !== true) persist(thread);
  },

  async "thread/resume"({ id: requestId, params }) {
    const loaded = threads.get(params.threadId);
    if (loaded) {
      // Only the first resume of a thread in a server takes effect: a later one answers what the first
      // set, whatever it names (measured, m12-resume-defaults.ndjson, tags S1 and S2).
      return reply(requestId, { ...threadAnswer(loaded), initialTurnsPage: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null });
    }
    const thread = persisted(params.threadId);
    if (!thread) return fail(requestId, -32600, `no rollout found for thread id ${params.threadId}`);
    // What a resume names is what the thread runs with, and it is written down with the thread (measured:
    // a resume that named `untrusted`, with no turn after it, and the next resume, by a new process, said
    // `untrusted`). A resume that names no sandbox does not give the thread its own: Codex falls back, to
    // read-only for a thread that had workspace-write (measured: such a thread came back readOnly) and to
    // what the thread had when that is wider (measured with danger-full-access). This is why the bridge
    // never resumes a thread without naming both.
    const bare = params.sandbox == null;
    applyOverrides(thread, params);
    if (bare && thread.sandbox?.type === "workspaceWrite") thread.sandbox = SANDBOX["read-only"];
    thread.resumed = true;
    threads.set(thread.id, thread);
    persist(thread);
    reply(requestId, { ...threadAnswer(thread), initialTurnsPage: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null });
  },

  async "thread/turns/list"({ id: requestId, params }) {
    const thread = threads.get(params.threadId);
    if (!thread || params.limit !== 1 || params.sortDirection !== "desc" || params.itemsView !== "notLoaded")
      return fail(requestId, -32602, "invalid latest turn request");
    reply(requestId, { data: thread.lastTurnId ? [{ id: thread.lastTurnId, status: thread.lastTurnStatus, items: [], itemsView: "notLoaded" }] : [], nextCursor: null, backwardsCursor: null });
  },

  async "thread/read"({ id: requestId, params }) {
    if (params.includeTurns !== false) return fail(requestId, -32602, "metadata only");
    reply(requestId, { thread: { id: params.threadId, agentRole: "reviewer", agentNickname: "TestReviewer", parentThreadId: null } });
  },

  async "thread/list"({ id: requestId, params }) {
    // Newest first, as the real server's default order is (docs/protocol.md §9): own threads, then the listed ones.
    const matching = [...listedThreads(), ...[...threads.values()].map(threadView)].reverse().filter((thread) => !params.cwd || thread.cwd === params.cwd);
    const start = Number(params.cursor ?? 0);
    const page = matching.slice(start, start + (params.limit ?? 25));
    const next = start + page.length;
    reply(requestId, { data: page, readStates: null, nextCursor: next < matching.length ? String(next) : null, backwardsCursor: null });
  },

  async "account/read"({ id: requestId, params }) {
    // The bridge may only ask without tokens (AGENTS.md). A request that asks for one is refused, loudly.
    if (params.includeToken === true || params.refreshToken === true) {
      return fail(requestId, -32600, "Invalid request: the fake does not hand out tokens", { includeToken: params.includeToken, refreshToken: params.refreshToken });
    }
    const signedIn = Boolean(ACCOUNT_EMAIL);
    reply(requestId, {
      account: signedIn ? { type: "chatgpt", email: ACCOUNT_EMAIL, planType: "prolite", workspaceName: "Fake workspace" } : null,
      requiresOpenaiAuth: true,
      userId: signedIn ? ACCOUNT_USER_ID : null,
      workspaceRouting: signedIn ? { chatgptAccountId: `acct-${ACCOUNT_USER_ID}`, backendOrigin: "https://fake.invalid", accountRoutingOverride: null } : null,
    });
  },

  async "model/list"({ id: requestId, params }) {
    // Models hidden from the picker come only when they are asked for (ModelListParams.ts).
    const all = params.includeHidden ? MODELS : MODELS.filter((model) => !model.hidden);
    const start = Number(params.cursor ?? 0);
    const page = all.slice(start, start + (params.limit ?? 25));
    const next = start + page.length;
    reply(requestId, { data: page, nextCursor: next < all.length ? String(next) : null });
  },

  async "turn/start"({ id: requestId, params }) {
    const thread = threads.get(params.threadId);
    if (!thread) return fail(requestId, -32600, `Invalid request: unknown thread ${params.threadId}`);
    const text = (params.input ?? []).filter((part) => part?.type === "text").map((part) => part.text ?? "").join("\n");
    const [, scenarioName = "echo", arg = ""] = /^scenario:([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
    const name = text.startsWith("Reply to the earlier asynchronous question") ? "async-consume" : scenarioName;
    // `effort` and `collaborationMode` hold for this turn and the later ones (v2/TurnStartParams.ts).
    if (params.effort != null) thread.reasoningEffort = params.effort;
    if (params.collaborationMode) thread.collaborationMode = params.collaborationMode;
    // A thread in plan mode plans the turn, whatever the text asks for, until a turn names another mode
    // (measured, m11-plan-persist.ndjson L115-L169 and L197-L262: the next turn of the same process, and
    // the first after a resume, both planned; L364-L391: "default" on the turn ran the command).
    const planning = thread.collaborationMode?.mode === "plan";
    // A turn that plans because of its thread writes the plan scenario's own plan, not what the text asked for.
    const ctx = { thread, threadId: thread.id, turnId: uid("turn"), text, arg: planning && name !== "plan" ? "" : arg.trim(), used: zeroUsage(), startedClock: clock, startedAt: Math.floor(clock / 1000) };
    if (thread.resumed && thread.lastTurnId) {
      // A resumed thread reports the use of its last turn under that turn's id, before the new turn's id
      // exists (m7b.ndjson L27-L30).
      notify("thread/tokenUsage/updated", { threadId: thread.id, turnId: thread.lastTurnId, tokenUsage: { total: thread.tokens, last: thread.tokens, modelContextWindow: WINDOW } });
    }
    // Measured: a `warning` for the thread arrives after the request and before its answer (log-turn L14-L27).
    notify("warning", { threadId: thread.id, message: CONFIG_WARNING });
    const turn = { id: ctx.turnId, rootTurnId: ctx.turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null };
    // `slow-turn <ms>`: the answer itself is slow, so a stop can land while turn/start is in flight. The
    // turn is then `hang`, so there is something to interrupt when the answer comes.
    if (name === "slow-turn") await sleep(Number(ctx.arg) || 0);
    // `burst`: the answer and the frames up to the turn's first pause go out in one write below.
    if (name === "burst" || name === "parallel" || name === "probe") outbox = [];
    reply(requestId, { turn });
    notify("thread/status/changed", { threadId: thread.id, status: { type: "active", activeFlags: [] } });
    notify("turn/started", { threadId: thread.id, turn: { ...turn, startedAt: ctx.startedAt } });
    activeTurns.set(thread.id, { turnId: ctx.turnId, ctx, name, answerInterrupt: null, onInterrupt: null, interruptRequestId: null });
    // On a real turn transition the server cancels its unanswered RPCs (docs/protocol.md §2).
    if (["user-input", "approval", "file-change-approval", "permissions", "parallel", "secret-input", "probe"].includes(name)) {
      void hangUntilInterrupted(ctx);
    }
    const scenario = SCENARIOS[planning && !name.startsWith("async-") ? "plan" : name === "burst" ? "echo" : name === "slow-turn" ? "hang" : name];
    // An async scenario runs up to its first pause before it returns its promise.
    const running = scenario ? scenario(ctx) : endTurn(ctx, { status: "failed", error: turnError(`Unknown scenario "${name}".`, "other"), threadStatus: "systemError" });
    if (outbox) flushOutbox();
    await running;
  },

  async "turn/steer"({ id: requestId, params }) {
    const active = activeTurns.get(params.threadId);
    if (!active || params.expectedTurnId !== active.turnId) return fail(requestId, -32600, "wrong active turn");
    const { ctx, name, turnId } = active;
    if (name === "steer" && ctx.arg === "unsupported") return fail(requestId, -32600, "Invalid request: unknown variant `turn/steer`");
    const [input] = params.input ?? [];
    if (params.input?.length !== 1 || input?.type !== "text" || !input.text || !Array.isArray(input.text_elements)) {
      return fail(requestId, -32602, "invalid steer input");
    }
    // The server may copy private text back in diagnostics, errors and userMessage items.
    process.stderr.write(input.text + "\n");
    if (name === "steer" && ctx.arg === "no-ack") return;
    if (name === "steer" && ctx.arg === "exit") process.exit(7);
    if (name === "steer" && ctx.arg === "reject") return fail(requestId, -32600, input.text, { detail: input.text });
    if (name === "steer" && ctx.arg === "mismatch") return reply(requestId, { turnId: uid("other") });
    // Send both frame orders in a single write to exercise promise/notification ordering.
    outbox = [];
    if (name === "steer" && ctx.arg === "late") endTurn(ctx, { status: "completed" });
    if (name === "async-race") {
      endTurn(ctx, { status: "completed" });
      if (ctx.arg === "late") reply(requestId, { turnId });
      else fail(requestId, -32600, "wrong active turn");
      return flushOutbox();
    }
    reply(requestId, { turnId });
    if (activeTurns.has(ctx.threadId)) {
      promptItem({ ...ctx, text: input.text });
      if (name === "steer") endTurn(ctx, { status: "completed" });
      if (name === "async-active") {
        const final = say(ctx, finalAnswer(input.text.includes("fake-choice-239") ? "ACTIVE_PROOF_731" : "WRONG_CHOICE"));
        // ACK first; yield to model processing rather than batch with completion.
        flushOutbox();
        await sleep(35);
        endTurn(ctx, { status: "completed", items: [final], itemsView: "summary" });
        return;
      }
    }
    flushOutbox();
  },

  async "turn/interrupt"({ id: requestId, params }) {
    const active = activeTurns.get(params.threadId);
    if (!active || active.turnId !== params.turnId) return fail(requestId, -32600, "no active turn to interrupt");
    active.interruptRequestId = requestId;
    active.answerInterrupt ??= () => reply(requestId, {});
    // The real request is answered once the turn's interruption has arrived (docs/protocol.md §2), so the
    // scenario decides when. One that never answers leaves the request pending, like a wedged server.
    active.onInterrupt?.();
  },
};

// ---------------------------------------------------------------- stdio

function answerReverse(message) {
  const resolve = reverseAnswers.get(message.id);
  if (!resolve) return;
  reverseAnswers.delete(message.id);
  resolve(message);
}

async function dispatch(message) {
  if (message.id !== undefined && message.id !== null && (message.result !== undefined || message.error !== undefined)) return answerReverse(message);
  if (message.method === undefined || message.id === undefined || message.id === null) return; // a notification such as `initialized`
  const { id: requestId, method, params = {} } = message;
  if (method !== "initialize" && !initialized) return fail(requestId, -32600, "Not initialized");
  const handler = methods[method];
  if (!handler) return fail(requestId, -32600, `Invalid request: unknown variant \`${method}\``);
  try {
    await handler({ id: requestId, params });
  } catch (error) {
    process.stderr.write(`fake-codex: ${method} failed: ${error.stack ?? error}\n`);
    fail(requestId, -32603, `fake-codex: ${error.message}`);
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (LOG) appendFileSync(LOG, `${JSON.stringify(message)}\n`);
  void dispatch(message);
});
// Closing stdin ends the real server with exit code 0 (log-handshake-0.171.0.ndjson L29).
lines.on("close", () => process.exit(0));
