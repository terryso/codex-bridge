import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppServerClient, BridgeError, LineSplitter } from "../../src/protocol.js";

// A fake `codex app-server` for these tests: it speaks the same JSON-RPC 2.0 protocol and never
// calls a model. It is handed to node with -e, so this file needs no fixture beside it.
//
//   initialize            → {}
//   test/echo             → { echo: params }
//   test/asJsonRpc2       → answers with the "jsonrpc" member, which Codex itself leaves out
//   test/split            → a large result written in tiny chunks
//   thread/start          → asks the host to approve a command first (a reverse request, like
//                           item/commandExecution/requestApproval), then says what it was told
//   test/permission       → asks the host to approve a command under a string id, or under a
//                           number id with params.numericId, and returns the answer, or the
//                           error the host answered with
//   test/unhandled        → sends a reverse request the host does not implement
//   test/seen             → the kind and "jsonrpc" member of every frame received so far
//   test/answerFromHeir   → exits at once; a child that inherited stdout answers 300 ms later
//   test/hang             → never answers
//   test/crash            → writes to stderr and exits with code 3
//   test/garbage          → writes a non-JSON line, then answers
//   a notification        → echoed back as an "echo" notification
//   anything else         → -32600 "Invalid request: …", the real server's answer to what it
//                           cannot read (the error codes in docs/protocol.md)
const FAKE_SERVER = String.raw`
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));
const pending = new Map();

/** A request from the server to its host, which waits for the answer as the real one does. */
const reverse = (method, params, id) =>
  new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

const seen = [];
/** The kind of every frame that came in, with the "jsonrpc" member it carried. */
const note = (message) => {
  const kind =
    message.method === undefined
      ? message.error === undefined
        ? "response"
        : "error-response"
      : message.id === undefined
        ? "notification"
        : "request";
  seen.push({ kind, jsonrpc: message.jsonrpc ?? null });
};

const methods = {
  initialize: async () => ({}),
  "test/echo": async (params) => ({ echo: params }),
  "test/asJsonRpc2": async (_params, id) => {
    send({ jsonrpc: "2.0", method: "echo", params: { said: "hello" } });
    send({ jsonrpc: "2.0", id, result: { ok: true } });
    return undefined; // already answered
  },
  "thread/start": async (params) => {
    const approval = await reverse(
      "item/commandExecution/requestApproval",
      { requestId: "req_1", threadId: params.threadId, command: "rm -rf build" },
      "srv-approval",
    );
    return { thread: { id: params.threadId }, approval };
  },
  "test/permission": async (params) => {
    const id = params.numericId ? 4242 : "srv-permission";
    try {
      return { id, answer: await reverse("item/commandExecution/requestApproval", { requestId: "req_2", threadId: "th_1", command: "ls" }, id) };
    } catch (error) {
      // The host answered with an error: pass on what it said.
      return { id, answer: null, error: { code: error.code, message: error.message, data: error.data } };
    }
  },
  "test/unhandled": async () => {
    try {
      await reverse("item/somethingElse/request", {}, "srv-other");
      return { error: null };
    } catch (error) {
      return { error: { code: error.code, message: error.message } };
    }
  },
  "test/seen": async () => seen,
  "test/answerFromHeir": async (_params, id) => {
    // A child of ours inherits stdout and answers once we are gone: a process that outlives the
    // agent keeps its pipe open.
    const frame = JSON.stringify({ id, result: { late: true } }) + "\n";
    spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write(" + JSON.stringify(frame) + "), 300)"], { stdio: ["ignore", 1, 2] });
    process.exit(3);
    return undefined;
  },
  "test/split": async (_params, id) => {
    const frame = JSON.stringify({ id, result: { payload: "x".repeat(300_000) } }) + "\n";
    // Write in 7-byte slices with a delay: the client must reassemble the frame.
    for (let index = 0; index < frame.length; index += 7) {
      process.stdout.write(frame.slice(index, index + 7));
      if (index % 700 === 0) await sleep(1);
    }
    return undefined; // already answered
  },
  "test/hang": async () => new Promise(() => {}),
  "test/crash": async () => {
    process.stderr.write("fatal: simulated app-server crash\n");
    process.exit(3);
  },
  "test/garbage": async () => {
    process.stdout.write("this is not json\n");
    return { ok: true };
  },
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  note(message);
  // The answer to one of our own requests.
  if (message.method === undefined && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) {
      const { code, data, message: reason } = message.error;
      reject(Object.assign(new Error(reason), { code, data }));
    } else resolve(message.result);
    return;
  }
  if (message.id === undefined) {
    // a notification from the host: echo it back
    send({ method: "echo", params: { method: message.method, params: message.params } });
    return;
  }
  const handler = methods[message.method];
  if (!handler) {
    // The "data" member is the fake's own: it is here so a test can see it travel.
    send({ id: message.id, error: { code: -32600, message: "Invalid request: unknown method " + message.method, data: { method: message.method } } });
    return;
  }
  try {
    const result = await handler(message.params ?? {}, message.id);
    if (result !== undefined) send({ id: message.id, result });
  } catch (error) {
    send({ id: message.id, error: { code: -32000, message: error.message } });
  }
});
`;

function startFakeClient(clientOptions = {}) {
  const client = new AppServerClient({
    command: process.execPath,
    args: ["--input-type=module", "-e", FAKE_SERVER],
    env: process.env,
    ...clientOptions,
  });
  client.start();
  return client;
}

test("LineSplitter reassembles frames that arrive split across chunks", () => {
  const lines = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  splitter.push('{"a":1}\n{"te');
  splitter.push('xt":"中文\\nesc');
  splitter.push('aped"}\n\r\n{"b":3}\r\n');
  splitter.flush();
  assert.deepEqual(lines, ['{"a":1}', '{"text":"中文\\nescaped"}', '{"b":3}']);
  assert.equal(splitter.lineCount, 3, "the blank CRLF frame is dropped");
});

test("client answers requests and tolerates a large frame written byte by byte", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  assert.deepEqual(await client.request("initialize", {}), {});
  const echoed = await client.request("test/echo", { value: "值", nested: { ok: true } });
  assert.deepEqual(echoed, { echo: { value: "值", nested: { ok: true } } });
  const split = await client.request("test/split", {}, { timeoutMs: 20_000 });
  assert.equal(split.payload.length, 300_000);
  assert.ok(split.payload.endsWith("xxx"));
});

test('every frame sent carries "jsonrpc": "2.0": requests, notifications, answers and error answers', async (t) => {
  // Codex itself sends none and takes these (see the header of src/protocol.js).
  const tapped = [];
  const client = startFakeClient({
    handlers: { "item/commandExecution/requestApproval": () => ({ decision: "accept" }) },
    onMessage: (direction, message) => {
      if (direction === "out") tapped.push(message.jsonrpc);
    },
  });
  t.after(() => client.close());
  await client.request("test/permission", {}); // a request, and the answer to a reverse request
  await client.request("test/unhandled", {}); // an error answer
  client.notify("some/notification", { a: 1 });
  const seen = await client.request("test/seen", {});
  assert.deepEqual([...new Set(seen.map((frame) => frame.kind))].sort(), ["error-response", "notification", "request", "response"]);
  assert.ok(seen.every((frame) => frame.jsonrpc === "2.0"), JSON.stringify(seen));
  // The wire tap sees each frame as it goes out, so the --record-wire dump shows the member too.
  assert.ok(tapped.length >= seen.length && tapped.every((member) => member === "2.0"), JSON.stringify(tapped));
});

test("a frame that carries the member is read like any other", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const received = new Promise((settle) => client.once("notification", (method, params) => settle([method, params])));
  assert.deepEqual(await client.request("test/asJsonRpc2", {}), { ok: true });
  assert.deepEqual(await received, ["echo", { said: "hello" }]);
});

test("notifications travel both ways", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const received = new Promise((settle) => client.once("notification", (method, params) => settle([method, params])));
  client.notify("some/notification", { a: 1 });
  assert.deepEqual(await received, ["echo", { method: "some/notification", params: { a: 1 } }]);
});

test("the host answers reverse requests; thread/start depends on the answer", async (t) => {
  const client = startFakeClient({
    handlers: { "item/commandExecution/requestApproval": () => ({ decision: "decline", reason: "policy:deny" }) },
  });
  t.after(() => client.close());
  const seen = [];
  client.on("reverseRequest", (message) => seen.push([message.id, message.method, message.params.command]));
  const started = await client.request("thread/start", { threadId: "th_1" });
  assert.deepEqual(started, { thread: { id: "th_1" }, approval: { decision: "decline", reason: "policy:deny" } });
  assert.deepEqual(seen, [["srv-approval", "item/commandExecution/requestApproval", "rm -rf build"]]);
});

test("a reverse request is answered under the id it came with, a string or a number", async (t) => {
  // The handler is given the request's params, and the whole frame as it came.
  const client = startFakeClient({
    handlers: {
      "item/commandExecution/requestApproval": (params, message) => ({ decision: message.method, command: params.command, id: message.id }),
    },
  });
  t.after(() => client.close());
  for (const numericId of [false, true]) {
    const { id, answer } = await client.request("test/permission", { numericId }, { timeoutMs: 10_000 });
    assert.equal(id, numericId ? 4242 : "srv-permission");
    assert.deepEqual(answer, { decision: "item/commandExecution/requestApproval", command: "ls", id });
  }
});

test("a reverse request the host does not implement is answered with -32601", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const result = await client.request("test/unhandled", {});
  assert.equal(result.error.code, -32601);
  assert.match(result.error.message, /item\/somethingElse\/request/);
});

test("a handler that has no answer, or that fails, gets an error back that says which", async (t) => {
  // The fake passes the error it was answered with on as its own, so its code reads -32000 here.
  for (const [handler, code, message, data] of [
    [() => undefined, -32601, /No answer available for server request/, undefined],
    [() => { throw new Error("policy hook broke"); }, -32603, /^policy hook broke$/, undefined],
    [() => { throw Object.assign(new Error("not in plan mode"), { code: -32000, data: { mode: "plan" } }); }, -32000, /^not in plan mode$/, { mode: "plan" }],
  ]) {
    const client = startFakeClient({ handlers: { "item/commandExecution/requestApproval": handler } });
    t.after(() => client.close());
    const { answer, error } = await client.request("test/permission", {}, { timeoutMs: 10_000 });
    assert.equal(answer, null);
    assert.deepEqual([error.code, error.data], [code, data]);
    assert.match(error.message, message);
  }
});

test("an answer that arrives after the agent is gone is dropped: nothing is written to it, and nothing is left unhandled", { timeout: 10_000 }, async (t) => {
  // A handler can wait for a person or for a policy hook, and the agent may be gone by the time
  // it returns (found by zcode-bridge's lifecycle model, F3). The test runner takes an unhandled
  // rejection for a failure of the test that is running, so that is what this test would fail with.
  for (const ending of ["exits", "is closed"]) {
    const client = startFakeClient({
      handlers: {
        "item/commandExecution/requestApproval": async () => {
          await new Promise((settle) => setTimeout(settle, 150));
          return { decision: "accept" };
        },
      },
    });
    t.after(() => client.close());
    client.request("test/permission", {}).catch(() => {}); // the agent asks the host for a permission
    await new Promise((settle) => setTimeout(settle, 30)); // …and the answer is in the making
    if (ending === "exits") client.child.kill("SIGKILL");
    else await client.close();
    await new Promise((settle) => setTimeout(settle, 300)); // the handler returns, and its answer has nowhere to go
    assert.ok(client.closed, `the agent ${ending} before the handler returned`);
  }
});

test("while the agent is there an answer reaches it; a write that fails on a live agent is a fault the process does not hide", { timeout: 15_000 }, async (t) => {
  const client = startFakeClient({
    handlers: { "item/commandExecution/requestApproval": () => ({ decision: "accept" }) },
  });
  t.after(() => client.close());
  assert.deepEqual((await client.request("test/permission", {})).answer, { decision: "accept" });

  // The agent is alive and writing the answer fails in the wire tap: a fault of the bridge's own,
  // which is not dropped the way "nobody to answer" is. It ends the process, as before. (The
  // agent's own requests carry string ids.) A process of its own: the test runner would take
  // the rejection for a failure of the test.
  const protocol = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "protocol.js")).href;
  const fault = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        `import { AppServerClient } from ${JSON.stringify(protocol)};`,
        "const client = new AppServerClient({",
        `  command: process.execPath, args: ["--input-type=module", "-e", ${JSON.stringify(FAKE_SERVER)}], env: process.env,`,
        '  handlers: { "item/commandExecution/requestApproval": () => ({ decision: "accept" }) },',
        '  onMessage: (direction, message) => { if (direction === "out" && typeof message.id === "string") throw new Error("wire tap broke"); },',
        "});",
        "client.start();",
        'client.request("test/permission", {}).catch(() => {});',
      ].join("\n"),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.notEqual(fault.status, 0, `the fault is not hidden: exit ${fault.status}`);
  assert.match(fault.stderr, /wire tap broke/);
});

test("protocol errors reject with the agent's code and data", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  await assert.rejects(client.request("no/such/method", {}), (error) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.kind, "protocol");
    assert.equal(error.code, -32600);
    assert.match(error.message, /^Invalid request: unknown method no\/such\/method$/);
    assert.deepEqual(error.data, { method: "no/such/method" });
    return true;
  });
});

test("a request that is never answered times out with kind 'timeout'", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  await assert.rejects(client.request("test/hang", {}, { timeoutMs: 150 }), { kind: "timeout" });
});

test("a frame still in the pipe when the agent exits is read before the exit counts", { timeout: 20_000 }, async (t) => {
  // 'exit' can fire before the last frames are read, so pending requests wait for stdout to drain
  // (or 2 s) before they are failed. Here the agent is gone, and its heir answers 300 ms later.
  const client = startFakeClient();
  t.after(() => client.close());
  const exited = new Promise((settle) => client.once("exit", settle));
  assert.deepEqual(await client.request("test/answerFromHeir", {}, { timeoutMs: 10_000 }), { late: true });
  assert.equal((await exited).code, 3, "the agent's own exit is what is reported, not its heir's");
});

test("when the agent crashes, pending requests reject and carry the agent's stderr", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const exited = new Promise((settle) => client.once("exit", settle));
  await assert.rejects(client.request("test/crash", {}, { timeoutMs: 10_000 }), (error) => {
    assert.equal(error.kind, "agent-exit");
    return true;
  });
  const exit = await exited;
  assert.equal(exit.code, 3);
  assert.match(client.describeExit(), /exit code 3/);
  assert.match(client.describeExit(), /fatal: simulated app-server crash/);
  // Nothing can be sent to a dead agent.
  await assert.rejects(client.request("initialize", {}), { kind: "agent-exit" });
});

test("a non-JSON frame is reported but does not break the connection", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const problems = [];
  client.on("protocolError", (error) => problems.push(error));
  assert.deepEqual(await client.request("test/garbage", {}), { ok: true });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, "protocol");
});

test("spawning a missing command fails with kind 'spawn'", async () => {
  const client = new AppServerClient({
    command: "/nonexistent/codex-agent",
    args: [],
    env: process.env,
    handlers: {},
  });
  client.start();
  await assert.rejects(client.request("initialize", {}), { kind: "spawn" });
});
