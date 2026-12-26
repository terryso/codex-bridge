// Codex protocol client: JSON-RPC 2.0 over stdio, as spoken by `codex app-server`.
//
// Wire format (openai/codex at rust-v0.171.0, codex-rs/app-server-protocol/src/rpc.rs):
//   request       {"id": <number|string>, "method": "...", "params": {...}}
//   response      {"id": <same id>, "result": ...}
//                 {"id": <same id>, "error": {"code": <number>, "message": "...", "data": ...}}
//   notification  {"method": "...", "params": {...}}            (no id — fire and forget)
// Frames are separated by LF only; a single frame may be split across several reads.
//
// Every frame sent here also carries `"jsonrpc": "2.0"`, as JSON-RPC 2.0 asks. Codex does without
// it ("we neither send nor expect the jsonrpc field", says rpc.rs) and takes it anyway. Measured
// on Codex 0.171.0 and 0.177.1 (runs recorded up to 2026-12-12): not one of about 2,000 frames
// from the server had the member, while every frame the host sent did, handshakes and turns
// included. Nothing here looks for it on the way in.
//
// Codex also sends requests *to its host* ("reverse requests" here, `ServerRequest` in its
// source): a frame with `method` together with `id`, which is a number or a string. Approvals and
// questions travel that way (measured on 0.177.1: `item/commandExecution/requestApproval`, with
// a number id; the other requests are read from the source). This client plays the host, so each
// is handed to `handlers[method]` and answered.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

// The turn owner will respond itself, or the server withdrew this request.
export const DEFERRED = Symbol("deferred reverse reply");

/** Error with a machine-readable `kind` and, for protocol errors, the agent's error `code`. */
export class BridgeError extends Error {
  constructor(message, { kind = "bridge", code, data } = {}) {
    super(message);
    this.name = "BridgeError";
    this.kind = kind;
    this.code = code;
    this.data = data;
  }
}

/** Splits a character stream into LF-delimited lines, keeping frames intact across chunks. */
export class LineSplitter {
  #buffer = "";
  #lines = 0;

  constructor(onLine) {
    this.onLine = onLine;
  }

  get lineCount() {
    return this.#lines;
  }

  push(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (line) this.#emit(line);
    }
  }

  /** Emits whatever is left after the stream ended (a final frame without trailing LF). */
  flush() {
    const rest = this.#buffer;
    this.#buffer = "";
    if (rest) this.#emit(rest);
  }

  #emit(line) {
    // Readers may tolerate CRLF, but must not trim or rewrite anything inside the frame.
    const frame = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!frame) return;
    this.#lines += 1;
    this.onLine(frame);
  }
}

const STDERR_TAIL_LINES = 40;

export class AppServerClient extends EventEmitter {
  #nextId = 1;
  #pending = new Map();
  #splitter;
  #exit = null;
  #stderrLines = [];
  #exitInfo = null;
  /** close() was called: the agent may still be shutting down, but it is no longer listening. */
  #closing = false;
  #stdoutEnded = false;
  #finalizeTimer = null;
  #drainDeadlinePassed = false;

  constructor({
    command,
    args,
    cwd,
    env,
    requestTimeoutMs = 120_000,
    handlers = {},
    onMessage,
    onStderrLine,
    suppressStderr = false,
  }) {
    super();
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.requestTimeoutMs = requestTimeoutMs;
    this.handlers = handlers;
    this.onMessage = onMessage;
    this.onStderrLine = onStderrLine;
    this.suppressStderr = suppressStderr;
    this.child = null;
    this.#splitter = new LineSplitter((line) => this.#onLine(line));
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  get closed() {
    return this.#exit !== null;
  }

  /** Last lines the agent wrote to stderr (startup errors land here). */
  get stderrTail() {
    return this.#stderrLines.join("\n");
  }

  start() {
    if (this.child) return this;
    this.#exit = null;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // A server may close its read end between a control decision and the
    // asynchronous write. The write callback and process exit handle that race.
    child.stdin.on("error", (error) => this.emit("protocolError", error));

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#splitter.push(chunk));
    child.stdout.on("end", () => {
      this.#stdoutEnded = true;
      this.#splitter.flush();
      this.#finalizeWhenDrained();
    });

    // stderr is diagnostics only; the protocol never travels there.
    let stderrBuffer = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrBuffer += chunk;
      let index;
      while ((index = stderrBuffer.indexOf("\n")) >= 0) {
        this.#pushStderrLine(stderrBuffer.slice(0, index));
        stderrBuffer = stderrBuffer.slice(index + 1);
      }
    });
    child.stderr.on("end", () => {
      if (stderrBuffer) this.#pushStderrLine(stderrBuffer);
    });

    child.on("error", (error) => {
      this.#finish(
        new BridgeError(`Cannot start the Codex agent (${this.command}): ${error.message}`, {
          kind: "spawn",
        }),
      );
    });
    child.on("exit", (code, signal) => {
      this.#exitInfo = { code, signal };
      this.#finalizeWhenDrained();
    });
    return this;
  }

  #pushStderrLine(line) {
    if (this.suppressStderr) return;
    this.#stderrLines.push(line);
    if (this.#stderrLines.length > STDERR_TAIL_LINES) this.#stderrLines.shift();
    this.onStderrLine?.(line);
  }

  /** Sends a request and resolves with `result`. Rejects with BridgeError on error/timeout/exit. */
  request(method, params, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    if (this.#exit) {
      return Promise.reject(
        BridgeError.fromExit(this.#exit, `Codex agent is not running; cannot send ${method}`),
      );
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              signal?.removeEventListener("abort", abort);
              this.#pending.delete(id);
              reject(
                new BridgeError(`Codex agent did not answer "${method}" within ${timeoutMs} ms`, {
                  kind: "timeout",
                }),
              );
            }, timeoutMs)
          : null;
      const abort = () => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        reject(new BridgeError("Turn ended before the reply", { kind: "cancelled" }));
      };
      const cleanup = () => signal?.removeEventListener("abort", abort);
      this.#pending.set(id, { method, resolve, reject, timer, cleanup });
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.#pending.delete(id);
        reject(new BridgeError(`Cannot send "${method}": ${error.message}`, { kind: "write" }));
      }
    });
  }

  notify(method, params) {
    this.#write({ method, params });
  }

  respond(id, result, callback) {
    this.#write({ id, result }, callback);
  }

  respondError(id, code, message, data) {
    this.#write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  #write(message, callback) {
    if (!this.child || this.#exit || this.#closing) {
      throw new Error("agent process is not running");
    }
    // The member goes in first, and the tap sees the frame as it goes out (see the header).
    const frame = { jsonrpc: "2.0", ...message };
    this.onMessage?.("out", frame);
    this.child.stdin.write(`${JSON.stringify(frame)}\n`, callback);
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit("protocolError", new BridgeError(`Non-JSON frame from the Codex agent: ${line.slice(0, 200)}`, { kind: "protocol" }));
      return;
    }
    this.onMessage?.("in", message);
    if (message.id !== undefined && message.id !== null && (message.result !== undefined || message.error !== undefined)) {
      this.#onResponse(message);
      return;
    }
    if (message.method === undefined) return;
    if (message.id !== undefined && message.id !== null) {
      this.emit("reverseRequest", message);
      this.#dispatchReverseRequest(message);
      return;
    }
    this.emit("notification", message.method, message.params);
  }

  #onResponse(message) {
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    pending.cleanup();
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(
        new BridgeError(message.error.message || "Codex agent returned an error", {
          kind: "protocol",
          code: message.error.code,
          data: message.error.data,
        }),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  #dispatchReverseRequest(message) {
    void (async () => {
      let result;
      try {
        const handler = Object.hasOwn(this.handlers, message.method) && this.handlers[message.method];
        if (!handler) {
          throw new BridgeError(`codex-bridge does not implement server request "${message.method}"`, {
            code: -32601,
          });
        }
        result = await handler(message.params ?? {}, message);
        if (result === DEFERRED) return;
        if (result === undefined) {
          throw new BridgeError(`No answer available for server request "${message.method}"`, {
            code: -32601,
          });
        }
      } catch (error) {
        this.#answer(() =>
          this.respondError(
            message.id,
            error.code ?? -32603,
            error.message,
            error.data,
          ),
        );
        return;
      }
      this.#answer(() => this.respond(message.id, result));
    })();
  }

  /**
   * Writes the answer to a reverse request, unless there is nobody left to read it. A handler can
   * wait as long as it likes, and the agent may be gone or going by the time it returns: stopped,
   * timed out, crashed, or simply finished with the run closing it. Writing to it throws then,
   * and that throw used to escape as an unhandled rejection, which ends the process after the
   * result was reported (found by zcode-bridge's lifecycle model, F3). An agent that is neither
   * exited nor closing has to take the answer: a write that fails then is a fault, and is left
   * to be heard of.
   */
  #answer(write) {
    try {
      write();
    } catch (error) {
      if (!this.#exit && !this.#closing) throw error;
    }
  }

  // The 'exit' event can fire before the last stdout frames are read, so pending requests
  // are only failed once stdout has drained — or 2s after exit if something inherited the
  // pipe and keeps it open.
  #finalizeWhenDrained() {
    if (this.#exit || !this.#exitInfo) return;
    if (this.#stdoutEnded || this.#drainDeadlinePassed) {
      clearTimeout(this.#finalizeTimer);
      this.#finish({ ...this.#exitInfo, stderrTail: this.stderrTail });
      return;
    }
    if (!this.#finalizeTimer) {
      this.#finalizeTimer = setTimeout(() => {
        this.#drainDeadlinePassed = true;
        this.#finalizeWhenDrained();
      }, 2_000);
      this.#finalizeTimer.unref?.();
    }
  }

  #finish(exit) {
    if (this.#exit) return;
    this.#exit = exit;
    this.#splitter.flush();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup();
      pending.reject(
        BridgeError.fromExit(exit, `Codex agent exited before answering "${pending.method}"`),
      );
    }
    this.#pending.clear();
    this.emit("exit", exit);
  }

  /** Last lines the agent wrote to stderr, for error reports. */
  describeExit() {
    const exit = this.#exit;
    if (!exit) return "still running";
    if (exit instanceof BridgeError) return exit.message;
    const why = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
    return `exit ${why}${exit.stderrTail ? `\n--- agent stderr ---\n${exit.stderrTail}` : ""}`;
  }

  /** Ends stdin and waits for a clean exit; escalates to SIGTERM/SIGKILL if the agent lingers. */
  async close({ timeoutMs = 10_000 } = {}) {
    const child = this.child;
    if (!child || this.#exit) return;
    // From here on nothing is read from stdin any more, so an answer has nobody to go to (#answer).
    this.#closing = true;
    if (!child.stdin.destroyed) child.stdin.end();
    if (await this.#waitForExit(timeoutMs)) return;
    child.kill("SIGTERM");
    if (await this.#waitForExit(3_000)) return;
    child.kill("SIGKILL");
  }

  /** Resolves true once the child has exited, false after `timeoutMs`. Leaves no timer behind. */
  #waitForExit(timeoutMs) {
    const child = this.child;
    return new Promise((resolve) => {
      if (this.#exit || child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      child.once("exit", onExit);
    });
  }
}

/** Builds the error thrown for pending requests when the agent process goes away. */
BridgeError.fromExit = function fromExit(exit, message) {
  if (exit instanceof BridgeError) return exit;
  const detail = exit.stderrTail ? `\n--- agent stderr ---\n${exit.stderrTail}` : "";
  const why =
    exit.signal !== undefined && exit.signal !== null
      ? `was terminated by ${exit.signal}`
      : exit.code === undefined || exit.code === null
        ? "closed unexpectedly"
        : `exited with code ${exit.code}`;
  return new BridgeError(`${message} (agent ${why}).${detail}`, { kind: "agent-exit" });
};
