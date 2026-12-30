# 开发

[English](development.en.md)

## 测试

```bash
npm test                              # 单元测试：不启动 Codex、不调模型，约 21 秒
CODEX_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 Codex 任务，消耗 ChatGPT 套餐的额度
node --test test/unit/driver.test.js  # 只跑一个文件
```

单元测试不启动 Codex、不调模型。2026-12-12 实测，整套 227 个用例全部通过，连跑三次分别用了 21.5、21.5、21.7 秒。时长取决于最慢的 `cli.test.js`：node 把每个文件放在自己的进程里并行跑，那一个文件自己就要约 20 秒，因为它几十次启动真实的 `bin/codex-bridge`，每次是一个 `sh` 加一个 Node，并且等真实的计时器。

| 文件 | 测的是什么 | 怎么测 |
|---|---|---|
| `bridge.test.js` | 一次任务从头到尾 | 真实的 `executeTask`，真实的 `src/worktree.js`，假 app-server，真实的管道 |
| `cli.test.js` | 命令行：stdout、stderr、退出码、运行目录、后台运行、记录损坏时的表现 | 真实的 `bin/codex-bridge`，在干净的环境里：`PATH=/usr/bin:/bin`，没有 Node，启动脚本由 `CODEX_BRIDGE_NODE` 告知 Node 在哪里 |
| `interactive.test.js` | 交互 CLI 的并发、回执、超时、失去进程及脱敏 | 真实启动脚本，临时目录，假 app-server，需要 Unix socket 和 `/bin/ps` |
| `control-socket.test.js`、`turn-control.test.js` | 通道权限、大小限制、撤销、原始请求 id 和异常写入 | 本机 Unix socket 和内存中的请求状态 |
| `driver.test.js` | `src/codex/driver.js`：握手、开线程和续接、一轮、中止与超时、Codex 自己的警告 | 假 app-server |
| `host.test.js` | `src/codex/host.js`：五种请求的应答，`permissions[]` 的记录，`warnings` 的汇总 | 直接调用，不需要 app-server |
| `protocol.test.js` | `src/protocol.js`：分帧、请求与应答、反向请求、进程退出 | 自带一个用 `-e` 交给 node 的小假服务 |
| `worktree.test.js` | `src/worktree.js`：改动的文件和行数 | 临时目录和临时 git 仓库 |
| `locate.test.js` | `src/codex/locate.js`：候选的顺序和版本 | 用替身代替磁盘和 PATH |
| `store.test.js` | `src/runs.js` 和 `src/reporter.js` | 临时目录 |
| `core.test.js` | `src/args.js` 和 `src/result.js` | 纯函数 |
| `guard.test.js` | `insistOnFake`：哪些环境被拒绝，被接受的环境选中的确实是假 app-server | 临时目录，真实的 `locateCodex`，不启动 app-server |
| `readme.test.js` | 两份 README 的入口、中英文参考页的契约及文档 JSON 示例是否与程序一致 | 读文档，并且对假 app-server 跑任务 |

跑单元测试要带上目录，`npm test` 已经带了。不带目录的 `node --test` 按默认模式把 `test/fixtures/fake-codex.mjs` 也当成测试文件执行，而假 app-server 是一个等 stdin 的服务，于是整个运行不结束。2026-12-12 在仓库的一份副本上实测过（Node 26.12.1）：六秒之后它停在 `test/fixtures/fake-codex.mjs` 上。

端到端测试在 `test/e2e/` 下，文件是 `bridge.e2e.test.js`。它调用真实的 `bin/codex-bridge`，启动真实的 Codex 任务，消耗 ChatGPT 套餐的额度，并且留下真实的线程。它需要一台装了 Codex 并且登录过的机器。不设 `CODEX_BRIDGE_E2E=1` 时整组跳过，所以 `npm test` 不会碰到它。用例一个接一个地跑（`npm run test:e2e` 带 `--test-concurrency=1`）。

2026-12-12 在 Codex 0.177.1（桌面 app 自带）上跑过三次完整运行，各用了 163 到 184 秒，只有第三次整组通过：第一次 168 秒，16 个里过了 11 个（`.audit/e2e/e2e-real-1.log`）；第二次 163 秒，过了 15 个（`e2e-real-3.log`）；第三次 184 秒，16 个全过（`e2e-real-5.log`）。一次完整运行启动 17 次真实任务，这个数字是把文件里启动任务的调用数出来的。每次调用都在干净的环境里：`PATH` 只有 Node.js 所在的目录、`/usr/bin` 和 `/bin`，家目录是用户的（Codex 的登录和配置在那里），桥接的目录和工作目录各是临时目录下的一个。

16 个用例依次是：

1. `doctor` 在干净的环境里通过，不留线程。
2. `run`：新线程执行一个带工具的任务，返回一份结构化的结果。
3. `run --session`：后一个进程续接同一条线程，上下文还在。
4. plan 模式：计划就是回答，plan 留在线程上，带一个别的模式才结束。
5. `start`、`status`、`log`、`wait`：任务在后台跑，启动它的进程退出后还在跑。
6. `stop`：这一轮以 cancelled 结束，正在跑的命令被中断，进程消失。
7. `start` 之后马上 `stop`：落在这一轮开始之前的停止被照办。
8. `run` 在自己的进程里跑的任务，`status` 和 `wait` 看得到，`stop` 停得下。
9. `run --timeout`：跑得太久的任务被停，报成超时。
10. `build` 模式、桥接当审查者：被拒绝的审批被记录，这一轮继续；`allow` 批准它。
11. `yolo`：没有沙箱也没有审批，结果如实说。
12. `--quiet`、`--compact`、`--record-wire`：stdout 一行，stderr 没有，任何记录里没有账号。
13. 任务来自文件或 stdin，`--thought-level` 到了这一轮。
14. `sessions` 列出这些测试建的线程。
15. 用法错误和环境错误被报出来，不调用模型。
16. 一个不是 app-server 的二进制：`doctor` 以退出码 `3` 结束并说明原因，一次运行以 `spawn` 失败。

## 假 app-server

`test/fixtures/fake-codex.mjs` 讲与 `codex app-server` 同一套 JSON-RPC 协议，不调用模型，也不联网，所以真实的驱动（`src/codex/`）跑在真实的管道上。报文的顺序和形状照着实测的记录（Codex 0.171.0 和 0.177.1）和生成的类型文件写。

```bash
node test/fixtures/fake-codex.mjs --version      # 打印 codex-cli 0.0.0-fake
node test/fixtures/fake-codex.mjs app-server     # 在 stdout 上服务这个协议
```

一轮的场景由任务文本的第一个词选，写作 `scenario:<名字>`，后面跟着这个场景的参数。别的文本跑 `echo`。场景的权威清单在这个文件的开头，下面是它测评时的样子：

| 场景 | 做什么 |
|---|---|
| `echo` | 一条中间消息和一条最终消息，两次用量更新 |
| `tools` | 驱动认识的每一种条目各一个，然后一条最终消息 |
| `file <name>` | 一条 `commandExecution` 在线程的工作目录里建 `<name>`，然后一条最终消息。副作用是真的 |
| `approval [<reason>\|]<command>` | 一条命令等着 `item/commandExecution/requestApproval`。`accept` 时它 `completed`，`decline` 时它 `declined`，没有输出也没有退出码 |
| `file-change-approval` | 一个 `fileChange` 条目等着 `item/fileChange/requestApproval` |
| `permissions` | 模型申请更多权限：`item/permissions/requestApproval` |
| `user-input` | `item/tool/requestUserInput`，两个问题，`isBlocking` 是 `true` |
| `probe` | 合成的 macOS 产物检查审批，可模拟参数不一致、重复请求和撤销。假服务不执行命令 |
| `secret-input`、`parallel [cancel\|overlap]` | 秘密问题，或在同一批帧中交错出现的审批、提问和撤销。`overlap` 同时发起两项审批，其中一项重复发送。合成场景，真实未实测 |
| `steer [reject\|unsupported\|mismatch\|late\|no-ack\|exit]` | 追加输入的成功回执、拒绝、不支持、错轮次、结束后回执、无回执或进程退出。合成场景，真实未实测 |
| `async-question [<ms>]` | 一条带 `questions` 的异步消息，一个 `sleep` 条目，然后是最终消息 |
| `plan [<text>]` | 两次用量更新，一个 `plan` 条目，没有最终消息。线程在 plan 模式里时，每一轮都跑这个场景，不管文本是什么 |
| `fail [<object>]` | 警告、配置警告、一个不重试的错误，这一轮 `failed`。参数是 `object` 时 `codexErrorInfo` 是一个对象，并且带细节 |
| `retry` | 一个会重试的错误，然后三次用量更新，`completed` |
| `noise` | 属于别的轮次和别的线程的条目、用量和错误，然后 `echo` |
| `auto-review <approved\|denied\|timedOut>` | `item/autoApprovalReview/completed` 决定一条命令。没有结论时问桥接 |
| `unknown-request [<method>]` | 服务端发一个桥接不实现的请求，默认是 `item/tool/call` |
| `hang` | 一条命令跑到 `turn/interrupt` 为止。这一轮以 `interrupted` 结束，那个条目没有 `item/completed` |
| `hang-message [bare]`、`hang-tail`、`hang-question` | 同 `hang`，但被中断时一条回答还在到，或者问题还没有人回答 |
| `burst` | 同 `echo`，但 `turn/start` 的应答和到第一个停顿之前的帧一次写出，桥接在一个块里读到它们 |
| `slow-turn <ms>`、`slow-start <ms>` | `turn/start` 或者 `thread/start` 过了 `<ms>` 才应答，让一个中止落在中间 |
| `finish-first` | 同 `hang`，但这一轮恰好在中断到达时结束，中断得到 `-32600` |
| `ignore-stop`、`fail-stop` | `turn/interrupt` 没有被理会，或者被回了一个错误：一个不再好好回应的服务端 |
| `exit` | 进程在一轮中间以退出码 `7` 退出 |
| `resume-missing` | 续接一个假 app-server 没有开过的线程，得到 `-32600` `no rollout found for thread id …` |

用环境变量控制它：

| 变量 | 作用 |
|---|---|
| `FAKE_CODEX_LOG` | 一个文件。假 app-server 收到的每一条消息追加在里面，一行一个 JSON。测试由此看桥接发了什么 |
| `FAKE_CODEX_ACCOUNT` | `<email>,<userId>`：两个哨兵，`account/updated` 和 `account/read` 把它们当作邮箱和用户 id 带出来。测试断言它们到不了任何事件和记录 |
| `FAKE_CODEX_STATE` | 一个文件。在这里开过的线程追加在里面，后面的进程据此续接。续接按 protocol.md §9 的实测来做：给的设置写回线程，同一进程里只有第一次续接生效，不带沙箱的续接不把线程自己的沙箱还给它 |
| `FAKE_CODEX_SETTINGS` | 一个 JSON 对象。设了之后，每次 `thread/start` 和 `thread/resume` 的应答都按它报告审批策略和沙箱，不管请求的是什么。给一个用别的词报告设置的 Codex 用 |
| `FAKE_CODEX_THREADS` | 除了自己的线程，`thread/list` 再列出几个，旧的在前 |
| `FAKE_CODEX_MODELS` | 再多给几个模型，让列表分页 |
| `FAKE_CODEX_STDERR` | 任意值：启动时往 stderr 写两行，像真实的服务端那样 |
| `FAKE_CODEX_PIDFILE` | 一个文件。启动时把自己的进程 id 写进去，测试由此看每一个 app-server 退出 |
| `FAKE_CODEX_SCENARIO` | `scenario:<名字> <参数>`，给一个在任务文本存在之前就生效的场景用，也就是 `slow-start` 和 `resume-missing` |

给它加场景，不要另写一个夹具。新场景的依据写在文件开头的清单里：哪一份实测记录，或者注明没有实测过。

假 app-server 对要令牌的 `account/read` 直接拒绝，回 `-32600`。桥接只许不带令牌地问。

### 交互控制的实现

按源码和假服务测试，`src/owner.js` 为 `run` 与 `start` 的 worker 共用入口。`src/control-socket.js` 在有粘滞位的 `/tmp` 下独占创建 `0700` 目录和 `0600` Unix socket，客户端发送前检查所有权和文件类型。每条连接只收一行 JSON，最多 64 KiB，限时 8 秒。调用端不写入答案文件，不传认证令牌。相同系统用户下的进程属于同一个信任范围。

`src/codex/driver.js` 在得知轮次 id 前按顺序暂存通知和控制请求。`src/codex/interactive.js` 将本地问题和审批 id 绑定到该轮次内的原始请求。在等待管道写入前先从待办中移除，避免两个调用方都成功。管道写入失败或超时会请求中断。轮次结束时同步撤销还没收到回执的追加请求。状态文件的写入者只有运行进程，启动进程另写 `launcher.json`，避免用旧快照覆盖等待状态。实际待办以 `status` 的实时查询为准。

### 自己写的脚本先过一道检查

任何会以某种方式启动桥接的脚本，第一行先调用 `test/fixtures/insist-on-fake.mjs` 的 `insistOnFake(env)`，传入桥接将要读取的那个环境对象。不论是启动 `bin/codex-bridge`，还是在进程内调用 `main()`、`executeTask` 或驱动函数，也不论只跑一次还是循环，都要调。它检查三件事，有一件不对就抛错：

- `CODEX_BRIDGE_CODEX` 指向的是假 app-server。这样的环境里查找先选中它，别的 Codex 起不来。
- `HOME` 不是真实的家目录，或者设了 `CODEX_BRIDGE_HOME`，运行记录不会写进用户的登记处。
- 环境里没有 `CODEX_BRIDGE_E2E=1`，那是端到端测试的开关。

```js
import { insistOnFake } from "../test/fixtures/insist-on-fake.mjs";
insistOnFake(env); // the environment the bridge will read
```

为什么要它：2026-12-12 有一个临时脚本在进程内调用 `main()`，复制了环境却没有给沙箱设 `HOME`，查找找到了桌面 app 的 Codex，真的启动了一轮任务。`AGENTS.md` 里的规则没有拦住它，所以现在由代码来拦。`test/unit/guard.test.js` 守着这道检查，并用真实的 `locateCodex` 证明被接受的环境选中的是假 app-server。

## 一次任务的流程

Codex 桌面 app 启动 `codex app-server`，用 app-server 协议（JSON-RPC 2.0，stdio）和它说话。app-server 在运行中会反过来请求 host，例如请求批准一条命令、向用户提问。codex-bridge 做的是 host 这一半。它启动同一个二进制，所以跑的是真正的 Codex，用的是你本机 `~/.codex` 里的配置和登录态。

```
codex-bridge run / start
  │  检查请求                                       src/args.js  src/bridge.js
  │  找 codex 二进制，问它的 --version               src/codex/locate.js
  │  给工作目录拍一份快照                            src/worktree.js
  ▼
codex app-server（<codex> app-server，JSON-RPC 2.0 over stdio）   src/protocol.js
  │  initialize（experimentalApi）→ initialized      src/codex/driver.js
  │  account/read，两个标志都是 false                 src/codex/driver.js
  │  thread/start 或 thread/resume（总是带审批策略和沙箱）      src/codex/driver.js
  │    续接的线程在 plan 模式里而没有给模式：关掉它，换一个按 plan 的设置再续接一次
  │  turn/start 发送任务
  │  一边收通知，一边应答反向请求                       src/codex/driver.js  src/codex/host.js
  │  turn/completed
  │  关闭 stdin，app-server 退出                      src/protocol.js
  ▼
再量一次工作目录，条目变成字段，结果文档              src/worktree.js  src/codex/items.js  src/bridge.js
  │
  ▼  命令行：写 result.json 和 status.json，打印结果   src/cli.js  src/worker.js  src/runs.js  src/reporter.js
```

顺序有两处要紧。工作目录在这次运行能改动它之前量第一次，在 app-server 退出之后量第二次：工具还在写的文件读出来是半截的。`session` 事件在开线程之后、发任务之前发，因为那时才知道模式。

续接有一点要紧。一个进程里同一条线程只有第一次 `thread/resume` 生效（实测 0.177.1，protocol.md §9），所以桥接每次续接都把审批策略和沙箱一起写上。线程在 plan 模式里而没有给模式时，桥接按 `guarded` 续接之后才发现它需要只读的沙箱：于是关掉这个 app-server，换一个按 `plan` 的设置再续接一次（`executeTask` 里 `needsReadOnly` 的那一段）。

逐帧的记录和源码出处见 [protocol.md](protocol.md)。

## 依据从哪里来

- **代码里的注释。** 每行不显然的代码旁边写着它凭的是什么：一条实测记录（`.audit/proto/` 下的日志，Codex 0.171.0 或 0.177.1，带行号），[protocol.md](protocol.md) 的一节，或者 openai/codex 源码里的 `路径:行号`。改代码时把注释一起改。
- **`docs/protocol.md`。** 协议事实的参照。§13 是没有确认的地方，§14 是每一次真实任务的记录。Codex 升级后桥接出问题，先对照它判断是协议变了还是环境变了。
- **`AGENTS.md`。** 这个仓库怎么做事，见下面的"约定"。
- **`.audit/`。** 实测的日志和脚本，还有一份决定记录 `codex-bridge.tsv`，每行是一件事的时间、阶段、决定、理由、证据和结果。这个目录在 `.gitignore` 里，不随仓库发布。克隆下来的仓库里，代码和 protocol.md 指向它的证据不存在，文档里的句子要能离开它们读懂。

## 重新生成协议绑定

桥接读的字段形状来自 openai/codex 生成的 TypeScript 类型，例如 `v2/ThreadItem.ts` 和 `ServerRequest.ts`。这些文件由 codex 二进制自己生成，仓库里不存。要查一个字段的确切形状，或者 Codex 升级之后看什么变了，重新生成一份再比。两条命令在 0.171.0 和 0.177.1 上都跑过（2026-12-12 实测，protocol.md §12）：

```bash
codex app-server generate-ts --out <目录>                 # 常规的方法和字段
codex app-server generate-ts --out <目录> --experimental   # 加上标了 experimental 的
diff -r <旧版本的目录> <新版本的目录>
```

要带 `--experimental`：桥接在握手里声明了 `experimentalApi: true`，它用到的 `turn/start` 的 `collaborationMode` 是 experimental 字段（protocol.md §6），不带这个选项时生成的 `v2/TurnStartParams.ts` 里没有它。实测（2026-12-12，protocol.md §12 和 §4）：0.171.0 和 0.177.1 不带选项时各生成 798 和 817 个类型文件，带上时是 968 和 998 个。其中 `ServerRequest.ts` 在两个版本之间没有差异，服务端发给 host 的十个请求都在里面。每个版本的输出只对应那个版本。

## 记录一次实测

真实任务花用户的套餐额度，所以实测是有意的、一次一轮的小事。

1. **开发过程不启动真实 Codex。** 只有 `CODEX_BRIDGE_E2E=1` 的端到端测试和有意的实测会启动它。
2. **一次实测只跑一轮小任务。** 任务文本用英文，让模型只跑指定的命令，不许换办法。
3. **自己写的、会以任何方式启动桥接的脚本，第一行调用 `test/fixtures/insist-on-fake.mjs` 的 `insistOnFake(env)`**，见"自己写的脚本先过一道检查"一节。只调用一次的脚本也要加。
4. **记下每一帧。** 脚本把收发的每一帧写进 `.audit/proto/<名字>.ndjson`，一行一帧，带相对时间。协议只走 stdout，日志要脚本自己记。
5. **写进 `docs/protocol.md`。** 实测的句子指向证据文件，`L<n>` 是 `log-turn-0.171.0.ndjson` 的第 n 行，其余写文件名和行号，并且写明版本。§14 加一行：日志、设置、任务、结果。按源码的结论带 `路径:行号`，标"按源码，未实测"。
6. **实测和源码不一致时以实测为准**，把差异记进 protocol.md。
7. **`.audit/codex-bridge.tsv` 加一行**，花了多少额度记在一条 `quota` 行里。
8. **文档里只引 protocol.md 已经写明的实测。** 不引某台机器的路径，不写账号的标识。

## 文件职责

| 文件 | 职责 |
|---|---|
| `bin/codex-bridge` | 启动脚本：找 Node.js 20 或更新的版本（`CODEX_BRIDGE_NODE`，或者 PATH 上的 `node`），执行 `src/cli.js`。找不到时在 stderr 上说一句，退出码 `127` |
| `src/cli.js` | 子命令，stdout 和 stderr 的约定，退出码，`HELP` |
| `src/worker.js` | 后台任务的独立进程 |
| `src/bridge.js` | 一次任务的编排：检查请求，定位 codex，量目录，启动 app-server，读账号，开线程，跑一轮，再量目录，结果文档。`diagnose` 是 `doctor`，`fetchSessions` 是 `sessions` |
| `src/index.js` | 库的入口：`runTask`，以及内部函数的导出 |
| `src/codex/driver.js` | 驱动 `codex app-server`：握手，开线程和续接，一轮，`MODES`，账号，模型列表，线程列表 |
| `src/codex/host.js` | host 侧的应答：五种反向请求，`permissions[]` 的记录，`warnings` 的汇总 |
| `src/codex/items.js` | 条目变成 `toolCalls[]`、`transcript` 和 `response` |
| `src/codex/locate.js` | 找 codex 二进制，问它的版本 |
| `src/protocol.js` | 协议客户端：分帧，请求与应答，反向请求，进程退出 |
| `src/args.js` | 参数解析 |
| `src/worktree.js` | 工作目录的快照和差，给 `fileChanges` |
| `src/runs.js`、`src/reporter.js`、`src/result.js` | 运行记录，进度事件与日志，结果文档与退出码 |
| `test/fixtures/fake-codex.mjs` | 假 app-server |
| `test/fixtures/insist-on-fake.mjs` | 给自己写的脚本的检查：环境不指向假 app-server 就拒绝启动桥接 |
| `test/unit/` | 单元测试 |
| `test/e2e/` | 端到端测试 |
| `docs/protocol.md` | 协议笔记：握手，线程与一轮，事件与条目，反向请求，审批与沙箱，plan 模式，登录，用量，留盘，错误，没有确认的地方，实测记录 |
| `docs/` 下其余文件 | 中英文 CLI、工作流、结果、审批策略、故障排查和开发文档 |

## 约定

- 任务和状态命令的 stdout 只输出一个 JSON 文档，进度走 stderr。帮助、版本和纯文本日志是例外。这是给调用方的契约。
- 协议是双向的。app-server 会反过来请求 host。新的反向请求要在 `src/codex/host.js` 里显式处理，或者在结果里如实列进 `hostRequestsNotServed`。
- 在[审批策略](unattended.md)中写明会代调用方处理哪些请求。无人值守的默认 `allow` 会批准发给桥接的请求。
- 不改 Codex 本身，不写 Codex 的私有数据（`~/.codex/` 下的状态库和会话文件）。会话只通过 app-server 协议读。
- 桥接不读 `~/.codex/auth.json`，不向 Codex 传递任何凭据。登录态由 app-server 自己加载。密钥、邮箱、账号 id 不能出现在结果文档、事件、日志、`error` 和 `--record-wire` 的报文里。诊断输出只写字段名和形状。`account/read` 只在两个标志都为 `false` 时调用。新增会经过账号信息的路径时，补一条"账号标识不出现在任何记录里"的单元测试。
- 文档里的每条行为陈述都要有依据：实测过（写明版本），或者标明"按源码，未实测"。实测和源码不一致时以实测为准。文档里不写某台机器的路径。
- `README.md` 和 `README.en.md` 改一份就改另一份。结果文档（`src/result.js` 的 `RESULT_SCHEMA`）是公开契约，改字段要同步改 [result.md](result.md) 和 [result.en.md](result.en.md) 的字段表。`test/unit/readme.test.js` 核对两份的结构、数字、字段表、选项、命令、退出码和链接。
- 代码注释解释"为什么"，尤其是那些反直觉的地方，它们通常对应一次实测。
- 许可证是 Apache-2.0。本项目为非官方项目。运行记录和 CLI 从 [zcode-bridge](https://github.com/terryso/zcode-bridge) 移植。两边的命令、退出码和结果字段相同，Codex 协议没有对应项的情况除外。见 [NOTICE](../NOTICE)。

## 作为 Node 库使用

包没有发布到 npm。要在别的项目里用这个名字，从检出安装：在那个项目里运行 `npm install <检出目录>`，它把 `codex-bridge` 写成 `file:` 依赖，并在 `node_modules` 里链到这份检出。2026-12-12 实测：之后 `import { runTask } from "codex-bridge"` 可用，`node_modules/.bin/codex-bridge` 也能用，检出目录里没有写入任何文件。

```js
import { runTask } from "codex-bridge";

const result = await runTask({
  text: "修复 src/utils/date.ts 的时区 bug 并跑相关测试",
  cwd: "/path/to/my-repo",
  mode: "build",
  timeoutMs: 20 * 60_000,
  // 把审批请求转给真人（可选）。返回 "allow" / "deny"。
  onPermission: async ({ toolName, command }) => askTheUser(`${toolName}: ${command}`),
});
console.log(result.response);
```

`--interactive` 和 `--interaction-timeout` 供命令行使用。库通过 `onPermission` 和 `onUserInput` 处理审批和提问。

`runTask(object, options)` 返回一个 Promise，解析出的对象与命令行打印的结果文档相同，多一个 `transcript`，没有 `files`。没有给 `runId` 时结果里的 `runId` 是 `null`，库不写运行记录。

`object` 的字段：

| 字段 | 说明 |
|---|---|
| `text` | 任务文本，必填 |
| `cwd` | 工作目录，默认是 `process.cwd()` |
| `sessionId` | 续接这个线程，不新开。id 是一次结果的 `sessionId` |
| `mode` | `guarded`、`build`、`edit`、`yolo`、`plan` 之一。不给时新线程是 `guarded`；续接的线程得到的也是 `guarded` 的两项设置，线程在 plan 模式里时是 `plan` 的 |
| `model` | 模型的 id，以 Codex 的叫法为准 |
| `thoughtLevel` | 思考档位，模型接受的其中一个 |
| `permissionPolicy` | `allow` 或 `deny`，默认 `allow` |
| `approvalsReviewer` | `user`、`auto_review` 或 `guardian_subagent`。不给就沿用 Codex 里的配置 |
| `onPermission` | `async (request) => "allow" \| "deny"`，把审批请求转给人。`request` 的字段见 [unattended.md](unattended.md) |
| `onUserInput` | `async ({ threadId, questions, isBlocking }) => { answers }`，转达一个提问。不给时回一份空的回答 |
| `timeoutMs` | 这么多毫秒之后停，`0` 或者不给表示不限 |
| `recordWire` | 为 `true` 时 `onEvent` 也收到 `wire` 事件，每个协议报文一个，账号标识已经抹掉 |
| `signal` | 一个 `AbortSignal`。中止它，任务以 `stopped` 返回。中止落在这一轮结束之后的话，返回的仍是这一轮自己的结果 |
| `onEvent` | `(type, data) => void`，进度事件：`session`、`tool.start`、`tool.end`、`text.delta` 等 |
| `runId` | 给了就写进结果，桥接不检查它的形状 |

`options` 的字段：

| 字段 | 说明 |
|---|---|
| `env` | app-server 和查找 codex 读的环境，默认是 `process.env` |
| `home` | 在哪个家目录下找 Codex，默认是 `os.homedir()` |
| `onEvent`、`signal` | 与 `object` 里的同名同义，两处都认 |
| `io` | 只给测试用：替身代替查找 codex（`locate`）、量目录（`snapshot`、`diff`），以及等多久算停不下来（`stopGraceMs`） |

一次运行是一轮。桥接等的是这一轮，没有别的。

用法问题和环境问题以 `BridgeError` 抛出，调用方看 `error.kind`：`usage`、`environment`、`resume-failed`、`spawn`、`protocol`、`timeout`、`write`，以及 app-server 在任务中途退出时的 `agent-exit`。这一轮自己失败则正常返回，`ok` 是 `false`，原因在 `error` 字段里。

入口还导出了内部的函数和类，给要自己拼装的调用方：`executeTask`、`validateRequest`、`diagnose`、`fetchSessions`、`VERSION`、`MODES`、`BridgeError`、`AppServerClient`、`LineSplitter`、`RESULT_SCHEMA`、`EXIT`、`classifyOutcome`、`errorDocument`、`RunStore`、`bridgeHome`，以及 `src/codex/driver.js` 里的 `connectAppServer`、`startAppServer`、`openThread`、`runTurn`、`interruptTurn`、`readAccount`、`listModels`、`listThreads`、`withoutAccountIdentifiers`、`CLIENT_NAME` 和 `DEFAULT_MODE`，`src/codex/host.js` 里的 `createHostPolicy` 和 `permissionWarnings`，`src/codex/locate.js` 里的 `locateCodex` 和 `inspectEnvironment`，`src/worktree.js` 里的 `snapshotWorktree` 和 `diffWorktree`。

包名 `codex-bridge` 经 `package.json` 的 `exports` 指向 `src/index.js`。包没有发布到 npm（`"private": true`），要在别的项目里用这个名字，从检出安装。
