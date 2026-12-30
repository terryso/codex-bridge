# codex-bridge

[中文](README.md)

codex-bridge lets an external program (a script, or another agent) start a task in OpenAI Codex and get a structured result. It is a command-line tool with no dependencies, and it is also a Node library. It is not an official OpenAI project. It is the sibling of [zcode-bridge](https://github.com/terryso/zcode-bridge), which does the same for ZCode: the commands, the exit codes, and the fields of the result document are the same, except where Codex has no equivalent.

Measured on macOS arm64 with Codex 0.177.1 (the binary bundled with the desktop app) and 0.171.0 (the CLI installed on its own). The unit tests use no real Codex. They run against a fake app-server that speaks the same protocol.

## Goal

A script or another agent needs to hand a piece of work to Codex and then judge the result in code. When the task ends, stdout holds exactly one JSON document. It holds the agent's final reply, the exit state, every tool call, the files that changed, and the token use. Progress goes to stderr. The exit code and that document are all a caller has to read.

## How it works

The Codex desktop app starts `codex app-server` and talks to it over the app-server protocol (JSON-RPC 2.0 on stdio). While it runs, the app-server sends requests back to its host. It asks to approve a command, and it asks the user a question. codex-bridge does the host's half of that. It starts the same binary, so the work is done by the real Codex, with the configuration and the login in your `~/.codex`.

```
codex-bridge run / start
  │  find the codex binary, take a snapshot of the working directory
  ▼
codex app-server (<codex> app-server, JSON-RPC 2.0 over stdio)
  │  initialize → account/read (no token) → thread/start or thread/resume
  │  turn/start sends the task
  │  receive events and answer the app-server's requests (approvals, questions)
  │  turn/completed
  ▼
measure the working directory again → the result document (one JSON on stdout)
```

The protocol goes both ways. The bridge uses its unattended policy by default. With `--interactive`, the caller can answer questions, decide approvals and send more instructions during the same turn. A request it does not implement gets an error, and its name goes into the result.

There are things it does not do:

- It makes no trust decision for the user. Whatever the desktop app shows a dialog for (approvals, questions, MCP forms), the unattended answer is stated in "Default behavior without a person present": it is either a default written there, or it needs an explicit option. The thread's reviewer, the rules files, the hooks, and the MCP servers come from your Codex configuration.
- It does not modify Codex, and it does not write Codex's private data (the state database and the session files under `~/.codex/`). Sessions are read through the app-server protocol only. A thread stays on disk because Codex writes it there.
- It does not read `~/.codex/auth.json`, and it passes no credential to Codex. The app-server loads its own login. No e-mail address and no account id is in the result document, the events, the logs, or the `--record-wire` record of the frames.

The frame-level notes, the measured sequence of a task, and the source references are in [docs/protocol.md](docs/protocol.md) (in Chinese).

## Install

You need Node.js 20 or newer on the `PATH` (or one named by `CODEX_BRIDGE_NODE`), the Codex desktop app or the `codex` CLI installed, and signed in to Codex at least once. The bridge has no other runtime to fall back to.

```bash
git clone https://github.com/terryso/codex-bridge.git
cd codex-bridge
ln -s "$PWD/bin/codex-bridge" /usr/local/bin/codex-bridge   # or any directory on your PATH
codex-bridge doctor          # checks the environment, calls no model
```

The examples below write `codex-bridge` directly. Without the symlink, replace it with `bin/codex-bridge` in the repository. An agent's shell may not have that directory on its `PATH`. Then write the full path in each command, and do not count on a variable set by an earlier command:

```bash
/path/to/codex-bridge/bin/codex-bridge run "…" --cwd ~/code/my-repo
```

The usage note written for agents is [skills/codex-bridge/SKILL.md](skills/codex-bridge/SKILL.md). It is in English, it is shorter than this page, and it covers how to run tasks and the common mistakes. If your agent reads skills from `~/.agents/skills/`, install it:

```bash
ln -s "$PWD/skills/codex-bridge" ~/.agents/skills/codex-bridge
```

## Usage

### The shortest usage for an agent

```bash
codex-bridge doctor                                  # checks the environment, calls no model
codex-bridge run "Fix the timezone bug in src/utils/date.ts and run the related tests" --cwd ~/code/my-repo
```

`run` blocks until the task ends. stdout holds exactly one JSON document. stderr holds progress, which you can ignore. Read two things to judge the result:

1. The exit code. `0` means the turn ended normally. "Exit codes" lists the other values.
2. In the JSON, read `ok`, `state`, `response` (the agent's final reply), `sessionId`, `toolCalls`, `fileChanges`, and `warnings`.

A task can run longer than your shell's timeout. Put such a task in the background:

```bash
codex-bridge start "Refactor the payment module and make the tests pass" --cwd ~/code/my-repo   # returns {"runId": ...} at once
codex-bridge wait  <runId>                        # blocks until the end and prints the result JSON
codex-bridge status <runId>                       # shows progress at any time
codex-bridge stop  <runId>                        # stops the task
```

To continue the same thread, which keeps its context and suits a follow-up change:

```bash
codex-bridge run "Add a unit test for the change you just made" --cwd ~/code/my-repo --session <sessionId>
```

Rules for an agent:

- Exit code `0` with `ok: true` says only that the turn ended normally. The exit code is also `0` when the agent says it cannot do something, when one step was refused, and when its question got no answer. Always read `warnings`, and check `toolCalls` and `fileChanges` against what the task asked for. Do not judge by the wording of `response`.
- Use `start` and `wait` for a task that can exceed your shell's timeout. Do not let `run` block your shell.
- Keep one line of work in one thread. Use `steer` during an interactive turn, `--session` for a follow-up after it ends, and a new thread for a new topic.
- The default mode for a new thread is `guarded`, which works inside the sandbox. Each approval request that reaches the bridge is approved by default and recorded in `permissions[]` and `warnings`. Pass that record on to the user. Use `--mode plan` when you want only a plan.
- A mode does not stay with a thread, plan mode excepted. A continued run without `--mode` runs as `guarded`, whatever the last run had.
- Plan mode stays with the thread. When you continue a plan thread without `--mode`, it still produces only a plan. To have it change files, pass `--mode guarded`.
- One run is one turn, and the bridge waits for that turn and nothing else. Every turn spends tokens. Do not start extra runs to see progress. Use `status` and `log --follow`.
- When the exit code is `4` or `5`, read `response` and `toolCalls` too. They hold what had arrived by then.

### Commands

| Command | What it does |
|---|---|
| `run [text] [options]` | Runs a task, waits for the end, and prints the result |
| `start [text] [options]` | Runs a task in the background and returns `runId` at once, with the commands that come next |
| `wait [runId] [--timeout S]` | Waits for a background task and prints the result. Without a runId it takes the latest run |
| `watch <runId> --json [--cursor C] [--timeout S]` | Wait for pending changes or turn completion and return [one small snapshot](docs/result.md). Without a cursor, existing requests return immediately |
| `status [runId] [--full]` | Current state, `pending` requests for interactive runs, last 15 progress lines, observed subagents and bounded result. Use `--full` for the old full result |
| `answer <runId> <questionId> [-]` | Reads plain text from stdin to answer one question in `pending` |
| `continue <runId> <questionId> [-]` | With explicit caller authorization, read a non-secret answer from stdin and start a new turn on the original thread (uses model quota) |
| `approve <runId> <approvalId>` | Approves the specified command or patch once. A permission grant lasts at most until this turn ends |
| `deny <runId> <approvalId>` | Refuses the specified request |
| `steer <runId> [-]` | Reads plain text from stdin to give the active turn more instructions |
| `verify <runId> [--timeout S] -- <program> [args...]` | Execute a caller-specified project gate in the finished run workspace without a model; record its independent outcome |
| `log [runId] [--follow] [--tail N]` | Shows progress as plain text. `--follow` keeps following until the run ends |
| `stop [runId]` | Stops the task. If the task ended before `stop` arrived, `stop` prints the task's own result and does not relabel it as "stopped". When the process that ran the task is already gone, `stop` signals no process, not even one that has taken over its pid |
| `list [--limit N]` | Recent runs, newest first |
| `show [runId]` | The result and the full transcript, with the input and output of every tool call |
| `sessions [--cwd DIR] [--limit N]` | Threads that exist in Codex, to find the id for `--session`. `--cwd` lists only those of that directory |
| `doctor [--no-probe]` | Checks the environment, calls no model. By default it starts an app-server once and asks three things. `--no-probe` starts nothing |

Options of `run` and `start`:

| Option | Description |
|---|---|
| `--cwd <dir>` | The working directory of the task. It must exist. The default is the current directory |
| `--mode <mode>` | `guarded`, `build`, `edit`, `yolo`, or `plan`. Without it, a new thread and a continued one are the same: approval policy `on-request` and sandbox `workspace-write`. A thread in plan mode is the exception. See "Default behavior without a person present" |
| `--session <id>` | Continues an existing thread instead of creating one. The id is the `sessionId` of a result. `codex-bridge sessions` lists them |
| `--model <id>` | The model id as Codex names it. The default is the model configured in your Codex |
| `--thought-level <level>` | The reasoning level, one the model takes. The default is the level Codex gives that model |
| `--permission-policy <allow\|deny>` | How to answer approval requests that reach the unattended bridge. The default is `allow` |
| `--interactive` | Enables local control. Waits for the caller to answer blocking questions and decide approvals. Cannot be combined with `--permission-policy` |
| `--approve-once <command>` | New interactive tasks only. Preapprove one [macOS stat check](docs/unattended.md) of an existing workspace artifact. Other requests follow the interactive flow |
| `--interaction-timeout <sec>` | Only with `--interactive`. Seconds to wait per request, 300 by default. Must be greater than 0 and at most 86400 |
| `--approvals-reviewer <user\|auto_review\|guardian_subagent>` | Who looks at approval requests first. By default it is not sent, and the `approvals_reviewer` of your Codex stays |
| `--timeout <sec>` | Stops the task after the timeout. `0` means no limit, and it is the default. It can be a decimal |
| `--record-wire` | Writes protocol frames to `wire.ndjson` for debugging. Account identifiers become `<redacted>`. Interactive runs record only frame metadata. See [docs/result.md](docs/result.md) |
| `--quiet` | Prints no progress to stderr |
| `--compact` | Prints the JSON on one line |
| `--debug` | Prints a stack trace to stderr when a command throws |
| `--file <path>` | Reads the task text from a file |

`--limit` and `--tail` take an integer from 1 to 1000. The default of `--limit` is 50.

There are three ways to give the task text: as arguments (several arguments are joined with spaces), with `--file <path>`, or with `-` to read stdin, which suits a long prompt:

```bash
codex-bridge run - --cwd ~/code/my-repo <<'EOF'
Check src/api for unhandled promise rejections,
fix each one, then run npm test and report the result.
EOF
```

When the task text is not quoted and has an option in the middle, what happens depends on the option. An option with a value takes the word after it as that value: `run fix the --thought-level handling` runs the task `fix the` with the level `handling`, exit code `0`. When words follow an option that takes no value (`run fix the --quiet flag`), the command refuses to run: it cannot tell whether those words are text or options, and shortening the text without a word would run a different task. When the text has a word that starts with `--`, pass the text as one quoted argument, use `--file`, or put the options before the text.

By default, `status` has a bounded `result` with the execution outcome, error and counts instead of the old tool output; scripts needing the old shape should use `status --full`, `wait` or `show`. This is separate from `--compact`, which changes JSON formatting. `sessionId`, `lastActivityAt` and `subagents` come from observed events, not complete live child state or a heartbeat. No recent activity does not mean a hang.

A normally completed model turn does not prove the project passed verification. The `projectVerification.state` in `status` is initially `not_run`; explicitly invoke `verify <runId> -- npm test` to record an independent `passed` or `failed` outcome. `verify` executes only the caller-specified program and arguments, without shell interpolation or automatically running model-generated commands. It runs with caller permissions: use only a trusted project and command, and do not pass secrets. The verification log is stored separately from the original model result, and proves only the exit outcome of that command, not other checks.

### Interacting during a turn

This section describes the bridge code and tests with the fake app-server. It has not been tested against a real Codex. Replace `$runId` below with the `runId` returned by `start`. You can also control a foreground `run --interactive` from another terminal. It prints its run id to stderr unless you pass `--quiet`. Use `list` to check the id and working directory.

```bash
codex-bridge start "Inspect the tests without edits. Ask which area to focus on before planning." --cwd ~/code/my-repo --mode plan --interactive --approvals-reviewer user
codex-bridge status "$runId"
```

Check `kind`, `threadId`, `turnId`, `expiresAt` and the request details in `pending[]`. Use the selected entry's `id` as `questionId` or `approvalId`. Pick the commands you need below. All controls require an explicit `runId`.

```bash
printf '%s\n' 'Focus on login tests' | codex-bridge answer "$runId" "$questionId"
codex-bridge deny "$runId" "$approvalId"
printf '%s\n' 'List missing boundary cases' | codex-bridge steer "$runId"
codex-bridge wait "$runId"
```

- `userInput` is a blocking question. The run enters `waiting_for_input`. Answer each question of a batch separately. With `status: "staged"`, the process holds the answer in memory. It replies to the original request once the batch is complete. `status: "sent"` means the bridge sent the reply.
- `approval` puts the run in `waiting_for_approval`. This state takes priority if a blocking question is also pending. Check each tool, command, path and permission scope. Use `approve` only with explicit authorization. With `canApprove: false` you can only decline, for example when a patch includes `grantRoot` and might request session access. The bridge handles only the requests that reach it. Rules, hooks and the automatic reviewer can decide first.
- An `asyncQuestion` is a notification. The run can stay `running`. Like `steer`, `answer` for such a question sends one `turn/steer` to the active turn. `status: "accepted"` confirms only that the server returned a matching turn id. Check the final result to see what the model did. The command fails if the server lacks support, refuses or gives no matching acknowledgement. The bridge never automatically retries or starts another turn.
- When a completed turn still has an unanswered asynchronous question, `status` shows `state: waiting_for_input` and `turnState: completed`, with the question in `deferredQuestions`, not `pending`. The original `wait` result remains `state: completed` with `taskState: waiting_for_input`. Only `disposition: awaiting_continuation` can be continued. An ambiguous acknowledgement becomes `delivery_unknown`, never replayed. After explicit caller authorization only:

  ```bash
  printf '%s\n' 'Focus on login tests' | codex-bridge continue "$runId" "$questionId"
  ```

  This is a **new turn** on the original thread and spends model quota. The original sandbox and approval settings must match, and the original turn must still be the thread's latest completed turn. The bridge claims a finished run at most once, without automatic release even after a crash. The original status's `continuation` records the new run and turn IDs. For multiple questions, include additional context in one plain-text answer.

When a blocking question or approval expires, the bridge grants no permission and asks to interrupt the turn. An expired asynchronous question leaves the active pending list but remains identifiable after successful turn completion. The task's `--timeout` keeps counting while it waits. `wait --timeout` limits only that query.

A control command prints one JSON document on stdout. `ok: true` confirms only the stage shown by `status`. You cannot answer an entry from another run, one already handled or one that expired. On failure or missing acknowledgement, check `status` before acting and avoid automatic retries. Use `wait` for the task result.

Control uses a local Unix socket restricted to the owner. Other processes running as that user can also control the task. Enable this only in a trusted environment. Send ordinary text via stdin only, up to 8192 UTF-8 bytes. Never supply passwords, tokens or other secrets. The bridge does not support questions marked secret, and Codex may retain input in its own thread history.

### Exit codes

| Code | Meaning | What to do |
|---|---|---|
| `0` | The turn ended normally, `state: "completed"` | Read `response`. The exit code is also `0` when the agent says a tool does not exist or it cannot do something, and it is also `0` when one step was refused. Read `warnings` in those cases |
| `1` | The task failed. The turn itself failed (`error.code` is Codex's word), the thread could not be continued (`error.kind: "resume-failed"`), the app-server exited in the middle (`agent-exit`), or the background process was lost (`worker-lost`) | Read `error`. Ask a follow-up question with `--session`, or retry in a new thread |
| `2` | Usage error in an argument, a directory, or the task text | Read `error.message` and fix the command. `run` and `start` both check before starting anything: Codex does not start, and no run record is left |
| `3` | Environment problem. codex was not found | Run `doctor` |
| `4` | Timeout. A turn interrupted by a task or blocking request timeout has `state: "timeout"`. When `wait --timeout` runs out, the run goes on | Read `response` first. It may already be a complete answer. After a query timeout you can call `wait` again |
| `5` | Stopped by hand, `state: "stopped"` | Nothing to do |
| `6` | The runId was not found | Use `list` |

There is one code outside the table. When the launcher finds no Node.js, it prints one sentence on stderr only and exits with `127`.

In the task result, `4` and `5` mean that the task was stopped. A stop request can arrive after the turn has ended and while the bridge is still finishing. The report and the exit code are then the task's own. They are not changed to `timeout` or `stopped`.

### The result document

`run` and `wait` print the same document that `result.json` stores, without `transcript`. Below is the whole document of one `run`. It comes from the real `bin/codex-bridge`, run against the fake app-server of the unit tests and not against a real Codex: the fields and their order are the bridge's, the ids, the model name, the usage, and the reply text are the fake's, and the paths are placeholders. The same kind of task on a real Codex, and the details of each field, are in [docs/result.md](docs/result.md).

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
| `turnId`, `inputId`, `turnCount`, `durationMs` | The id of the turn, a `turnCount` that is always `1`, an `inputId` that is always `null` (Codex takes no input id from the caller), and the milliseconds from sending the task to the end of the turn |
| `usage`, `subagentUsage` | The token use of this turn, summed over its model requests. `subagentUsage` is always `null`, because the bridge listens to the task's thread alone |
| `toolCalls[]` | Every tool call: tool name, readable title, input, output, status, and duration. An output longer than 4000 characters is cut. Use `show` for the full content. When a call fails, `status` is `error`, and when it is refused, `declined`. `agentType` is always `null` |
| `fileChanges[]` | The files that changed in the working directory, with added and deleted lines. They are measured on the directory. `toolNames` is `[ "apply_patch" ]` only when the patch tool `apply_patch` wrote the file, and an empty array for a file a shell command wrote |
| `response` | The text of the agent's last reply. In plan mode it is the plan itself. When the task was stopped, it can be empty or only an intermediate remark |
| `error`, `stopReason` | The cause of a failed turn, `{message, code, data}`, where `code` is Codex's word, for example `modelNotFound`. `stopReason` is the stop cause the bridge recorded itself (`stopped` or `timeout`, and `null` when nothing stopped the turn) |
| `title`, `continuedSession`, `cwd` | The name of the thread, an empty string for a new thread. Whether this run continued an existing thread. The working directory |
| `mode` | The mode you asked for. Without `--mode` it is `guarded` for a new thread and `null` for a continued one, which then runs with the settings of `guarded` |
| `permissionMode`, `planMode`, `effectiveMode` | The mode name that matches the thread's settings, whether this turn ran in plan mode, and the mode that was in effect. Use `effectiveMode` to decide. `guarded` and `edit` are one setting to Codex, and the name reported is the one you asked for |
| `approvalPolicy`, `approvalsReviewer`, `sandbox` | The approval policy, the reviewer, and the sandbox as the thread reported them |
| `model` | The model and reasoning level this turn used, `{providerId, modelId, options: {reasoningLevel}}`. Without `--model` it is the model configured in your Codex |
| `permissions[]` | Every approval request that reached the bridge and the bridge's answer, and each decision of Codex's own reviewer. `decidedBy` gives the source, for example `policy:allow`, `policy:deny`, `hook`, `interactive`, or `codex:auto_review` |
| `questions[]` | The agent's questions and how each one ended. Interactive runs distinguish `answered` on a blocking question from `steer_accepted` on an asynchronous one |
| `warnings` | Notes that did not stop the task but change how you should read the run. Read them first when the task did not get done. They record the approvals the policy allowed and refused, Codex's own warnings and retries, the note for a reviewer that is not `user`, the note for a continued plan thread, and what was noted while the working directory was measured |
| `credentialSources` | The login this turn's model requests went through: `["login"]` is a ChatGPT account, and `["api-key"]` is an API key. It is `[]` when the turn made no model request or nobody is signed in |
| `hostRequestsNotServed` | Requests the app-server sent that the bridge does not implement. See "Known limits" in [docs/troubleshooting.md](docs/troubleshooting.md) |
| `agent` | Which codex was started: its source `source`, its path `cli`, its version `version`, and the app it belongs to `app` |
| `files` | The record files of this run: the paths of `request`, `status`, `events`, `result`, and `log`, and the directory `dir`. With `--record-wire` there is also `wire` |

The document that `show <runId>` prints has one more field, `transcript`. It lists every user message, assistant reply, and tool call in order, with the full input and output.

Usage errors, environment problems, and a missing run all happen before a task starts. They are JSON as well, for example `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`.

### Default behavior without a person present

These defaults apply when you omit `--interactive`.

| `--mode` | Approval policy | Sandbox | What the agent can do | Do approval requests reach the bridge? |
|---|---|---|---|---|
| `guarded` (default) | `on-request` | `workspace-write` | Reads and writes the working directory and runs commands inside the sandbox. When the sandbox stops it, the model decides whether to ask for more | Only when the model asks for more |
| `build` | `untrusted` | `workspace-write` | The same, but every command that no rule allows explicitly asks for approval before it runs | Yes, ordinary commands too |
| `edit` | `on-request` | `workspace-write` | The same as `guarded`. Codex has no policy that tells the two apart. The result reports the name you asked for | Same as `guarded` |
| `yolo` | `never` | `danger-full-access` | No sandbox, and it never asks | No |
| `plan` | `on-request` | `read-only` | Read-only. It ends with a plan, and `response` is that plan | None did in the measured turns |

The approval requests that reach the bridge are answered by `--permission-policy`. The default, `allow`, approves that one request. The bridge never answers `cancel`, never answers `acceptForSession`, and never accepts a proposed change to the rules, so it leaves no "always allow" rule behind. With `--permission-policy deny` every request is refused. A refusal does not end the turn. Codex tells the agent only that a person rejected the request, without a reason (from the source, not measured), and the turn goes on (measured on 0.177.1). So exit code `0` with `ok: true` does not mean the job got done. Every approval request has one entry in `permissions[]` and one summary in `warnings`, and the one for a refusal says that the task may be incomplete.

The boundary of `workspace-write` depends on the rules files of the machine. A command that an explicit `allow` rule covers does not enter the sandbox, has network, and causes no approval request (measured on 0.177.1).

More defaults:

- A continued thread without `--mode` gets the approval policy and the sandbox of `guarded`, the same as a new thread. A thread does not inherit the mode of its last run. With `--mode`, it gets that mode's settings.
- Plan mode stays with the thread (measured on 0.177.1). When you continue a plan thread without `--mode`, it is still read-only and still produces only a plan. The result has `planMode: true` and `effectiveMode: "plan"`, with a warning. With any `--mode` other than `plan`, the turn leaves plan mode, and the thread stays out of it.
- When the agent calls `request_user_input`, the bridge sends back an empty answer. An asynchronous question from the agent gets no answer. Both are in `questions[]`, and the agent goes on with its own judgment.
- A form sent by an MCP server is always declined. Each other request the bridge does not implement gets an error, and its name is in `hostRequestsNotServed`.
- The thread's reviewer is not changed. The `approvals_reviewer` of your Codex stays. When it is not `user` (for example `auto_review`), Codex's own reviewer decides the requests it has a verdict for. The bridge does not see those requests, and `--permission-policy` does not reach them. `approvalsReviewer` in the result says which reviewer it is, and `warnings` has one note. `--approvals-reviewer user` has the bridge decide and record every request.
- Threads stay on disk. The thread of every task stays in your Codex, and `codex-bridge sessions` lists it.

The measurement behind each default, what it rests on, and the cases it does not cover are in [docs/unattended.md](docs/unattended.md).

### Models and reasoning levels

The id for `--model` is the one Codex uses. `probe.model.models` in the output of `doctor` lists the models this Codex offers, and `probe.model.id` is the default one. `--thought-level` takes a level the model accepts. The command line only checks that there is a value.

When you give neither, the run uses the model configured in your Codex and that model's default level. The bridge changes neither. The default model needs care. An older binary completes the handshake but does not know the configured default model, and the task fails with `modelNotFound` only when the turn runs (measured on 0.171.0). `doctor` finds this one first.

### Accounts

The bridge reads no credential and passes none. The app-server loads its own login from `CODEX_HOME` (`~/.codex` by default), so sign in to Codex once. `doctor` checks it.

`credentialSources` in the result says which login this turn's model requests went through: `["login"]` is a ChatGPT account, and `["api-key"]` is an API key. It is `[]` when the turn made no model request or nobody is signed in.

A real task spends the quota of the ChatGPT plan. The bridge reads no quota and does not wait for one to recover. When the quota is used up, the task fails with Codex's own error (from the source, not measured), exit code `1`, and `error.code` is `usageLimitExceeded`. One measured simple turn (0.171.0, creating a file and running it) used 67,630 tokens.

### Threads and continuing one

One run is one turn in one thread. Codex keeps the thread on disk (measured on 0.177.1), so `--session <sessionId>` continues it with its context. `sessionId` is the id of the Codex thread, and `codex-bridge sessions` lists the threads that exist. Whether the desktop app lists threads that another process started is not confirmed.

A new thread has no name, so `title` is an empty string. In a continued run, `title` is the thread's name, or its first message when it has no name.

Do not continue a thread still running in the desktop app or the bridge. The source gives no guarantee that two processes can drive one thread at the same time.

### Subagents

Codex can start subagents. The bridge exposes observed agent activity from parent-thread collaboration items, and a short, metadata-only `thread/read` for role and nickname (generated local protocol schema; not measured in a real model turn). Missing metadata stays unknown; it does not read child conversations or infer identity. The bridge listens to the task's thread alone, so `subagentUsage` is always `null` and `toolCalls[].agentType` is always `null`. The items that belong to a subagent (`collabAgentToolCall`, `subAgentActivity`) are listed in `toolCalls[]` as tool calls. Whether a turn that started subagents waits for them to finish was not confirmed. The bridge waits for the turn and nothing else.

## Configuration

Everything goes through environment variables, and usually you set none of them:

| Variable | Purpose |
|---|---|
| `CODEX_BRIDGE_CODEX` | The codex binary to start. It comes before the three places below. It can also be a `.js`, `.mjs`, or `.cjs` script, which then runs with the Node that runs the bridge. The fake app-server of the unit tests starts this way |
| `CODEX_APP` | The `.app` directory of the desktop app. When it is set, the default locations are not searched, which are `Codex.app` and `ChatGPT.app` under `/Applications` and `~/Applications` |
| `CODEX_BRIDGE_NODE` | The Node executable that runs the bridge |
| `CODEX_BRIDGE_HOME` | The root of the bridge's own files, `~/.codex-bridge` by default. Run records are under its `runs/` and are kept for 14 days (`CODEX_BRIDGE_RETENTION_DAYS`, `0` turns that off) |
| `CODEX_HOME` | The directory Codex itself reads, with the configuration and the login. The default is `~/.codex`. The bridge does not read it and only lists it in the report of `doctor` |

The bridge looks for the codex binary in this order: `CODEX_BRIDGE_CODEX`, the binary bundled with the desktop app, `codex` on the `PATH`, and `~/.local/bin/codex`. The first one that answers `--version` is used. `agent.source` in the result says which one: `env`, `app-bundle`, `path`, or `known-path`. `doctor` lists every candidate with the version it gave.

The desktop app's binary comes before the one on the `PATH` because `~/.codex/config.toml` follows the desktop app. Measured (2026-12-12, on a machine with three installs): its default model became one that the CLI 0.171.0 does not know. The same default task failed with `modelNotFound` on 0.171.0 and completed on 0.177.1.

Every other environment variable is passed to the app-server as it is. The bridge removes none.

## Known limits

The complete list, with what was measured for each, is in "Known limits" in [docs/troubleshooting.md](docs/troubleshooting.md). The ones you meet most often:

- The protocol was measured on Codex 0.177.1 and 0.171.0, and only macOS was verified. The protocol can change after a Codex upgrade, so run `doctor` and `npm test` once after one.
- On the real server, only one kind of request from the app-server was ever seen, the approval of a command. The answers for file approvals, permission requests, questions, and MCP forms rest only on Codex's source and on the fake app-server.
- When the thread's reviewer is `auto_review`, Codex's own reviewer decides some requests first. The bridge does not see them, and `--permission-policy` does not reach them. Which notifications the bridge receives while the reviewer works was not measured.
- Subagents. Whether a turn that started subagents waits for them was not confirmed. `subagentUsage` is always `null`.
- One run is one turn. One measured simple turn (0.171.0) used 67,630 tokens, on your ChatGPT plan.
- The thread of every task stays in your Codex.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `command not found: codex-bridge` | There is no symlink, or this shell's `PATH` does not have it. Create the symlink as in "Install", or write the full path of the repository in the command |
| Exit code `127`, with `no Node.js runtime found` on stderr | The `node` on the `PATH` is older than 20. Install Node.js, or set `CODEX_BRIDGE_NODE` |
| Exit code `3`, `Codex was not found` | Install the desktop app or the CLI, or set `CODEX_BRIDGE_CODEX` |
| Exit code `1`, and `error.code` is `modelNotFound` | This codex does not know the model. Pass `--model`, or point `CODEX_BRIDGE_CODEX` at a newer Codex |
| Exit code `0` with `ok: true`, but the agent says one step was not done | `--permission-policy deny` refused that step, or its question got no answer. `warnings`, `permissions[]`, and `questions[]` say which one |
| After `--session`, the turn produced only a plan and changed no file | The thread is in plan mode and stays there by itself. To have it change files, pass a `--mode` other than `plan` |
| After `--session`, the sandbox of this turn differs from the last one | A continued run without `--mode` runs as `guarded`. A thread does not inherit the mode of its last run. To get the same settings, pass that `--mode` again |
| Exit code `4`, and `response` stops in the middle of a sentence | The answer was still arriving when `--timeout` ran out. It may be complete already. Raise `--timeout`, or use `start` + `wait` |
| Exit code `2`, `has words on both sides of the option` | The task text was not quoted, and words followed an option that takes no value, so the command refused it. Pass the text as one quoted argument, use `--file`, or put the options before the text |

The complete table of exit codes and `error.kind`, how to read the report of `doctor`, and how to read the run records are in [docs/troubleshooting.md](docs/troubleshooting.md). When in doubt, run `codex-bridge doctor` for the environment, `codex-bridge status <runId>` and `log <runId>` for the task, and `show <runId>` for the whole process.

## Development

```bash
npm test                              # unit tests: no Codex start, no model call, about 21 s
CODEX_BRIDGE_E2E=1 npm run test:e2e   # end to end: starts real Codex tasks, spends the ChatGPT plan's quota
```

Without `CODEX_BRIDGE_E2E=1` the end-to-end group is skipped as a whole. It has 16 cases. One full run runs about 17 real turns and takes about 3 minutes on Codex 0.177.1 (measured). What the tests cover, the scenarios of the fake app-server, the conventions of this repository, and how to record a measurement are in [docs/development.md](docs/development.md).

## Use as a Node library

```js
import { runTask } from "codex-bridge";

const result = await runTask({
  text: "Fix the timezone bug in src/utils/date.ts and run the related tests",
  cwd: "/path/to/my-repo",
  mode: "build",
  timeoutMs: 20 * 60_000,
  // Forward approval requests to a person (optional). Return "allow" / "deny".
  onPermission: async ({ toolName, command }) => askTheUser(`${toolName}: ${command}`),
});
console.log(result.response);
```

The package is not published to npm. To use the name in another project, install it from the checkout: run `npm install <checkout directory>` in that project. It writes `codex-bridge` as a `file:` dependency and links `node_modules` to the checkout. Measured on 2026-12-12: after that, `import { runTask } from "codex-bridge"` works, `node_modules/.bin/codex-bridge` works too, and nothing was written into the checkout.

`runTask` returns the same document that the command line prints, with one more field, `transcript`, and without `files`. The options `--interactive` and `--interaction-timeout` are for the CLI. The library uses `onPermission` and `onUserInput` for approvals and questions. The details of the options and the errors are in [docs/development.md](docs/development.md).

## Documentation

| File | Content |
|---|---|
| [docs/result.md](docs/result.md) | The complete example of a result document, the details of each field, the documents of the other commands, the files a run leaves behind, the file format of `--record-wire` |
| [docs/unattended.md](docs/unattended.md) | Behavior without a person present: what the bridge decides for the caller, what each mode is in Codex, approvals and the reviewer, questions, plan mode, continuing a thread, models and levels, accounts |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Exit codes against `error.kind`, a turn that fails on its own, background runs, the report of `doctor`, the complete troubleshooting table, the complete list of known limits |
| [docs/development.md](docs/development.md) | Development: tests, the fake app-server, where the evidence comes from, the protocol bindings, recording a measurement, the responsibility of each file, conventions, the options of the Node library |
| [docs/protocol.md](docs/protocol.md) | Notes on the Codex app-server protocol: handshake, threads and turns, requests to the host, approvals and the sandbox, plan mode, what stays on disk, errors, the record of the measurements |

The files under `docs/` are in Chinese.

## License

Apache-2.0. The full text is in [LICENSE](LICENSE). The run records half of the code and the command line were ported from zcode-bridge. [NOTICE](NOTICE) names the source. This is not an official OpenAI project.
