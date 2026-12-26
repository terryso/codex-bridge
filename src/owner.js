// Both CLI owners keep the same control endpoint alive only while executing a task.
import { executeTask } from "./bridge.js";
import { TurnControl } from "./codex/interactive.js";
import { listenControl } from "./control-socket.js";
import { errorDocument } from "./result.js";

export async function executeOwned(request, store, { env, signal, onEvent }) {
  const { runId } = request;
  let close;
  let control;
  const report = (type, data) => onEvent(type, control ? control.sanitize(data) : data);
  try {
    if (request.interactive) {
      control = new TurnControl({
        runId, timeoutMs: request.interactionTimeoutMs,
        checkpoint: (patch) => store.updateStatus(runId, patch),
        emit: report,
      });
      close = await listenControl(runId, (frame) => control.handle(frame));
      report("control", { runId, action: "listening" });
    }
    const result = await executeTask(request, { env, signal, onEvent: report, control });
    return control ? control.sanitize(result) : result;
  } catch (error) {
    const result = errorDocument(error, { runId });
    return control ? control.sanitize(result) : result;
  } finally {
    await close?.();
  }
}
