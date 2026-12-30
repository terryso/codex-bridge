# codex-bridge

[中文](README.md)

Run OpenAI Codex tasks from a script or another agent and get a structured result. codex-bridge is a dependency-free CLI and Node library. It uses JSON-RPC over stdio to run `codex app-server`. It is an unofficial project.

## Install

Use Node.js 20 or later and sign in to the Codex desktop app or CLI. A real task uses model quota. `doctor` calls no model.

Run the launcher from the checkout. [Install the command on your PATH](docs/workflows.en.md#install).

```bash
git clone https://github.com/terryso/codex-bridge.git
cd codex-bridge
./bin/codex-bridge doctor
```

**Approval default.** Without `--interactive`, the bridge automatically approves requests that reach it. Start with read-only plan mode, deny those requests, and select the user reviewer. Rules and hooks can act before requests reach the bridge. [Approval and sandbox rules](docs/unattended.en.md).

```bash
./bin/codex-bridge run "Read README.md and list the prerequisites. Do not edit files." \
  --cwd . --mode plan --permission-policy deny --approvals-reviewer user
```

## Usage

`run` waits for one turn. It prints one JSON document on stdout and sends progress to stderr. Read `response` for the plan or reply and `warnings` for anything that affected the turn.

Exit code `0` and `ok: true` mean the turn ended normally. Check `toolCalls` and `fileChanges` against the requested work. A refused step, an unanswered question, or a reply saying the work could not be done can still accompany a normal exit. [Exit codes](docs/cli.en.md#exit-codes) · [Result fields and examples](docs/result.en.md).

### The shortest usage for an agent

For repeat use, see the [agent workflow](docs/workflows.en.md#the-shortest-usage-for-an-agent).

### Commands

| When | Command |
|---|---|
| Wait in the foreground | [`run`](docs/cli.en.md#commands) returns the turn result |
| Start in the background | [`start`](docs/cli.en.md#commands) returns a `runId` |
| Collect the result | [`wait <runId>`](docs/cli.en.md#commands) returns the result and task exit code |
| Check progress or inspect a request | [`status <runId>`](docs/cli.en.md#commands) reads the current state |
| Wait for a change | [`watch <runId> --json`](docs/result.en.md#watch-for-pending-changes-and-turn-completion) returns one bounded snapshot |
| Answer or decide during a turn | [`--interactive` and its controls](docs/workflows.en.md#interacting-during-a-turn) |

### Interacting during a turn

Use the `runId` from `start` with `status`, `watch`, `wait`, or `stop`. Reuse the last watch cursor for the next change. When `terminal: true`, call `wait` for the task result. [Background and interactive workflows](docs/workflows.en.md).

For a follow-up turn, pass the result's `sessionId` to `--session`. A plan thread stays in plan mode until you pass another mode. [Continue a thread](docs/workflows.en.md#threads-and-continuing-one).

### The result document

Use `show` for the full transcript. Use `verify` to run a trusted project check independently of the model turn. [Result shapes](docs/result.en.md) · [Project verification](docs/workflows.en.md#verify-the-project-after-a-turn).

<a name="exit-codes"></a><a name="default-behavior-without-a-person-present"></a>
<a name="goal"></a><a name="how-it-works"></a>
<a name="models-and-reasoning-levels"></a><a name="accounts"></a>
<a name="threads-and-continuing-one"></a><a name="subagents"></a>
<a name="configuration"></a><a name="known-limits"></a>
<a name="troubleshooting"></a><a name="development"></a>
<a name="use-as-a-node-library"></a>

## Documentation

| Guide | What it covers |
|---|---|
| [Workflows](docs/workflows.en.md) · [中文](docs/workflows.md) | Install, run, watch, interact, continue, and verify |
| [CLI reference](docs/cli.en.md) · [中文](docs/cli.md) | Commands, flags, environment variables, and exit codes |
| [Result reference](docs/result.en.md) · [中文](docs/result.md) | JSON, watch and status, transcripts, and run files |
| [Unattended and interactive policy](docs/unattended.en.md) · [中文](docs/unattended.md) | Approvals, sandbox, model, accounts, and plan mode |
| [Troubleshooting](docs/troubleshooting.en.md) · [中文](docs/troubleshooting.md) | Errors, diagnostics, and known limits |
| [Development and Node library](docs/development.en.md) · [中文](docs/development.md) | Library API and fake-server tests |
| [Protocol notes and historical measurements (Chinese)](docs/protocol.md) | App-server internals and versioned evidence |

[Agent skill (English)](skills/codex-bridge/SKILL.md) · [Sibling project zcode-bridge](https://github.com/terryso/zcode-bridge)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
