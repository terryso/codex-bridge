# CLI workflows

[中文](workflows.md)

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
/path/to/codex-bridge/bin/codex-bridge doctor
```

The usage note written for agents is [skills/codex-bridge/SKILL.md](../skills/codex-bridge/SKILL.md). It is in English and covers task execution and common mistakes. If your agent reads skills from `~/.agents/skills/`, install it:

```bash
ln -s "$PWD/skills/codex-bridge" ~/.agents/skills/codex-bridge
```

## The shortest usage for an agent

A real task uses model quota. An unattended bridge automatically approves requests that reach it. Start with read-only plan mode, deny those requests, and select the user reviewer. [Approval policy](unattended.en.md).

```bash
codex-bridge doctor                                  # checks the environment, calls no model
codex-bridge run "List the prerequisites in README.md. Do not edit files." --cwd ~/code/my-repo --mode plan --permission-policy deny --approvals-reviewer user
```

`run` blocks until the task ends. stdout holds exactly one JSON document. stderr holds progress, which you can ignore. Read two things to judge the result:

1. The exit code. `0` means the turn ended normally. [Exit codes](cli.en.md#exit-codes) lists the other values.
2. In the JSON, read `ok`, `state`, `response` (the agent's final reply), `sessionId`, `toolCalls`, `fileChanges`, and `warnings`.

A task can run longer than your shell's timeout. Use a background run. When an operator wants to approve individual requests during implementation, start the task in interactive mode.

```bash
codex-bridge start "Refactor the payment module and make the tests pass" --cwd ~/code/my-repo --interactive --approvals-reviewer user   # returns {"runId": ...} at once
codex-bridge wait  <runId>                        # blocks until the end and prints the result JSON
codex-bridge status <runId>                       # shows progress at any time
codex-bridge stop  <runId>                        # stops the task
```

To request an authorized follow-up change on the same thread, pass its ID and choose interactive control.

```bash
codex-bridge run "Add a unit test for the change you just made" --cwd ~/code/my-repo --session <sessionId> --mode guarded --interactive --approvals-reviewer user
```

Rules for an agent:

- Exit code `0` with `ok: true` says only that the turn ended normally. The exit code can also be `0` when the agent says it cannot do something, when one step was refused, and when its question got no answer. Always read `warnings`, and check `toolCalls` and `fileChanges` against what the task asked for. Do not judge by the wording of `response`.
- Use `start` and `wait` for a task that can exceed your shell's timeout. Do not let `run` block your shell.
- Keep one line of work in one thread. Use `steer` during an interactive turn, `--session` for a follow-up after it ends, and a new thread for a new topic.
- The default mode for a new thread is `guarded`, which works inside the sandbox. Each approval request that reaches the bridge is approved by default and recorded in `permissions[]` and `warnings`. Pass that record on to the user. Use `--mode plan` when you want only a plan.
- A mode does not stay with a thread, plan mode excepted. A resumed turn without `--mode` uses guarded settings unless the thread is in plan mode.
- Plan mode stays with the thread. When you continue a plan thread without `--mode`, it still produces only a plan. To have it change files, pass `--mode guarded`.
- One run is one turn, and the bridge waits for that turn and nothing else. Every turn spends tokens. Do not start extra runs to see progress. Use `status` and `log --follow`.
- When the exit code is `4` or `5`, read `response` and `toolCalls` too. They hold what had arrived by then.

## Interacting during a turn

Active-turn controls here are based on bridge source and fake tests. The historical [completed-turn continuation (Chinese)](protocol.md#01800-alpha51-异步问题生命周期) was observed on Codex 0.180.0-alpha.5.1. Replace `$runId` below with the `runId` returned by `start`. You can also control a foreground `run --interactive` from another terminal. It prints its run id to stderr unless you pass `--quiet`. Use `list` to check the id and working directory.

```bash
codex-bridge start "Inspect the tests without edits. Ask which area to focus on before planning." --cwd ~/code/my-repo --mode plan --interactive --approvals-reviewer user
codex-bridge watch "$runId" --json
codex-bridge status "$runId"
```

Read one watch snapshot at a time. Reuse its `cursor` as `--cursor` for the next query. When `terminal: true`, collect the result with `wait`. A terminal result can be visible while the worker finishes. [Watch states and terminal approval timings](result.en.md#watch-for-pending-changes-and-turn-completion).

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
- When a completed turn still has an unanswered asynchronous question, `status` shows `state: waiting_for_input` and `turnState: completed`, with the question in `deferredQuestions`, not `pending`. The original `wait` result remains `state: completed` with `taskState: waiting_for_input`. Only `disposition: awaiting_continuation` can be continued. An ambiguous acknowledgement becomes `delivery_unknown`, never replayed. Confirm `status.alive: false` before continuing. Run the following only after the caller authorizes a new turn.

  ```bash
  printf '%s\n' 'Focus on login tests' | codex-bridge continue "$runId" "$questionId"
  ```

  This is a **new turn** on the original thread and spends model quota. The original sandbox and approval settings must match, and the original turn must still be the thread's latest completed turn. The bridge claims a finished run at most once, without automatic release even after a crash. The original status's `continuation` records the new run and turn IDs. For multiple questions, include additional context in one plain-text answer.

When a blocking question or approval expires, the bridge grants no permission and asks to interrupt the turn. An expired asynchronous question leaves the active pending list but remains identifiable after successful turn completion. The task's `--timeout` keeps counting while it waits. `wait --timeout` limits only that query.

A control command prints one JSON document on stdout. `ok: true` confirms only the stage shown by `status`. You cannot answer an entry from another run, one already handled or one that expired. On failure or missing acknowledgement, check `status` before acting and avoid automatic retries. Use `wait` for the task result.

Control uses a local Unix socket restricted to the owner. Other processes running as that user can also control the task. Enable this only in a trusted environment. Send ordinary text via stdin only, up to 8192 UTF-8 bytes. Never supply passwords, tokens or other secrets. The bridge does not support questions marked secret, and Codex may retain input in its own thread history.

## Threads and continuing one

One run is one turn in one thread. Codex keeps the thread on disk (measured on 0.177.1), so `--session <sessionId>` continues it with its context. `sessionId` is the id of the Codex thread, and `codex-bridge sessions` lists the threads that exist. Whether the desktop app lists threads that another process started is not confirmed.

A new thread has no name, so `title` is an empty string. In a continued run, `title` is the thread's name, or its first message when it has no name.

Do not continue a thread still running in the desktop app or the bridge. The source gives no guarantee that two processes can drive one thread at the same time.

## Verify the project after a turn

Use `wait` to collect a completed result. Check `status` for `alive: false` before running the project check. Choose an explicit command you trust in the finished run workspace.

```bash
codex-bridge verify "$runId" -- npm test
```

The check uses your permissions without a model call or shell interpolation. Read `projectVerification.state` and its log for the command outcome. The initial state is `not_run`. A passing command does not establish any other gate. [Verification fields](result.en.md#interactive-pending-requests-and-receipts).
