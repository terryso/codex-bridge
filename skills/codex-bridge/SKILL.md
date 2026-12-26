---
name: codex-bridge
description: Use when a task should be handed to OpenAI Codex from another agent or script - running a coding task in a repo, continuing an earlier Codex thread, planning before implementing, starting long tasks in the background, or checking what a Codex run did.
keywords:
  - codex
  - codex-bridge
  - Codex
  - launch task
  - coding agent
  - background task
---

# codex-bridge

Run real Codex tasks from the shell and get a structured result back. Codex keeps its own model, tools, skills and MCP servers; this only launches it and reports what happened.

```bash
command -v codex-bridge            # prints its path when the short name works
B=<repository>/bin/codex-bridge    # otherwise
```

The bridge is `bin/codex-bridge` in the repository that holds this skill, which lives at `<repository>/skills/codex-bridge/SKILL.md`. When `bin/codex-bridge` was symlinked into a directory on the `PATH`, `command -v codex-bridge` finds it, and the examples below work with `codex-bridge` in place of `$B`. Otherwise the skill is usually a symlink: `ls -l` on the directory of this skill shows where it points, and the repository is the directory above its `skills/` folder. An agent's shell may not have that directory on its `PATH`, so check before you count on the short name.

Full reference: `<repository>/README.en.md` (English) or `<repository>/README.md` (Chinese). The pages under `<repository>/docs/` are in Chinese: `result.md` for the fields of the result, `unattended.md` for what the bridge decides when nobody is present, `troubleshooting.md` for each error and what to do about it.

`$B` exists only in the shell where it was set, so set it in the same shell line that uses it. An agent that runs the next command in a new shell otherwise ends up with the bare command name.

## Decide how to run

| Situation | Command |
|---|---|
| First time on a machine | `$B doctor` checks that Codex can be launched. It calls no model |
| Short task | `$B run "<task>" --cwd <repo>` blocks and prints one JSON document |
| May outlive your shell timeout | `$B start "<task>" --cwd <repo>` prints `runId` at once, then `$B wait <runId>` |
| Follow-up on the same work | `$B run "<task>" --cwd <repo> --session <sessionId>`. `<sessionId>` is the `sessionId` field of the result you continue. Read "Modes do not carry over" and "Plan mode stays with the thread" below first |
| Only a plan, no changes | add `--mode plan` |
| Long prompt | `$B run - --cwd <repo> <<'EOF' … EOF` |
| Another model or reasoning level | `--model <id>` (the id as Codex names it), `--thought-level <level>` |

Write the task the way you would for a capable engineer who cannot ask questions: goal, relevant paths, constraints, how to verify. Nobody answers prompts while it runs: approval requests are answered by `--permission-policy` (`allow` by default), and questions come back empty.

## Read the result

- **Exit code first.** `0` the turn ended normally · `1` task failed · `2` usage · `3` environment (run `$B doctor`) · `4` timeout · `5` stopped · `6` unknown run. `127` means the launcher found no Node.js 20 or newer, so nothing ran.
- Then the JSON: `ok`, `state`, `response` (the agent's final reply), `toolCalls`, `fileChanges`, `sessionId`, `effectiveMode`, `usage`, `warnings`.
- **Exit code 0 does not mean the job got done.** A refused approval or an unanswered question does not change it. Check `warnings`, and check `toolCalls` and `fileChanges` against what the task asked for instead of trusting the wording of `response`. `permissions[]` lists each approval request and who decided it.
- On `4` or `5`, `response` can be empty or stop in the middle. Read it and `toolCalls` anyway: they hold what had arrived by then.
- `status <runId>` polls a bounded summary and observed child-agent metadata. Use `status <runId> --full` for the previous full result, or `show <runId>` for the transcript with every tool input and output.
- `projectVerification.state` in status is independent of model success and defaults to `not_run`. When authorized to run a trusted, explicitly chosen local test command, use `verify <runId> -- npm test` after the turn ends; it records the actual command outcome separately, without another model call. Never run a model-generated command automatically.
- **Questions are in `questions[]`.** The bridge answers `request_user_input` with an empty answer and leaves an asynchronous question alone, and the agent goes on with its own judgment. Measured once on Codex 0.177.1: asked to put its questions to the user, the model sent a message with questions instead, slept 30 s, then continued. When you know the answers, run once more with `--session <sessionId>` and give them in the task text.

## Things that will surprise you

- **Default mode is `guarded`.** The agent edits files in the working directory and runs commands inside the Codex sandbox without stopping. When the sandbox stops a command and the model asks for more, the bridge answers with `--permission-policy` (measured on 0.177.1: a write to the home directory was stopped and the model asked). Each request is in `permissions[]` and is summed up in `warnings`. Pass that on to the user. With `--mode build`, an ordinary command inside the working directory asks for approval before it runs (measured on 0.177.1). With `--mode yolo`, there is no sandbox. `--permission-policy deny` refuses everything that reaches the bridge, and the turn still ends with exit code 0, so read `warnings` to learn what was refused.
- **A command that a rule in the user's rules files allows does not go through the sandbox.** Measured on 0.177.1: under `workspace-write` a `curl` reached the network and caused no approval request. So `guarded` does not stop such commands. Whether it does is a property of the machine's rules files.
- **Modes do not carry over when you continue a thread.** `--session <id>` without `--mode` runs this turn with the settings of `guarded`: approval policy `on-request` and sandbox `workspace-write`. A thread that last ran with `--mode yolo` does not stay `yolo`. In the result `mode` is then `null`; `permissionMode` and `effectiveMode` say what ran.
- **Plan mode stays with the thread** (measured on Codex 0.177.1). A thread that planned once plans every later turn. So `--session <id>` without `--mode` after a plan run still only plans, read-only, and the result has `planMode: true` and `effectiveMode: "plan"`, with a warning. To have the plan implemented, pass `--mode guarded` (or `build`, `edit` or `yolo`): that turn leaves plan mode and changes files, and the thread stays out of plan mode. To plan again, pass `--mode plan`.
- **Codex's own reviewer may decide first.** When the user's Codex is configured with `approvals_reviewer = auto_review`, Codex's own reviewer decides the approval requests it has a verdict for, and the bridge is not asked about them. The result says so in `approvalsReviewer` and in one `warnings` entry. Pass `--approvals-reviewer user` to have the bridge decide and record every request. What the bridge receives while that reviewer works was not measured.
- **The task's tools come from the user's Codex configuration:** skills, MCP servers, hooks and rules files. The bridge registers no tool and trusts nothing on the user's behalf. A form that an MCP server sends is declined.
- **`stop` does not always end in exit code 5.** When the task finished before the stop landed, `$B stop` prints the task's own result and exit code. When the process that ran the task is already gone, `stop` signals no process and answers with exit code 1.
- **Quote the task text when it has a word that starts with `--`.** Unquoted, `$B run fix the --quiet flag` exits with 2 instead of running a shortened task. An option with a value is worse: `$B run fix the --thought-level handling` runs "fix the" with the level set to "handling", and exits with 0. Pass the text as one quoted argument, as the examples above do, or put the options before the text.
- **A run is one turn, not a conversation.** `run` sends one prompt, waits for that turn, prints one JSON document and exits. To go on with the context kept, run again with `--session <sessionId>`. The id is the `sessionId` field of the earlier result, or one that `$B sessions --cwd <repo>` lists. Like `$B`, a shell variable does not reach an agent's next command, so keep the id in a file: `$B run … --compact > run.json`, then read `sessionId` out of that file. Do not continue a thread that is running in the desktop app.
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
