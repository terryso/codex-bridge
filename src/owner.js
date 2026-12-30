// Both CLI owners keep the same control endpoint alive only while executing a task.
import { executeTask } from "./bridge.js";
import { TurnControl } from "./codex/interactive.js";
import { listenControl } from "./control-socket.js";
import { errorDocument } from "./result.js";

// Between checkpoints every pending approval waits, but overlapping waits
// advance the wall clock just once. Keep fractions until taking a snapshot.
export function createApprovalMeter() {
  let previous = new Set();
  let last;
  let count = 0;
  let cumulativeMs = 0;
  let wallMs = 0;
  return (pending, now = performance.now()) => {
    if (previous.size) {
      const elapsed = now - last;
      cumulativeMs += elapsed * previous.size;
      wallMs += elapsed;
    }
    const current = new Set();
    for (const { id, kind } of pending) {
      if (kind === "approval") current.add(id);
    }
    for (const id of current) if (!previous.has(id)) count++;
    previous = current;
    last = now;
    return { count, cumulativeMs: Math.round(cumulativeMs), wallMs: Math.round(wallMs) };
  };
}

export async function executeOwned(request, store, { env, signal, onEvent, privateTexts = [], scope }) {
  const { runId } = request;
  let close;
  let control;
  const report = (type, data) => onEvent(type, control ? control.sanitize(data) : data);
  try {
    if (request.interactive) {
      const measure = createApprovalMeter();
      control = new TurnControl({
        runId, timeoutMs: request.interactionTimeoutMs,
        checkpoint: (patch) => {
          const approvalWait = measure(patch.pending);
          store.updateStatus(runId, patch.controlActive ? patch : { ...patch, approvalWait });
        },
        emit: report, privateTexts, scope,
      });
      close = await listenControl(runId, (frame) => control.handle(frame));
      report("control", { runId, action: "listening" });
    }
    const result = await executeTask(request, { env, signal, onEvent: report, control });
    if (!control) return result;
    const deferredQuestions = control.deferredQuestions();
    return control.sanitize({ ...result, deferredQuestions,
      ...(deferredQuestions.some((q) => q.disposition === "awaiting_continuation") ? { taskState: "waiting_for_input" } : {}),
    });
  } catch (error) {
    const result = errorDocument(error, { runId });
    return control ? control.sanitize(result) : result;
  } finally {
    await close?.();
  }
}
