# CLI reference

[中文](cli.md)

Task and status commands print one JSON document on stdout. Progress goes to stderr. `log`, `--help`, and `--version` print plain text.

## Commands

| Command | What it does |
|---|---|
| `run [text] [options]` | Runs a task, waits for the end, and prints the result |
| `start [text] [options]` | Runs a task in the background and returns `runId` at once, with the commands that come next |
| `wait [runId] [--timeout S]` | Waits for a background task and prints the result. Without a runId it takes the latest run |
| `watch <runId> --json [--cursor C] [--timeout S]` | Wait for pending changes or turn completion and return [one small snapshot](result.en.md#watch-for-pending-changes-and-turn-completion). Without a cursor, existing requests return immediately |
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
| `doctor [--no-probe]` | Checks the environment, calls no model. By default it starts an app-server once and asks three things. `--no-probe` skips the app-server probe and still checks candidate versions |

Options of `run` and `start`:

| Option | Description |
|---|---|
| `--cwd <dir>` | The working directory of the task. It must exist. The default is the current directory |
| `--mode <mode>` | `guarded`, `build`, `edit`, `yolo`, or `plan`. Without it, a new thread and a continued one are the same: approval policy `on-request` and sandbox `workspace-write`. A thread in plan mode is the exception. See [unattended behavior](unattended.en.md) |
| `--session <id>` | Continues an existing thread instead of creating one. The id is the `sessionId` of a result. `codex-bridge sessions` lists them |
| `--model <id>` | The model id as Codex names it. The default is the model configured in your Codex |
| `--thought-level <level>` | The reasoning level, one the model takes. The default is the level Codex gives that model |
| `--permission-policy <allow\|deny>` | How to answer approval requests that reach the unattended bridge. The default is `allow` |
| `--interactive` | Enables local control. Waits for the caller to answer blocking questions and decide approvals. Cannot be combined with `--permission-policy` |
| `--approve-once <command>` | Preapprove one [macOS stat check](unattended.en.md#preapprove-one-artifact-metadata-check). Requires a new task with `--interactive --mode build --approvals-reviewer user` and an explicit absolute, canonical `--cwd`. Omit `--session` and pass each option once. Other requests stay interactive |
| `--interaction-timeout <sec>` | Only with `--interactive`. Seconds to wait per request, 300 by default. Must be greater than 0 and at most 86400 |
| `--approvals-reviewer <user\|auto_review\|guardian_subagent>` | Who looks at approval requests first. By default it is not sent, and the `approvals_reviewer` of your Codex stays |
| `--timeout <sec>` | Stops the task after the timeout. `0` means no limit, and it is the default. It can be a decimal |
| `--record-wire` | Writes protocol frames to `wire.ndjson` for debugging. Account identifiers become `<redacted>`. Interactive runs record only frame metadata. See [docs/result.md](result.en.md) |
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

## Exit codes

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

[Diagnosis by error kind](troubleshooting.en.md#exit-codes-and-error-kinds).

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
