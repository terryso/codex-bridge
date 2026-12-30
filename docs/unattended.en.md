# Unattended and interactive policy

[中文](unattended.md)

The default is unattended. With `--interactive`, the bridge waits for a local caller when it receives a supported approval request or blocking question.

Real measurements name the Codex version. Historical logs cited in the [protocol notes (Chinese)](protocol.md) were local to the test machine. Source findings are labeled where the behavior was untested, with references to `rust-v0.171.0` or generated types. Tests with the fake app-server demonstrate bridge behavior.

## Decisions the bridge makes unattended

| Request or setting | Default | How to change it | Result fields |
|---|---|---|---|
| Command or patch approval | Approve the request once | `--permission-policy deny` or library `onPermission` | `permissions[]`, `warnings` |
| `request_permissions` | Grant the requested permissions for the turn | Same as command approval | `permissions[]` entry of kind `permissions` |
| `request_user_input` | Return an empty answer | Library `onUserInput` | `questions[]` with `resolution: "unanswered"` |
| Async question | Leave unanswered | Enable interactive control before starting, or [follow up](workflows.en.md#threads-and-continuing-one) | `questions[]` of kind `asyncQuestion` |
| MCP server form | Decline | No option | `questions[]` of kind `elicitation` |
| Other server request | Return a JSON-RPC error | No option | `hostRequestsNotServed` |
| New thread policy and sandbox | `guarded` | `--mode` | `mode`, `effectiveMode` |
| Resumed thread policy and sandbox | `guarded` settings, with an exception for a persisted plan | `--mode` | `mode: null`, `permissionMode`, `approvalPolicy`, `sandbox` |
| Thread reviewer | Codex configuration | `--approvals-reviewer` | `approvalsReviewer`, `warnings` |
| Model and reasoning | Codex defaults | `--model`, `--thought-level` | `model` |
| Thread persistence | Codex saves the thread | No option | `sessionId` |

## Wait for a local caller

Interactive RPC behavior comes from the bridge source and fake tests. One real test with desktop Codex 0.180.0-alpha.5.1 observed an unanswered async question after turn completion. See the [protocol notes (Chinese)](protocol.md#15-交互控制的协议依据) and [pending requests and receipts](result.en.md#interactive-pending-requests-and-receipts).

- Select `--interactive` on `run` or `start`. Combining it with `--permission-policy` is a usage error. The process with the original app-server connection handles control. A run cannot switch to interactive mid-turn. The library uses hooks.
- The original RPC stays open for a blocking question or approval. Answer each local question ID once. The bridge replies after all questions in the batch have answers. Supply plain text. If any question is marked secret, the bridge withholds the batch, replies with empty answers, and records `unsupported`. It also sends empty answers to explicitly nonblocking reverse requests and declines MCP forms.
- `approve` and `deny` decide one approval. Use `status.pending` to inspect the command, workspace, patch or permission, and scope. `canApprove: false` permits denial only. Examples include a lack of a one-time decision, missing patch details, or an unknown permission category. A command or patch approval covers one request. A permission grant lasts at most for the turn. The bridge adds no rule or session grant.
- `--interaction-timeout` is per request in seconds. It defaults to 300 and must be greater than 0 and at most 86400. A batch shares a deadline. Partial answers do not extend it. At expiry the bridge stops accepting decisions, requests a turn interrupt, declines outstanding approvals, and empties outstanding blocking answers. A sent operation cannot be withdrawn. The task's `--timeout` includes the wait. `wait --timeout` limits only that query.
- An async message has no waiting RPC and the model can continue. `answer` can steer only the active turn. The bridge keeps unanswered async questions in `deferredQuestions` after successful completion, including questions that expired while active. An explicit inactive-turn rejection leaves the question unanswered. An ambiguous receipt becomes `delivery_unknown` and must not be replayed. Only with caller authorization, use `continue <runId> <questionId>` with a plain-text answer on stdin. It starts a new turn and uses quota. The previous result stays complete. The bridge claims the continuation atomically and checks the original sandbox, approval policy, reviewer, and latest turn. It rejects repeated claims and threads that have advanced.

Use `--approvals-reviewer user` for human review of approval requests that reach the bridge. Rules, hooks, and the automatic reviewer can decide first. Other work can continue while an approval waits. `--interactive` leaves the sandbox, thread persistence, and the meaning of `yolo` intact.

Use control only in a trusted local account. A process under the same system user can control a run if it can access the Unix socket. Send ordinary text on stdin and keep secrets out. Codex may retain the text in thread history. The bridge detects some credential-shaped text. It cannot identify arbitrary secrets or model paraphrases.

### Preapprove one artifact metadata check

The source and fake app-server tests cover matching. Real Codex hit rates are unverified. The option applies to new macOS tasks. Pass `--interactive --mode build --approvals-reviewer user` and an explicit absolute, canonical `--cwd`. Omit `--session` and pass each option once. The operator must authorize the exact command and workspace and own the existing artifact. For an existing `F1.png`, authorize one size lookup.

```bash
codex-bridge start "Check the size of F1.png" --interactive --mode build --approvals-reviewer user \
  --cwd "$(pwd -P)" --approve-once '/usr/bin/stat -f %z F1.png'
```

The other supported form is `/usr/bin/stat -f %HT F1.xcresult` for a test result directory's type. Only the basename stem may vary. Use ASCII letters, digits, underscores, and hyphens after the first character. The artifact must be at the root of the canonical `--cwd`. The workspace and artifact must belong to the current user. Group or other write access, special mode bits, and symlinks are disallowed. A PNG must be a non-executable regular file with one hard link. An invalid command or initial path is a usage error.

The bridge records the directory and artifact identities at launch and checks them again before approval. Only the first request for a new item in that active turn can match a local ordinary command approval. The raw command, cwd, item, parameters, and one-time decision must match. The thread must report the user reviewer, `untrusted`, and the standard workspace sandbox without network access. Scripts, shell wrappers, escalation reasons, extra permissions, and unverifiable fields stay in the normal interactive flow. The `/bin/zsh -lc` rule suggestion observed on Codex 0.177.1 would not match. [Reverse requests and historical evidence (Chinese)](protocol.md#4-反向请求).

A match consumes the authorization before sending one `accept` on the original RPC. The bridge never retries the send. Approval does not carry into a later turn or session, add a rule, or come from editable run files. The background worker receives it over a private parent-to-child channel. Trust the local app-server and system user. Paths can change between approval and execution, which is why the scope is metadata only. Running project code or tests, starting a simulator, reading image contents, signing, and deployment are outside this scope.

## How modes map to Codex

A mode selects the approval policy and sandbox. Plan mode also sets a per-turn collaboration mode.

| `--mode` | `approvalPolicy` | `sandbox` | Turn `collaborationMode` |
|---|---|---|---|
| `guarded` | `on-request` | `workspace-write` | Omitted |
| `build` | `untrusted` | `workspace-write` | Omitted |
| `edit` | `on-request` | `workspace-write` | Omitted |
| `yolo` | `never` | `danger-full-access` | Omitted |
| `plan` | `on-request` | `read-only` | `plan` |

The table follows `MODES` in `src/codex/driver.js`. Historical real runs exercised guarded settings on 0.171.0 and 0.177.1, build on 0.177.1 (`m3-untrusted-accept.ndjson`, `m3b-untrusted-decline.ndjson`), yolo on 0.177.1 (`m11-plan-persist.ndjson` L453-L532), and plan on 0.177.1 (`m5b-plan-turn.ndjson`, `m11-plan-persist.ndjson` L4-L106). Edit uses the same Codex settings as guarded.

### `on-request` with `guarded` and `edit`

Under these settings a model can request escalation if the sandbox blocks it. Codex 0.177.1 blocked a write to the home directory, then sent the model's reason with the escalation request. The bridge declined it, no file was written, and the turn completed (`m10-escalation-decline.ndjson`). That historical series saw three command approvals in total. Two were ordinary commands under `untrusted` and one was this escalation. [Protocol notes (Chinese)](protocol.md#4-反向请求).

According to Codex source, dangerous commands unmatched by rules are rejected under `never` and can require approval under other policies. With `on-request`, a restricted command can run in the sandbox unless the model asks to escalate. The bridge reports the requested mode name for equivalent `guarded` and `edit` settings (`permissionModeOf` in `src/bridge.js`). It has no zcode-bridge-style list of dangerous commands.

### `untrusted` with `build`

Source describes approval for commands without an explicit allow rule. Codex 0.177.1 asked before an ordinary workspace file creation. `accept` let it create the file. With `decline`, the item was declined and the turn still completed without the file. Source also describes the retry request `"command failed; retry without sandbox?"` after a failed sandboxed command. That retry was untested.

### `never` with `yolo`

Source describes returning failures to the model without asking for approval. The `danger-full-access` sandbox setting runs commands outside the sandbox. On Codex 0.177.1 a command ran directly, with no host approval request.

### `plan`

The bridge sets `on-request`, `read-only`, and the experimental `turn/start` field `collaborationMode`. The handshake declares `experimentalApi`. The 0.177.1 record `m5b-plan-turn.ndjson`, line 13, shows the start request.

In measured 0.177.1 plan turns, the model ran a read-only command and returned a `plan` item with its text. It completed without a final message, approval request, or file edit. A test prompt requested a file creation and the model only planned (`m11-plan-persist.ndjson` L4-L106). The model never attempted a write, so those runs do not prove sandbox enforcement of a write attempt. Source allows `request_user_input` and disables `update_plan` in this mode. In other modes, the tool receives `request_user_input is unavailable in … mode` (untested source behavior).

### Workspace sandbox and rules

Codex 0.177.1 and 0.171.0 denied a sandboxed write to the home directory with `Operation not permitted`. The file did not appear. Sandboxed commands had no network in those runs and DNS failed.

Source permits a command to bypass approval and the sandbox if every segment matches an explicit allow rule. On 0.177.1, `curl … https://example.com` returned `200` twice without a request to the bridge (`m1b.ndjson` L82 and `e1-reviewer-user.ndjson` L76). That machine had 62 allow rules including `pattern=["curl", "-sS"]`. Set `codex_core::exec_policy` to `trace` in `RUST_LOG` to see which rule files load.

Source says network approval produces a request or a refusal. The bridge sends the mode name. Codex fills `writableRoots`, `networkAccess`, `excludeTmpdirEnvVar`, and `excludeSlashTmp` from `[sandbox_workspace_write]`. The source claims in this paragraph were untested.

## Approval requests and `--permission-policy`

The unattended bridge sends `accept` or `decline` for `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`. The default is `allow`, which approves each request the bridge receives. `deny` declines them. The bridge sends no `cancel`, `acceptForSession`, or rule amendment (`src/codex/host.js`). Source describes `cancel` as ending the turn and `decline` as failing the call. Session approvals and rule amendments can remain in force after the turn.

Codex 0.177.1 accepted a `decline` even though `availableDecisions` omitted it (`m3b-untrusted-decline.ndjson`). The item was declined and the turn returned exit 0 with `ok: true`. The bridge records each decision in `permissions[]` with `decision` and `decidedBy`. Warning summaries include policy refusals, hook refusals, policy approvals, scoped approval or unknown delivery, and reviewer decisions. Refusal warnings direct the caller to `response` because the work may be incomplete. A warning lists at most 8 calls, with command previews up to 120 characters. Read the full commands in `permissions[]` (`LISTED_CALLS` and `PREVIEW_CHARS` in `src/codex/host.js`).

The 0.171.0 and 0.177.1 approval types have no reason field for the decision. Codex tells the model `rejected by user` according to source. To tell the model nobody is available to approve, put that in the prompt. The internal `UNATTENDED_DENY_REASON` constant is not exported by the library.

`onPermission` receives `requestId`, `threadId`, `kind`, `toolName`, `reason`, `command`, `cwd`, `itemId`, `grantRoot`, and `availableDecisions`. Return `"allow"` or `"deny"`. Any other value, or an exception, denies the request. An exception adds a warning. A person-approved request is recorded without a summary warning. A refusal appears in the warnings.

`request_permissions` sends `item/permissions/requestApproval`. `allow` grants the requested permissions with `scope: "turn"`. `deny` sends an empty permissions object. The bridge drops null-valued members because source indicates they can make the reply invalid. This request and patch approval (`kind: "fileChange"`, `toolName: "apply_patch"`) have fake-server coverage only.

Source requires a person for `humanCommand`. The bridge omits `requiredHumanApproval` from its handshake. If it receives such a command approval, it applies the configured approval policy. This was not observed in a real run.

## Codex reviewers

Codex's `approvals_reviewer` defaults to `user`. Source describes `auto_review` sending requests to a reviewer subagent first and asking the host for requests without a reviewer verdict. `auto_review.timeout_ms` defaults to 90,000 ms according to source. These reviewer decisions were not measured.

The bridge uses the configured reviewer unless you select one. The test machine reported `auto_review` on 0.171.0 (`log-turn-0.171.0.ndjson` L12), and the 0.177.1 `e1-reviewer-user.ndjson` record also lists that configuration. Check `approvalsReviewer` and its warning. This excerpt is from the fake app-server.

```json
{
  "approvalsReviewer": "auto_review",
  "permissions": [],
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.",
    "Unattended run: this thread's approvalsReviewer is \"auto_review\", so Codex's own reviewer decides the approval requests it has a verdict for, and the bridge is asked for none of them. --permission-policy and permissions[] cover only the requests that reviewer leaves open. Pass --approvals-reviewer user to have every request decided by the bridge and on record."
  ]
}
```

The third warning is from the bridge. A Codex `guardianWarning` is a separate event. Explicit `--approvals-reviewer user` changed the reported reviewer to `user` on Codex 0.177.1. It routes eligible approvals to the host. Rules and hooks can still prevent a request from reaching it. `guardian_subagent` is also accepted. The result preserves the server's reported name.

The bridge reads `item/autoApprovalReview/completed` and records `codex:auto_review` decisions in `permissions[]` (fake tests). Approval maps to `allow`, rejection to `deny`, and an aborted review also maps to `deny` based on 0.171.0 source. `guardianWarning` goes into `warnings`. Which notifications reach the host when the reviewer decides remains unmeasured. In the real `auto_review` run an allow rule bypassed approval.

## Questions

- `request_user_input` sends `item/tool/requestUserInput`. An unattended bridge returns empty `answers` and records `resolution: "unanswered"`. Source says the empty answer is valid and lets the turn continue. The blocking exchange was tested with the fake app-server.
- A real async question on 0.177.1 outside plan mode arrived as `final_answer` with `questions` and `delivery: "async"`. The turn ran a 30-second `sleep` item and continued (`m9-userinput.ndjson`). The unattended bridge records `kind: "asyncQuestion"` and `resolution: "unattended"`.
- Library `onUserInput` receives `{ threadId, questions, isBlocking }`. Return the complete protocol response, shaped as `{ answers: { <question id>: { answers: […] } } }`. The CLI uses interactive control or a follow-up prompt on the same `--session`.

## Unsupported requests

The bridge returns JSON-RPC error `-32601` and lists the method under `hostRequestsNotServed`.

| Method | When Codex sends it | Bridge behavior |
|---|---|---|
| `item/tool/call` | Host registered dynamic tools at `thread/start` | Registers none |
| `account/chatgptAuthTokens/refresh` | Host supplied tokens via `account/login/start` and a request returned 401 | App-server loads its own login |
| `attestation/generate` | Host agreed to receive the request | Declares `requestAttestation: false` |
| `execCommandApproval`, `applyPatchApproval` | A turn uses the old API | Uses the current API |

The first three rows are based on source, with citations in protocol sections 1, 4, and 7. The initial historical logs saw three reverse RPCs, all command approvals. According to source, Codex treats a dynamic tool error as `success: false`, a refresh error as unavailable authentication, and an attestation error as a failed status in the header. The bridge relies on none of these paths. A fake turn completed after an unsupported request.

## Plan mode persists in the thread

The 0.177.1 record `m11-plan-persist.ndjson` shows these cases.

- The next turn in the same process still planned without a `collaborationMode` override (L115-L169).
- A new process resumed the thread and reported `collaborationMode.mode: "plan"`, and the next turn still planned (L197-L262).
- Setting `on-request` and `workspace-write` on resume did not leave plan mode (L274-L355).
- A turn with `collaborationMode: { mode: "default", … }` ran a command and wrote a file. A later resume reported `default` (L364-L391 and L438).

```bash
codex-bridge run "Propose a plan" --cwd ~/code/my-repo --mode plan
codex-bridge run "Implement the plan" --cwd ~/code/my-repo --session <id>
codex-bridge run "Implement the plan" --cwd ~/code/my-repo --session <id> --mode guarded
```

The first command requests a read-only plan. The next command keeps plan mode and does not implement it. The last command exits plan mode. When `--mode` is omitted on a plan resume, `mode` is null. The fake gives this result for a resumed plan thread asked to create a file.

```json
{
  "mode": null,
  "planMode": true,
  "effectiveMode": "plan",
  "permissionMode": "plan",
  "approvalPolicy": "on-request",
  "sandbox": { "type": "readOnly", "networkAccess": false },
  "toolCalls": [],
  "fileChanges": [],
  "response": "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.",
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.",
    "The resumed thread is in Codex's plan mode, so its turns plan instead of changing files."
  ]
}
```

The bridge first resumes with guarded settings. If the resume reports plan mode, the bridge restarts app-server and resumes with the plan settings, including the read-only sandbox. Only the first resume of a thread in one server process takes effect. The additional startup cost was not measured.

An explicit non-plan `--mode` starts the turn out of plan mode and the thread stays out of it. Codex 0.177.1 verified that behavior. The result warns `The resumed thread was in Codex's plan mode. Mode "<mode>" runs this turn out of it, and Codex keeps the thread out of plan mode.` Pass `--mode plan` to return to plan mode.

## Settings on resume

The bridge always sends the sandbox and policy for the requested mode. Omitting `--mode` chooses the `guarded` settings (`on-request` and `workspace-write`) for a new or resumed thread. A previous `yolo` run does not make a resumed turn `yolo`. Codex maintains plan mode separately.

The 0.177.1 record `m12-resume-defaults.ndjson` explains why the bridge sends both values.

- An unconfigured resume reported `readOnly` for a thread started under `workspace-write`, and no sandbox for a thread started under `danger-full-access`.
- Inside one app-server process, resuming the same thread a second time returned the first resume's settings.
- A resume with `untrusted` and `read-only` persisted both settings before any turn ran. Another process later reported `untrusted` and `readOnly`.
- `thread/read` did not report plan mode. The bridge opens another process if it learns from resume that the sandbox must be read-only.

The fake app-server yields this result after a run with `--mode yolo --thought-level low` is resumed without `--mode`.

```json
{
  "sessionId": "th-1ac87ceb",
  "title": "scenario:echo",
  "continuedSession": true,
  "mode": null,
  "permissionMode": "guarded",
  "planMode": false,
  "effectiveMode": "guarded",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "user",
  "sandbox": { "type": "workspaceWrite", "writableRoots": [], "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false },
  "model": { "providerId": "fake", "modelId": "fake-model", "options": { "reasoningLevel": "low" } }
}
```

`mode` is null because the caller omitted it. Read `permissionMode`, `effectiveMode`, `approvalPolicy`, and `sandbox` for the active settings. The fake thread retained the reported reasoning level `low`.

The bridge sends other explicit options on resume. Whether model and reviewer overrides persist is unconfirmed. Source says `--thought-level` is the turn's `effort` and applies to it and later turns. The case of overriding just one of policy or sandbox was not measured. The bridge always sends both. Do not resume a thread currently running in the desktop app or bridge. Source gives no guarantee for concurrent writers.

## Models and reasoning levels

Without `--model` and `--thought-level`, the bridge uses the model and reasoning level supplied by Codex defaults (source). Use the model ID from `doctor` at `probe.model.models`, which includes hidden models, and check `probe.model.id` for the default. The CLI checks that `--thought-level` has a value. The model decides which value it accepts.

On 0.171.0, one account listed eight models. Most supported `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`, with two omitting `ultra`. On 0.177.1, `includeHidden` returned 13 models including 4 hidden models. Without it `model/list` returned 9. Source says the server maps `ultra` to `max` or the last non-`ultra` level. That mapping was not measured.

The older 0.171.0 binary completed its handshake but failed a default task with `modelNotFound` and exit code 1 (`m1.ndjson`). An invalid reasoning level also fails in the turn according to source. `doctor` opens a non-persistent thread and compares the default with `model/list` without a model call.

## Accounts and credentials

Install Codex and sign in. The server loads its login from `CODEX_HOME` (default `~/.codex`). The bridge reads no `auth.json`, sends no credential, and does not override the model provider. A host with no login of its own used the existing Codex account in a 0.171.0 run.

The bridge asks only `account/read` with `{ includeToken: false, refreshToken: false }`. A real response on 0.171.0 contained no token. It did contain account identifiers and a workspace route. `readAccount` keeps the account type and plan. Diagnostics show field names and shapes.

| Codex account kind | `credentialSources` | Evidence |
|---|---|---|
| `chatgpt` | `["login"]` | Real test account |
| `apiKey` | `["api-key"]` | Fake app-server and unit tests |
| `amazonBedrock`, `gcp`, or another value | Reported value | Source, untested |
| No login or no model call | `[]` | |

Each real turn uses model quota. A simple historical 0.171.0 turn that created and ran a file used 67,630 tokens. The bridge ignores `account/rateLimits/updated` and has no quota queue. Source describes `UsageLimitReached` as `usageLimitExceeded` with no server retry. A failed run exits 1 with the Codex message. Exhaustion was untested.

If the provider needs no OpenAI account, source says `account/read` reports `requiresOpenaiAuth: false`. `doctor` reports missing login only when authentication is required and there is no account. Unit tests cover redaction of account identifiers in results, events, logs, and wire records.

## Settings supplied by Codex

The bridge sends handshake `clientInfo` and `capabilities`, token-free `account/read`, the mode, model and reviewer settings for starting or resuming, and the task. It passes environment variables through and sends no `config` override or dynamic tools.

- `~/.codex/config.toml` supplies the default model, reasoning level, `approvals_reviewer`, provider, MCP servers, and four `[sandbox_workspace_write]` fields. The bridge explicitly selects thread policy and sandbox on start and resume, as observed for the mode settings above.
- User rules include `~/.codex/rules/default.rules`. Project rules require project trust. Rules determine which commands can skip approval and sandboxing.
- `~/.codex/hooks.json` supplies hooks. The 0.171.0 runs emitted `hook/started` and `hook/completed`.
- Configured MCP servers emitted `mcpServer/startupStatus/updated` per thread on 0.171.0. The bridge declines their forms.
- Codex loads its skills. A skill load failure appeared on stderr in the 0.171.0 run.

Codex 0.171.0 reported thread source `vscode` because the bridge supplied no `--session-source`. The handshake name `codex-bridge` set `originator`. Source indicates that first-party-only behavior such as user verification is unavailable to that name. That behavior was untested. Codex persists each real task's thread. The thread opened by `doctor` is non-persistent.

## Real-server coverage gaps

The [historical protocol notes (Chinese)](protocol.md#13-没有确认的地方) list open questions.

- Patch approval, permission requests, blocking questions, MCP forms, dynamic tool requests, token refresh, and attestation have source or fake evidence only.
- The host notifications during a real `auto_review` decision, the precise `isBlocking` and auto-timeout behavior, and MCP form allow conditions were not verified.
- Whether a parent turn waits for child agents to finish is unconfirmed. The bridge waits for the parent turn.
- Whether reviewer and model overrides persist on resume is unconfirmed, as is the default for one omitted sandbox or approval field when the other is specified. The two settings persisted when set together in a real run.
- Whether the desktop lists externally started threads and whether two app-servers can safely write the same Codex home are unconfirmed.
- The bridge implements bounded watch snapshots, scoped stat-only approval, and terminal approval wait metrics. Source and fake tests cover those behaviors. No real-server hit-rate or timing measurement was made.
