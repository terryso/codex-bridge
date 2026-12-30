# Development and Node library

[中文](development.md)

## How it works

The Codex desktop app uses JSON-RPC 2.0 over stdio to talk to `codex app-server`. The bridge takes the host's role and starts the same executable. Codex runs the task with its own configuration and login. The bridge neither edits Codex nor writes its private database or session files. It reads threads through the protocol. Codex saves threads.

```
run or start
  validate request, locate Codex, snapshot workspace
codex app-server (JSON-RPC 2.0 over stdio)
  initialize, initialized, account/read with both token flags false
  thread/start or thread/resume with explicit approval policy and sandbox
  turn/start, notifications, replies to server requests, turn/completed
  close stdin and finish the app-server
bridge
  compare workspace, convert items, produce result
CLI
  save run files and print one JSON result
```

The app-server asks the host for approvals and answers. Unsupported methods get a JSON-RPC error and go into `hostRequestsNotServed`. See the [approval policy](unattended.en.md). The app-server loads its own login. The bridge neither reads `auth.json` nor supplies credentials. Account identifiers must stay out of results, events, errors, logs, and wire records.

The first workspace scan precedes the turn. The second follows app-server shutdown to avoid reading files while tools are still writing. The bridge emits `session` after opening the thread, when it knows the mode. A resumed plan thread can require a new app-server so the first resume in that process uses read-only settings. [Protocol and real-run history (Chinese)](protocol.md).

The launcher, run records, and CLI code originated in [zcode-bridge](https://github.com/terryso/zcode-bridge). The sibling tools share commands, exit codes, and result fields where their protocols provide the same capabilities. See [NOTICE](../NOTICE) for attribution.

## Tests

```bash
npm test
node --test test/unit/driver.test.js
CODEX_BRIDGE_E2E=1 npm run test:e2e
```

Use `npm test` for development. It runs the unit directory against the fake app-server. A bare `node --test` can discover the fixture itself, which waits for input. The end-to-end command is opt-in and runs real Codex tasks sequentially on a logged-in machine. It uses the account's quota and leaves threads in Codex. Without the environment switch, the end-to-end group is skipped. It tests the real launcher with only Node's directory, `/usr/bin`, and `/bin` on PATH, the user's home for Codex, and temporary bridge and work directories.

The historical suite had 16 end-to-end cases and started 17 real turns in a full run, taking about 3 minutes on Codex 0.177.1. The historical unit suite took about 21 seconds. These are observations from 2026-12-12, not current timings. [Case inventory, historical logs, and fixture scenarios (Chinese)](development.md#测试).

## Fake app-server

`test/fixtures/fake-codex.mjs` implements the protocol shapes used in tests, without model calls or network. The actual bridge talks to it over pipes. The fake derives frame shapes from measured Codex 0.171.0 and 0.177.1 runs and generated types. Extend the fixture if you need another scenario.

Call `test/fixtures/insist-on-fake.mjs` with `insistOnFake(env)` as the first executable action in any development script that can start the bridge. Pass the same environment the launcher, `main()`, `executeTask`, or the driver will read.

```js
import { insistOnFake } from "../test/fixtures/insist-on-fake.mjs";
insistOnFake(env);
```

The guard requires `CODEX_BRIDGE_CODEX` to name the fixture, an isolated home or `CODEX_BRIDGE_HOME`, and no `CODEX_BRIDGE_E2E=1`. The fake has discovery priority. `test/unit/guard.test.js` checks actual binary selection. Keep the fake home, records, and workspace temporary. This guard was added after a scratch script used the real desktop binary on 2026-12-12.

Interactive control shares the owner path for `run` and `start`. The owner uses a `0700` directory and a `0600` Unix socket. IPC accepts one JSON line per connection, at most 64 KiB, within 8 seconds. Same-user processes share its trust boundary. Use `status` for live pending data. Worker lifecycle state and launch metadata are written separately. [Implementation details and fixture inventory (Chinese)](development.md#假-app-server).

## Protocol types and evidence

Generate bindings with the Codex version under investigation. Generate with experimental fields to see `turn/start.collaborationMode`; the bridge declares `experimentalApi: true`.

```bash
codex app-server generate-ts --out <dir>
codex app-server generate-ts --out <dir> --experimental
diff -r <old-dir> <new-dir>
```

The generated types are local, not stored in this repository. 0.171.0 and 0.177.1 were measured on 2026-12-12. [Version-specific type counts and source notes (Chinese)](protocol.md#12-版本差异).

Use `npm test` for development and reserve real tasks for explicitly intended tests. For a real measurement, use one small task, record its Codex version, settings and outcome, and cite the relevant frames in the [protocol record (Chinese)](protocol.md#14-实测记录). Keep machine-specific paths and account identifiers out of docs and records. Record frame logs and decisions locally under `.audit/`, which is ignored by Git. Distinguish real observations, source-only findings, and fake-server coverage. When source and a real observation disagree, record the difference in the protocol notes. [Evidence procedure and file map (Chinese)](development.md#记录一次实测).

## Repository contracts

- Keep the README pair and the translated references in sync. Update both result field tables when `RESULT_SCHEMA` changes. `test/unit/readme.test.js` checks the paired structures, result samples, fields, CLI options, environment variables, exit codes, and links.
- Keep progress on stderr and stdout to a single JSON document for task and status commands. Help, version, and plain-text logs are CLI exceptions.
- Handle new reverse methods explicitly in `src/codex/host.js`, or report them in `hostRequestsNotServed`. Document defaults that decide a request on the caller's behalf.
- Only use `account/read` with `includeToken: false` and `refreshToken: false`. Diagnostics expose field names and shapes. Add account-identifier regression coverage when changing the account path.
- Explain why a comment is needed. Keep evidence with the behavior it documents. See [AGENTS.md](../AGENTS.md).

## Use as a Node library

The package is not published to npm. To use the name in another project, install it from the checkout: run `npm install <checkout directory>` in that project. It writes `codex-bridge` as a `file:` dependency and links `node_modules` to the checkout. Measured on 2026-12-12: after that, `import { runTask } from "codex-bridge"` works, `node_modules/.bin/codex-bridge` works too, and nothing was written into the checkout.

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

The options `--interactive` and `--interaction-timeout` are for the CLI. The library uses `onPermission` and `onUserInput` for approvals and questions.

`runTask(object, options)` returns a Promise. The result has `transcript` and omits the CLI's `files`. Without a caller-supplied run ID, `runId` is null. The library writes no run records. One call waits for one turn.

| Request field | Description |
|---|---|
| `text` | Required prompt |
| `cwd` | Working directory, defaults to `process.cwd()` |
| `sessionId` | Resume this thread using the ID from an earlier result |
| `mode` | `guarded`, `build`, `edit`, `yolo`, or `plan`. Without it, use guarded settings unless a resumed thread is in plan mode |
| `model` | Codex model ID |
| `thoughtLevel` | A reasoning level the model accepts |
| `permissionPolicy` | `allow` or `deny`, default `allow` |
| `approvalsReviewer` | `user`, `auto_review`, or `guardian_subagent`. Omit to use Codex's configuration |
| `onPermission` | `async (request) => "allow" \| "deny"`. See the [request fields](unattended.en.md#approval-requests-and---permission-policy) |
| `onUserInput` | `async ({ threadId, questions, isBlocking }) => { answers }`. Default is an empty answer |
| `timeoutMs` | Stop after this many milliseconds. Zero or omitted means no task limit |
| `recordWire` | If true, `onEvent` receives redacted `wire` events for each frame |
| `signal` | `AbortSignal`. Abort to stop the turn. If the turn has already ended, the result keeps its own outcome |
| `onEvent` | `(type, data) => void`, for events such as `session`, `tool.start`, `tool.end`, and `text.delta` |
| `runId` | Copied as supplied without shape validation |

| Option | Description |
|---|---|
| `env` | Environment for app-server and binary discovery, defaults to `process.env` |
| `home` | Home for Codex discovery, defaults to `os.homedir()` |
| `onEvent`, `signal` | Accepted here or on the request object |
| `io` | Test overrides for `locate`, `snapshot`, `diff`, and `stopGraceMs` |

Errors outside the turn throw `BridgeError`. Check `kind` for `usage`, `environment`, `resume-failed`, `spawn`, `protocol`, `timeout`, `write`, or `agent-exit`. A failed turn returns the regular result shape with `ok: false` and `error`.

The entry point also exports `executeTask`, `validateRequest`, `diagnose`, `fetchSessions`, `VERSION`, `MODES`, `BridgeError`, `AppServerClient`, `LineSplitter`, `RESULT_SCHEMA`, `EXIT`, `classifyOutcome`, `errorDocument`, `RunStore`, `bridgeHome`, `connectAppServer`, `startAppServer`, `openThread`, `runTurn`, `interruptTurn`, `readAccount`, `listModels`, `listThreads`, `withoutAccountIdentifiers`, `CLIENT_NAME`, `DEFAULT_MODE`, `createHostPolicy`, `permissionWarnings`, `locateCodex`, `inspectEnvironment`, `snapshotWorktree`, and `diffWorktree`.

The package's `exports` points to `src/index.js`.
