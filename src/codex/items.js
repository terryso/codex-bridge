// How the items of a turn become fields of the result: `toolCalls[]`, `transcript` and `response`.
//
// An item arrives twice: `item/started` with `completedAtMs: null`, then `item/completed` with the whole
// thing (measured, log-turn-0.171.0.ndjson L86-L87). The completed item is whole, so nothing is assembled
// from deltas, with one exception. When the turn is interrupted, a running item never gets
// `item/completed` (m6b-interrupt-running.ndjson: the command of L86 has no end), and the bridge closes it
// itself with what the item's deltas gathered by then.
//
// `turn.items` inside `turn/completed` is a summary view, only the final message (L117), and in a plan
// turn it is empty (m5b-plan-turn.ndjson L221). It is never read here.

/** Longest command shown as a title. */
const TITLE_CHARS = 80;
/** `Bash: rm -rf build` in zcode-bridge is `shell: rm -rf build` here. */
const firstLine = (text) => (typeof text === "string" ? text.split("\n", 1)[0].slice(0, TITLE_CHARS) : "");

/**
 * Codex runs a command through a login shell: `/bin/zsh -lc 'rm -rf build'`, with either kind of quote
 * (measured, log-turn-0.171.0.ndjson L86, m1b.ndjson). A title that starts with the wrapper shows what
 * Codex ran, not what the agent asked for, so the wrapper is left off. Inside double quotes the shell
 * escapes the quote, the backslash, the dollar and the backtick (measured, L86: `printf 'print(\"hello\")\\n'`),
 * and those come back as the characters the agent wrote. `input.command` keeps the whole line.
 */
const WRAPPED = /^\/(?:usr\/)?bin\/(?:zsh|bash|sh)\s+-l?c\s+([\s\S]*)$/;
const quoted = (inner, quote) => inner.length >= 2 && inner.startsWith(quote) && inner.endsWith(quote);
function shellTitle(command) {
  if (typeof command !== "string") return "";
  const match = WRAPPED.exec(command.trim());
  if (!match) return firstLine(command);
  let inner = match[1].trim();
  if (quoted(inner, "'")) inner = inner.slice(1, -1);
  else if (quoted(inner, '"')) inner = inner.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return firstLine(inner);
}

/** An output that is not a string becomes JSON, so `output` is a string or null, never an object. */
const asText = (value) => (value == null ? null : typeof value === "string" ? value : JSON.stringify(value));

const named = (namespace, tool) => (namespace ? `${namespace}/${tool}` : tool);

/**
 * The item types that are tool calls (v2/ThreadItem.ts), one row each: the bridge's name for the tool,
 * a title, what it was given and what it produced. Field names are the wire's.
 */
const TOOL = {
  commandExecution: {
    tool: () => "shell",
    title: (item) => shellTitle(item.command),
    input: (item) => ({ command: item.command ?? null, cwd: item.cwd ?? null }),
    // null when the command never ran or is still running (m3b-untrusted-decline.ndjson L102).
    output: (item) => item.aggregatedOutput ?? null,
  },
  // A file change has no output of its own: `changes[]` and a status are all it carries.
  fileChange: {
    tool: () => "apply_patch",
    title: (item) => (item.changes ?? []).map((change) => change.path).join(", "),
    input: (item) => ({ changes: item.changes ?? [] }),
    output: (item) => item.status ?? null,
  },
  mcpToolCall: {
    tool: (item) => named(item.server, item.tool),
    title: (item) => item.tool,
    input: (item) => item.arguments ?? null,
    output: (item) => asText(item.result ?? item.error),
  },
  webSearch: {
    tool: () => "web_search",
    title: (item) => item.query,
    input: (item) => ({ query: item.query ?? null }),
    output: () => null,
  },
  imageView: {
    tool: () => "image_view",
    title: (item) => item.path,
    input: (item) => ({ path: item.path ?? null }),
    output: () => null,
  },
  dynamicToolCall: {
    tool: (item) => named(item.namespace, item.tool),
    title: (item) => item.tool,
    input: (item) => item.arguments ?? null,
    output: (item) => asText(item.contentItems),
  },
  // Of the multi-agent items only collabAgentToolCall carries a tool name. subAgentActivity has none
  // (v2/ThreadItem.ts), so it goes by its type.
  collabAgentToolCall: { tool: (item) => item.tool, title: (item) => item.tool, input: () => null, output: () => null },
  subAgentActivity: { tool: (_item, type) => type, title: (_item, type) => type, input: () => null, output: () => null },
  sleep: { tool: () => "sleep", title: () => "sleep", input: (item) => ({ durationMs: item.durationMs ?? null }), output: () => null },
};

/** An item's own status word, mapped to the bridge's. Any other word of a finished item counts as completed. */
const STATUS = { completed: "completed", failed: "error", declined: "declined", interrupted: "interrupted" };

/** Where the deltas of an item kind land, for an item that has to be closed without its `item/completed`. */
const DELTA_FIELD = { agentMessage: "text", commandExecution: "aggregatedOutput", plan: "text" };

/** The text of an item that is not a tool call. */
const TEXT = {
  userMessage: (item) => (item.content ?? []).map((part) => (part?.type === "text" ? part.text ?? "" : "")).join("\n"),
  reasoning: (item) => [...(item.summary ?? []), ...(item.content ?? [])].join("\n"),
  hookPrompt: (item) => (item.fragments ?? []).map((fragment) => fragment.text ?? "").join("\n"),
  plan: (item) => item.text,
  agentMessage: (item) => item.text,
};

function toToolCall(type, item, { finished, startedAtMs, completedAtMs }) {
  const spec = TOOL[type];
  // Closed without an `item/completed`: only an interrupt does that to an item that was started.
  const status = !finished
    ? "interrupted"
    : type === "dynamicToolCall"
      ? item.success === false
        ? "error"
        : "completed"
      : (STATUS[item.status] ?? "completed");
  const tool = spec.tool(item, type);
  return {
    toolCallId: item.id,
    tool,
    // A call with nothing to show, such as a change that lists no files, is titled by its tool.
    title: spec.title(item, type) || tool,
    input: spec.input(item),
    output: spec.output(item),
    status,
    // `durationMs` is 0 for the quickest commands (measured, L87), which is a value, not a missing one.
    durationMs: item.durationMs ?? (completedAtMs != null && startedAtMs != null ? completedAtMs - startedAtMs : null),
    // Codex's items carry no agent type: a sub-agent's nickname and role are on its thread, not on the call
    // (Thread.ts has them, v2/ThreadItem.ts does not).
    agentType: null,
  };
}

function toTranscriptEntry(type, item) {
  const text = TEXT[type]?.(item);
  return {
    type,
    id: item.id,
    ...(text ? { text } : {}),
    ...(item.phase !== undefined ? { phase: item.phase } : {}),
    ...(item.questions != null ? { questions: item.questions } : {}),
    // The same two on every entry, null when Codex has not recorded it yet.
    startedAtMs: item.startedAtMs ?? null,
    completedAtMs: item.completedAtMs ?? null,
  };
}

/**
 * The turn's answer.
 *
 * The last agentMessage whose phase is final_answer. An async question is itself such a message, sent
 * before the real answer (measured, m9-userinput.ndjson L93-L94 and L133), so it is passed over by both
 * rules: it asks something, it answers nothing. Without a final answer, the last agentMessage of any
 * phase. A message that was still arriving when the turn was stopped counts, with the text its deltas
 * brought. Without any agentMessage, the text of the last plan item: a plan turn ends completed with a
 * plan and no final message (m5b-plan-turn.ndjson L213, L221). Else the empty string.
 */
function responseFrom(entries) {
  // A message that had started but brought no text yet is not an answer (measured: `text: ""` at its start, log-turn L65).
  const messages = entries.filter((entry) => entry.type === "agentMessage" && entry.item.delivery !== "async" && entry.item.text);
  const final = messages.findLast((entry) => entry.item.phase === "final_answer");
  if (final) return final.item.text;
  const last = messages.at(-1);
  if (last) return last.item.text;
  return entries.findLast((entry) => entry.type === "plan")?.item.text || "";
}

/**
 * Collects the items of one turn as its notifications arrive, and builds the result's views of them.
 * One tracker per turn: nothing that belongs to another turn reaches it (the driver filters).
 */
export function createItemTracker() {
  const items = new Map(); // item id → { type, item, startedAtMs, completedAtMs, finished }
  const finished = []; // item ids, in the order their item/completed arrived
  const gathered = new Map(); // item id → what its deltas brought, kept for an item that never completes
  const requested = new Set();

  const entryOf = (item) => ({ type: item.type, item, startedAtMs: item.startedAtMs ?? null, completedAtMs: null, finished: false });

  return {
    start(item, notification) {
      if (!item?.id) return;
      const entry = entryOf(item);
      if (!items.has(item.id)) entry.start = notification;
      items.set(item.id, entry);
    },

    // A fresh RPC id can still be a retry of an earlier request for the same
    // item. A second start, any output, or completion also disqualifies it.
    takeApprovalStart(itemId) {
      if (requested.has(itemId)) return;
      requested.add(itemId);
      const entry = items.get(itemId);
      if (entry?.start) return () => items.get(itemId) === entry && !gathered.has(itemId) ? entry.start : null;
    },

    complete(item) {
      if (!item?.id) return;
      items.set(item.id, { ...entryOf(item), startedAtMs: items.get(item.id)?.startedAtMs ?? item.startedAtMs ?? null, completedAtMs: item.completedAtMs ?? null, finished: true });
      if (!finished.includes(item.id)) finished.push(item.id);
    },

    /** One delta notification (agentMessage text, command output, plan text), kept for an item that never completes. */
    delta(itemId, text) {
      if (!items.has(itemId) || typeof text !== "string") return;
      gathered.set(itemId, (gathered.get(itemId) ?? "") + text);
    },

    /** The `toolCalls[]` entry an item has right now, or null when the item is not a tool call. */
    toolCall(itemId) {
      const entry = items.get(itemId);
      if (!entry || !TOOL[entry.type]) return null;
      return toToolCall(entry.type, entry.item, entry);
    },

    /** Every view of the turn, in completion order. Items closed by an interrupt come last, in start order. */
    finish() {
      const done = new Set(finished);
      const order = [...finished, ...[...items.keys()].filter((id) => !done.has(id))];
      const toolCalls = [];
      const transcript = [];
      const closed = new Map(); // item id → the item as the bridge reports it, ended or closed by a stop
      for (const id of order) {
        const entry = items.get(id);
        const text = done.has(id) ? "" : gathered.get(id);
        // An item still running when the turn was interrupted keeps its output gathered so far.
        const item = text && DELTA_FIELD[entry.type] ? { ...entry.item, [DELTA_FIELD[entry.type]]: text } : entry.item;
        closed.set(id, item);
        if (TOOL[entry.type]) {
          const call = toToolCall(entry.type, item, entry);
          toolCalls.push(call);
          transcript.push({ type: entry.type, startedAtMs: entry.startedAtMs, completedAtMs: entry.completedAtMs, ...call });
        } else {
          transcript.push(toTranscriptEntry(entry.type, item));
        }
      }
      const entries = order.map((id) => ({ type: closed.get(id).type, item: closed.get(id) }));
      return { toolCalls, transcript, response: responseFrom(entries) };
    },
  };
}

/**
 * What the `tool.start` and `tool.end` events carry. Before the end there is no success, output or
 * duration to report yet.
 */
export function toolEvent(call, { started = false } = {}) {
  const { toolCallId, tool, title } = call;
  return started
    ? { toolCallId, tool, title, success: null, output: null, durationMs: null }
    : { toolCallId, tool, title, success: call.status === "completed", output: call.output, durationMs: call.durationMs };
}
