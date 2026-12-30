# Codex app-server 协议笔记

本页是中文协议笔记与历史实测记录。日常操作见[操作指南](workflows.md)或 [English workflows](workflows.en.md)，当前桥接的行为见[审批策略](unattended.md)和[结果参考](result.md)。

本文记录 `codex-bridge` 依赖的 `codex app-server` 协议事实。源码是 openai/codex 的 tag `rust-v0.171.0`（提交 `ccf9be8c`）。实测用本机安装的 0.177.1（桌面 app 自带的二进制）和 0.171.0（独立安装的 CLI），另有 0.174.0-alpha.17 的只读探测。每条实测写明版本，两个版本行为不同的地方单独指出。

目的：Codex 升级后桥接出问题时，对照这里判断是协议变了还是环境变了。

约定：

- 标 **实测** 的结论指向证据文件，都在 `.audit/proto/` 下。这个目录是实测时那台机器上的本地目录，不随仓库发布，克隆下来的仓库里这些指针不存在。`L<n>` 是 `log-turn-0.171.0.ndjson` 的第 n 行，`H<n>` 是 `log-handshake-0.171.0.ndjson` 的第 n 行。其余实测指向各自的实验日志，实验与日志的对照见 §14。
- 标 **按源码，未实测** 的结论带 `路径:行号`。路径相对源码仓库根目录。表里写 `路径:行号` 而没写“实测”的，都是按源码，未实测。前文出现过的文件，后面只写文件名。
- 实测与源码不一致时以实测为准。

## 1. 传输与握手

### 启动

实测：参数只有 `["app-server"]` 就能完成握手和一轮（`proto.mjs`）。按源码，未实测：

| 参数 | 作用 | 位置 |
|---|---|---|
| `--listen <URL>` | 传输层。默认 `stdio://`，另有 `unix://[PATH]`、`ws://IP:PORT`、`off` | `codex-rs/app-server/src/main.rs:43-50` |
| `--session-source <SOURCE>` | 线程的默认 `source`。默认 `vscode` | `codex-rs/app-server/src/main.rs:52-59` |
| `-c key=value` | 配置覆盖，可重复 | `codex-rs/app-server/src/lib.rs:556-561` |
| `--strict-config` | `config.toml` 有未知字段时启动失败 | `codex-rs/app-server/src/main.rs:64-66` |
| `--print-startup-config`、`--startup-client-info <json>` | 只校验配置并向 stdout 打一个 JSON，不启动服务。后者只在前者出现时有效，设置这一次读取用的 originator 和 User-Agent 后缀，对运行中的服务没有作用 | `codex-rs/app-server/src/startup_config.rs:34-40`、`93-103` |

### 分帧

- stdio 上每行一个 JSON，服务端每条输出追加一个 LF（`codex-rs/app-server-transport/src/transport/stdio.rs:73`、`141`）。
- 不是严格的 JSON-RPC 2.0。收发都不带 `jsonrpc` 成员（`codex-rs/app-server-protocol/src/rpc.rs:1-2`）。实测：应答是 `{"id":1,"result":{...}}`（L6）。原型每条都带 `"jsonrpc":"2.0"`，服务端照常处理（实测，`proto.mjs`）。
- 四种报文形状：请求 `{id, method, params?}`，通知 `{method, params?}`，应答 `{id, result}`，错误应答 `{error, id}`。`id` 是整数或字符串（`codex-rs/app-server-protocol/src/rpc.rs:17-21`、`37-79`）。
- 服务端发出的请求用递增整数做 `id`（`codex-rs/app-server/src/outgoing_message.rs:424-426`）。
- 不是 JSON 的行，或者不是上面四种形状的 JSON，只写一条 error 日志到 stderr。服务端不回应，连接不断（`codex-rs/app-server-transport/src/transport/mod.rs:220-228`）。
- 入站队列容量是 128。队列满时，请求收到 `-32001 "Server overloaded; retry later."`，其它报文排队（`codex-rs/app-server-transport/src/transport/mod.rs:24`、`241-269`）。
- stdout 只写协议报文。日志走 stderr，`RUST_LOG` 定级别，`LOG_FORMAT=json` 切成 JSON（`codex-rs/app-server/src/lib.rs:740-758`）。实测：stderr 出现配置警告和 skill 加载失败（L2-5、L11）。
- host 读得慢时，出站队列满了，服务端会断开支持断开的连接。stdio 连接不支持断开，服务端改为等待（`codex-rs/app-server/src/transport.rs:142-194`；`codex-rs/app-server-transport/src/transport/stdio.rs:61`）。
- stdio 关闭后服务端收尾并退出。实测：关闭 stdin 后约 15 ms 退出，退出码 0（L118、H29）。按源码：`codex-rs/app-server/src/lib.rs:1241-1245`、`1393-1402`。EOF 或 SIGTERM 之后有 45 秒的看门狗，到时强制 `exit(1)`（`codex-rs/app-server-transport/src/transport/stdio.rs:168-182`）。

### 握手

- `initialize` 必须排在其它请求前面，否则得到 `-32600 "Not initialized"`（`codex-rs/app-server/src/message_processor.rs:1042-1044`）。同一个连接第二次 `initialize` 得到 `-32600 "Already initialized"`（`codex-rs/app-server/src/request_processors/initialize_processor.rs:68-70`）。
- `initialized` 通知不是必需的。客户端发来的通知只被记进日志（`codex-rs/app-server/src/message_processor.rs:800-804`）。原型每次都发了它（实测，L7）。
- 请求参数是 `clientInfo{name, title?, version}` 和可选的 `capabilities`（`codex-rs/app-server-protocol/src/protocol/v1.rs:29-41`）。
- 应答有四个键：`userAgent`、`codexHome`、`platformFamily`、`platformOs`（`codex-rs/app-server-protocol/src/protocol/v1.rs:76-88`）。实测：三个版本返回同样的四个键（`probe2-0.171.0.json`、`probe2-0.174.0-alpha.17.json`、`probe2-0.177.1.json`）。
- 实测时序：`initialize` → `initialized` → `thread/start` → `turn/start`，一轮完成（L1-L14、L117）。

### `clientInfo.name` 的影响

| 影响 | 结果 | 位置 |
|---|---|---|
| 进程级 originator | `name` 成为默认 originator。名字是 `codex_app_server_daemon` 或 `codex-backend` 时不改 | `codex-rs/app-server/src/request_processors/initialize_processor.rs:19`、`127-129`、`168-186` |
| User-Agent | 后缀是 `<name>; <version>` | `codex-rs/app-server/src/request_processors/initialize_processor.rs:194-196`。实测：L6 |
| 线程的 `originator` | 等于 `name` | 实测：L12 |
| 凭据存储的归属 | 每个请求按 `name` 划分存储归属 | `codex-rs/app-server/src/message_processor.rs:1131-1133` |
| 只对第一方名字开放的功能 | 用户验证只对 stdio 上的 `Codex Desktop` 和进程内的 `codex-tui` 打开，且要 `experimentalApi`。Windows 的桌面安装登记只对 `Codex Desktop` 做 | `codex-rs/app-server/src/request_processors/initialize_processor.rs:102-112`、`198-212` |
| 线程的 `source` | 不受影响。由 `--session-source` 决定 | 实测：`name` 是第三方名字时 `source` 仍是 `"vscode"`（L12） |

`name` 必须是合法的 HTTP 头部值，否则得到 `-32600 "Invalid clientInfo.name: ..."`（`codex-rs/app-server/src/request_processors/initialize_processor.rs:97-101`）。

### `capabilities`

| 字段 | 作用 | 位置 |
|---|---|---|
| `experimentalApi` | 放开标了 experimental 的方法、字段和通知，见下 | `codex-rs/app-server-protocol/src/protocol/v1.rs:55-57` |
| `requestAttestation` | 同意接收 `attestation/generate`。默认 `false` | `codex-rs/app-server-protocol/src/protocol/v1.rs:58-60` |
| `requiredHumanApproval` | 接收 `kind: "humanCommand"` 的审批。要同时有 `experimentalApi` | `codex-rs/app-server-protocol/src/protocol/v1.rs:47-50` |
| `explicitGatewayOAuth` | 网关登录改为显式发起，后来的连接不能撤销 | `codex-rs/app-server-protocol/src/protocol/v1.rs:51-54` |
| `optOutNotificationMethods` | 按方法名不再接收某些通知 | `codex-rs/app-server-protocol/src/protocol/v1.rs:66-69` |
| `extensions`、`mcpServerOpenaiFormElicitation` | 声明给 MCP server 的客户端扩展 | `codex-rs/app-server-protocol/src/protocol/v1.rs:61-73` |

`experimentalApi: false` 时 host 少掉的东西（按源码，未实测）：

- 带 experimental 标记的方法被拒，错误是 `-32600 "<reason> requires experimentalApi capability"`（`codex-rs/app-server/src/message_processor.rs:1046-1050`）。与本桥接有关的：`thread/start` 的 `dynamicTools`（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:148-154`）、`approvalPolicy` 的 granular 形状（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:89-91`）、`turn/start` 的 `collaborationMode`（`codex-rs/app-server-protocol/src/protocol/v2/turn.rs:300-302`）、`collaborationMode/list`（`codex-rs/app-server-protocol/src/protocol/common.rs:1312-1318`）、`thread/items/read` 和 `thread/prepareApprovedPlan`（`codex-rs/app-server-protocol/src/protocol/common.rs:947`、`967`）。
- 带 experimental 标记的通知不再发给这个连接（`codex-rs/app-server/src/transport.rs:116-123`）。实测：声明 `experimentalApi: true` 的 host 收到了 `turn/moderationMetadata`（L83、L108），它是 experimental（`codex-rs/app-server-protocol/src/protocol/common.rs:2168-2169`）。
- 命令审批请求里的 experimental 字段被去掉（`codex-rs/app-server/src/transport.rs:204-214`）。

`requestAttestation: false` 时，服务端不把 `attestation/generate` 发给这个连接，也就不产生上游的证明头（`codex-rs/app-server/src/attestation.rs:69-71`）。上游没有这个头时如何处理，源码里看不到。声明了 `true` 而 host 没答好时，服务端发一个不带令牌的头，形如 `{"v":1,"s":<状态码>}`，状态码 1 到 4（`codex-rs/app-server/src/attestation.rs:130-170`）。

## 2. 线程与一轮

### `thread/start`

参数（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:65-169`）：

| 参数 | 说明 |
|---|---|
| `cwd`、`model`、`modelProvider`、`serviceTier` | 这一线程的初始设置 |
| `approvalPolicy`、`approvalsReviewer`、`sandbox`、`permissions` | 审批与沙箱，见 §5 |
| `config` | 配置覆盖，一个键值对象 |
| `ephemeral` | `true` 时不留盘，见 §9 |
| `baseInstructions`、`developerInstructions`、`personality` | 指令。`personality` 已弃用 |
| `dynamicTools` | 客户端提供的工具，experimental |
| `threadSource`、`sessionStartSource`、`projectId` 等 | 归类信息 |

没有 `effort` 参数。档位在 `turn/start` 上给，见 §3。

应答（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:191-225`）。实测（L12）：

- `thread` 对象里 `status` 是 `idle`，`ephemeral` 为 `true` 时 `path` 是 `null`，`historyMode` 是 `paginated`，`source` 是 `vscode`。
- 顶层有 `model`、`modelProvider`、`reasoningEffort`、`approvalPolicy`、`approvalsReviewer`、`sandbox`、`cwd`、`instructionSources`、`activePermissionProfile`、`multiAgentMode`。
- `sandbox` 是 `{"type":"workspaceWrite","writableRoots":[],"networkAccess":false,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false}`。

应答之后紧跟一条 `thread/started` 通知，内容相同（实测 L12-L13）。之后每个线程都会收到 `mcpServer/startupStatus/updated`（实测 L16-L54）和 `hook/started`、`hook/completed`（实测 L55-L62）。用户配置里的 MCP server 和 `~/.codex/hooks.json` 的钩子会在每一轮里运行。

`thread/start` 的显式参数变成类型化的配置覆盖，叠在 `~/.codex/config.toml` 之上加载（`codex-rs/app-server/src/request_processors/thread_processor.rs:622`、`1365`、`1487`、`1504-1506`、`1829`）。实测：请求里的 `approvalPolicy`、`sandbox`、`approvalsReviewer` 原样出现在应答里（L12；`.audit/proto/e1-reviewer-user.ndjson` 里配置是 `auto_review` 而应答是 `user`）。

### `turn/start`

参数在 `codex-rs/app-server-protocol/src/protocol/v2/turn.rs:181-314`。`threadId` 和 `input` 必填。可选的 `effort`、`model`、`cwd`、`approvalPolicy`、`approvalsReviewer`、`sandboxPolicy` 都写明“本轮及之后的轮次”。`collaborationMode` 见 §6。

- 应答是 `{turn}`，其中 `status` 是 `inProgress`，`items` 是空数组，`itemsView` 是 `notLoaded`，`startedAt` 是 `null`（`codex-rs/app-server/src/request_processors/turn_processor.rs:792-802`）。实测一致（L27）。
- `turn/started` 在应答之后到，`startedAt` 有值（实测 L30）。
- 实测一轮的顺序：`thread/status/changed`（active）→ `item/*` → `thread/tokenUsage/updated` → `account/rateLimits/updated` → `thread/status/changed`（idle）→ `turn/completed`（L29-L117）。
- 这个顺序里有一处不保证：`thread/status/changed`（active）相对 `turn/start` 的应答，先到还是后到看时机。实测 0.177.1 上它先到（`m3-untrusted-accept.ndjson` L27-L28），0.171.0 上后到（L27-L30）。host 不能假设应答先到，收到属于这一线程的通知时先留起来，等拿到这一轮的 id 再处理。

### `turn/completed`

- `status` 有四个值：`completed`、`interrupted`、`failed`、`inProgress`（`codex-rs/app-server-protocol/src/protocol/v2/turn.rs:34-39`）。
- 它的参数只有 `threadId` 和 `turn`，顶层没有 `turnId`，这一轮的 id 在 `turn.id` 里（实测，`m6b-interrupt-running.ndjson` L94）。按 `turnId` 过滤通知的 host 会漏掉它。
- 这一轮记过错就是 `failed`，否则是 `completed`（`codex-rs/app-server/src/bespoke_event_handling.rs:1582-1594`）。被中断是 `interrupted`（`codex-rs/app-server/src/bespoke_event_handling.rs:1613-1637`）。
- `turn.items` 是摘要视图。实测：只含最终那条 `agentMessage`，`itemsView` 是 `"summary"`，命令条目和中间消息不在其中（L117）。完整记录用 `thread/turns/list` 和 `thread/items/list`。
- `startedAt`、`completedAt` 是秒，`durationMs` 是毫秒（实测 L117）。

### `turn/interrupt`

参数是 `threadId` 和 `turnId`（`codex-rs/app-server-protocol/src/protocol/v2/turn.rs:368-371`）。按源码，未实测：

- `turnId` 是空串时中断启动过程，立即应答 `{}`（`codex-rs/app-server/src/request_processors/turn_processor.rs:1541-1546`）。
- `turnId` 非空时请求先挂起。服务端提交 `Op::Interrupt`，等这一轮的中止事件到了才应答 `{}`（`codex-rs/app-server/src/request_processors/turn_processor.rs:1601-1602`、`1614`；`codex-rs/app-server/src/bespoke_event_handling.rs:1639-1658`）。
- 线程不再接受中断、`turnId` 与活动轮次不符、没有活动轮次，都是 `-32600`，最后一种是 `"no active turn to interrupt"`（`codex-rs/app-server/src/request_processors/turn_processor.rs:1556-1597`）。
- core 收到中断后中止这一轮的全部任务（`codex-rs/core/src/session/handlers.rs:64-66`、`334`）。正在跑的命令具体怎样被终止，源码里没有读到。
- 实测（0.177.1）：一轮里跑 `sleep 45`，在它运行中发 `turn/interrupt`。应答 `{}` 和 `turn/completed`（`status: "interrupted"`，`error: null`）在同一毫秒到达，这一轮持续 17019 毫秒。`sleep` 进程随即消失。那条 `commandExecution` 收到了 `item/started`（`inProgress`），始终没有 `item/completed`。所以 host 要自己把仍在进行的条目收尾。另一次在命令开始后不到一秒就中断（`m6-interrupt.ndjson`：`item/started` 在 8.443 秒，中断在 9.117 秒发出），同样以 `interrupted` 结束，应答 `{}` 在 18 毫秒内到达（L88-L91）。两次实测中断的都是已经在跑的命令；命令还没开始、模型还在想的时候就中断，没有实测。
- 这一轮挂起的反向请求被取消。等应答的处理器收到 `-32603`，`data.reason` 是 `"turnTransition"`，于是不再向 core 提交决定（`codex-rs/app-server/src/outgoing_message.rs:252-267`；`codex-rs/app-server/src/bespoke_event_handling.rs:1725`、`2040`、`2145-2163`）。
- 这一轮以 `interrupted` 结束。

## 3. 事件与条目

`thread/status/changed` 在一轮前后各来一次，`active` 和 `idle`（实测 L29、L116）。

### `ThreadItem` 的类型

载荷的定义在 `codex-rs/app-server-protocol/src/protocol/v2/item.rs:319-517`。每个条目带 `startedAtMs` 和 `completedAtMs`（`item.rs:258-261`）。

| `type` | 描述一次工具调用要用的字段 | 位置 |
|---|---|---|
| `agentMessage` | `id`、`text`、`phase`、`moderation` | `item.rs:335` |
| `reasoning` | `id`、`summary[]`、`content[]` | `item.rs:348` |
| `commandExecution` | `id`、`command`、`cwd`、`source`、`status`、`commandActions[]`、`aggregatedOutput`、`exitCode`、`durationMs`、`processId` | `item.rs:376` |
| `fileChange` | `id`、`changes[]`、`status` | `item.rs:415` |
| `mcpToolCall` | `id`、`server`、`tool`、`arguments`、`status`、`result`、`error`、`durationMs` | `item.rs:422` |
| `dynamicToolCall` | `id`、`namespace`、`tool`、`arguments`、`status`、`contentItems[]`、`success`、`durationMs` | `item.rs:447` |
| `collabAgentToolCall`、`subAgentActivity` | 多代理相关的条目 | `item.rs:461`、`484` |
| `userMessage`、`hookPrompt`、`functionCallOutput`、`plan`、`imageView`、`contextCompaction` | 其它条目 | `item.rs:322`、`329`、`351`、`361`、`497`、`517` |

实测的一条 `commandExecution`（L86-L87）：`command` 是完整命令，`source` 是 `unifiedExecStartup`，`aggregatedOutput` 是合并后的输出，`exitCode` 是 0，`durationMs` 是 0。`source` 的取值是 `agent`、`userShell`、`unifiedExecStartup`、`unifiedExecInteraction`（`item.rs:1209-1215`）。`status` 的取值是 `inProgress`、`completed`、`failed`、`declined`。

`commandActions[]` 的 `type` 有四种：`read`、`listFiles`、`search`、`unknown`（`item.rs:134`）。实测只见过 `unknown`（L86；`.audit/proto/e1-reviewer-user.ndjson`、`e2.ndjson`）。

`commandExecution` 不带 `sandboxType`。这个字段在协议结构体里是 `#[serde(skip)]`，所以 `item/completed` 看不出一条命令是不是在沙箱里跑的（`item.rs:376-382`）。

模型用 shell 写了文件时没有 `fileChange` 条目，只有 `commandExecution`（实测 L86-L87）。

### 增量通知

| 方法 | 位置 |
|---|---|
| `item/agentMessage/delta` | `codex-rs/app-server-protocol/src/protocol/common.rs:2127`。实测 L66-L81 |
| `item/plan/delta` | `common.rs:2129` |
| `item/commandExecution/outputDelta` | `common.rs:2140` |
| `item/fileChange/outputDelta`、`item/fileChange/patchUpdated` | `common.rs:2143-2144` |
| `item/reasoning/summaryTextDelta`、`item/reasoning/summaryPartAdded`、`item/reasoning/textDelta` | `common.rs:2159-2161` |

`item/completed` 里的条目是完整的，不需要拼接增量就能得到最终文本（实测 L82、L109）。

`agentMessage.phase` 有三个值：`commentary`、`partial_answer`、`final_answer`（`codex-rs/protocol/src/models.rs:1056-1066`）。实测见过 `commentary` 和 `final_answer`（L65、L92）。`partial_answer` 按同一命名规则推出，未实测。它可以为 `null`，注释要求把 `null` 当作“阶段未知”。

最终回复不能取“`phase` 是 `final_answer` 的那条”。实测（0.177.1，`m9-userinput.ndjson`）：一轮里有两条 `phase` 是 `final_answer` 的消息。第一条是提问，`delivery` 是 `"async"`，`questions` 是 `[{"title": …, "options": […]}]`，它的 `id` 以 `call_` 开头。随后是一个 `sleep` 条目，`durationMs` 是 30000。最后一条才是真正的最终回复，`delivery` 和 `questions` 都是 `null`。所以取法是：最后一条 `phase` 为 `final_answer` 且 `delivery` 不是 `async` 的消息；没有就取最后一条 `agentMessage`。

计划模式下没有最终消息，计划在 `plan` 条目的 `text` 里（实测，0.177.1，`m5b-plan-turn.ndjson`），见 §6。

实测见过的其它条目：`sleep`（字段 `durationMs`）、`plan`（字段 `text`）。`commandExecution` 的 `status` 为 `declined` 时（实测，0.177.1，`m3b-untrusted-decline.ndjson`、`m10-escalation-decline.ndjson`），`exitCode`、`aggregatedOutput` 和 `durationMs` 都是 `null`。

### 模型与档位

- `model/list` 返回 `data[]` 和 `nextCursor`，参数有 `limit`、`cursor`、`includeHidden` 和 `modelProvider`（`codex-rs/app-server-protocol/src/protocol/v2/model.rs:54-63`；两个版本的 `ModelListParams.ts`）。每个模型带 `supportedReasoningEfforts`、`defaultReasoningEffort`、`isDefault`、`hidden`（`model.rs:121-153`）。实测：本机账号 8 个模型，`supportedReasoningEfforts` 多数是 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`，其中两个模型没有 `ultra`（`probe2-0.171.0.json`）。带上 `includeHidden: true` 时是 13 个，其中 4 个是 `hidden`；不带时是 9 个（实测，0.177.1，`m13-read-probe.ndjson` L6-L11）。
- 可用档位以 `model/list` 为准。枚举里还有 `none`、`minimal`、`persistent`（`codex-rs/protocol/src/openai_models.rs:74-84`）。
- `ultra` 不直接发给上游。服务端把它换成模型的 `max`，没有就取最后一个非 `ultra` 的档位，再没有用 `medium`（`codex-rs/protocol/src/openai_models/reasoning_effort.rs:10-35`）。
- `thread/start` 不接 `effort`。`turn/start` 的 `effort` 作用于本轮和之后的轮次（`codex-rs/app-server-protocol/src/protocol/v2/turn.rs:280-282`）。

## 4. 反向请求

服务端会向 host 发请求，host 必须按 `id` 应答。下表按源码，未实测，除了下面两条实测。

实测（0.177.1）：`item/commandExecution/requestApproval` 到过 host 三次，一次在 `untrusted` 下、一条普通命令执行之前（`m3-untrusted-accept.ndjson`），一次同样的设置下被 host 拒绝（`m3b-untrusted-decline.ndjson`），一次是 `on-request` 下沙箱内的尝试被挡住后模型申请提权（`m10-escalation-decline.ndjson`）。请求的字段：`kind` 是 `"command"`，`environmentId` 是 `"local"`，`reason` 是模型写的句子（提权那次是 "The sandbox blocked the home-directory write. Allow one elevated retry to …"；`untrusted` 下那次请求里没有这个成员，`m3-untrusted-accept.ndjson` L93，host 不能假设它在），`command` 是完整命令，`cwd` 是线程的工作目录，`commandActions` 是 `[{"type": "unknown", …}]`，`proposedExecpolicyAmendment` 是 `/bin/zsh -lc` 加命令本身，`availableDecisions` 是 `["accept", {"acceptWithExecpolicyAmendment": {…}}, "cancel"]`。

`availableDecisions` 里没有 `decline`，host 回 `decline` 服务端照样接受：条目状态是 `declined`，这一轮 `completed`。桥接的拒绝策略用的就是 `decline`，从不用 `cancel`。

| 方法 | 何时发 | 应答的 `result` | 错误应答，或形状不对 | 不答 |
|---|---|---|---|---|
| `item/commandExecution/requestApproval` | core 要审批一条命令，审批落到用户 | `{decision}` | 按 `decline` 处理，原因写 `"approval request failed"`，条目状态 `failed` | 一直等 |
| `item/fileChange/requestApproval` | core 要审批一次打补丁 | `{decision}` | 拒绝，原因 `"approval request failed"` | 一直等 |
| `item/tool/requestUserInput` | 模型调用 `request_user_input` | `{answers}` | 提交空 `answers`，本轮继续 | 一直等 |
| `item/permissions/requestApproval` | 模型调用 `request_permissions` | `{permissions, scope, strictAutoReview?}` | 不授予任何权限，`scope` 为 `turn` | 一直等 |
| `mcpServer/elicitation/request` | MCP server 发来 elicitation | `{action, content?, _meta?}` | `action: "decline"` | 一直等 |
| `item/tool/call` | `dynamicTools` 注册的工具被调用 | `{contentItems, success}` | 回 `success: false`。错误应答的文本是 `"dynamic tool request failed"`，形状不对是 `"dynamic tool response was invalid"` | 一直等 |
| `account/chatgptAuthTokens/refresh` | 见 §7 | `{accessToken, chatgptAccountId, chatgptPlanType?}` | 刷新失败 | 10 秒后超时 |
| `attestation/generate` | 见 §1 | `{token}` | 头里状态 2。形状不对是 4 | 100 毫秒后超时，头里状态 1 |
| `execCommandApproval`、`applyPatchApproval` | 旧 API 起的轮次 | 旧形状 | 没有读 | 没有读 |

十个方法的名字来自 `codex-rs/app-server-protocol/src/protocol/common.rs:1930-1994`，生成的 `ServerRequest.ts` 在 0.171.0 和 0.177.1 完全相同（实测：两份文件 diff 为空）。旧的两个名字标为弃用，只用于 `SendUserTurn`、`SendUserMessage` 起的轮次（`codex-rs/app-server-protocol/src/protocol/common.rs:1932-1944`、`1981-1993`）。这两个旧 API 在本次读到的 `ClientRequest` 定义里没有出现，是否还接受未确认。

位置：`codex-rs/app-server/src/bespoke_event_handling.rs:1712-1791`（用户输入）、`1849-1886`（elicitation）、`1954-2008`（权限）、`2020-2064`（文件审批）、`2067-2222`（命令审批）；`codex-rs/app-server/src/dynamic_tools.rs:18-57`；`codex-rs/app-server/src/external_auth.rs:18`；`codex-rs/app-server/src/attestation.rs:19`。

服务端拿到 `result` 后原样交给等它的处理器，不在入口处校验形状。形状不对由各处理器按上表处理（`codex-rs/app-server/src/outgoing_message.rs:603-631`）。

“一直等”的准确含义：处理器停在 `receiver.await`，直到 host 应答，或者这一轮结束导致请求被取消（`codex-rs/app-server/src/bespoke_event_handling.rs:2081`）。app-server 这一层没有给审批设超时。

## 5. 审批策略与沙箱

### 取值

`approvalPolicy`（`codex-rs/protocol/src/protocol.rs:1198-1221`）：

| 值 | 含义 |
|---|---|
| `untrusted` | 不信任的项目。没有 execpolicy 规则明确允许的命令都要审批 |
| `on-request` | 模型决定何时请求升级。源码里 `on-failure` 是它的别名，但实测 0.177.1 拒绝 `on-failure`，回 `-32600` 并列出 `untrusted`、`on-request`、`granular`、`never`（`m4-onfailure-decline.ndjson`）。默认值 |
| `granular` | 五个开关：`sandboxApproval`、`rules`、`skillApproval`、`requestPermissions`、`mcpElicitations`。`true` 表示允许这类请求，`false` 表示自动拒绝，不给人看 |
| `never` | 从不审批。失败直接交回模型 |

`sandbox` 的 `workspaceWrite` 有四个字段（`codex-rs/protocol/src/protocol.rs:1310-1332`）。对应的 `config.toml` 键在 `[sandbox_workspace_write]` 下（`codex-rs/config/src/types.rs:1311-1321`）：

| 字段 | 默认 | 含义 |
|---|---|---|
| `writableRoots` | 空 | cwd 和临时目录之外再加的可写目录 |
| `networkAccess` | `false` | 沙箱内是否允许出站网络 |
| `excludeTmpdirEnvVar` | `false` | 为 `true` 时 `TMPDIR` 不在可写目录里 |
| `excludeSlashTmp` | `false` | 为 `true` 时 `/tmp` 不在可写目录里 |

其它相关键：`approval_policy`（`codex-rs/config/src/config_toml.rs:204-206`）、`sandbox_mode`（`codex-rs/config/src/config_toml.rs:234-235`）、`projects.<路径>.trust_level`（`codex-rs/config/src/config_toml.rs:492`、`632-634`）。

### 一条命令什么时候到达 host

每条命令先过 execpolicy，得到 `forbidden`、`prompt`、`prompt-user` 或 `allow`（`codex-rs/core/src/exec_policy.rs:385-423`）。

| 判定 | 结果 | 位置 |
|---|---|---|
| `forbidden` | 拒绝，不到 host | `codex-rs/core/src/exec_policy.rs:424-435` |
| 规则 `prompt` | 需要审批 | `codex-rs/core/src/exec_policy.rs:475-492` |
| 规则 `prompt-user` | 必须由人决定 | `codex-rs/core/src/exec_policy.rs:470-474` |
| `allow` | 跳过审批。每一段都被显式规则允许时，同时绕过沙箱 | `codex-rs/core/src/exec_policy.rs:495-515` |

没有命中规则的命令按下面的默认处理（`codex-rs/core/src/exec_policy.rs:868-953`）：

- 危险命令：`never` 下拒绝，其余策略下审批（`:897-905`）。
- `never`：允许，靠沙箱限制（`:908-912`）。模型要求升级时直接拒绝（`codex-rs/core/src/exec_policy.rs:225-245`；`codex-rs/core/src/tools/handlers/unified_exec/preparation.rs:274-282`）。
- `untrusted`：审批（`:913-917`）。
- `on-request`：文件系统受限时，模型没有要求升级就允许，要求升级才审批（`:918-937`）。

沙箱里跑失败之后（`codex-rs/core/src/tools/orchestrator.rs:406-475`）：`on-request` 和 `never` 下不自动脱离沙箱重试，失败直接交回模型，唯一的例外是托管网络策略下的网络审批。`untrusted` 下会请求审批，原因是 `"command failed; retry without sandbox?"`（`codex-rs/core/src/tools/orchestrator.rs:655-659`）。

实测（0.177.1，`on-request` 加 `workspace-write`，`m10-escalation-decline.ndjson`）：沙箱内的尝试被挡住，模型自己申请提权，请求到了 host（字段见 §4）。host 回 `decline` 后模型没有再试，最终回复是 "The initial write was denied, and the escalated retry was refused, so the file was not created."，这一轮 `completed`，没有文件生成。

实测（0.177.1，`untrusted` 加 `workspace-write`，`m3-untrusted-accept.ndjson`、`m3b-untrusted-decline.ndjson`）：在工作目录里建一个文件这样一条普通命令，执行前也先请求审批。host 回 `accept`，命令执行，文件生成。host 回 `decline`，条目状态 `declined`，文件没有生成，这一轮仍是 `completed`，最终回复是 "I couldn’t create `note.txt` because the shell command was rejected."。

审批请求先给 reviewer，再决定要不要发给 host，见下一小节。

### `approvalsReviewer`

- 键是 `approvals_reviewer`，默认 `user`（`codex-rs/protocol/src/config_types.rs:175-190`；`codex-rs/config/src/config_toml.rs:208-211`）。取值 `user`、`auto_review`。`guardian_subagent` 是 `auto_review` 的旧名，输入时接受，输出时写成 `auto_review`。
- `user`：审批请求发给 host。
- `auto_review`：先交给一个自动审查子代理。它给出结论就不问 host，否则回落到 `user`（`codex-rs/core/src/tools/approvals.rs:687-705`）。审查过程有 `item/autoApprovalReview/started` 和 `item/autoApprovalReview/completed` 两条通知（`codex-rs/app-server-protocol/src/protocol/common.rs:2118-2119`）。审查预算由 `auto_review.timeout_ms` 定，默认 90,000 毫秒（`codex-rs/config/src/config_toml.rs:602-605`）。
- `kind: "humanCommand"` 的审批必须由人决定，`auto_review` 下也发给 host（`codex-rs/core/src/tools/approvals.rs:693-694`；`codex-rs/app-server/README.md:3-20`）。
- `thread/start` 的 `approvalsReviewer` 覆盖配置，作用于这个线程和之后的轮次（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:92-95`）。实测：配置是 `auto_review` 时，不带参数的应答是 `auto_review`（L12），带 `"user"` 的应答是 `user`（`.audit/proto/e1-reviewer-user.ndjson`）。

### 审批的两个决定

| 应答 | 命令审批 | 文件审批 |
|---|---|---|
| `accept` | 批准这一次 | 批准这一次 |
| `acceptForSession` | 这一会话内同样的命令不再问 | 同左 |
| `acceptWithExecpolicyAmendment` | 批准，并把一条 `allow` 前缀规则写进规则文件 | 无 |
| `applyNetworkPolicyAmendment` | 批准或拒绝这个主机的网络规则 | 无 |
| `decline` | 拒绝，条目状态 `declined` | 拒绝 |
| `cancel` | 中止这一轮，条目状态 `declined` | 中止这一轮 |

位置：`codex-rs/app-server/src/bespoke_event_handling.rs:2095-2135`、`2010-2017`。`acceptWithExecpolicyAmendment` 落盘在 `codex-rs/core/src/exec_policy.rs:519-564`。

拒绝怎样回到模型：`decline` 变成 `ReviewDecision::denied("rejected by user")`，这次工具调用以这个文本失败（`codex-rs/app-server/src/bespoke_event_handling.rs:2127-2130`；`codex-rs/core/src/tools/approvals.rs:512`）。`cancel` 变成 `TurnAborted`，core 中止这一轮（`codex-rs/core/src/tools/approvals.rs:519`；`codex-rs/core/src/session/handlers.rs:196-209`）。

`kind` 的三个值（`codex-rs/protocol/src/approvals.rs:272-281`）：`command` 是普通命令审批。`humanCommand` 必须有新的人工决定，会话批准和规则批准都不算数。`writeStdin` 是向已经在跑的进程写输入。

`tooManyDenials` 是 `codexErrorInfo` 的一个值（`codex-rs/app-server-protocol/src/protocol/v2/shared.rs:91`）。自动审查子代理拒绝达到上限时这一轮被中断。只有 `auto_review.circuit_break_action = "strict"` 时 `turn.error.codexErrorInfo` 才是 `"tooManyDenials"`，默认不设这个错误（`codex-rs/app-server/README.md:138-145`）。

### `workspace-write` 下一条命令能不能联网

`sandbox.networkAccess` 是 `false` 时，命令能不能联网取决于它是否绕过沙箱，不取决于命令里写了什么主机。

- 沙箱里的命令没有网络。实测：`sh -c '...; curl ...; nc -z -w 3 1.1.1.1 443 ...'` 得到 `Could not resolve host`，`plain=000`，`tcp_direct=blocked`，`proxy_vars=0`（`.audit/proto/m2-desktop.ndjson`、`m2-cli.ndjson`、`e2.ndjson`）。
- 不经审批就绕过沙箱的路径是每一段命令都被 execpolicy 的显式 `allow` 规则命中，启发式判定为安全不算（`codex-rs/core/src/exec_policy.rs:212-216`、`495-509`）。这时审批要求是 `Skip { bypass_sandbox: true }`，命令第一次尝试就不进沙箱（`codex-rs/core/src/tools/sandboxing.rs:259-292`）。经过审批的升级也在沙箱外跑（`codex-rs/core/src/tools/sandboxing.rs:287-288`），但下一行的实测里 reviewer 是 `user` 且 host 拒绝一切，所以那次不是走审批。
- 实测（0.177.1）：单独一条 `curl … https://example.com` 打印 `200`，有记录的两次都是，host 没有收到任何请求（`m1b.ndjson` L82、`e1-reviewer-user.ndjson` L76）。实测机器上的用户规则文件有 62 条 `allow` 规则，其中一条是 `pattern=["curl", "-sS"]`，它覆盖这条命令。这与上面的规则一致。
- 沙箱确实在起作用。实测（0.177.1 和 0.171.0 各一次）：往家目录写文件得到 `Operation not permitted`，文件没有生成（`m2-desktop.ndjson`、`m2-cli.ndjson`）。

所以 `workspace-write` 的边界不是绝对的：用户规则文件里显式 `allow` 的命令不进沙箱。同一台机器上，一条命令能不能联网取决于规则文件。
- 网络审批不能悄悄放行，它要么产生一次审批，要么拒绝（`codex-rs/core/src/tools/runtimes/unified_exec.rs:177-219`）。环境变量策略只改变环境变量，不参与沙箱判定（`codex-rs/protocol/src/config_types.rs:232-238`）。

不经 host 就让一条命令通过的规则共有四种：

| 规则 | 位置 |
|---|---|
| execpolicy 显式 `allow` 前缀规则，每段都命中时绕过沙箱 | `codex-rs/core/src/exec_policy.rs:495-509` |
| 本会话已批准过（`acceptForSession`），同样的命令走缓存 | `codex-rs/core/src/tools/approvals.rs:859-864` |
| 权限钩子（`permissionRequest`）返回允许 | `codex-rs/core/src/tools/approvals.rs:600-617` |
| reviewer 是 `auto_review`，由子代理批准 | `codex-rs/core/src/tools/approvals.rs:687-705` |

规则文件在各配置层的 `rules/*.rules`，用户的在 `~/.codex/rules/default.rules`，项目的要求项目被信任（`codex-rs/core/src/exec_policy.rs:61-63`、`749-773`、`965-967`）。想知道加载了哪些规则文件，把 `RUST_LOG` 里 `codex_core::exec_policy` 设成 `trace`，启动时会打出 `policy_paths`（`codex-rs/core/src/exec_policy.rs:775-780`）。

### 另外四种请求

- **权限请求**。`request_permissions` 工具触发，参数带 `permissions` 和 `reason`（`codex-rs/app-server/src/bespoke_event_handling.rs:994-1016`）。应答里的 `permissions` 为空就是不授予任何权限，host 回错误时服务端自己填的就是这个（`:1960-1975`）。`strictAutoReview: true` 配 `scope: "session"` 无效，按不授予处理（`:1988-2000`）。授予的路径无法本地化时，服务端发一条错误通知并中断这一轮（`:1908-1929`）。
- **用户输入**。`request_user_input` 的参数是 `threadId`、`turnId`、`itemId`、`questions[]`、`isBlocking`、`autoResolutionMs`。每个问题有 `id`、`header`、`question`、`isOther`、`isSecret`，可选 `options[]`（`codex-rs/app-server/src/bespoke_event_handling.rs:899-906`）。空的 `answers` 是合法应答，本轮继续（`:1760-1790`）。`autoResolutionMs` 已弃用，是否阻塞看 `isBlocking`（`codex-rs/protocol/src/request_user_input.rs:31-42`）。这个工具只在计划模式下开放，其它模式下模型得到 `request_user_input is unavailable in ... mode`（`codex-rs/protocol/src/config_types.rs:700-702`；`codex-rs/core/src/tools/handlers/request_user_input_spec.rs:91-103`）。这个反向请求本身没有实测过。实测（0.177.1，非计划模式，`m9-userinput.ndjson`）：任务要求模型用这个工具提问，模型没有用，而是发了一条带 `questions` 的异步消息，`sleep` 30 秒，然后按自己的判断继续，见 §3。
- **动态工具**。只有 `thread/start` 带了 `dynamicTools` 才会有 `item/tool/call`（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:148-154`；`codex-rs/app-server/src/bespoke_event_handling.rs:1135-1165`）。
- **elicitation**。它来自 MCP server。host 在 `capabilities.extensions` 里声明的扩展被转成客户端能力，在 MCP 握手时交给 server（`codex-rs/app-server/src/request_processors/initialize_processor.rs:82-86`；`codex-rs/app-server-protocol/src/protocol/v1.rs:61-73`）。具体的放行条件在 `codex-rs/mcp` 里，不在这次的检出范围内。

## 6. 计划模式

- 进入方式是 `turn/start` 的 `collaborationMode`，它是 experimental（`codex-rs/app-server-protocol/src/protocol/v2/turn.rs:295-302`）。`thread/start` 没有对应的参数。
- 形状是 `{mode, settings{model, reasoning_effort, developer_instructions}}`，`mode` 取 `plan` 或 `default`（`codex-rs/protocol/src/config_types.rs:674-684`、`708-711`、`780-784`）。`developer_instructions` 为 `null` 时用该模式的内置指令（`codex-rs/app-server/src/request_processors/turn_processor.rs:484-498`）。
- `collaborationMode` 的优先级高于同一请求里的 `model`、`effort` 和 `developerInstructions`（`codex-rs/app-server-protocol/src/protocol/v2/turn.rs:295-296`）。
- 计划模式下 `update_plan` 工具不可用（`codex-rs/core/src/tools/handlers/plan.rs:89`），`request_user_input` 可用（`codex-rs/protocol/src/config_types.rs:700-702`）。
- 计划写好之后 agent 发什么，源码里没有读到。实测（0.177.1，`m5b-plan-turn.ndjson`）：`turn/start` 之后先有一条 `thread/settings/updated`，`threadSettings.collaborationMode.mode` 是 `plan`。agent 先跑了一条只读命令（`pwd && ls -la && rg --files …`），然后产出一条 `plan` 条目，整份计划在它的 `text` 里，期间有 113 条 `item/plan/delta`。这一轮自己以 `completed` 结束（15834 毫秒），没有最终消息，没有向 host 发任何请求，没有写文件。
- `collaboration_mode` 不是配置键。实测（0.177.1，`m5-plan.ndjson`）：把它放进 `thread/start` 的 `config` 后收到一条 `configWarning`，写着 "session-flags: `collaboration_mode` is ignored"，随后的 `thread/settings` 里没有它，agent 交的是一条普通的最终消息。
- 从计划转到实现有一个接口：`thread/prepareApprovedPlan`，experimental。参数是 `{threadId, markdown, attachmentPath?}`，应答是 `{prompt}`。它只能用在还没有活动轮次的新线程上，返回一条让线程执行计划的首条输入（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:1875-1901`；`codex-rs/core/src/session/approved_plan.rs:25-57`）。

无人值守时取回计划的做法：用 `collaborationMode: {mode: "plan"}` 起一轮，等 `turn/completed`，取最后一条 `plan` 条目的 `text`。这一轮自己结束，不需要 host 拒绝任何东西。

计划模式跟着线程走，不跟着某一轮（实测 0.177.1，`m11-plan-persist.ndjson`）：

- 一轮带了 `collaborationMode` 之后，线程就留在那个模式里。计划那一轮（L8）之后，同一线程的下一轮不带 `collaborationMode`（L115），仍然产出 `plan` 条目（L169），没有写文件。
- 换一个进程 `thread/resume` 这条线程，应答里的 `collaborationMode.mode` 是 `plan`（L197）；随后不带 `collaborationMode` 的一轮仍然只出计划（L198、L262）。
- `thread/resume` 只带审批策略和沙箱（`on-request`、`workspace-write`，L274-L290）改变不了这一点：那一轮照样只出计划（L291、L355）。
- 要让这一轮离开计划模式，在 `turn/start` 上明写 `collaborationMode: {mode: "default", settings: {…}}`（L364）：先来一条 `thread/settings/updated`（L365），然后命令执行，文件写出（L391）。之后这条线程不再回到计划模式，再续接一次应答里是 `default`（L438）。

所以实现那一轮必须明写 `default`。不带 `collaborationMode` 的意思是沿用线程现在的模式，不是 `default`。

计划模式下模型是否会改文件，源码里没有读到硬性保证。实测的那一轮没有改（`workspace-write` 沙箱，模型遵守了任务里“不要改文件”的要求）。桥接在计划模式下同时给 `read-only` 沙箱。这一条组合实测过（0.177.1，`m11-plan-persist.ndjson` L4-L106）：任务是要它建一个文件，模型只跑了一条只读命令（`pwd; ls -ld step1.txt`，因为文件不存在而退出码为 1），然后交计划；没有写文件，也没有向 host 发审批请求。模型没有尝试写，所以沙箱拒绝写入这一步没有被走到。

## 7. 登录

- `account/read` 的参数 `includeToken` 和 `refreshToken` 都默认 `false`（`codex-rs/app-server/src/request_processors/account_processor.rs:1123-1124`）。实测：两个都为 `false` 时应答有 `account`、`requiresOpenaiAuth`、`userId`、`workspaceRouting`，没有令牌（`probe2-0.171.0.json`）。
- `requiresOpenaiAuth` 取自当前 model provider 的设置（`codex-rs/app-server/src/request_processors/account_processor.rs:1129-1132`）。原型自己没有登录，`account/read` 照常返回本机已登录的账号（实测，`probe2-0.171.0.json`）。
- `account/chatgptAuthTokens/refresh` 只在 host 用 `account/login/start` 的 `chatgptAuthTokens` 类型自己交了令牌之后才会出现。这个登录类型标为“仅限 OpenAI 内部使用”，并且是 experimental（`codex-rs/app-server-protocol/src/protocol/v2/account.rs:98-115`）。走这条路时服务端装上刷新桥（`codex-rs/app-server/src/request_processors/account_processor.rs:942-954`）。
- 发送条件是后端请求返回 `401 Unauthorized`。参数是 `reason: "unauthorized"` 和 `previousAccountId`（`codex-rs/app-server-protocol/src/protocol/v2/account.rs:301-320`）。应答是 `{accessToken, chatgptAccountId, chatgptPlanType?}`（`codex-rs/app-server-protocol/src/protocol/v2/account.rs:322-329`）。
- host 刷新不了时：10 秒超时、回错误、应答形状不对、凭据无效，都让这次刷新失败，错误文本里不带令牌（`codex-rs/app-server/src/external_auth.rs:18`、`46-76`）。这一轮随后怎样结束由 core 决定，这次没有读到。刷新桥只由这种登录方式装上，用本机已有登录凭据的 host 不会收到这个请求。

## 8. 用量

- `thread/tokenUsage/updated` 在 core 每报一次 token 计数时发一次（`codex-rs/app-server/src/bespoke_event_handling.rs:1660-1676`）。实测：两次模型请求对应两条通知（L90、L110），每条后面跟一条 `account/rateLimits/updated`（L91、L111）。
- 内容是 `total`、`last` 和 `modelContextWindow`（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:2188-2203`）。`total` 累计整个线程，`last` 是最近一次的（实测 L110）。
- `inputTokens` 包含 `cachedInputTokens`。实测：`totalTokens` 33793 等于 `inputTokens` 33697 加 `outputTokens` 96，`cachedInputTokens` 13696 没有再加一次（L90）。
- `outputTokens` 是否包含 `reasoningOutputTokens` 没有确认。实测里 `reasoningOutputTokens` 是 0（L90、L110）。
- `account/rateLimits/read` 返回 `rateLimits`、`rateLimitsByLimitId`、`rateLimitResetCredits`、`ordinaryUsageAllowed` 等键（实测，`probe2-0.171.0.json`）。

## 9. 留盘与列表

### 写在哪里

| 内容 | 位置 | 依据 |
|---|---|---|
| 线程记录 | `~/.codex/sessions/`，文件名 `rollout-<时间>-<线程id>.jsonl` | `codex-rs/rollout/src/lib.rs:88`；`codex-rs/rollout/src/rollout_file_name.rs:67` |
| 归档的线程 | `~/.codex/archived_sessions/` | `codex-rs/rollout/src/lib.rs:89` |
| 规则文件 | `~/.codex/rules/default.rules` | `codex-rs/core/src/exec_policy.rs:965-967` |
| SQLite 状态库 | codex home 下，具体路径这次没有读到 | `codex-rs/app-server/src/lib.rs:679-687` |
| 日志 | 写进状态库，另有一份到 stderr | `codex-rs/app-server/src/lib.rs:740-758`、`767-772` |
| 守护进程的恢复文件和控制套接字 | `~/.codex/app-server-daemon/`、`~/.codex/app-server-control/` | `codex-rs/app-server-transport/src/transport/mod.rs:56-81` |

状态库损坏时服务端把库文件挪到备份目录再重建，并发一条警告（`codex-rs/app-server/src/lib.rs:1450-1513`）。

`ephemeral: true` 的线程不建线程持久化，也不进状态库（`codex-rs/core/src/session/session.rs:1109-1110`、`1216-1217`）。实测：应答里 `path` 是 `null`（L12）。

### `thread/list`

| 项 | 规则 | 依据 |
|---|---|---|
| `limit` | 默认 25，最大 100。超出被截到 100 | `codex-rs/app-server/src/request_processors/thread_processor.rs:67-68`、`2886-2889`。实测：要 200 得到 100（`probe2-0.171.0.json`） |
| `cursor`、`nextCursor` | `nextCursor` 为 `null` 表示没有更多 | `codex-rs/app-server-protocol/src/protocol/v2/thread.rs:1637-1650` |
| `sortKey`、`sortDirection` | 默认按创建时间，新的在前 | `thread.rs:1475-1480` |
| `sourceKinds` | 省略或空数组时只列交互式来源：`cli`、`vscode` 和两个自定义来源 | `codex-rs/app-server/src/filters.rs:6-15`；`codex-rs/rollout/src/lib.rs:90-96` |
| `cwd` | 只列会话 cwd 与给定路径完全相同的线程 | `thread.rs:1519-1522` |
| `archived` | `false` 或 `null` 时只列未归档的 | `thread.rs:1494-1497` |

第三方 host 起的线程默认会出现在列表里。原因是它不带 `--session-source` 时 `source` 就是 `vscode`，属于默认列出的来源（`codex-rs/app-server/src/main.rs:52-59`）。实测：默认列表里有 `vscode` 和 `cli` 两种来源，`status` 都是 `notLoaded`（`probe2-0.171.0.json`）。`sourceKinds` 里还有 `appServer`、`exec` 和几种子代理来源，要显式指定才列（`thread.rs:1592-1603`）。

桌面 app 会不会列出另一个进程起的线程，从这份源码看不出，桌面 app 的代码不在仓库里。能确定的是列表读的是磁盘上的记录，不是本进程内存里的线程（实测：100 条都是 `notLoaded`）。

实测留盘与续接（0.177.1，三个 app-server 进程先后运行，`m7a.ndjson`、`m7b.ndjson`；读取接口的形状第二次量过并留了档：`m13-read-probe.ndjson`，脚本 `read-probe.mjs`，不调用模型）：

- `thread/start` 带 `ephemeral: false`，跑完一轮。线程写进 `~/.codex/sessions/年/月/日/rollout-<时间>-<线程id>.jsonl`，那一轮之后是 171791 字节，到当天结束没有再变（`m13` 的脚本用 `stat` 记下了大小）。
- 另一个进程里 `thread/list {cwd, limit: 20}` 列出了它：`source` 是 `"vscode"`，`originator` 是 `clientInfo.name`，`path` 有值，`status` 是 `{"type": "notLoaded"}`，`name` 是 `null`，`preview` 是第一条用户消息，`turns` 是空数组。不带 `cwd` 的 `thread/list {limit: 10}` 里它排第一，与桌面端的线程并列。应答的键是 `data`、`readStates`、`nextCursor`、`backwardsCursor`（`m13` L18-L19）。
- `thread/read` 返回 `{thread, readState}`，其中 `thread.turns` 是空数组（`m13` L16-L17）。
- `thread/turns/list` 返回 `{data, nextCursor, backwardsCursor}`，`data` 新的在前，每一轮的 `itemsView` 是 `"summary"`，`items` 只有 `userMessage` 和最终那条 `agentMessage`（没有最终消息的计划轮只有 `userMessage`），没有 `commandExecution`（`m13` L12-L13）。
- `thread/items/list {threadId, limit}` 返回 `{data, nextCursor, backwardsCursor}`，`data` 的每一项是 `{turnId, item, startedAtMs, completedAtMs}`，条目是完整的（`commandExecution` 带状态，`plan`、`reasoning` 都在）（`m13` L14-L15）。完整的对话记录要么靠 host 在运行时从 `item/*` 通知里记，要么走这个接口。
- 第三个进程里 `thread/resume {threadId}` 之后又跑了一轮，正常完成。
- `initialize` 之前发 `thread/list`，得到 `-32600 "Not initialized"`（`m13` L1-L2）。

### 其它线程接口

- `thread/resume` 按 `threadId` 取，也可以给 `path`，可以带覆盖参数。`excludeTurns: true` 时不填 `thread.turns`，配合 `initialTurnsPage` 直接拿第一页（`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:368-444`）。
- **续接要带上策略和沙箱，而且只能带一次。** 实测（0.177.1，`m12-resume-defaults.ndjson`，都不调用模型）：
  - 不带参数的续接不会把线程原来的设置还给它。一条以 `workspace-write` 启动的线程，裸续接的应答是 `readOnly`（端到端测试里量到；它的线程记录里那一轮的 `turn_context` 是 `sandbox_policy: read-only`，带 `active_permission_profile: {id: ":read-only"}`）。另一条以 `danger-full-access` 启动的线程，裸续接的应答是不设沙箱（`m12-resume-defaults.ndjson`，标签 B）。也就是说这是 Codex 内部的回退，不是线程上一次的设置。
  - 一个进程里，同一条线程只有第一次 `thread/resume` 生效。先带 `never` 加 `danger-full-access` 续接，再带 `on-request` 加 `read-only` 续接，应答仍是前者；反过来也一样（S1、S2）。
  - 续接时给的设置会写回线程。带 `untrusted` 加 `read-only` 续接（之后没有跑任何一轮），新进程裸续接的应答是 `untrusted` 加 `readOnly`（S3）。审查者和模型是不是也这样，没有区分出来。
  - `thread/read` 的应答只有 `readState` 和 `thread`，不说线程在不在计划模式。
  - 只起了线程、没跑过一轮的，不留盘，之后续接得到 `-32600 "no rollout found for thread id …"`。

  所以 host 没法先问线程在什么模式再决定给什么沙箱：只能照自己的默认值续接；发现线程在计划模式而需要另一个沙箱时，换一个进程再续接一次。计划模式本身留在线程上（§6）。
- `thread/read`、`thread/turns/list`、`thread/items/list` 用来取记录，后两个每页最多 100 条（`thread.rs:1808`、`1906`、`1940`；`codex-rs/app-server/src/request_processors/thread_processor.rs:6333-6335`）。第一条用户消息之前 `thread/turns/list` 不可用（`thread_processor.rs:6747-6757`）。
- `thread/name/set` 改名字（`thread.rs:817`）。`thread/archive` 归档（`thread.rs:730`）。归档和删除一个还在用的内部工作线程会得到 `-32600`（`codex-rs/app-server/README.md:269-277`）。

### 两个进程共用一个 `~/.codex`

启动锁只在 unix 套接字传输下才有，stdio 没有（`codex-rs/app-server/src/lib.rs:671-678`、`883`）。实测：桌面 app 的线程在磁盘上时，另一个 app-server 进程照样启动线程并跑完一轮（L12-L117），列出的 100 条里 85 条的 originator 是桌面端。两个进程同时写同一个线程或同时写状态库是否安全，源码里没有读到保证。

## 10. 错误

### JSON-RPC 错误码

| 情形 | 错误 | 位置 |
|---|---|---|
| 方法名服务端不认识，或参数不符合该方法的形状 | `-32600`，`"Invalid request: ..."` | `codex-rs/app-server/src/message_processor.rs:123-128`；`codex-rs/app-server-protocol/src/protocol/common.rs:274-292` |
| 未握手就发请求，或用了 experimental 方法而没有声明 | `-32600` | `message_processor.rs:1042-1050` |
| 带 `permissionProfile` 参数 | `-32602`，提示改用 `permissions` | `message_processor.rs:135-149` |
| `thread/list` 的 ID 过滤不合法 | `-32602` | `codex-rs/app-server/README.md:57-63` |
| `thread/resume` 找不到线程 | `-32600`，`"no rollout found for thread id ..."` | `thread_processor.rs:6734-6746` |
| 读线程时的其它存储错误 | `-32603` | `thread_processor.rs:6734-6746` |
| 服务端正在关闭 | `-32600`，`data.reason` 是 `"serverShuttingDown"` | `codex-rs/app-server/src/error_code.rs:10-14`；`codex-rs/app-server/README.md:89-93` |
| 处理器内部错误 | `-32603` | `codex-rs/app-server/src/error_code.rs:28-30` |

`-32601` 有定义，但请求解析这条路径不用它（`codex-rs/app-server/src/error_code.rs:20-22`）。

### 轮次错误

`turn.error.codexErrorInfo` 的取值（`codex-rs/app-server-protocol/src/protocol/v2/shared.rs:76-134`）：`contextWindowExceeded`、`sessionBudgetExceeded`、`usageLimitExceeded`、`rateLimitExceeded`、`flexUnavailable`、`serverOverloaded`、`modelNotFound`、`policyCapacityUnavailable`、`inferenceHookDenied`、`cyberPolicy`、`bioPolicy`、`misalignmentPolicyViolation`、`tooManyDenials`、`httpConnectionFailed`、`responseStreamConnectionFailed`、`internalServerError`、`unauthorized`、`badRequest`、`threadRollbackFailed`、`sandboxError`、`responseStreamDisconnected`、`responseTooManyFailedAttempts`、`activeTurnNotSteerable`、`other`。带 `httpStatusCode` 的几个是 `{httpStatusCode}` 对象。

core 的错误怎样映射过来（`codex-rs/protocol/src/error.rs:569-615`）：

| core 错误 | `codexErrorInfo` |
|---|---|
| `UsageLimitReached`、`QuotaExceeded`、`UsageNotIncluded` | `usageLimitExceeded` |
| `RateLimitExceeded` | `rateLimitExceeded` |
| `RetryLimit` | `responseTooManyFailedAttempts` |
| `ConnectionFailed`、`UnexpectedStatus` 等 | `httpConnectionFailed` |
| `RefreshTokenFailed` | `unauthorized` |
| `Sandbox` | `sandboxError` |

哪些上游响应对应 `usageLimitExceeded`、哪些对应 `rateLimitExceeded`，这次没有读到产生这两种错误的上游代码。

`threadRollbackFailed` 和 `activeTurnNotSteerable` 不改变轮次状态，其余都让轮次记为失败（`codex-rs/protocol/src/protocol.rs:2160-2186`）。出错时服务端先发一条 `error` 通知，`willRetry` 是 `false`（`codex-rs/app-server/src/bespoke_event_handling.rs:1694-1710`）。

### 服务端自己做的重试

| 错误类别 | 策略 | 位置 |
|---|---|---|
| `UsageLimitReached`、`FlexUnavailable`、`ModelNotFound`、`ContextWindowExceeded`、沙箱错误等 | 不重试 | `codex-rs/protocol/src/error.rs:496-519` |
| `ServerOverloaded`、`RetryLimit` | 按服务端的指示 | `error.rs:520-522` |
| `RateLimitExceeded`、超时、连接失败、`InternalServerError` | 退避重试 | `error.rs:524-536` |

重试时服务端发 `error` 通知，`willRetry` 是 `true`（`codex-rs/app-server/src/bespoke_event_handling.rs:1106-1123`）。连接重试从 5 秒开始，每次翻倍，上限 60 秒（`codex-rs/core/src/responses_retry.rs:23-24`、`107-132`）。重试次数的上限在 `max_retries` 里，它的取值这次没有读到。

## 11. 官方 SDK 的做法

`sdk/typescript` 在这个 tag 下不驱动 `codex app-server`。它启动的是 `codex exec --experimental-json`，把 prompt 写进 stdin，从 stdout 逐行读 JSON 事件（`sdk/typescript/src/exec.ts:95`、`215-216`、`238-247`；`sdk/typescript/README.md:5`）。它不发 `clientInfo`，不调用任何 app-server 方法。

它值得照抄的部分：

- 找二进制。先用调用方给的路径。否则从 `@openai/codex` 找到平台包，取 `vendor/<target>/bin/codex`，旧布局是 `vendor/<target>/codex/codex`，并把包里的 `codex-path` 目录放到 `PATH` 最前面（`sdk/typescript/src/exec.ts:81-84`、`356-457`、`463-481`）。
- 环境变量默认继承 `process.env`，调用方给了就用给的那份（`sdk/typescript/src/exec.ts:183-192`）。
- 逐行读 stdout 时设 `crlfDelay: Infinity`，避免把 CR 结尾的行拆错（`sdk/typescript/src/exec.ts:238-241`）。

不应照抄的部分：它设 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` 来标记来源（`sdk/typescript/src/exec.ts:48-49`、`193-195`）。源码注释说这个变量计划移除（`codex-rs/app-server/src/request_processors/initialize_processor.rs:178-183`）。host 应该用 `clientInfo.name`。

仓库里唯一发出 `initialize` 的客户端是进程内的 Rust 客户端。它发 `clientInfo{name, version}`，`title` 是空，`requestAttestation` 是 `false`，`extensions` 是空（`codex-rs/app-server-client/src/lib.rs:275-298`）。它走进程内通道，不是 stdio，只能当作握手参数的参照。

## 12. 版本差异

实测，三个版本的只读探测（`probe2-0.171.0.json`、`probe2-0.174.0-alpha.17.json`、`probe2-0.177.1.json`）：

- `initialize` 应答都是同样的四个键。`account/read` 在不带 `--list` 的两个版本里返回同样的键。
- 握手后到 `account/read` 结束，0.171.0 收到 `configWarning`、`remoteControl/status/changed`、`account/updated`。0.177.1 多一条 `skills/changed`。0.174.0-alpha.17 与 0.171.0 相同。
- `ServerRequest.ts` 在 0.171.0 和 0.177.1 之间没有差异（实测：两份生成的类型文件 diff 为空）。其余类型文件从 798 个变成 817 个，0.177.1 多 20 个 `v2/` 文件、少 1 个顶层文件，有 33 个文件内容不同，没有逐个比对（实测：`diff -rq` 和 `comm`）。
- 类型文件是各个二进制自己生成的，`<codex> app-server generate-ts --out <目录>`，带 `--experimental` 和不带各跑一次，两个版本共四份（2026-12-12）。不带时 0.171.0 是 798 个 `.ts` 文件，0.177.1 是 817 个，上面一条比的就是这两份。带时是 968 和 998 个。不带 `--experimental` 的输出里 `v2/TurnStartParams.ts` 没有 `collaborationMode`，带的输出里有，两个版本都是（实测：对四份生成结果 `grep -c`）。0.177.1 带选项的输出比不带的只多不少文件，另有 28 个同名文件内容不同，没有逐个比对（实测：`diff -rq`）。
- 0.171.0 的 `thread/list` 能列出 0.177.1 和 0.174.0-alpha.17 写下的线程（`probe2-0.171.0.json` 样本里的 `cliVersion`）。

## 13. 没有确认的地方

用之前先验证：

- 起了子代理线程的一轮是否等到子代理结束才 `turn/completed`。
- `item/fileChange/requestApproval`、`item/permissions/requestApproval`、`mcpServer/elicitation/request`、`item/tool/call`、`account/chatgptAuthTokens/refresh`、`attestation/generate` 没有在真实服务端上见过，只有源码和假 app-server。
- 自动审查（`approvals_reviewer` 是 `auto_review`）替 host 做决定时，host 收到什么通知，没有实测。实测到 `auto_review` 生效的那一轮里，命令靠 `allow` 规则绕过了沙箱，没有产生审批。
- `request_user_input` 的 `isBlocking` 和自动超时在 core 里怎样生效。MCP elicitation 的确切放行条件。
- `outputTokens` 是否包含 `reasoningOutputTokens`。`usageLimitExceeded` 和 `rateLimitExceeded` 各自对应哪些上游响应。
- 桌面 app 是否列出别的进程起的线程。两个 app-server 进程同时写同一个 `~/.codex` 是否安全。状态库的具体路径。
- 项目级配置的信任规则细节。已知的只有两条：规则文件里用户层和项目层可以被整体忽略（`codex-rs/core/src/exec_policy.rs:749-761`）；`thread/start` 不会替一个没有项目标记、没有 Git 仓库、没有 `.codex` 目录的地方记下信任（`codex-rs/app-server/README.md:254-259`）。
- 两个旧审批名字对应的旧 API 是否还接受。0.171.0 是否接受 `on-failure`（源码说是别名，0.177.1 实测拒绝）。
- `thread/resume` 给的审查者和模型是否写回线程。策略和沙箱写回，实测（§9）；这两项没有区分出来。只带其中一项续接时另一项是什么，也没有量。

## 14. 实测记录

每一行是一次真实任务，一轮一行，都花 ChatGPT 套餐的额度。日志在 `.audit/proto/` 下，文件名如表。除前两行外都是桌面 app 自带的 0.177.1；标注 CLI 的是独立安装的 0.171.0。任务文本都是英文，让模型只跑指定的命令、不许换办法。

| 日志 | 设置 | 任务 | 结果 |
|---|---|---|---|
| `log-handshake-0.171.0.ndjson` | CLI，握手 | 无 | 握手和 `thread/start` 成功，没有调用模型 |
| `log-turn-0.171.0.ndjson` | CLI，`on-request`，`workspace-write`，不留盘 | 建 `hello.py` 并运行 | `completed`，10977 毫秒，文件由 shell 命令建出，没有 `fileChange` 条目，67630 token |
| `m1.ndjson` | CLI，默认模型 | 联网的 `curl` | `failed`，`modelNotFound`：0.171.0 不认识配置里的默认模型 |
| `m1b.ndjson` | `on-request`，`workspace-write` | 联网的 `curl` | `completed`，`200`，没有审批请求（命令命中 `allow` 规则） |
| `m2-desktop.ndjson`、`m2-cli.ndjson` | `on-request`，`workspace-write` | 往家目录写文件并联网 | `completed`，写入 `Operation not permitted`，域名解析失败 |
| `e1-reviewer-user.ndjson` | 同上，`approvalsReviewer: "user"`，拒绝一切 | 联网的 `curl` | `completed`，`200`，没有审批请求 |
| `e2.ndjson` | 同上 | 数代理变量、`curl`、`nc` | 代理变量 0 个，`curl` 000，直连被拦 |
| `m3-untrusted-accept.ndjson` | `untrusted`，`workspace-write`，批准 | 建工作目录里的文件 | 审批请求先到 host，命令执行 |
| `m3b-untrusted-decline.ndjson` | 同上，拒绝 | 同上 | 条目 `declined`，`completed`，文件没有生成 |
| `m4-onfailure-decline.ndjson` | `on-failure` | 建家目录里的文件 | `thread/start` 被拒，`-32600` |
| `m5-plan.ndjson` | `read-only`，`config` 里给 `collaboration_mode` | 做计划 | 配置键被忽略；交了一条普通最终消息，没有写文件 |
| `m5b-plan-turn.ndjson` | `workspace-write`，`turn/start` 带 `collaborationMode` | 做计划 | `plan` 条目，`completed`，没有最终消息，没有写文件 |
| `m6-interrupt.ndjson` | `on-request` | `sleep 45`，9 秒后中断 | `interrupted`，9019 毫秒；命令已经开始（L86），中断后没有 `item/completed` |
| `m6b-interrupt-running.ndjson` | 同上，17 秒后中断 | 同上 | `interrupted`，命令条目没有 `item/completed`，进程消失 |
| `m7a.ndjson`、`m7b.ndjson` | `on-request`，留盘 | 建 `notes.txt`，续接后追加一行 | 两轮都 `completed`，见 §9 |
| `m9-userinput.ndjson` | `on-request` | 用 `request_user_input` 提问 | 模型改用异步提问，`sleep` 30 秒后自己继续 |
| `m10-escalation-decline.ndjson` | `on-request`，拒绝 | 往家目录写文件 | 提权请求到了 host，被拒绝，`completed`，文件没有生成 |
| `m11-plan-persist.ndjson` L4-L169 | `on-request`，`read-only`，`turn/start` 带 `collaborationMode: plan`；之后同一进程再跑一轮不带 | 建 `step1.txt`、`step2.txt` | 两轮都是 `plan` 条目，`completed`，各跑了一条只读命令，没有写文件，没有审批请求 |
| 同上 L181-L262 | 新进程 `thread/resume`，不带参数 | 建 `step3.txt` | 应答里 `collaborationMode.mode` 是 `plan`；`plan` 条目，没有写文件 |
| 同上 L274-L355 | 新进程 `thread/resume`，带 `on-request`、`workspace-write` | 建 `step4.txt` | 仍然只出 `plan` 条目，没有写文件 |
| 同上 L364-L391 | 同一进程，`turn/start` 带 `collaborationMode: default` | 建 `step5.txt` | 命令执行，文件写出，`completed` |
| 同上 L422-L438 | 新进程 `thread/resume`，不带参数，不跑任务 | 无 | 应答里 `collaborationMode.mode` 是 `default`，沙箱是 `readOnly`（裸续接的回退值，见 §9） |
| 同上 L453-L532 | `never`，`danger-full-access` | 建 `yolo.txt` 并打印 | `completed`，一条命令直接执行，没有审批请求 |

第 18 次真实任务不是原型跑的，是桥接自己的驱动（`src/codex/`）：`smoke-real.mjs`，0.177.1，`guarded`（`on-request` 加 `workspace-write`），建 `hello.py` 并运行，`completed`。它的输出只打印在了终端上，没有留档，所以这里不引用它的数字。同样的任务此后由端到端测试的 `run` 用例对真实的 `bin/codex-bridge` 跑过三次，都通过（`test/e2e/bridge.e2e.test.js`，日志留在 `.audit/e2e/`）。`m11-plan-persist.ndjson` 里的六轮是第 19 到第 24 次真实任务，脚本 `plan-persist.mjs` 和 `after-plan.mjs`。

只读探测（不调用模型）：`probe2-0.171.0.json`、`probe2-0.177.1.json`、`probe2-0.174.0-alpha.17.json`，脚本是 `probe2.mjs`。三个版本的握手都成立。续接的规则也是只读探测出来的：`m12-resume-defaults.ndjson`（脚本 `resume-defaults.mjs`、`resume-twice.mjs`，标签 S1、S2、S3），用的还是上表 `m11` 里那两条线程。

## 15. 交互控制的协议依据

本节按公开源码、生成的 TypeScript 类型和本仓库假 app-server 编写。本节原先仅有假 app-server 的交互验证。下文补充桌面 App bundle 0.180.0-alpha.5.1 实测曾出现的原轮已结束但问题未答场景。§14 中已有的命令审批、异步消息和中断实测各自只证明当时观察到的报文。下列链接固定在 `rust-v0.177.4`。

### 追加输入

- [TurnSteerParams.ts](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/typescript/v2/TurnSteerParams.ts)、[UserInput.ts](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/typescript/v2/UserInput.ts) 和 [TurnSteerResponse.ts](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/typescript/v2/TurnSteerResponse.ts) 给出 `turn/steer` 的形状。桥接发送 `{threadId, expectedTurnId, input: [{type: "text", text, text_elements: []}]}`，只接受对应 RPC 应答里的 `turnId === expectedTurnId`。也可对照 [turn.rs 的参数](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L328-L368)。
- [握手返回值](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v1.rs#L76-L88) 没有方法清单。[服务端处理](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server/src/request_processors/turn_processor.rs#L1298-L1441) 会检查活动轮次和输入。一轮尚未结束也可能拒绝追加。不能用版本号或握手成功推定某次追加可行。
- 桥接只在调用方明确发送时尝试一次。收到匹配应答表示服务端接受了输入，模型有没有采用要看本轮结果。桥接在收到本轮的 `turn/completed` 或请求中断时就撤销未获回执的追加。若同一批帧先有匹配应答、后有结束通知，保留已接受的结论。反过来则没有可确认的回执。没有第二个 `turn/start`，也不会自动续接。

### 同步请求和异步提问

- [阻塞问题的类型](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L1975-L2055) 里，每题有独立的 `id`。桥接对一个 `item/tool/requestUserInput` 只回一帧，以原 RPC 的 `id` 返回 `{answers: {<原问题 id>: {answers: [<文本>]}}}`。仅支持阻塞请求，`isBlocking` 缺省按真处理。不依赖弃用的 `autoResolutionMs`。
- [异步消息的问题](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/protocol/src/items.rs#L152-L162) 可以只有 `title` 和 `options`。§3 的 `delivery: "async"` 通知没有可应答的 RPC。桥接为每题生成本地 id，`answer` 将题目和答复作为普通文本追加。没有直接绑定模型内部问题的协议保证。轮次成功结束后，安全的未答问题移入独立的 `deferredQuestions`；明确确认后才用 `continue` 开启原线程的新一轮。追加回执不明确不自动重试。
- [serverRequest/resolved](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/typescript/v2/ServerRequestResolvedNotification.ts) 只带 `threadId` 和 `requestId`。按[服务端线程状态实现](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server/src/thread_state.rs#L339-L359)，它也可能来自撤销。桥接按线程和带类型的原 RPC id 移除仍等待的请求，不把该通知当成对用户答案的确认。
- [命令审批参数](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L1692-L1753) 中，同一条目可以有多次审批。不能只用 `itemId` 定位。命令和补丁只回 `accept` 或 `decline`。按[权限应答类型](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/permissions.rs#L860-L894)，权限申请的最短范围是 `turn`，本轮之后不延续。

[FileChangeRequestApprovalParams.ts](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/typescript/v2/FileChangeRequestApprovalParams.ts) 把 `grantRoot` 标为不稳定字段，可能请求本会话剩余时间内的目录写权限，实际是否生效仍不确定。尽管[审批决定](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/schema/typescript/v2/FileChangeApprovalDecision.ts) 区分 `accept` 和 `acceptForSession`，交互模式仍对非空 `grantRoot` 关闭批准选项。补丁没有可展示的完整改动、命令为 `writeStdin` 或无法确认是普通命令或人工命令时，也只允许拒绝。无人值守的既有策略保持不变。

### 建议的单轮人工验证（未执行）

先核对目标二进制的版本及对应版本生成的上述类型，确认 `turn/steer` 有 `expectedTurnId` 和返回的 `turnId`。用独立临时项目和运行目录执行一次 `start --interactive --mode plan --approvals-reviewer user --timeout 90`，任务要求先用 `request_user_input` 问一个有两个普通选项的问题，等答复后只给计划，不运行命令、不改文件。轮询 `status`，只按实际出现的待办操作。若观察到阻塞问题，经 stdin 回答后核对 `sent`、`wait` 的同一线程和轮次及计划内容。有活跃时间窗时可以另发一次非敏感 `steer`，核对匹配回执和计划。若只出现异步消息，只能验证追加输入。没有出现的请求类型仍待实测。不要为补测自动新开任务。

#### 0.180.0-alpha.5.1 异步问题生命周期

桌面 App bundle 上的先前实测出现带 `title` 与 `options` 的异步 `agentMessage`，距离实际的 `turn/completed` 约 4.8 秒，原轮已完成但问题未回答；这不是仍在运行的阻塞 RPC。与安装的同版本二进制生成的 TypeScript schema 核对：`AsyncUserInputQuestion` 仍是 `{title, options}`；`TurnSteerParams` 必须有 `expectedTurnId`，`TurnSteerResponse` 返回 `turnId`；真正的 `ToolRequestUserInputParams` 有 `threadId, turnId, itemId, questions, isBlocking, autoResolutionMs`。新轮前使用 `thread/turns/list` 的 `{threadId, limit:1, sortDirection:"desc", itemsView:"notLoaded"}` 核对原轮仍是最新已完成轮。确定性假服务端测试涵盖原 RPC、活动轮追加、原轮结束后明确新轮、inactive-turn/迟到回执竞态与已前进线程。假服务端证明控制路径，不代表模型必然遵循指示。

**一次受控实测（2026-12-26，0.180.0-alpha.5.1，CLI 入口，ChatGPT 登录，gpt-6.3-astra / low）。** 在空的临时目录和独立运行记录中发起一项虚构选择题（Redwood / Birch），仅选择 Birch 才返回不同于题目选项的唯一结果标记 `CB_PROOF_B_826C`：

- 原轮收到异步问题后完成，原回复 `Question pending`；`wait` 为 `state: completed, taskState: waiting_for_input`，`status` 为 `waiting_for_input / turnState: completed, alive: false, controlActive: false, pending: []`，同时存在一个相同问题 id 的 `awaiting_continuation` 条目。
- 明确取得授权的一次 `continue` 先发出 `thread/resume`、`thread/turns/list` 再发出一次 `turn/start`，成功退出 0，返回唯一标记 `CB_PROOF_B_826C`。两轮线程 id 相同而轮 id 不同，`continuedSession: true` 且 `continuationOf` 和原运行的回执匹配；计划模式、`on-request`、`user`、只读沙箱及关闭网络访问设置完全相同。
- 原轮两个模型请求，新轮一个模型请求（合计两轮、三个模型请求），皆报告 `credentialSources: ["login"]`。没有自动重试、没有另外启动任务、没有工具调用及工作目录文件变更；私有回答提示全文未出现在 bridge wire 记录里。
- 离线完整 suite 为 256/256；真实阻塞 RPC、活跃轮 steer 与 inactive-turn/迟到 ACK 竞态仍只有确定性 fake 回放的验证，不将此次实测扩展为那些路径的真实验证。

### watch 与单次产物授权的验证范围

以下功能依据当前桥接源码和假 app-server 测试：[watch 快照和终态审批等待](result.md#等待审批提问和本轮结束)、[macOS 单次 stat 授权](unattended.md#给一项测试产物检查预先授权)。真实 Codex 协议的匹配率和等待时长没有实测。§4 的历史命令审批包含登录 shell 包装，这种报文不会命中当前的单次授权。
