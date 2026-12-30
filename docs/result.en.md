# Result document

[中文](result.md)

`run` and `wait` print the saved result without `transcript`. `show` prints the full `result.json` after the run ends. The library returns `transcript` and omits `files`.

## Where the examples come from

The JSON examples are from the bridge run against the [fake app-server](../test/fixtures/fake-codex.mjs). The bridge defines the fields, order, and rules for values. The fake supplies the IDs, model name, usage, and reply. The examples use placeholder workspace and record paths and format a few short objects on one line.

A similar task on Codex 0.171.0 created and ran `hello.py` with a shell command. It completed in 10,977 ms and used 67,630 tokens. The bridge also ran a similar task in the live `run` end-to-end case on Codex 0.177.1. No output from that case was retained for comparison. [Historical measurements (Chinese)](protocol.md#14-实测记录).

## Full example

The fake interprets `scenario:file hello.py` as a request to create a file with a shell command. This is the full result as printed by `show <runId>`.

```json
{
  "schema": "codex-bridge/run-result/1",
  "runId": "20261212-203149-30289f",
  "state": "completed",
  "ok": true,
  "exitCode": 0,
  "resultType": "success",
  "sessionId": "th-837fc308",
  "turnId": "turn-183872bb",
  "inputId": null,
  "turnCount": 1,
  "durationMs": 1,
  "usage": { "modelRequestCount": 2, "inputTokens": 40897, "outputTokens": 75, "cacheReadTokens": 31488, "cacheWriteTokens": 0, "reasoningOutputTokens": 0, "totalTokens": 40972 },
  "subagentUsage": null,
  "toolCalls": [
    {
      "toolCallId": "exec-18e8fd21",
      "tool": "shell",
      "title": "printf 'hi' > hello.py && cat hello.py",
      "input": {
        "command": "/bin/zsh -lc \"printf 'hi' > hello.py && cat hello.py\"",
        "cwd": "/path/to/my-repo"
      },
      "output": "hi\n",
      "status": "completed",
      "durationMs": 0,
      "agentType": null
    }
  ],
  "fileChanges": [ { "path": "/path/to/my-repo/hello.py", "additions": 1, "deletions": 0, "binary": false, "toolNames": [] } ],
  "response": "Created `hello.py` containing exactly `hi`.",
  "error": null,
  "stopReason": null,
  "title": "",
  "continuedSession": false,
  "cwd": "/path/to/my-repo",
  "mode": "guarded",
  "permissionMode": "guarded",
  "planMode": false,
  "effectiveMode": "guarded",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "user",
  "sandbox": { "type": "workspaceWrite", "writableRoots": [], "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false },
  "model": { "providerId": "fake", "modelId": "fake-model", "options": { "reasoningLevel": "medium" } },
  "transcript": [
    {
      "type": "userMessage",
      "id": "msg-f5494b3e",
      "text": "scenario:file hello.py",
      "startedAtMs": 1797078709722,
      "completedAtMs": 1797078709723
    },
    {
      "type": "agentMessage",
      "id": "msg-d06f54d2",
      "text": "I’ll create `hello.py` with a shell command and verify its contents.",
      "phase": "commentary",
      "startedAtMs": 1797078709724,
      "completedAtMs": 1797078709725
    },
    {
      "type": "commandExecution",
      "startedAtMs": 1797078709726,
      "completedAtMs": 1797078709727,
      "toolCallId": "exec-18e8fd21",
      "tool": "shell",
      "title": "printf 'hi' > hello.py && cat hello.py",
      "input": {
        "command": "/bin/zsh -lc \"printf 'hi' > hello.py && cat hello.py\"",
        "cwd": "/path/to/my-repo"
      },
      "output": "hi\n",
      "status": "completed",
      "durationMs": 0,
      "agentType": null
    },
    {
      "type": "agentMessage",
      "id": "msg-0b8d7d88",
      "text": "Created `hello.py` containing exactly `hi`.",
      "phase": "final_answer",
      "startedAtMs": 1797078709728,
      "completedAtMs": 1797078709729
    }
  ],
  "permissions": [],
  "questions": [],
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings."
  ],
  "credentialSources": [ "login" ],
  "hostRequestsNotServed": [],
  "agent": {
    "source": "env",
    "cli": "…/test/fixtures/fake-codex.mjs",
    "version": "0.0.0-fake",
    "app": null
  },
  "files": { "dir": "…/runs/20261212-203149-30289f", "request": "…/runs/20261212-203149-30289f/request.json", "status": "…/runs/20261212-203149-30289f/status.json", "events": "…/runs/20261212-203149-30289f/events.ndjson", "result": "…/runs/20261212-203149-30289f/result.json", "log": "…/runs/20261212-203149-30289f/worker.log" }
}
```

This run has no approval requests or questions. The shell created the file, so `fileChanges[0].toolNames` is empty. The first warning reports that the working directory is outside a Git repository.

## Fields

The rows follow the field order of the complete example. For the CLI result without the transcript, see the [printed example and field summary](#the-result-document).

| Field | Type | Description |
|---|---|---|
| `schema` | String | The result version is `codex-bridge/run-result/1` (`RESULT_SCHEMA` in `src/result.js`). Ignore unknown fields. A removal, rename, or semantic change gets a new version |
| `runId` | String or `null` | Local timestamp to the second and 6 random hexadecimal digits, as in `20261212-203149-30289f`. A library call without a run ID returns `null` |
| `state` | String | `completed`, `failed`, `stopped`, or `timeout` |
| `ok` | Boolean | True only for `completed` |
| `exitCode` | Number | The task result can contain `0`, `1`, `4`, or `5` |
| `resultType` | String | The bridge maps the Codex outcome to `success`, `cancelled`, or `failed`. It also uses `cancelled` if it stops without receiving `turn/completed` |
| `sessionId` | String | Codex thread ID for `--session`. Use `sessions` to list actual IDs |
| `turnId` | String or `null` | Turn ID. Null if stopped before the turn starts |
| `inputId` | `null` | Always null. `turn/start` takes no caller-supplied input ID |
| `turnCount` | Number | `1` for a started turn, or `0` if stopped before it starts |
| `durationMs` | Number | Milliseconds from `turn/start` to turn end |
| `usage` | Object | Sum of `last` in the turn's `thread/tokenUsage/updated` events. Keys are `modelRequestCount`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningOutputTokens`, and `totalTokens`. `inputTokens` includes `cacheReadTokens` (measured on 0.171.0). Whether `outputTokens` includes `reasoningOutputTokens` is unconfirmed |
| `subagentUsage` | `null` | Always null. The bridge listens to the task's thread |
| `toolCalls` | Array | Tool calls in completion order |
| `fileChanges` | Array | Workspace changes sorted by path |
| `response` | String | The reply or plan, possibly empty or partial for a stopped turn |
| `error` | Object or `null` | Reason the turn failed, or null |
| `stopReason` | String or `null` | Bridge stop reason, `stopped` or `timeout`. If the turn finishes before the stop takes effect, the value is `null` and the turn keeps its own outcome |
| `title` | String | Thread name or first message if unnamed. Empty in the first turn of a new thread |
| `continuedSession` | Boolean | Whether the bridge resumed a thread |
| `cwd` | String | Absolute working directory |
| `mode` | String or `null` | Requested mode. Without `--mode`, a new thread gets `guarded` and a resumed thread reports `null`. The resumed thread uses guarded settings unless plan mode persists. Read the effective settings below |
| `permissionMode` | String | Mode that matches the reported approval policy and sandbox. For equivalent `guarded` and `edit` settings, the bridge reports the requested name. A plan thread reports `plan`. Other settings can produce a pair such as `on-request/readOnly`. Missing settings produce `unknown` |
| `planMode` | Boolean | Whether the turn ran in plan mode |
| `effectiveMode` | String | `plan` when `planMode` is true, otherwise `permissionMode`. Use this field to check the mode |
| `approvalPolicy` | String or `null` | Policy reported by the thread, such as `on-request`, `untrusted`, or `never` |
| `approvalsReviewer` | String or `null` | Reviewer reported by the thread, `user`, `auto_review`, or the older name `guardian_subagent` |
| `sandbox` | Object, string, or `null` | Reported sandbox. `workspace-write` is an object of type `workspaceWrite` |
| `model` | Object | `{ providerId, modelId, options: { reasoningLevel } }`. The level comes from `--thought-level` or the thread report |
| `transcript` | Array | Messages and tool calls in completion order, saved in `result.json` and printed by `show` |
| `permissions` | Array | Bridge approval decisions and reported decisions from Codex's reviewer |
| `questions` | Array | Questions and their resolutions |
| `warnings` | String array | Notes that affect how to read the result. See the warning order below |
| `credentialSources` | String array | `["login"]` for ChatGPT, `["api-key"]` for an API key, or a source name reported by Codex. Empty when no model request was made or no account was signed in |
| `hostRequestsNotServed` | String array | Alphabetical list of unsupported app-server methods. The bridge sends a JSON-RPC error for each |
| `agent` | Object | `source` is `env`, `app-bundle`, `path`, or `known-path`. `cli` is the path, `version` is the answer to `--version`, and `app` is the bundle directory or null |
| `files` | Object | CLI paths for `dir`, `request`, `status`, `events`, `result`, and `log`. `--record-wire` adds `wire` |

Interactive results can also carry these optional fields before `files`. The base examples below omit them.

| Optional field | Description |
|---|---|
| `deferredQuestions` | Bounded async-question records, possibly empty |
| `taskState` | `waiting_for_input` when a completed turn has an unanswered async question eligible for continuation |
| `continuationOf` | On a new continuation run, the original `runId`, `questionId`, `threadId`, and `turnId` |

See [settings on resume](unattended.en.md#settings-on-resume) for the relation between `mode` and `permissionMode`. The `on-request/readOnly` example is from the fake app-server, for a thread that reports those settings outside plan mode.

## `toolCalls[]`

| Field | Description |
|---|---|
| `toolCallId` | Call ID in the turn. It matches `permissions[].itemId` |
| `tool` | Tool name assigned by the bridge |
| `title` | One readable line, or the tool name if empty |
| `input` | Tool arguments |
| `output` | String or null. Outputs over 4000 characters are truncated with a count. Read the full output in `transcript` (`MAX_OUTPUT_CHARS` in `src/bridge.js`) |
| `status` | `completed`, `error`, `declined`, or `interrupted`. Calls still active when the turn stops are `interrupted` |
| `durationMs` | Reported milliseconds, elapsed time from timestamps, or null |
| `agentType` | Always null. The Codex item has no subagent role name |

The bridge maps Codex items in `src/codex/items.js`.

| Codex item | `tool` | `title` | `input` | `output` |
|---|---|---|---|---|
| `commandExecution` | `shell` | First line of the command, without the login shell wrapper such as `/bin/zsh -lc`, up to 80 characters | `{ command, cwd }` with the full command | Combined output, or null if unrun, declined, or still running |
| `fileChange` | `apply_patch` | Comma-separated paths | `{ changes }` with `path`, `kind`, and `diff` per entry | Item status |
| `mcpToolCall` | `<server>/<tool>` | Tool name | Call arguments | Result or error |
| `webSearch` | `web_search` | Search terms | `{ query }` | `null` |
| `imageView` | `image_view` | Image path | `{ path }` | `null` |
| `dynamicToolCall` | `<namespace>/<tool>` | Tool name | Call arguments | Content items |
| `collabAgentToolCall` | The item's `tool`, for example `spawnAgent` | Same as tool | `null` | `null` |
| `subAgentActivity` | `subAgentActivity` | Same as tool | `null` | `null` |
| `sleep` | `sleep` | `sleep` | `{ durationMs }` | `null` |

The historical real runs observed `userMessage`, `agentMessage`, `reasoning`, `commandExecution`, `plan`, and `sleep`. The other shapes come from generated `v2/ThreadItem.ts` and fake tests. `dynamicToolCall` requires the host to register a dynamic tool in `thread/start`. The bridge registers none.

Codex can start subagents. The bridge reports only parent-thread collaboration events and short, metadata-only `thread/read` observations of role and nickname. Missing metadata stays unknown. The bridge does not read child conversations or infer identities. The metadata shapes come from generated protocol types and fake tests, without a live model measurement of the metadata probes. Whether the parent turn waits for the child agents to finish is unconfirmed.

In `transcript`, tool calls also have `type`, `startedAtMs`, and `completedAtMs`. Items such as `userMessage`, `agentMessage`, `reasoning`, and `plan` have `type`, `id`, the two timestamps, and `text`, `phase`, and `questions` where available.

## `fileChanges[]`

Codex reported only a `commandExecution` when a shell command wrote a file in the 0.171.0 measurement. The bridge compares workspace content before and after the run in `src/worktree.js`. Timestamp-only changes and edits reverted during the run are omitted.

| Field | Description |
|---|---|
| `path` | Absolute path |
| `additions`, `deletions` | Counts of lines added or removed. Null for files over 5 MiB, missing old content, or unreadable new content. See `warnings` |
| `binary` | True for binary files, with both counts set to 0 |
| `toolNames` | `["apply_patch"]` if a completed `fileChange` names the file. Empty for files written by shell commands |

The counts compare line occurrences. A moved line counts as unchanged and a rewritten line counts as one addition and one deletion. Reversing all lines can change a file with 0 additions and 0 deletions.

The file list stops at 50,000 entries. At most 64 MiB of file content is kept in memory. Files over 5 MiB get no line counts. A NUL in the first 8000 bytes marks a file as binary. Warnings report truncation. Inside a Git repository the bridge uses Git's list and skips ignored files. Elsewhere it walks the directory, skipping `.git`, `node_modules`, `.hg`, and `.svn`. The scan writes nothing to the workspace.

## How the bridge chooses `response`

The bridge uses the last `final_answer` message that is not an async question. If none exists, it uses the last `agentMessage`, then the last `plan` item's `text`, then the empty string. Codex 0.177.1 returned a plan without a final message in plan mode. In `m9-userinput.ndjson` on that version, an earlier `final_answer` with `questions` and `delivery: "async"` was a question, and a later message was the reply.

## `permissions[]`

The array includes requests that reach the bridge and decisions reported by Codex's reviewer.

| Field | Description |
|---|---|
| `requestId` | Codex request ID, a number or a string. Reviewer decisions use `reviewId` |
| `threadId` | Thread ID |
| `kind` | Codex approval kind, such as `command`, `fileChange` for a patch, or `permissions` for a permission request. Reviewer decisions record the action type |
| `toolName` | `shell`, `apply_patch`, or `request_permissions`. A reviewed MCP tool uses `<server>/<tool>` |
| `reason` | Model's reason as sent by Codex, or null |
| `command` | Full command for command approval, otherwise null |
| `cwd` | Request working directory, or null for patch approval |
| `itemId` | Item ID that matches `toolCalls[].toolCallId` |
| `availableDecisions` | Codex's offered choices as supplied, or null for a reviewer decision |
| `decision` | `allow` or `deny` |
| `decidedBy` | `policy:allow` and `policy:deny` are unattended decisions. `policy:once` records a sent [one-command approval](unattended.en.md#preapprove-one-artifact-metadata-check). A reason suffix means delivery was unconfirmed. `hook` is `onPermission`, `codex:auto_review` is the Codex reviewer, and `interactive` means the bridge wrote the caller's decision. `interactive:<reason>` records how the request ended or a write problem |

The fake app-server produced this declined patch approval.

```json
{
  "toolCalls": [
    {
      "toolCallId": "patch-8661ef24",
      "tool": "apply_patch",
      "title": "notes.txt",
      "input": {
        "changes": [
          {
            "path": "notes.txt",
            "kind": {
              "type": "add"
            },
            "diff": "+hello\n"
          }
        ]
      },
      "output": "declined",
      "status": "declined",
      "durationMs": 1,
      "agentType": null
    }
  ],
  "response": "I couldn’t add `notes.txt` because the change was rejected.",
  "permissions": [
    {
      "requestId": 0,
      "threadId": "th-03de5ccc",
      "kind": "fileChange",
      "toolName": "apply_patch",
      "reason": "Allow adding a file in the workspace?",
      "command": null,
      "cwd": null,
      "itemId": "patch-8661ef24",
      "availableDecisions": null,
      "decision": "deny",
      "decidedBy": "policy:deny"
    }
  ]
}
```

Codex 0.177.1 offered `["accept", {"acceptWithExecpolicyAmendment": {…}}, "cancel"]` and still accepted the bridge's `decline` (`m3b-untrusted-decline.ndjson`). The bridge sends no `cancel`, `acceptForSession`, or rule amendment.

## `questions[]`

| Field | Description |
|---|---|
| `requestId` | Request ID. An async question uses its message ID |
| `threadId` | Thread ID |
| `kind` | `userInput` from `request_user_input`, `asyncQuestion` from a message with `questions`, or `elicitation` from an MCP form |
| `toolName` | `request_user_input` or the name of the MCP server |
| `questions` | Questions supplied by Codex. Interactive mode keeps display fields such as the question and options. Forms and unsupported secret questions use an empty array |
| `resolution` | `answered` for a hook answer or a written blocking response, `unanswered` for an empty answer, `unattended` for an async question left unanswered, and `declined` for an MCP form. See interactive resolutions below |

The fake app-server produced this async question.

```json
{
  "questions": [
    {
      "requestId": "call-c7b7a6c9",
      "threadId": "th-3199e1a1",
      "kind": "asyncQuestion",
      "toolName": "request_user_input",
      "questions": [
        {
          "title": "What should the new file be named?",
          "options": [
            "a.py",
            "b.py"
          ]
        }
      ],
      "resolution": "unattended"
    }
  ],
  "response": "I chose `a.py` and created it as an empty file."
}
```

## Warning order

1. Workspace scan notes from before the turn, such as a directory outside a Git repository.
2. Workspace scan notes from after the turn, such as unavailable line counts.
3. Codex notices (`warning`, `configWarning`, `guardianWarning`) and errors it intends to retry.
4. A resumed plan thread note. The wording depends on whether you passed `--mode`.
5. One reviewer note when the reviewer differs from `user`.
6. At most one note each for policy refusals, `onPermission` refusals, policy approvals, the scoped one-command approval or unknown delivery, and Codex reviewer decisions, in that order.

Read group 6 when a turn exits 0 with work still incomplete. The bridge also emits each warning as an event.

## Turn outcomes

Plan mode can return the plan as `response`.

```json
{
  "mode": "plan",
  "permissionMode": "plan",
  "planMode": true,
  "effectiveMode": "plan",
  "approvalPolicy": "on-request",
  "sandbox": { "type": "readOnly", "networkAccess": false },
  "toolCalls": [],
  "fileChanges": [],
  "response": "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.",
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings."
  ]
}
```

A failed turn has `state: "failed"` and `error: { message, code, data }`. `code` is Codex's `codexErrorInfo` string or JSON-encoded object.

```json
{
  "state": "failed",
  "ok": false,
  "exitCode": 1,
  "resultType": "failed",
  "response": "",
  "error": {
    "message": "You've hit your usage limit. Try again at 7pm.",
    "code": "usageLimitExceeded",
    "data": null
  },
  "usage": { "modelRequestCount": 0, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "reasoningOutputTokens": 0, "totalTokens": 0 }
}
```

```json
{
  "state": "failed",
  "ok": false,
  "exitCode": 1,
  "resultType": "failed",
  "error": {
    "message": "Connection failed.",
    "code": "{\"httpConnectionFailed\":{\"httpStatusCode\":502}}",
    "data": {
      "additionalDetails": "Retry in 5 seconds.",
      "misalignment": null
    }
  }
}
```

A timeout or stop preserves the content received so far.

```json
{
  "state": "timeout",
  "ok": false,
  "exitCode": 4,
  "resultType": "cancelled",
  "stopReason": "timeout",
  "response": "The file is in place and the tests ",
  "toolCalls": []
}
```

```json
{
  "state": "stopped",
  "ok": false,
  "exitCode": 5,
  "resultType": "cancelled",
  "stopReason": "stopped",
  "response": "I’ll run the command in the foreground and wait for it to finish.",
  "toolCalls": [
    {
      "toolCallId": "exec-6f0a9ca6",
      "tool": "shell",
      "title": "sleep 45 && echo SLEEP_DONE",
      "input": {
        "command": "/bin/zsh -lc 'sleep 45 && echo SLEEP_DONE'",
        "cwd": "/path/to/my-repo"
      },
      "output": "waiting\n",
      "status": "interrupted",
      "durationMs": null,
      "agentType": null
    }
  ]
}
```

The stopped example preserves an interim reply. Codex 0.177.1 sent no `item/completed` for the interrupted command. The bridge marks it as `interrupted` and keeps the output received so far.

## Errors outside a turn

Usage, environment, missing-run, resume, and app-server exit errors can occur outside a turn. The JSON fields are `schema`, `runId`, `state`, `ok`, `resultType`, `exitCode`, `response`, `error`, and `hint`. `error` has `kind`, `message`, `code`, and `data`. A failure after the run was recorded can also have `files`.

```json
{
  "schema": "codex-bridge/run-result/1",
  "runId": null,
  "state": "failed",
  "ok": false,
  "exitCode": 2,
  "resultType": "failed",
  "response": "",
  "error": {
    "kind": "usage",
    "message": "The task text has words on both sides of the option \"--quiet\", so it is unclear whether they are text or options. Pass the text as one quoted argument, with --file <path>, or with \"-\"; or put the options before the text.",
    "code": null,
    "data": null
  },
  "hint": "Run `codex-bridge --help` for the exact syntax."
}
```

The error above has no run record, so `runId` is null and `files` is absent. The error below happened after the bridge recorded the request.

```json
{
  "schema": "codex-bridge/run-result/1",
  "runId": "20261212-203153-415f96",
  "state": "failed",
  "ok": false,
  "resultType": "failed",
  "exitCode": 3,
  "response": "",
  "error": {
    "kind": "environment",
    "message": "Codex was not found. Looked for a binary named by CODEX_BRIDGE_CODEX, the Codex desktop app bundle, codex on PATH and ~/.local/bin/codex. Install the Codex desktop app or the codex CLI, or set CODEX_BRIDGE_CODEX.",
    "code": null,
    "data": null
  },
  "hint": "Run `codex-bridge doctor`. It must find the Codex app-server and a signed-in account; sign in to Codex once if it does not.",
  "files": { "dir": "…/runs/20261212-203153-415f96", "request": "…/runs/20261212-203153-415f96/request.json", "status": "…/runs/20261212-203153-415f96/status.json", "events": "…/runs/20261212-203153-415f96/events.ndjson", "result": "…/runs/20261212-203153-415f96/result.json", "log": "…/runs/20261212-203153-415f96/worker.log" }
}
```

[Error kinds and fixes](troubleshooting.en.md).

## Documents from other commands

`start` returns immediately with exit code 0.

```json
{
  "runId": "20261212-203153-bf736a",
  "state": "starting",
  "pid": 62186,
  "cwd": "/path/to/my-repo",
  "mode": "guarded",
  "sessionId": null,
  "promptPreview": "scenario:async-question 800",
  "files": { "dir": "…/runs/20261212-203153-bf736a", "request": "…/runs/20261212-203153-bf736a/request.json", "status": "…/runs/20261212-203153-bf736a/status.json", "events": "…/runs/20261212-203153-bf736a/events.ndjson", "result": "…/runs/20261212-203153-bf736a/result.json", "log": "…/runs/20261212-203153-bf736a/worker.log" },
  "next": {
    "wait": "codex-bridge wait 20261212-203153-bf736a",
    "status": "codex-bridge status 20261212-203153-bf736a",
    "log": "codex-bridge log 20261212-203153-bf736a --follow",
    "stop": "codex-bridge stop 20261212-203153-bf736a"
  }
}
```

The state is `starting` or `running` because the worker may already have updated it. `promptPreview` contains the first 120 characters of the prompt on one line.

`status` combines the lifecycle record and observed events. `alive` reports process liveness. `progress` contains up to the last 15 lines as `{ t, line }`, truncated by default. After the run ends, `result` is a bounded `codex-bridge/status-result/1` summary. Before that it is null. `status --full` includes the old full result without `transcript`. `projectVerification` starts at `{ state: "not_run" }` and is independent of the model outcome.

```json
{
  "runId": "20261212-203153-bf736a",
  "state": "running",
  "pid": 62186,
  "sessionId": null,
  "cwd": "/path/to/my-repo",
  "mode": "guarded",
  "promptPreview": "scenario:async-question 800",
  "createdAt": "2026-12-12T12:31:53.493Z",
  "updatedAt": "2026-12-12T12:31:53.557Z",
  "finishedAt": null,
  "alive": true,
  "progress": [
    {
      "t": "2026-12-12T12:31:53.633Z",
      "line": "warning: /path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped."
    }
  ],
  "result": null
}
```

`status.sessionId` and `turnId` become available after the session and turn events. `lastActivityAt` is the last recorded event time. It is not a heartbeat. `subagents` keeps up to the 50 most recently observed children from parent events and a short, metadata-only `thread/read`. Unknown roles stay unknown. Activity can be rebuilt from events after a worker crash. `start.sessionId` reflects the request and is null for a new thread.

### Watch for pending changes and turn completion

Based on bridge source and fake tests. For a run started by this version, `codex-bridge watch <runId> --json [--cursor C] [--timeout S]` prints one bounded JSON snapshot. The wait defaults to 30 seconds and allows a maximum of 300 seconds, fractional values, and 0 for an immediate query. A successful query exits 0 even after a query timeout or task failure. Use `wait` for the task exit code.

The schema is `codex-bridge/watch/1`. Each snapshot has `runId`, `cursor`, `reason`, `terminal`, `state`, and `pending`. Pending entries contain only the local `id` and `kind` (`approval`, `userInput`, or `asyncQuestion`). An async question can be pending while the run is `running`.

1. Omit the cursor on the first call. Existing or new pending entries return with `reason: "pending"`. Check live details, scope, and expiry in `status` before acting.
2. Pass the returned cursor unchanged to `--cursor` for the same run. A new pending revision or a changed visible set returns `changed`. An addition and removal between queries can leave the same visible set. A reconnect reports only the latest set and can combine several changes. Deduplicate by local ID. Check delivery before acting again.
3. `timeout` ends the query. The run continues. Reuse the returned cursor to keep waiting, or omit it to review items that are still pending.
4. `terminal: true` comes with `reason: "terminal"` and an empty `pending` array. Reconnects still return the terminal state. The saved result can appear before the owner exits. Collect the result with `wait`. A lost worker returns `failed` with `error.kind: "worker-lost"`. A finished turn with an unanswered async question can show `taskState: "waiting_for_input"` or `continuation_claimed` once claimed.

`events.ndjson` may include text and can omit pending IDs for withdrawals and expiries. Watch uses the pending set and its revision from atomic writes to `status.json` and checks process and result records on a timer. It sends no control requests and does not replay the event log. A cursored query on an older run without a revision relies on the pending digest. It can miss a request added and removed between queries.

Only terminal watch snapshots can expose `approvalWait` for interactive runs. The bridge uses a monotonic clock to measure intervals between pending snapshots, from publishing each approval to removing it. A caller decision removes it before the RPC write. Withdrawal, timeout, and turn end use the cleaned-up snapshot. The timing excludes questions, direct approvals, and time spent writing the decision. The field is absent for old records, lost workers, and incomplete timing records.

- `count` counts approvals that entered the pending set.
- `cumulativeMs` sums individual wait times and counts overlaps for every pending approval.
- `wallMs` counts time with at least one approval pending and counts an overlapping interval once.

The two times are rounded separately. Other work can continue while an approval waits. The numbers measure waiting, with no claim about command or test runtime or potential time saved. `durationMs` keeps its original meaning. Fake tests cover the bridge behavior. Real protocol hit rates and timing have not been measured.

### Interactive pending requests and receipts

This section describes the bridge source and [fake CLI tests](../test/unit/interactive.test.js). The live continuation observation is in the [protocol record for Codex 0.180.0-alpha.5.1 (Chinese)](protocol.md#01800-alpha51-异步问题生命周期). Interactive mode adds transient status and nested record details. The final result keeps the `codex-bridge/run-result/1` schema.

- `interactive: true` reflects the start option. `controlActive: true` means the turn control channel was found. Read current `pending[]` in `status`. It is empty when the turn ends or loses its worker. Without a saved result, a lost worker gives `alive: false` and `worker-lost`. Use `wait` to collect and record the error.
- Each entry has a local `id`, `threadId`, `turnId`, `kind`, and UTC `expiresAt`. Use the local ID. Protocol IDs such as `questions[].requestId`, `permissions[].requestId`, and `itemId` can repeat across connections.
- `userInput` is a blocking question in `waiting_for_input`. Each item includes `question` and can include `header`, `options`, and `isOther`. An `asyncQuestion` notification alone can leave the run `running`.
- An `approval` puts the run in `waiting_for_approval`, which takes precedence over blocking input. Check `toolName`, `approvalKind`, `reason`, `command`, `cwd`, and `canApprove`. Some requests include `changes`, `grantRoot`, `environmentId`, `networkApprovalContext`, `additionalPermissions`, or `permissions` and `scope: "turn"`.
- Up to 16 entries can be pending. Each JSON detail has a 3072-byte limit and the whole message has a separate routing limit. If the batch does not fit, the bridge refuses approval, answers blocking questions with an empty response, or offers no async entry. The refusal or empty response records `unsupported`. The bridge does not present truncated approval requests.

On success, `answer`, `approve`, `deny`, and `steer` return exit code 0 and one JSON document with `ok: true`, `command`, `runId`, `threadId`, `turnId`, `opId`, and `status`. A command for a pending entry also returns its `id`.

| `status` | What it confirms |
|---|---|
| `staged` | The bridge holds this answer in memory and waits for the rest of the batch |
| `sent` | The bridge wrote the batch or decision to the original RPC pipe. No acknowledgement confirms that the model used it |
| `accepted` | The steer RPC returned the matching turn ID. A fully steered async question records `steer_accepted`. Check the final response for what the model did |

On nonzero exit, read `error.kind`, for example `not-pending`, `wrong-kind`, `inactive-turn`, `approval-unavailable`, `steer-busy`, `steer-unsupported`, `steer-rejected`, `ack-mismatch`, `delivery-unknown`, or `control-unavailable`. Only one steer can be in flight. Its acknowledgement has a 5-second limit. A timeout or dead connection can leave delivery unknown. Avoid automatic replay. A turn accepts at most 4096 mutation requests with operation IDs and rejects duplicates or overflow. A new `steer` call is a new request.

Question `resolution` and `interactive:` suffixes explain how a request ended. `withdrawn` means the server withdrew it, `stopped` and `timeout` record bridge interrupts, `cancelled` means the turn ended, and `expired` means an async question expired. Steer errors use their error kinds. `write-failed` and `write-timeout` describe the write to the original RPC. If the turn ends during the write, `decision` records the intended decision and delivery is unknown. An undecided request receives no approval.

`verify <runId> -- npm test` runs only after the model turn ends and the worker exits. The command, recorded time, exit code, and log path are separate from the original result. A pass confirms only that the chosen command exited successfully. Concurrent verification is rejected. Before removing a lock left by an interrupted check, confirm that the process is gone.

| Command | Document |
|---|---|
| `list` | `{ "runs": [ … ], "total": N }`, newest first. Entries have `runId`, `state`, `sessionId`, `cwd`, `mode`, `promptPreview`, `createdAt`, `finishedAt`, `lastActivityAt`, and `hasResult` |
| `show` | The full `result.json` with `transcript` after completion. While active, a status document |
| `sessions` | `{ "sessions": [ … ], "total": N }`, newest first. Entries have `sessionId`, `title`, `cwd`, `createdAt`, `updatedAt`, `model`, `modelProvider`, `originator`, `source`, and `status`. Times use Unix seconds |
| `doctor` | `ok`, `bridge`, `environment`, `probe`, and `problems`. See [doctor's report](troubleshooting.en.md#the-doctor-report) |
| `stop`, `wait` | The task result and its exit code |

## Run files

Each run has a directory under `~/.codex-bridge/runs/<runId>/` by default. Set `CODEX_BRIDGE_HOME` to change the root.

```
~/.codex-bridge/runs/<runId>/
  request.json   Task request
  status.json    Lifecycle state, written atomically
  launcher.json  Worker PID recorded by the background launcher
  activity.json  Observed thread, turn, and activity
  events.ndjson  Progress events, one JSON object per line
  worker.log     Readable progress and app-server stderr where recorded
  result.json    Final result with transcript
  wire.ndjson    Protocol record when --record-wire is set
```

Directories use `0700` and files use `0600`. Task text and tool input and output can include sensitive project content.

- `request.json` records `text`, `cwd`, `mode`, `sessionId`, `model`, `thoughtLevel`, `permissionPolicy`, `approvalsReviewer`, `timeoutMs`, `recordWire`, and `runId` when supplied. Interactive runs also store `interactive` and `interactionTimeoutMs`.
- `status.json` moves from `starting` to `running`, can enter either interactive waiting state, and ends in `completed`, `failed`, `stopped`, or `timeout`. Pending checkpoints record routing information. Get live details with `status` before acting.
- The next run-record command removes finished runs older than 14 days. Set `CODEX_BRIDGE_RETENTION_DAYS` to change retention, or set it to 0 to disable cleanup. Unfinished runs stay even when the process is gone.
- A background worker owns its app-server and survives the launching shell. Only interactive runs create a local Unix socket. It closes on normal exit. There is no TCP listener.

## Progress, logs, and events

Without `--quiet`, `run` prints progress events with local times to stderr. The example run prints these lines.

```
20:31:49 warning: /path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.
20:31:49 session th-837fc308 created · mode guarded · model fake/fake-model$medium
20:31:49 warning: Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.
20:31:49 ▶ shell: printf 'hi' > hello.py && cat hello.py
20:31:49 ✓ shell · ok · 0 ms
20:31:49 done in 0.0 s · 1 tool call · 1 file changed · 40,972 tokens
```

The same lines go to `worker.log`, which `log <runId>` prints. `log --follow` follows until the run ends. A background run sends progress only to the log.

`events.ndjson` stores processed events, each shaped like `{ "t": "…", "type": "…", … }`. `t` is a UTC timestamp.

| `type` | Contents |
|---|---|
| `session` | `threadId`, `continued`, `permissionMode`, `planMode`, `effectiveMode`, `approvalPolicy`, `sandbox`, `approvalsReviewer`, and `model` |
| `turn.started` | `turnId` |
| `control` | `runId` and `action`, with `turnId`, local `id`, `kind`, and `expiresAt` as relevant. `opId` correlates receipts with staging, writing, and steer events |
| `tool.start`, `tool.end` | `toolCallId`, `tool`, and `title`. End includes `success`, `output`, and `durationMs` |
| `permission` | A `permissions[]` entry |
| `question` | A `questions[]` entry |
| `warning` | `message` |
| `text` | Reply text buffered to 2000 characters or 500 ms |
| `timeout` | `timeoutMs` when the bridge starts interrupting |
| `stop.failed` | `message` when an interrupt was not delivered |
| `done` | `state`, `ok`, `exitCode`, `durationMs`, `toolCallCount`, `fileChangeCount`, `totalTokens`, and `message` |

The library's `onEvent` also receives `text.delta` fragments, `agent.stderr` lines, and `wire` with `recordWire`.

## Wire record format

Interactive wire records keep `t`, `dir`, frame `type`, and method names and numeric IDs where available. The bridge omits payloads, app-server stderr, streamed text events, and user message bodies in the transcript. It filters some verbatim echoes. Public option labels can remain visible in a later approval. If redaction would hide approval details, the bridge records `unsupported`. The initial prompt stays in `request.json`, and tools and replies can still contain sensitive information. Never send secrets.

Unattended wire records include both directions, one frame per line in `wire.ndjson`, as `{"t": …, "dir": "in" | "out", …frame}`. `t` is in milliseconds. The first frame is the bridge's `initialize`. The bridge redacts `answers` and questions marked secret.

Values with keys ending in `email`, `token`, `userId`, or `accountId` are replaced with `<redacted>`, regardless of case. Booleans stay visible, including `{"includeToken":false,"refreshToken":false}` in the bridge's `account/read` request. The same account identifier filter applies to events and results (`withoutAccountIdentifiers` in `src/codex/driver.js`).

### Async questions from a completed turn

`deferredQuestions[]` contains bounded question data from a finished turn. It has the original `id`, `threadId`, `turnId`, `question`, optional `options`, timestamps, and `disposition`. `expiresAt` belongs to the former active request. Unanswered questions and explicit inactive-turn rejections can show `awaiting_continuation`. An ambiguous receipt shows `delivery_unknown` and must not be replayed.

With a question awaiting continuation, `status` shows `waiting_for_input`, `turnState: completed`, and an empty `pending`. The original `wait` and `show` still report `state: completed` with `taskState: waiting_for_input`. No process is waiting on a server RPC.

Check `status.alive: false` before continuing. After the caller authorizes another model call, `continue <runId> <questionId>` reads plain text from stdin and starts a new turn. The original settings and latest completed turn must match. A durable `continuation` records the one-time claim and receipt in the original run. The new run has `continuationOf` with the original run, question, thread, and turn. Never retry automatically after failure or worker loss. `continue` follows `run` exit codes.

## The result document

`run` and `wait` print the same document that `result.json` stores, without `transcript`. Below is the whole document of one `run`. It comes from the real `bin/codex-bridge`, run against the fake app-server of the unit tests and not against a real Codex: the fields and their order are the bridge's, the ids, the model name, the usage, and the reply text are the fake's, and the paths are placeholders. See [where the examples come from](#where-the-examples-come-from) for the versioned real Codex observations.

```json
{
  "schema": "codex-bridge/run-result/1",
  "runId": "20261212-203149-30289f",
  "state": "completed",
  "ok": true,
  "exitCode": 0,
  "resultType": "success",
  "sessionId": "th-837fc308",
  "turnId": "turn-183872bb",
  "inputId": null,
  "turnCount": 1,
  "durationMs": 1,
  "usage": { "modelRequestCount": 2, "inputTokens": 40897, "outputTokens": 75, "cacheReadTokens": 31488, "cacheWriteTokens": 0, "reasoningOutputTokens": 0, "totalTokens": 40972 },
  "subagentUsage": null,
  "toolCalls": [
    {
      "toolCallId": "exec-18e8fd21",
      "tool": "shell",
      "title": "printf 'hi' > hello.py && cat hello.py",
      "input": {
        "command": "/bin/zsh -lc \"printf 'hi' > hello.py && cat hello.py\"",
        "cwd": "/path/to/my-repo"
      },
      "output": "hi\n",
      "status": "completed",
      "durationMs": 0,
      "agentType": null
    }
  ],
  "fileChanges": [ { "path": "/path/to/my-repo/hello.py", "additions": 1, "deletions": 0, "binary": false, "toolNames": [] } ],
  "response": "Created `hello.py` containing exactly `hi`.",
  "error": null,
  "stopReason": null,
  "title": "",
  "continuedSession": false,
  "cwd": "/path/to/my-repo",
  "mode": "guarded",
  "permissionMode": "guarded",
  "planMode": false,
  "effectiveMode": "guarded",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "user",
  "sandbox": { "type": "workspaceWrite", "writableRoots": [], "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false },
  "model": { "providerId": "fake", "modelId": "fake-model", "options": { "reasoningLevel": "medium" } },
  "permissions": [],
  "questions": [],
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings."
  ],
  "credentialSources": [ "login" ],
  "hostRequestsNotServed": [],
  "agent": {
    "source": "env",
    "cli": "…/test/fixtures/fake-codex.mjs",
    "version": "0.0.0-fake",
    "app": null
  },
  "files": { "dir": "…/runs/20261212-203149-30289f", "request": "…/runs/20261212-203149-30289f/request.json", "status": "…/runs/20261212-203149-30289f/status.json", "events": "…/runs/20261212-203149-30289f/events.ndjson", "result": "…/runs/20261212-203149-30289f/result.json", "log": "…/runs/20261212-203149-30289f/worker.log" }
}
```

| Field | Description |
|---|---|
| `schema` | The version of the result document, currently `codex-bridge/run-result/1`. Adding a field does not change this value, and a reader can ignore a field it does not know. A removed or renamed field, or a changed meaning, gets a new value |
| `runId` | The id of the run, for example `20261212-203149-30289f` |
| `state`, `ok`, `exitCode` | `completed` means the turn ended normally. `failed`, `stopped`, and `timeout` all count as not completed, and `ok` is then `false` |
| `resultType` | Codex's own conclusion about the turn: `success`, `cancelled`, or `failed` |
| `sessionId` | The id of the Codex thread. Pass it to `--session` to continue |
| `turnId`, `inputId`, `turnCount`, `durationMs` | The id of the turn, a `turnCount` of `1` for a started turn or `0` when stopped before it starts, an `inputId` that is always `null` (Codex takes no input id from the caller), and the milliseconds from sending the task to the end of the turn |
| `usage`, `subagentUsage` | The token use of this turn, summed over its model requests. `subagentUsage` is always `null`, because the bridge listens to the task's thread alone |
| `toolCalls[]` | Every tool call: tool name, readable title, input, output, status, and duration. An output longer than 4000 characters is cut. Use `show` for the full content. When a call fails, `status` is `error`, and when it is refused, `declined`. `agentType` is always `null` |
| `fileChanges[]` | The files that changed in the working directory, with added and deleted lines. They are measured on the directory. `toolNames` is `[ "apply_patch" ]` only when the patch tool `apply_patch` wrote the file, and an empty array for a file a shell command wrote |
| `response` | The text of the agent's last reply. In plan mode it is the plan itself. When the task was stopped, it can be empty or only an intermediate remark |
| `error`, `stopReason` | The cause of a failed turn, `{message, code, data}`, where `code` is Codex's word, for example `modelNotFound`. `stopReason` is the stop cause the bridge recorded itself (`stopped` or `timeout`, and `null` when nothing stopped the turn) |
| `title`, `continuedSession`, `cwd` | The name of the thread, an empty string for a new thread. Whether this run continued an existing thread. The working directory |
| `mode` | The mode you asked for. Without `--mode` it is `guarded` for a new thread and `null` for a continued one, which then uses guarded settings unless it is in plan mode |
| `permissionMode`, `planMode`, `effectiveMode` | The mode name that matches the thread's settings, whether this turn ran in plan mode, and the mode that was in effect. Use `effectiveMode` to decide. `guarded` and `edit` are one setting to Codex, and the name reported is the one you asked for |
| `approvalPolicy`, `approvalsReviewer`, `sandbox` | The approval policy, the reviewer, and the sandbox as the thread reported them |
| `model` | The model and reasoning level this turn used, `{providerId, modelId, options: {reasoningLevel}}`. Without `--model` it is the model configured in your Codex |
| `permissions[]` | Every approval request that reached the bridge and the bridge's answer, and each decision of Codex's own reviewer. `decidedBy` gives the source, for example `policy:allow`, `policy:deny`, `hook`, `interactive`, or `codex:auto_review` |
| `questions[]` | The agent's questions and how each one ended. Interactive runs distinguish `answered` on a blocking question from `steer_accepted` on an asynchronous one |
| `warnings` | Notes that did not stop the task but change how you should read the run. Read them first when the task did not get done. They record the approvals the policy allowed and refused, Codex's own warnings and retries, the note for a reviewer that is not `user`, the note for a continued plan thread, and what was noted while the working directory was measured |
| `credentialSources` | The login this turn's model requests went through: `["login"]` is a ChatGPT account, and `["api-key"]` is an API key. It is `[]` when the turn made no model request or nobody is signed in |
| `hostRequestsNotServed` | Requests the app-server sent that the bridge does not implement. See "Known limits" in [Troubleshooting](troubleshooting.en.md#known-limits) |
| `agent` | Which codex was started: its source `source`, its path `cli`, its version `version`, and the app it belongs to `app` |
| `files` | The record files of this run: the paths of `request`, `status`, `events`, `result`, and `log`, and the directory `dir`. With `--record-wire` there is also `wire` |

The document that `show <runId>` prints has one more field, `transcript`. It lists every user message, assistant reply, and tool call in order, with the full input and output.

Usage errors, environment problems, and a missing run all happen before a task starts. They are JSON as well, for example `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`.
