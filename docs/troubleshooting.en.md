# Troubleshooting and known limits

[中文](troubleshooting.md)

The JSON below comes from the launcher and the fake app-server, with placeholder paths. [Result examples](result.en.md#where-the-examples-come-from).

## Where to look first

1. Read the exit code. For `run` and `wait`, 0 reports a completed turn. Check whether the requested work happened.
2. Look up `error.kind` for errors outside a turn, or `error.code` for errors in a turn.
3. Read `hint` and `error.message`.
4. Inspect `warnings`, `permissions[]`, and `questions[]`, particularly if a completed turn left work undone.

## Exit codes and error kinds

| Exit | `error.kind` | When it occurs | What to do |
|---|---|---|---|
| `0` | None | The turn completed. It can contain declined actions or unanswered questions | Read `warnings` and compare `toolCalls` and `fileChanges` with the task |
| `1` | No kind | The turn failed and `error.code` comes from Codex | Read `error.message` and look up the code below |
| `1` | `resume-failed` | Codex could not resume `--session`, for example `-32600` with `no rollout found for thread id …` | Find the ID with `sessions` |
| `1` | `agent-exit` | The server exited before the turn ended or before replying | Read the last 40 app-server stderr lines in `error.message` where available and run `doctor` |
| `1` | `spawn` | The executable could not start or exited before the handshake | Run `doctor` |
| `1` | `protocol` | A server request failed or it omitted the thread or turn ID | Read its error text and JSON-RPC code. See the [protocol errors (Chinese)](protocol.md#10-错误) |
| `1` | `write` | The bridge could not write to the server | Diagnose with `doctor` if it repeats. Check the running state before trying again |
| `1` | `worker-lost` | The worker disappeared without a result | Read `files.log` and see which work remains before starting another turn |
| `1` | `bridge` | A record cannot be read, or `stop` finds neither a running task nor a result | Read the file or run named in `error.message` |
| `2` | `usage` | Invalid arguments, directory, or task text | Read `error.message` and `codex-bridge --help`. `run` and `start` validate first |
| `3` | `environment` | Codex was not found or the background worker could not start | Run `doctor` |
| `4` | `timeout` | A `wait` query expired, or the app-server did not answer a bridge request within 120 seconds | Check `hint`. Call `wait` again for a query expiry. Run `doctor` for an app-server timeout |
| `4` | No kind | The task or blocking request timed out | Read the available `response`. For a task timeout, raise `--timeout` if appropriate. For a shell timeout, use `start` and `wait` |
| `5` | No kind | A task was stopped, for example by `stop`, Ctrl-C, or SIGTERM | Read the partial result |
| `5` | `stopped` | Worker exited without a result after a stop, or `stop` waited 30 seconds and used `SIGKILL` | Read `files.log` |
| `6` | `run-not-found` | Invalid or unknown run ID, such as `../x` | Use `list` and check the ID format in `error.message` |
| `127` | No JSON | The launcher could not find Node.js 20 or later | Install Node.js or set `CODEX_BRIDGE_NODE`. Read stderr |

`--help`, `--version`, and `log` have plain-text output. The launcher prints only a stderr line if Node is missing. Other commands print one JSON document on stdout. Errors also print a short `codex-bridge: error: …` line on stderr.

The first example fails before recording the request. The second fails after recording it and includes `runId` and `files`.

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

## A failed model turn

A failed turn returns exit 1 with `state: "failed"`, `ok: false`, and `resultType: "failed"`. `error` contains `message`, `code`, and `data` when available. The result keeps available tool calls, measured file changes, usage, and warnings.

| `error.code` | Meaning and response | Evidence |
|---|---|---|
| `modelNotFound` | This binary lacks the model. Run `doctor` and choose a model from its list, or update the executable selected by `CODEX_BRIDGE_CODEX` | 0.171.0, `m1.ndjson` |
| `usageLimitExceeded` | Quota is exhausted and Codex does not retry. Wait until quota resets. The bridge does not read the reset time, and its presence in the Codex error is unconfirmed | Source only |
| `rateLimitExceeded` | Codex reached a rate limit after retries. Reduce concurrency. Look for `Codex is retrying after an error:` in `warnings` | Source only |
| `contextWindowExceeded` | The thread exceeded its context. Open a new thread. The server does not retry this error | Source only |
| `httpConnectionFailed`, `responseStreamConnectionFailed`, `responseTooManyFailedAttempts` | Codex could not reach the model service. Check the network and proxy. The bridge passes the environment through | Source only |
| `unauthorized` | Sign in to Codex again | Source only |
| `sandboxError` | Read `response` for the model's report of the sandbox error | Source only |

An object-valued Codex code appears as a JSON string, for example `{"httpConnectionFailed":{"httpStatusCode":502}}`.

## Exit 0 with incomplete work

| Case | Where to look | What to do |
|---|---|---|
| Command or patch declined | `permissions[]` has `decision: "deny"`. The unattended warning names each refused call | The model may stop after a refusal because it receives no reason. Put the reason in the prompt if it should try another approach. Use interactive control or library `onPermission` for a person to decide |
| Codex reviewer declined | `decidedBy: "codex:auto_review"` and a reviewer warning if reported | Pass `--approvals-reviewer user` when the host should review eligible requests. See [reviewer scope](unattended.en.md#codex-reviewers) |
| The model asked a question | `questions[]` shows its disposition | Use `answer` for an active interactive item. Follow up by `--session` after an ordinary completed turn, or use authorized `continue` for a deferred question |
| Tool unavailable | `hostRequestsNotServed` or a `Codex's reason` warning | See [unsupported requests](unattended.en.md#unsupported-requests). MCP tools come from your Codex configuration |

## Background runs

`start` launches a worker with its own app-server. The worker can continue after the launching shell exits.

- `wait <runId>` prints the same task result as `run` with the task exit code. Omitting the ID selects the latest run. `wait --timeout S` exits 4 with `error.kind: "timeout"` if the query expires. The task continues. Default 0 waits indefinitely.
- `stop <runId>` sends SIGTERM to the verified task process. If the turn stops, the task returns `stopped` and exit 5. If it has already completed, `stop` prints its own result. A stop or timeout arriving while the bridge finishes a completed turn likewise preserves its outcome.
- If the run has no result and its process is gone or the PID belongs to another process, `stop` sends no signal. It records a failure and returns a bridge error. `wait` reports `worker-lost` and points to `worker.log` for a disappeared worker without a result.
- If a worker does not stop after 30 seconds, `stop` sends SIGKILL and waits up to 2 more seconds. It prints any result the worker wrote during the wait, or reports `stopped` and exit 5. See `STOP_GRACE_MS` and `KILL_WAIT_MS` in `src/cli.js`. A foreground `run` also handles SIGINT (Ctrl-C) and SIGTERM.
- Process identity uses the command line from `/bin/ps`. A worker's command line ends in the worker file and run ID. A foreground process sets its name to include the ID. Another installation can identify the same run. Without `/bin/ps`, inspecting a live run can fail (source behavior, untested on such systems).

## Run records

Use `status <runId>` for the latest 15 progress lines and current state, `log <runId>` for plain-text progress, and `show <runId>` for the result and transcript. Interactive runs omit app-server stderr and retain only wire metadata. [Run files](result.en.md#run-files).

For interactive controls, check the run ID, system user, `CODEX_BRIDGE_HOME`, `controlActive`, `/bin/ps` access, and Unix socket access. `steer-unsupported` means the server does not support the method. `steer-rejected` means it rejected the request. `ack-mismatch`, `delivery-unknown`, and a lost connection leave delivery or adoption uncertain. Avoid automatic replay. These active-turn control checks are based on source and fake tests. Real completed-turn continuation evidence is linked from the [workflow](workflows.en.md#interacting-during-a-turn).

- Finished records are retained for 14 days by default. An unfinished record stays even after its worker is gone. `wait` or `stop` can record that failure so ordinary retention applies.
- If `status.json` cannot be read as an object, `status`, `show`, `stop`, `wait`, and `log --follow` report the file with a bridge error and exit 1.
- If a finished record has unreadable `result.json`, `wait` reports the error and `log --follow` exits 1 after reporting it.
- An invalid run ID returns `run-not-found` and exit 6 before the bridge uses it to form a path.

## The doctor report

`doctor` prints one JSON document and exits 0 if healthy, or 3 if it reports a problem.

| Field | Contents |
|---|---|
| `ok` | Whether a problem was found |
| `bridge` | `version`, `node`, `nodePath`, and `runsDir` |
| `environment` | Located Codex (`found`, `bin`, `source`, `version`, and `app`), `candidates` with `--version` results, `codexHome`, and `problems`. A candidate that cannot answer has a null version |
| `probe` | `ok`, `durationMs`, `handshake`, `account` (kind and plan), and `model` (default and offered models). Null with `--no-probe` |
| `problems` | Each entry has `message` and `fix` |

A candidate that fails `--version` is skipped. Another usable candidate can make the check pass. The default probe starts an app-server, checks the handshake and login, and opens a non-persistent thread to compare its default model against the model list. On 0.171.0 an older binary could handshake despite lacking the configured model. The probe calls no model. `--no-probe` skips the app-server probe and still checks candidate versions.

The account report has `authMode`, `planType`, and `requiresOpenaiAuth`, with no email or account ID.

## Common symptoms

| Symptom | What to do |
|---|---|
| `command not found: codex-bridge` | Use the checkout's full launcher path or [create a symlink on PATH](workflows.en.md#install) |
| Exit 127 with `no Node.js runtime found` | Install Node.js 20 or newer, or set `CODEX_BRIDGE_NODE` |
| Exit 3 with `Codex was not found` | Install the desktop app or CLI, or set `CODEX_BRIDGE_CODEX` |
| `spawn` or `agent-exit` | Read the error and run `doctor` to check the candidate |
| `modelNotFound` or `resume-failed` | Use `doctor` for the model and `sessions` for the thread ID |
| Exit 0 with an unfinished step | Read `response`, `warnings`, `permissions[]`, and `questions[]` |
| Resume produced only a plan | Pass a non-plan `--mode` to exit plan mode |
| Resume unexpectedly uses a different sandbox | Pass the previous mode explicitly. A regular resume without `--mode` uses guarded settings. For a plan, use `--mode plan` |
| Reviewer warning | `permissions[]` includes decisions the bridge saw. The user reviewer routes eligible requests to the host |
| Exit 4 with a partial answer | Read `response` before deciding to increase the task timeout. Use `start` and `wait` if the shell cannot wait |
| `wait` exits 4 while the task still runs | Call `wait` again. Omit its query timeout to wait indefinitely |
| `worker-lost` or a stale `running` entry | Check the log, and use `wait` or `stop` to settle the record |
| Exit 2 with `has words on both sides of the option` | Quote the whole prompt, use `--file`, or put the options first |
| Prompt shortened despite exit 0 | An option with a value consumed the next word. In a fake test, `run fix the --thought-level handling` sent only `fix the`. Quote the prompt or use `--file` |
| `--limit expects an integer between 1 and 1000` | Pass an integer in range for `--limit` or `--tail`. `--limit` defaults to 50 |
| Exit 6 | Find the run ID with `list` |
| JSON mixed with other output | Capture the bridge's stdout alone. Progress goes to stderr |
| First warning says the directory is outside Git | The bridge walks the workspace and skips `.git`, `node_modules`, `.hg`, and `.svn`. Run inside Git to use its file list |

## Known limits

1. The protocol was exercised on Codex 0.177.1 and 0.171.0 with a read-only probe on 0.174.0-alpha.17. Their handshake responses had the same four keys. The completed-turn async continuation was later observed on 0.180.0-alpha.5.1. Run `doctor` and `npm test` after an upgrade.
2. Tests verified macOS. Bundle discovery follows the macOS layout. Source also enables discovery on Linux. Other platforms were untested.
3. Codex 0.177.1 ran a command with an explicit allow rule outside the sandbox with network and no approval request. Local rule files affect the workspace boundary.
4. The initial real logs saw three reverse RPCs, all command approval. Patch approval, permission requests, blocking input, MCP forms, dynamic tools, token refresh, and attestation have source or fake coverage.
5. The notifications that reach the host when `auto_review` decides remain unverified. The historically measured command followed an allow rule.
6. Child agent telemetry comes from observations on the parent and metadata probes. Whether the parent turn waits for children remains unconfirmed. `subagentUsage` and `toolCalls[].agentType` are always null.
7. Measured plan turns used the read-only sandbox without attempting writes. Enforcement against an attempted write was not tested on its own.
8. Setting policy and sandbox on resume persisted both on 0.177.1. Persistence of model and reviewer overrides, setting just one of policy and sandbox, and concurrent use of one thread remain unverified.
9. Codex saves the task's thread. `sessions` lists threads. Whether the desktop lists externally started threads remains unconfirmed. Source gives no guarantee for concurrent app-server writes to one Codex home.
10. `doctor` checks handshake, login, and the default model. It does not check an arbitrary reasoning level or MCP reachability.
11. The bridge does not read or wait for quota. Source describes an exhausted turn failing with exit 1.
12. The 0.171.0 file creation and execution sample used 67,630 tokens and 10,977 ms. No output from the similar 0.177.1 run remains for quoting. Real tasks use your Codex quota.
13. Environment variables pass through, including any injected into a Codex terminal. Calling the bridge inside such a terminal was untested.
14. Resuming a plan thread without `--mode` starts an extra app-server. The extra time is unmeasured. [Plan mode](unattended.en.md#plan-mode-persists-in-the-thread).
15. Watch, scoped stat-only approval, and terminal approval wait times have bridge source and fake-test evidence. No real hit-rate or timing measurement was done. [Historical protocol evidence (Chinese)](protocol.md).
