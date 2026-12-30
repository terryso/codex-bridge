---
name: codex-bridge
description: Use when handing a task to OpenAI Codex from another agent or script, planning before implementing, running work in the background, answering questions, forwarding approvals, steering an active turn, continuing a finished thread or checking the result.
keywords:
  - codex
  - codex-bridge
  - Codex
  - launch task
  - coding agent
  - background task
---

# codex-bridge

Run real Codex tasks from the shell and get a structured result back. Codex keeps its own model, tools, skills and MCP servers. The CLI can also forward questions, approvals and new instructions during a turn.

```bash
command -v codex-bridge            # prints its path when the short name works
B=<repository>/bin/codex-bridge    # otherwise
```

The bridge is `bin/codex-bridge` in the repository that holds this skill, which lives at `<repository>/skills/codex-bridge/SKILL.md`. When `bin/codex-bridge` was symlinked into a directory on the `PATH`, `command -v codex-bridge` finds it, and the examples below work with `codex-bridge` in place of `$B`. Otherwise the skill is usually a symlink: `ls -l` on the directory of this skill shows where it points, and the repository is the directory above its `skills/` folder. An agent's shell may not have that directory on its `PATH`, so check before you count on the short name.

Read the [English quickstart](../../README.en.md) or [中文快速开始](../../README.md). See [CLI](../../docs/cli.en.md), [workflows](../../docs/workflows.en.md), [results](../../docs/result.en.md), [approval policy](../../docs/unattended.en.md), and [troubleshooting](../../docs/troubleshooting.en.md). Each reference links to the Chinese edition. Historical [protocol notes](../../docs/protocol.md) are in Chinese.

`$B` exists only in the shell where it was set, so set it in the same shell line that uses it. An agent that runs the next command in a new shell otherwise ends up with the bare command name.

## Decide how to run

**Approval default.** Unattended runs approve requests that reach the bridge unless you pass `--permission-policy deny`. Rules and hooks can act before requests reach the host. A real task spends model quota.

| Situation | Command |
|---|---|
| First time on a machine | `$B doctor` checks that Codex can be launched. It calls no model |
| Short task | `$B run "<task>" --cwd <repo>` blocks and prints one JSON document |
| May outlive your shell timeout | `$B start "<task>" --cwd <repo>` prints `runId` at once, then `$B wait <runId>` |
| Answer questions or decide approvals during a turn | `$B start "<task>" --cwd <repo> --interactive --approvals-reviewer user`, then `$B watch <runId> --json` |
| More instructions during an interactive turn | Send plain text to `$B steer <runId>` on stdin |
| Follow-up on the same work | `$B run "<task>" --cwd <repo> --session <sessionId>`. `<sessionId>` is the `sessionId` field of the result you continue. Read "Modes do not carry over" and "Plan mode stays with the thread" below first |
| First read-only task or an unattended plan | `$B run "<read-only task>" --cwd <repo> --mode plan --permission-policy deny --approvals-reviewer user` |
| Long prompt | `$B run - --cwd <repo> <<'EOF' … EOF` |
| Another model or reasoning level | `--model <id>` (the id as Codex names it), `--thought-level <level>` |

Include the goal, relevant paths, constraints and how to verify. By default runs are unattended. The bridge answers approval requests according to `--permission-policy` (`allow` by default) and sends empty answers to blocking questions.

## Control one interactive turn

Active-turn controls are based on bridge source and fake tests. The [historical completed-turn continuation (Chinese)](../../docs/protocol.md#01800-alpha51-异步问题生命周期) was observed on Codex 0.180.0-alpha.5.1. Choose `--interactive` on `run` or `start` up front. Omit `--permission-policy` with it. Use this only in a trusted environment. The local Unix socket is private to the owner, so other processes with that same user id can also send decisions.

Only use `--approve-once` when the operator explicitly authorizes that exact command and workspace for this new task. It requires `--interactive --mode build --approvals-reviewer user --cwd <absolute-canonical-directory>`, with no `--session` or repeated options. The two forms are `/usr/bin/stat -f %z F1.png` and `/usr/bin/stat -f %HT F1.xcresult` on macOS. Use an existing, owned export or test result at the workspace root. Scripts, shell wrappers, and commands that run tests stay interactive. Verify the single `policy:once` decision in `permissions[]`. The fake server demonstrates the direct command form. Real Codex hit rates and timing are unverified. [Exact matching and scope](../../docs/unattended.en.md#preapprove-one-artifact-metadata-check).

1. Get the explicit `runId` from the JSON of `start`, or from stderr of a foreground `run` unless it has `--quiet`. Use `$B list` to confirm the workspace and id. Use the same local user and bridge home for each command.
2. Use `$B watch <runId> --json` for a pending or terminal snapshot. For the next change, pass the returned `--cursor <cursor>`. Each query returns one bounded JSON snapshot. A query timeout leaves the run active. Stop watching on `terminal: true`. Only terminal watch snapshots can include `approvalWait`, with `count`, summed `cumulativeMs`, and non-overlapping `wallMs`. [Watch schema and timing](../../docs/result.en.md#watch-for-pending-changes-and-turn-completion). Inspect `$B status <runId>` before acting. Check every `pending[]` entry, including `kind`, `threadId`, `turnId`, `expiresAt` and request details. Pass the selected entry's `id` as the question or approval id. Never substitute a session id, tool id, array index or an id from another run.
3. Act on each entry according to its kind below. A control command prints one JSON reply. Check `ok` and `status`. Do not retry automatically on failure or missing acknowledgement. Check the run again.
4. Use `$B wait <runId>` for the final result. A short `wait --timeout` lets you resume polling. Use `$B stop <runId>` to interrupt the turn.

| Pending kind | What to do |
|---|---|
| `userInput` | In `waiting_for_input`, relay each question to the user. Pipe each answer separately into `$B answer <runId> <questionId>`. `staged` means held in memory while other questions of that request are pending. `sent` means the bridge sent the batch back on the original RPC |
| `approval` | `waiting_for_approval` takes priority when questions also exist. Show the user the exact action and scope. Run `$B approve <runId> <approvalId>` only after explicit authorization for that request, or `$B deny <runId> <approvalId>` to refuse. Commands and patches are approved once. A permission grant can last until the turn ends. A model suggestion never constitutes approval |
| `asyncQuestion` | The turn may still be `running`. This is a notification. Piping text into `$B answer <runId> <questionId>` sends one `turn/steer`, as does `$B steer <runId>` for new instructions. `accepted` confirms a matching turn id from the server. Check the final result for what the model did. An unsupported or refused request cannot start a new turn |

When `canApprove` is false, only denial is available. For example, a patch with `grantRoot` may ask for session access. Do not attempt to bypass the restriction through another command.

Send only ordinary, non-secret text via stdin (up to 8192 UTF-8 bytes). Keep it out of command arguments and shell history. Never send passwords, credentials or tokens. Questions marked secret are unsupported. Codex may retain input in its thread history. With `--interactive`, `--record-wire` stores only frame metadata.

Each request has an `--interaction-timeout` in seconds, 300 by default, greater than 0 and at most 86400. Expiry of a blocking question or approval grants nothing and requests an interrupt. Asynchronous questions simply expire. The task's own `--timeout` still applies while waiting.

## Read the result

- **Exit code first.** `0` the turn ended normally · `1` task failed · `2` usage · `3` environment (run `$B doctor`) · `4` timeout · `5` stopped · `6` unknown run. `127` means the launcher found no Node.js 20 or newer, so nothing ran.
- Then the JSON: `ok`, `state`, `response` (the agent's final reply), `toolCalls`, `fileChanges`, `sessionId`, `effectiveMode`, `usage`, `warnings`.
- **Exit code 0 does not mean the job got done.** A refused approval or an unanswered question does not change it. Check `warnings`, and check `toolCalls` and `fileChanges` against what the task asked for instead of trusting the wording of `response`. `permissions[]` lists each approval request and who decided it.
- On `4` or `5`, `response` can be empty or stop in the middle. Read it and `toolCalls` anyway: they hold what had arrived by then.
- `status <runId>` polls a bounded summary and observed child-agent metadata. Use `status <runId> --full` for the previous full result, or `show <runId>` for the transcript with every tool input and output.
- `projectVerification.state` in status is independent of model success and defaults to `not_run`. When authorized to run a trusted, explicitly chosen local test command, use `verify <runId> -- npm test` after the turn completes and `status.alive` is false. It records the actual command outcome separately, without another model call. Never run a model-generated command automatically.
- **Questions are in `questions[]`.** Interactive runs distinguish `answered` for blocking questions from `steer_accepted` for asynchronous messages. Unattended runs leave questions unanswered. In one measurement on Codex 0.177.1, the model sent a message with questions, slept 30 s, then continued. Use `--session <sessionId>` for an ordinary follow-up. To answer an eligible deferred question, confirm the worker exited and get explicit authorization before using `continue`. That starts a new turn. [Continuation workflow](../../docs/workflows.en.md#interacting-during-a-turn).

## Things that will surprise you

- **Default mode is `guarded`.** The agent edits files in the working directory and runs commands inside the Codex sandbox. When the sandbox stops a command and the model asks for more, the unattended bridge answers with `--permission-policy` (measured on 0.177.1: a write to the home directory was stopped and the model asked). Each request is in `permissions[]` and policy decisions are summed up in `warnings`. Pass that on to the user. With `--mode build`, an ordinary command inside the working directory asks for approval before it runs (measured on 0.177.1). With `--mode yolo`, there is no sandbox. `--permission-policy deny` refuses everything that reaches the bridge, and the turn can still end with exit code 0, so read `warnings` to learn what was refused.
- **A command that a rule in the user's rules files allows does not go through the sandbox.** Measured on 0.177.1: under `workspace-write` a `curl` reached the network and caused no approval request. So `guarded` does not stop such commands. Whether it does is a property of the machine's rules files.
- **Modes do not carry over when you continue a thread.** `--session <id>` without `--mode` runs this turn with the settings of `guarded`: approval policy `on-request` and sandbox `workspace-write`. A thread that last ran with `--mode yolo` does not stay `yolo`. In the result `mode` is then `null`; `permissionMode` and `effectiveMode` say what ran.
- **Plan mode stays with the thread** (measured on Codex 0.177.1). A thread that planned once plans every later turn. So `--session <id>` without `--mode` after a plan run still only plans, read-only, and the result has `planMode: true` and `effectiveMode: "plan"`, with a warning. To have the plan implemented, pass `--mode guarded` (or `build`, `edit` or `yolo`): that turn leaves plan mode and changes files, and the thread stays out of plan mode. To plan again, pass `--mode plan`.
- **Codex's own reviewer may decide first.** When the user's Codex is configured with `approvals_reviewer = auto_review`, Codex's own reviewer decides the approval requests it has a verdict for, and the bridge is not asked about them. The result says so in `approvalsReviewer` and in one `warnings` entry. Pass `--approvals-reviewer user` to have the bridge decide and record eligible requests it receives. What the bridge receives while that reviewer works was not measured.
- **The task's tools come from the user's Codex configuration:** skills, MCP servers, hooks and rules files. The bridge registers no tool and follows the selected approval policy. A form that an MCP server sends is declined.
- **`stop` does not always end in exit code 5.** When the task finished before the stop landed, `$B stop` prints the task's own result and exit code. When the process that ran the task is already gone, `stop` signals no process and answers with exit code 1.
- **Quote the task text when it has a word that starts with `--`.** Unquoted, `$B run fix the --quiet flag` exits with 2 instead of running a shortened task. An option with a value is worse: `$B run fix the --thought-level handling` runs "fix the" with the level set to "handling", and exits with 0. Pass the text as one quoted argument, as the examples above do, or put the options before the text.
- **A run is one turn.** `run` sends the task, waits for that turn, prints one JSON document and exits. To continue after it ends, use `--session <sessionId>`. Get the id from the earlier result or `$B sessions --cwd <repo>`. Never open a second run on a thread still active in the bridge or the desktop app.
- **Every turn spends the user's ChatGPT quota.** A simple turn (create a file and run it) used 67,630 tokens on Codex 0.171.0, in the one measured turn. Do not poll with extra runs; use `status` and `log --follow`. When the quota is used up, the task fails with exit code 1 and `error.code` `usageLimitExceeded` (read from Codex's source, not measured). The bridge reads no quota, so it cannot say when to try again.
- **Threads stay in the user's Codex.** Every task leaves a thread there, and `$B sessions` lists them. Whether the desktop app shows threads that another process started is not confirmed.
- **The default model can make every turn fail on an old binary.** Measured on 0.171.0: the binary completed the handshake but did not know the configured default model, and the turn failed with `modelNotFound`. `$B doctor` finds this without spending tokens, so run it once on a machine you have not used before.
- **Subagents are not followed.** The bridge exposes last observed parent-thread activity and metadata-only role/nickname when available, but listens to the task's thread alone. Whether a turn that started subagents waits for them was not confirmed, and `subagentUsage` is always `null`.

## When something fails

```bash
$B doctor                     # environment check, starts the app-server once, no model call
$B status <runId>             # state and the last progress lines
$B log <runId>                # readable progress, includes the app-server's stderr
$B show <runId>               # the result with the whole transcript
```

Report failures as they are, including the `error` object. Do not retry a failed task in a loop; each attempt costs tokens.
