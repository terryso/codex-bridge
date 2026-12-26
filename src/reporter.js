// Turns raw bridge events into (a) curated events.ndjson lines and (b) readable log lines.
// Raw protocol traffic is never mixed in: of the 107 frames the host received in one turn
// (measured on Codex 0.171.0), 34 announced MCP servers starting and 31 carried pieces of the
// answer's text. Few of them say what the run did.

const TEXT_FLUSH_CHARS = 2_000;
const TEXT_FLUSH_MS = 500;

// Event types that may be written to events.ndjson. Anything else (raw protocol
// notifications, telemetry, …) is dropped so the file stays a readable progress log.
const PERSISTED_TYPES = new Set([
  "session",
  "subagent",
  "turn.started",
  "tool.start",
  "tool.end",
  "permission",
  "question",
  "control",
  "warning",
  "timeout",
  "stop.failed",
  "text",
  "done",
]);

export function formatModel(model) {
  if (!model?.modelId) return "unknown";
  const level = model.options?.reasoningLevel ? `$${model.options.reasoningLevel}` : "";
  return `${model.providerId ?? "?"}/${model.modelId}${level}`;
}

export function formatTokens(count) {
  return typeof count === "number" ? count.toLocaleString("en-US") : "—";
}

/** Readable one-liners for the event types the driver emits. */
export function describeEvent(type, data = {}) {
  switch (type) {
    case "control":
      return [`run ${data.runId}`, data.action, data.kind, data.id ?? data.opId].filter(Boolean).join(" · ");
    case "session": {
      const detail = data.planMode ? ` (read-only; approval policy ${data.approvalPolicy ?? "?"}, sandbox ${data.sandbox ?? "?"})` : "";
      return `session ${data.threadId} ${data.continued ? "resumed" : "created"} · mode ${data.effectiveMode ?? "?"}${detail} · model ${formatModel(data.model)}`;
    }
    case "subagent":
      return `subagent ${data.path ?? data.threadId} · ${data.role ?? "role unknown"} · ${data.state ?? "observed"}`;
    case "tool.start":
      // A title that only repeats the tool name is left out.
      return `▶ ${data.tool}${data.title && data.title !== data.tool ? `: ${data.title}` : ""}`;
    case "tool.end":
      return `${data.success === false ? "✗" : "✓"} ${data.tool} · ${data.success === false ? "failed" : "ok"} · ${data.durationMs ?? "?"} ms`;
    case "permission":
      return `permission ${data.decision === "allow" ? "allowed" : "DENIED"}: ${data.toolName} — via ${data.decidedBy}`;
    case "question": {
      // Nobody is attending, so a question is answered through onUserInput or left as it came. The line says
      // which: "resolved" would read as an answer that was given.
      const ended = {
        answered: data.interactive ? "sent to Codex" : "answered through onUserInput",
        unanswered: "left unanswered (nobody is attending)",
        unattended: "asked and left unanswered (the agent goes on by itself)",
        declined: "declined (nobody is attending)",
      }[data.resolution] ?? String(data.resolution);
      const first = data.questions?.[0];
      // A form an MCP server sent has no question: it is named by its server.
      const what = data.kind === "elicitation" ? `form of MCP server ${data.toolName}` : String(first?.question ?? first?.title ?? "").slice(0, 100);
      return `question ${ended}: ${what}`;
    }
    case "warning":
      return `warning: ${data.message}`;
    case "turn.started":
      // It follows the "session" line, which already said the run began.
      return null;
    case "timeout":
      return `timeout after ${Math.round((data.timeoutMs ?? 0) / 1000)} s — stopping the task`;
    case "stop.failed":
      return `could not stop cleanly: ${data.message}`;
    case "done": {
      const seconds = ((data.durationMs ?? 0) / 1000).toFixed(1);
      if (data.state === "completed") {
        const calls = data.toolCallCount ?? 0;
        const files = data.fileChangeCount ?? 0;
        return (
          `done in ${seconds} s` +
          (calls ? ` · ${calls} tool call${calls === 1 ? "" : "s"}` : "") +
          (files ? ` · ${files} file${files === 1 ? "" : "s"} changed` : "") +
          ` · ${formatTokens(data.totalTokens)} tokens`
        );
      }
      return `finished as ${data.state} after ${seconds} s${data.message ? ` — ${data.message}` : ""}`;
    }
    default:
      return null;
  }
}

/**
 * @param object.appendEvents  (events[]) => void   — persists curated events
 * @param object.log           (line) => void       — human-readable log (always on)
 * @param object.progress      (line) => void       — live stderr progress (optional)
 * @param object.appendWire    (line) => void       — protocol frames for the --record-wire dump,
 *                               every one of them as it came. What the dump must not keep (a
 *                               credential in a frame) is taken out before the event gets here.
 */
export function createReporter({ appendEvents = () => {}, log = () => {}, progress, appendWire } = {}) {
  let text = "";
  let textTimer = null;

  const stamp = (extra) => ({ t: new Date().toISOString(), ...extra });
  const flushText = () => {
    clearTimeout(textTimer);
    textTimer = null;
    if (!text) return;
    appendEvents([stamp({ type: "text", text })]);
    text = "";
  };
  const say = (line) => {
    log(line);
    progress?.(line);
  };

  return {
    onEvent(type, data = {}) {
      if (type === "text.delta") {
        text += data.delta ?? "";
        if (text.length >= TEXT_FLUSH_CHARS) flushText();
        else if (!textTimer) {
          textTimer = setTimeout(flushText, TEXT_FLUSH_MS);
          textTimer.unref?.();
        }
        return;
      }
      if (type === "wire") {
        appendWire?.(`${JSON.stringify({ t: Date.now(), dir: data.direction, ...data.message })}\n`);
        return;
      }
      if (type === "agent.stderr") {
        log(`[agent] ${data.line}`);
        return;
      }
      if (!PERSISTED_TYPES.has(type)) return;
      appendEvents([stamp({ type, ...data })]);
      const line = describeEvent(type, data);
      if (line) say(line);
    },
    flush: flushText,
    /** Emits the summary event for a finished run. The counts come from the result, so the last line says what the run did. */
    finish(result) {
      flushText();
      this.onEvent("done", {
        state: result.state,
        ok: result.ok,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        toolCallCount: result.toolCalls?.length ?? 0,
        fileChangeCount: result.fileChanges?.length ?? 0,
        totalTokens: result.usage?.totalTokens,
        message: result.error?.message,
      });
    },
  };
}
