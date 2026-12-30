// Background worker: the process whose command line ends in `worker.js <runId>`.
// Started detached by `codex-bridge start`; owns the app-server and the run directory, and exits when the
// task ends. SIGTERM and SIGINT ask it to stop the task: the turn is interrupted and the run ends `stopped`.

import { appendFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { executeOwned } from "./owner.js";
import { RunStore, bridgeHome, isRunId } from "./runs.js";
import { createReporter } from "./reporter.js";

export async function runWorker(runId, { env = process.env } = {}) {
  const store = new RunStore({ home: bridgeHome(env) });
  let launch;
  if (process.send) {
    launch = await new Promise((resolve) => {
      process.once("message", resolve);
      process.once("disconnect", () => resolve(null));
    });
    if (process.connected) process.disconnect();
    if (launch?.runId !== runId || !launch.request?.interactive || !launch.scope) return 2;
  }
  const request = launch ? launch.request : store.readRequest(runId);
  if (!request) return 2;
  request.runId = runId;
  const logFd = store.openLog(runId);
  const log = (text) => writeSync(logFd, text.endsWith("\n") ? text : `${text}\n`);
  const wirePath = store.path(runId, "wire.ndjson");

  const controller = new AbortController();
  let stopping = false;
  const onStop = (signal) => {
    if (stopping) return;
    stopping = true;
    log(`received ${signal} — stopping the task`);
    controller.abort();
  };
  // Installed before anything that can take time: a signal that lands while the worker is still starting
  // would end it on the spot, with no result written.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => onStop(signal));

  store.updateStatus(runId, { state: "running", pid: process.pid });
  const reporter = createReporter({
    appendEvents: (events) => store.appendEvents(runId, events),
    log,
    appendWire: request.recordWire ? (line) => appendFileSync(wirePath, line, { mode: 0o600 }) : undefined,
  });

  const result = await executeOwned(request, store, { env, onEvent: reporter.onEvent, signal: controller.signal, scope: launch?.scope });
  reporter.finish(result);
  result.files = store.files(runId);
  store.writeResult(runId, result);
  store.updateStatus(runId, {
    state: result.state,
    sessionId: result.sessionId ?? store.readStatus(runId)?.sessionId ?? null,
    finishedAt: new Date().toISOString(),
    error: result.error?.message ?? null,
    ...(result.deferredQuestions ? { deferredQuestions: result.deferredQuestions } : {}),
  });
  log(`finished: ${result.state}${result.error ? ` — ${result.error.message}` : ""}`);
  return result.exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const runId = process.argv[2];
  if (!isRunId(runId)) {
    process.stderr.write("usage: codex-bridge worker.js <runId>\n");
    process.exit(2);
  }
  runWorker(runId)
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`codex-bridge worker crashed: ${error?.stack ?? error}\n`);
      process.exit(1);
    });
}
