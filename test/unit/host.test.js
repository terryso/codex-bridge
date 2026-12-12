import { test } from "node:test";
import assert from "node:assert/strict";
import { PERMISSION_POLICIES, UNATTENDED_DENY_REASON, autoReviewEntry, createHostPolicy, permissionWarnings } from "../../src/codex/host.js";

/** Calls a handler the way AppServerClient does: with the params and the whole request. */
const call = (handlers, method, params, requestId = 0) => handlers[method](params, { id: requestId, method, params });

// Shapes of v2/CommandExecutionRequestApprovalParams.ts, v2/FileChangeRequestApprovalParams.ts and
// v2/PermissionsRequestApprovalParams.ts, with the values of a recorded request (m3b-untrusted-decline.ndjson L98).
const COMMAND = {
  kind: "command",
  threadId: "th_1",
  turnId: "turn_1",
  itemId: "exec_1",
  startedAtMs: 1797061806141,
  environmentId: "local",
  command: "/bin/zsh -lc \"printf '%s' hi > note.txt && cat note.txt\"",
  cwd: "/work",
  availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["/bin/zsh", "-lc", "printf hi"] } }, "cancel"],
};
const FILE = { threadId: "th_1", turnId: "turn_1", itemId: "patch_1", startedAtMs: 1, reason: "Allow adding a file?", grantRoot: "/work" };
const PERMISSIONS = {
  threadId: "th_1",
  turnId: "turn_1",
  itemId: "perm_1",
  environmentId: "local",
  startedAtMs: 1,
  cwd: "/work",
  reason: "Allow network access.",
  permissions: { network: { enabled: true }, fileSystem: { read: ["/etc/hosts"], write: null } },
};
const QUESTIONS = [
  { id: "name", header: "File name", question: "a.py or b.py?", isOther: true, isSecret: false, options: [{ label: "a.py", description: "" }, { label: "b.py", description: "" }] },
  { id: "runner", header: "Tests", question: "Which runner?", isOther: false, isSecret: false, options: [{ label: "unittest", description: "" }, { label: "pytest", description: "" }] },
];
const INPUT = { threadId: "th_1", turnId: "turn_1", itemId: "toolu_1", questions: QUESTIONS, isBlocking: true, autoResolutionMs: null };

const SERVED = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
];
/** The other requests of ServerRequest.ts. None of them gets an answer from the bridge. */
const UNSERVED = ["item/tool/call", "account/chatgptAuthTokens/refresh", "attestation/generate", "execCommandApproval", "applyPatchApproval"];

/** Answers one approval of each kind under every policy and every hook answer there is. */
async function everyApprovalAnswer() {
  const answers = [];
  const hooks = [
    ["none", undefined],
    ["allow", async () => "allow"],
    ["deny", async () => "deny"],
    ["nothing", async () => undefined],
    ["yes", async () => "yes"],
    ["object", async () => ({ decision: "allow" })],
  ];
  for (const permissionPolicy of [undefined, ...PERMISSION_POLICIES]) {
    for (const [hook, onPermission] of hooks) {
      const { handlers } = createHostPolicy({ permissionPolicy, onPermission });
      for (const [method, params] of [
        ["item/commandExecution/requestApproval", COMMAND],
        ["item/fileChange/requestApproval", FILE],
      ]) {
        answers.push({ permissionPolicy, hook, answer: await call(handlers, method, params) });
      }
    }
  }
  return answers;
}

test("the bridge knows two permission policies, and its deny reason is one sentence for the agent", () => {
  assert.deepEqual(PERMISSION_POLICIES, ["allow", "deny"]);
  assert.match(UNATTENDED_DENY_REASON, /^[A-Z][^.]*\.$/);
  assert.match(UNATTENDED_DENY_REASON, /nobody/i);
  assert.match(UNATTENDED_DENY_REASON, /approve/i);
  assert.match(UNATTENDED_DENY_REASON, /could not do/);
});

test("the policy accepts or declines one call: allow accepts, deny declines, and each decision is recorded and announced", async () => {
  for (const [permissionPolicy, decision] of [
    ["allow", "accept"],
    ["deny", "decline"],
  ]) {
    const events = [];
    const { handlers, record } = createHostPolicy({ permissionPolicy, onEvent: (type, data) => events.push({ type, data }) });
    assert.deepEqual(await call(handlers, "item/commandExecution/requestApproval", COMMAND, 7), { decision }, permissionPolicy);
    assert.deepEqual(await call(handlers, "item/fileChange/requestApproval", FILE, 8), { decision }, permissionPolicy);
    assert.deepEqual(await call(handlers, "item/permissions/requestApproval", PERMISSIONS, 9), {
      permissions: permissionPolicy === "allow" ? PERMISSIONS.permissions : {},
      scope: "turn",
    });
    const decidedBy = `policy:${permissionPolicy}`;
    const decided = permissionPolicy === "allow" ? "allow" : "deny";
    assert.deepEqual(record.permissions[0], {
      requestId: 7,
      threadId: "th_1",
      kind: "command",
      toolName: "shell",
      reason: null,
      command: COMMAND.command,
      cwd: "/work",
      itemId: "exec_1",
      decision: decided,
      decidedBy,
      availableDecisions: COMMAND.availableDecisions,
    });
    assert.deepEqual(record.permissions[1], {
      requestId: 8,
      threadId: "th_1",
      kind: "fileChange",
      toolName: "apply_patch",
      reason: "Allow adding a file?",
      command: null,
      cwd: null,
      itemId: "patch_1",
      decision: decided,
      decidedBy,
      availableDecisions: null,
    });
    assert.deepEqual(record.permissions[2], {
      requestId: 9,
      threadId: "th_1",
      kind: "permissions",
      toolName: "request_permissions",
      reason: "Allow network access.",
      command: null,
      cwd: "/work",
      itemId: "perm_1",
      decision: decided,
      decidedBy,
      availableDecisions: null,
    });
    assert.deepEqual(record.questions, []);
    assert.deepEqual(events.map((event) => event.type), ["permission", "permission", "permission"]);
    assert.deepEqual(events[0].data, record.permissions[0]);
  }
  // What Codex did not send is not invented. `kind` is required of the server (CommandExecutionRequestApprovalParams.ts),
  // so a request without one is recorded without one.
  const { handlers: bare, record: bareRecord } = createHostPolicy();
  await call(bare, "item/commandExecution/requestApproval", { ...COMMAND, kind: undefined });
  assert.equal(bareRecord.permissions[0].kind, null);
});

test("no answer is ever cancel, acceptForSession or an amendment, whatever the policy and whatever the hook says", async () => {
  const answers = await everyApprovalAnswer();
  // The table is not empty by accident: 3 policies (none given, allow, deny) × 6 hooks × 2 requests.
  assert.equal(answers.length, 36);
  for (const { answer } of answers) {
    assert.deepEqual(Object.keys(answer), ["decision"]);
    assert.ok(answer.decision === "accept" || answer.decision === "decline", `unexpected decision ${JSON.stringify(answer.decision)}`);
  }
  // The two sides both occur, so the check above was not vacuous.
  assert.ok(answers.some(({ answer }) => answer.decision === "accept"));
  assert.ok(answers.some(({ answer }) => answer.decision === "decline"));
  // With a hook, only its "allow" approves, whatever the policy says. Without one the policy decides,
  // and no policy given means allow.
  for (const { permissionPolicy, hook, answer } of answers) {
    const expected = hook === "allow" ? "accept" : hook === "none" ? ((permissionPolicy ?? "allow") === "allow" ? "accept" : "decline") : "decline";
    assert.equal(answer.decision, expected, `policy ${permissionPolicy}, hook ${hook}`);
  }
  // A hook that approves beats a policy that refuses, and one that refuses beats a policy that approves.
  const { handlers: hooked } = createHostPolicy({ permissionPolicy: "deny", onPermission: async () => "allow" });
  assert.deepEqual(await call(hooked, "item/commandExecution/requestApproval", COMMAND), { decision: "accept" });
  const { handlers: strict } = createHostPolicy({ permissionPolicy: "allow", onPermission: async () => "deny" });
  assert.deepEqual(await call(strict, "item/commandExecution/requestApproval", COMMAND), { decision: "decline" });
});

test("an unknown permission policy is a usage error when the policy is made: a typo is not a run that declines everything", () => {
  assert.throws(
    () => createHostPolicy({ permissionPolicy: "alow" }),
    (error) => error.kind === "usage" && /Unknown permissionPolicy "alow". Expected one of: allow, deny/.test(error.message),
  );
  // The two names, and a name left out: the policy is made.
  for (const permissionPolicy of [...PERMISSION_POLICIES, undefined]) {
    assert.ok(createHostPolicy({ permissionPolicy }).handlers["item/commandExecution/requestApproval"]);
  }
});

test("onPermission decides, is told what is asked, and is marked as the one who decided", async () => {
  const asked = [];
  const { handlers, record } = createHostPolicy({
    permissionPolicy: "allow",
    onPermission: async (request) => {
      asked.push(request);
      return (request.command ?? "").includes("note.txt") ? "deny" : "allow";
    },
  });
  assert.deepEqual(await call(handlers, "item/commandExecution/requestApproval", COMMAND, 3), { decision: "decline" });
  const escalated = { ...COMMAND, itemId: "exec_2", reason: "The sandbox blocked the write. Allow one retry outside it?", command: "/bin/zsh -lc 'curl example.com'", availableDecisions: ["accept", "cancel"] };
  assert.deepEqual(await call(handlers, "item/commandExecution/requestApproval", escalated, 4), { decision: "accept" });
  assert.deepEqual(await call(handlers, "item/fileChange/requestApproval", FILE, 5), { decision: "accept" });
  assert.deepEqual(
    asked.map((request) => [request.toolName, request.kind, request.reason, request.command, request.cwd, request.itemId, request.availableDecisions]),
    [
      ["shell", "command", null, COMMAND.command, "/work", "exec_1", COMMAND.availableDecisions],
      ["shell", "command", escalated.reason, escalated.command, "/work", "exec_2", ["accept", "cancel"]],
      // A file change has no command. The root it asks to write under is the hook's to see.
      ["apply_patch", "fileChange", "Allow adding a file?", null, null, "patch_1", null],
    ],
  );
  assert.equal(asked[2].grantRoot, "/work");
  assert.deepEqual(record.permissions.map((entry) => [entry.decision, entry.decidedBy]), [
    ["deny", "hook"],
    ["allow", "hook"],
    ["allow", "hook"],
  ]);
});

test("a hook that throws has approved nothing: the request is refused, on record, and said out loud", async () => {
  const events = [];
  const { handlers, record } = createHostPolicy({ permissionPolicy: "allow", onPermission: async () => { throw new Error("hook is down"); }, onEvent: (type, data) => events.push({ type, data }) });
  assert.deepEqual(await call(handlers, "item/commandExecution/requestApproval", COMMAND), { decision: "decline"});
  assert.deepEqual(record.permissions.map((entry) => [entry.decision, entry.decidedBy]), [["deny", "hook"]]);
  assert.deepEqual(events.map((event) => event.type), ["warning", "permission"]);
  assert.match(events[0].data.message, /onPermission failed for shell: hook is down\. The request was refused\./);
});

test("request_user_input goes on with empty answers; a hook's answer is the one sent", async () => {
  const quiet = createHostPolicy();
  assert.deepEqual(await call(quiet.handlers, "item/tool/requestUserInput", INPUT, 11), { answers: {} });
  assert.deepEqual(quiet.record.questions, [{ requestId: 11, threadId: "th_1", kind: "userInput", toolName: "request_user_input", questions: QUESTIONS, resolution: "unanswered" }]);

  const events = [];
  const answer = { answers: { name: { answers: ["a.py"] }, runner: { answers: ["unittest"] } } };
  const asked = [];
  const hooked = createHostPolicy({ onUserInput: async (request) => (asked.push(request), answer), onEvent: (type, data) => events.push({ type, data }) });
  assert.deepEqual(await call(hooked.handlers, "item/tool/requestUserInput", INPUT, 12), answer);
  assert.deepEqual(asked, [{ threadId: "th_1", questions: QUESTIONS, isBlocking: true }]);
  assert.equal(hooked.record.questions[0].resolution, "answered");
  assert.deepEqual(events.map((event) => event.type), ["question"]);
  assert.deepEqual(events[0].data, hooked.record.questions[0]);
});

test("a hook with no answer for request_user_input leaves the questions unanswered, and so does one that throws", async () => {
  const throws = [false, true];
  for (const [index, onUserInput] of [async () => undefined, async () => { throw new Error("nobody there"); }].entries()) {
    const events = [];
    const { handlers, record } = createHostPolicy({ onUserInput, onEvent: (type, data) => events.push({ type, data }) });
    assert.deepEqual(await call(handlers, "item/tool/requestUserInput", INPUT), { answers: {} });
    assert.equal(record.questions[0].resolution, "unanswered");
    // A hook that failed says so. One that simply had nothing to say does not.
    assert.deepEqual(
      events.map((event) => [event.type, event.data.message ?? null]),
      throws[index] ? [["warning", "onUserInput failed: nobody there. The questions were left unanswered."], ["question", null]] : [["question", null]],
    );
  }
});

test("an MCP server's form is declined", async () => {
  const events = [];
  const { handlers, record } = createHostPolicy({ onEvent: (type, data) => events.push({ type, data }) });
  const params = { threadId: "th_1", turnId: "turn_1", serverName: "docs", environmentId: null, mode: "form", _meta: null, message: "Which page?", requestedSchema: { type: "object" } };
  assert.deepEqual(await call(handlers, "mcpServer/elicitation/request", params, 21), { action: "decline", content: null, _meta: null });
  assert.deepEqual(record.questions, [{ requestId: 21, threadId: "th_1", kind: "elicitation", toolName: "docs", questions: [], resolution: "declined" }]);
  assert.deepEqual(events, [{ type: "question", data: record.questions[0] }]);
  assert.deepEqual(record.permissions, []);
});

test("the five requests the bridge serves have a handler, and nothing else does", () => {
  const { handlers } = createHostPolicy();
  for (const method of SERVED) assert.equal(typeof handlers[method], "function", method);
  // -32601 comes from AppServerClient when it finds no handler (src/protocol.js); test/unit/driver.test.js
  // shows the answer reaching a server, and the method landing in record.unserved.
  for (const method of UNSERVED) assert.equal(handlers[method], undefined, method);
});

test("a record holds what the bridge chose to write down, whatever else the server put in the request", async () => {
  const { handlers, record } = createHostPolicy();
  const noisy = { ...COMMAND, email: "person@example.invalid", userId: "user-123", accessToken: "secret-token", chatgptAccountId: "acct-9" };
  await call(handlers, "item/commandExecution/requestApproval", noisy);
  await call(handlers, "item/tool/requestUserInput", { ...INPUT, email: "person@example.invalid", userId: "user-123" });
  await call(handlers, "mcpServer/elicitation/request", { threadId: "th_1", serverName: "docs", email: "person@example.invalid", userId: "user-123" });
  const written = JSON.stringify(record);
  for (const secret of ["person@example.invalid", "user-123", "secret-token", "acct-9"]) assert.ok(!written.includes(secret), `${secret} reached the record`);
});

test("permissionWarnings: a refusal by the policy says nobody could approve, that the task may be incomplete, and what was refused", async () => {
  const { handlers, record } = createHostPolicy({ permissionPolicy: "deny" });
  await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, reason: "Needs the network." });
  let [warning] = permissionWarnings(record.permissions);
  assert.equal(record.permissions.length, 1);
  assert.match(warning, /^Unattended run: Codex asked for approval before 1 tool call and nobody could give it, so it was refused\. /);
  assert.match(warning, /The task may be incomplete; read the response before treating this run as complete\. /);
  assert.ok(warning.endsWith(`Refused: shell: ${COMMAND.command}.`), warning);

  await call(handlers, "item/fileChange/requestApproval", FILE);
  await call(handlers, "item/permissions/requestApproval", PERMISSIONS);
  [warning] = permissionWarnings(record.permissions);
  assert.match(warning, /before 3 tool calls and nobody could give it, so they were refused\. /);
  assert.ok(warning.endsWith("Refused: shell: /bin/zsh -lc \"printf '%s' hi > note.txt && cat note.txt\"; apply_patch; request_permissions."), warning);
});

test("permissionWarnings: an approval by the policy lists what was approved and quotes Codex's own reasons", async () => {
  const { handlers, record } = createHostPolicy({ permissionPolicy: "allow" });
  await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, command: "curl https://example.com", reason: "Needs the network to fetch the docs." });
  await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, itemId: "exec_2", command: "rm -rf build", reason: "The build directory is stale." });
  let [warning] = permissionWarnings(record.permissions);
  assert.equal(
    warning,
    'Unattended run: Codex asked for approval before 2 tool calls and the policy (allow) approved them without a person. ' +
      'Codex\'s reasons: "Needs the network to fetch the docs.", "The build directory is stale.". ' +
      "Approved: shell: curl https://example.com; shell: rm -rf build.",
  );
  // A third reason is counted, a command is flattened and cut, and more than eight calls are counted too.
  await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, itemId: "exec_3", reason: "A third reason." });
  for (let index = 4; index <= 9; index += 1) {
    await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, itemId: `exec_${index}`, command: `echo   ${"x".repeat(200)}\nsecond line` });
  }
  [warning] = permissionWarnings(record.permissions);
  assert.match(warning, /before 9 tool calls and the policy \(allow\) approved them without a person\. /);
  assert.match(warning, /Codex's reasons: "Needs the network to fetch the docs\.", "The build directory is stale\." and 1 more\. /);
  // A preview is 120 characters: "echo " and 115 of the 200 x's, then the mark of a cut.
  assert.match(warning, /shell: echo x{115}…/);
  assert.ok(warning.endsWith("; and 1 more in permissions[]."), warning);
});

test("permissionWarnings: a refusal by a hook is its own warning, and a hook's approval is not repeated", async () => {
  const { handlers, record } = createHostPolicy({ permissionPolicy: "allow", onPermission: async (request) => (request.command === "rm -rf build" ? "deny" : "allow") });
  await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, command: "rm -rf build" });
  await call(handlers, "item/commandExecution/requestApproval", { ...COMMAND, itemId: "exec_2", command: "make test", reason: "Run the tests." });
  assert.deepEqual(permissionWarnings(record.permissions), ["onPermission refused 1 tool call: shell: rm -rf build."]);
});

test("permissionWarnings: Codex's auto_review decisions are listed with their reasons, split by how they went", () => {
  const review = (reviewId, status, rationale, action) => ({ threadId: "th_1", turnId: "turn_1", reviewId, targetItemId: `exec_${reviewId}`, decisionSource: "agent", review: { status, riskLevel: "low", userAuthorization: null, rationale }, action });
  const permissions = [
    autoReviewEntry(review(1, "approved", "Writes one file inside the workspace.", { type: "command", source: "shell", command: "printf hi > a.txt", cwd: "/work" })),
    autoReviewEntry(review(2, "denied", "The command is destructive.", { type: "applyPatch", cwd: "/work", files: ["/work/a.txt"] })),
    // A review with no verdict is not a decision: the request falls back to the host, whose own entry follows.
    autoReviewEntry(review(3, "timedOut", null, { type: "command", source: "shell", command: "ls", cwd: "/work" })),
  ].filter(Boolean);
  assert.deepEqual(
    permissions.map((entry) => [entry.decision, entry.decidedBy, entry.toolName, entry.kind, entry.reason, entry.command, entry.itemId]),
    [
      ["allow", "codex:auto_review", "shell", "command", "Writes one file inside the workspace.", "printf hi > a.txt", "exec_1"],
      ["deny", "codex:auto_review", "apply_patch", "applyPatch", "The command is destructive.", null, "exec_2"],
    ],
  );
  const [warning] = permissionWarnings(permissions);
  assert.equal(
    warning,
    'Codex\'s auto_review decided 2 tool calls without a person: it approved 1 tool call and refused 1 tool call. ' +
      'Codex\'s reasons: "Writes one file inside the workspace.", "The command is destructive.". ' +
      "Approved: shell: printf hi > a.txt. Refused: apply_patch.",
  );
});

test("Codex's auto review is recorded under the tool it looked at, for each of its seven kinds, and only once it is over", () => {
  // One action of each kind the first test does not show (v2/GuardianApprovalReviewAction.ts). A network
  // review has no item to point at.
  const review = (action, status = "approved") =>
    autoReviewEntry({
      threadId: "th_1",
      turnId: "turn_1",
      startedAtMs: 1,
      completedAtMs: 2,
      reviewId: "rev_1",
      targetItemId: null,
      decisionSource: "agent",
      review: { status, riskLevel: "high", userAuthorization: null, rationale: null },
      action,
    });
  const reviewed = [
    review({ type: "execve", source: "shell", program: "git", argv: ["status", "--short"], cwd: "/work" }),
    review({ type: "writeStdin", approvalId: "ap_1", processId: "p_1", stdin: "y\n", cwd: "/work" }),
    review({ type: "networkAccess", target: "https://example.com", host: "example.com", protocol: "https", port: 443 }),
    review({ type: "mcpToolCall", server: "docs", toolName: "search", connectorId: null, connectorName: null, toolTitle: null }),
    review({ type: "requestPermissions", reason: "Needs the network.", permissions: {} }),
  ];
  assert.deepEqual(
    reviewed.map((entry) => [entry.kind, entry.toolName, entry.command, entry.itemId, entry.decidedBy]),
    [
      ["execve", "shell", "git status --short", null, "codex:auto_review"],
      ["writeStdin", "shell", null, null, "codex:auto_review"],
      ["networkAccess", "network_access", null, null, "codex:auto_review"],
      ["mcpToolCall", "docs/search", null, null, "codex:auto_review"],
      ["requestPermissions", "request_permissions", null, null, "codex:auto_review"],
    ],
  );
  assert.equal(
    permissionWarnings(reviewed)[0],
    "Codex's auto_review decided 5 tool calls without a person: it approved 5 tool calls. " +
      "Approved: shell: git status --short; shell; network_access; docs/search; request_permissions.",
  );
  // An aborted review is no verdict, but the call ends declined all the same (read in the source of 0.171.0).
  const aborted = review({ type: "command", source: "shell", command: "ls", cwd: "/work" }, "aborted");
  assert.deepEqual([aborted.decision, aborted.decidedBy], ["deny", "codex:auto_review"]);
  // What is left is no decision at all: a review still running, and one that timed out (the host is asked then).
  for (const status of ["inProgress", "timedOut"]) assert.equal(review({ type: "command", source: "shell", command: "ls", cwd: "/work" }, status), null, status);
  assert.equal(review({ type: "somethingNew", cwd: "/work" }).toolName, "somethingNew");
});

test("permissionWarnings says nothing when every decision was a person's, and nothing at all when nothing was asked", async () => {
  assert.deepEqual(permissionWarnings([]), []);
  const { handlers, record } = createHostPolicy({ permissionPolicy: "deny", onPermission: async () => "allow" });
  await call(handlers, "item/commandExecution/requestApproval", COMMAND);
  await call(handlers, "item/permissions/requestApproval", PERMISSIONS);
  assert.deepEqual(permissionWarnings(record.permissions), []);
});

test("a granted permission profile goes out without the null members it was asked with", async () => {
  // The request has a member for each kind of permission, null for one that was not asked for
  // (RequestPermissionProfile.ts). The granted shape has both members optional
  // (GrantedPermissionProfile.ts). A null where a profile belongs may read as a malformed answer, which
  // counts as no grant, so only what was asked for is sent back.
  const ask = (permissions, id) => call(createHostPolicy({ permissionPolicy: "allow" }).handlers, "item/permissions/requestApproval", { ...PERMISSIONS, permissions }, id);
  assert.deepEqual(await ask({ network: null, fileSystem: { read: ["/etc/hosts"] } }, 11), {
    permissions: { fileSystem: { read: ["/etc/hosts"] } },
    scope: "turn",
  });
  // A null inside a profile is the profile's own content, and goes out as it came.
  assert.deepEqual((await ask({ network: null, fileSystem: { write: null } }, 12)).permissions, { fileSystem: { write: null } });
  // Nothing asked for is nothing granted, and still a well-formed answer.
  assert.deepEqual(await ask({ network: null, fileSystem: null }, 13), { permissions: {}, scope: "turn" });
});
