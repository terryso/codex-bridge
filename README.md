# codex-bridge

[English](README.en.md)

codex-bridge 让外部程序（脚本、其他 agent）在 OpenAI Codex 里发起任务，并拿到结构化的结果。它是零依赖的命令行工具，也是 Node 库。它不是 OpenAI 官方项目。它是 [zcode-bridge](https://github.com/terryso/zcode-bridge) 的姊妹项目，后者对 ZCode 做同一件事：命令、退出码和结果文档的字段与它相同，Codex 没有的除外。

实测环境是 macOS arm64，Codex 0.177.1（桌面 app 自带的二进制）和 0.171.0（独立安装的 CLI）。单元测试不用真的 Codex，跑在一个讲同一套协议的假 app-server 上。

## 目标

让一段脚本或者另一个 agent 能把一件事交给 Codex 做，再用程序判断做得怎么样。任务结束时 stdout 只有一个 JSON 文档，里面有 agent 的最终回复、退出状态、每一次工具调用、改动的文件和 token 用量。进度都走 stderr。调用方读退出码和这个文档就够。

## 原理

Codex 桌面 app 启动 `codex app-server`，用 app-server 协议（JSON-RPC 2.0，stdio）和它说话。app-server 在运行中会反过来请求 host，例如请求批准一条命令、向用户提问。codex-bridge 做的是 host 这一半。它启动同一个二进制，所以跑的是真正的 Codex，用的是你本机 `~/.codex` 里的配置和登录态。

```
codex-bridge run / start
  │  找到 codex 二进制，给工作目录拍一份快照
  ▼
codex app-server（<codex> app-server，JSON-RPC 2.0 over stdio）
  │  initialize → account/read（不要令牌）→ thread/start 或 thread/resume
  │  turn/start 发送任务
  │  一边收事件，一边应答 app-server 的反向请求（审批、提问）
  │  turn/completed
  ▼
再量一次工作目录 → 结果文档（stdout 里的一个 JSON）
```

这个协议是双向的。桥接默认按无人值守策略应答。带 `--interactive` 启动时，调用方可以在同一轮里回答问题、决定审批或追加要求。没有实现的请求回一个错误，名字记进结果。

它不做这几件事：

- 不替用户做信任决定。凡是桌面 app 会弹窗让用户确认的事（审批、提问、MCP 表单），无人值守时的应答都写在"无人值守时的默认行为"一节：要么是那里写明的默认值，要么需要显式参数。线程的审查者、规则文件、钩子和 MCP server 沿用你 Codex 里的配置。
- 不修改 Codex，不写 Codex 的私有数据（`~/.codex/` 下的状态库和会话文件）。会话只通过 app-server 协议读。线程留盘是 Codex 自己做的事。
- 不读 `~/.codex/auth.json`，不向 Codex 传递任何凭据。登录态由 app-server 自己加载。邮箱和账号 id 不出现在结果文档、事件、日志和 `--record-wire` 的报文记录里。

协议的逐帧记录、实测时序和源码出处见 [docs/protocol.md](docs/protocol.md)。

## 安装

要求 PATH 上有 Node.js 20 或更新的版本（或者用 `CODEX_BRIDGE_NODE` 指定一个），装了 Codex 桌面 app 或 `codex` CLI，并且在 Codex 里登录过至少一次。桥接没有别的运行时可用。

```bash
git clone https://github.com/terryso/codex-bridge.git
cd codex-bridge
ln -s "$PWD/bin/codex-bridge" /usr/local/bin/codex-bridge   # 或者 PATH 里的任何目录
codex-bridge doctor          # 环境自检，不调用模型
```

之后的示例都直接写 `codex-bridge`。没有建软链接时，把它换成仓库里的 `bin/codex-bridge`。agent 的 shell 里 `PATH` 可能没有这个目录，这时在每一条命令里写全路径，不要指望上一次设置的变量还在：

```bash
/path/to/codex-bridge/bin/codex-bridge run "…" --cwd ~/code/my-repo
```

给 agent 看的使用说明在 [skills/codex-bridge/SKILL.md](skills/codex-bridge/SKILL.md)。它是英文的，比本页短，只讲怎么用和容易出错的地方。agent 从 `~/.agents/skills/` 读技能的话，装上它：

```bash
ln -s "$PWD/skills/codex-bridge" ~/.agents/skills/codex-bridge
```

## 用法

### 给 agent 的最短用法

```bash
codex-bridge doctor                                  # 环境自检，不调用模型
codex-bridge run "修复 src/utils/date.ts 的时区 bug 并跑相关测试" --cwd ~/code/my-repo
```

`run` 一直阻塞到任务结束。stdout 只输出一个 JSON 文档。stderr 输出进度，可以忽略。判断结果看两处：

1. 退出码。`0` 表示这一轮正常结束，其余见"退出码"。
2. JSON 里的 `ok`、`state`、`response`（agent 的最终回复）、`sessionId`、`toolCalls`、`fileChanges`、`warnings`。

任务的时长可能超过你 shell 的超时时间，这时放到后台：

```bash
codex-bridge start "重构支付模块并让测试通过" --cwd ~/code/my-repo   # 立即返回 {"runId": ...}
codex-bridge wait  <runId>                        # 阻塞到结束，打印结果 JSON
codex-bridge status <runId>                       # 随时看进度
codex-bridge stop  <runId>                        # 中止任务
```

要继续同一个线程（上下文保留，适合追加修改）：

```bash
codex-bridge run "给刚才的改动补一个单元测试" --cwd ~/code/my-repo --session <sessionId>
```

给 agent 的规则：

- 退出码为 `0` 且 `ok: true`，只说明这一轮正常结束。agent 说"做不到"、某一步被拒绝、它提的问题没有人回答时，退出码都是 `0`。每次都读 `warnings`，用 `toolCalls` 和 `fileChanges` 核对任务要的事做了没有，不要只凭 `response` 的措辞下结论。
- 可能超过 shell 超时时间的任务用 `start` + `wait`，不要让 `run` 阻塞你的 shell。
- 一个线程只处理一条任务线。交互任务执行中用 `steer` 追加要求，结束后用 `--session` 追问，换了话题就新开线程。
- 新线程默认是 `guarded`，在沙箱里干活。到达桥接的审批请求默认被批准，并记在 `permissions[]` 和 `warnings` 里，汇报时要告诉用户。只想要方案就用 `--mode plan`。
- 模式不跟着线程走，plan 除外。续接时不带 `--mode`，这一轮按 `guarded` 跑，不管上一轮带的是什么。
- plan 跟着线程走。续接一条 plan 线程而不带 `--mode`，它仍然只出计划。要它改文件，带 `--mode guarded`。
- 一次运行是一轮，桥接只等这一轮。每一轮都要花 token。不要为了看进度再发起运行，用 `status` 和 `log --follow`。
- 退出码是 `4` 或 `5` 时也读 `response` 和 `toolCalls`，到那时收到的内容都在。

### 命令

| 命令 | 作用 |
|---|---|
| `run [text] [选项]` | 跑一个任务，等它结束，打印结果 |
| `start [text] [选项]` | 在后台跑一个任务，立即返回 `runId` 和接下来几条命令 |
| `wait [runId] [--timeout S]` | 等后台任务结束并打印结果。省略 runId 表示最近一次 |
| `watch <runId> --json [--cursor C] [--timeout S]` | 等待待办变化或本轮结束，返回[一份精简快照](docs/result.md)。省略游标时，已有待办立即返回 |
| `status [runId] [--full]` | 当前状态、交互任务的待办 `pending`、最近 15 行进度、子代理观测及精简结果。旧版完整结果用 `--full` |
| `answer <runId> <questionId> [-]` | 从 stdin 读纯文本，回答 `pending` 里的一个问题 |
| `continue <runId> <questionId> [-]` | 仅在调用者确认后，从 stdin 读取普通答案，在原线程开启新一轮（消耗模型额度） |
| `approve <runId> <approvalId>` | 批准指定请求。命令和补丁只批这一次，权限申请最多授予到本轮结束 |
| `deny <runId> <approvalId>` | 拒绝指定请求 |
| `steer <runId> [-]` | 从 stdin 读纯文本，给当前活跃轮次追加要求 |
| `verify <runId> [--timeout S] -- <program> [args...]` | 在已完成运行的工作目录执行调用者明确指定的项目验证命令，不调用模型；独立记录验证结果 |
| `log [runId] [--follow] [--tail N]` | 以纯文本看进度。`--follow` 跟到运行结束 |
| `stop [runId]` | 中止任务。任务在 `stop` 到达前已经结束的话，`stop` 直接打印任务自己的结果，不会把结果改成"已中止"。跑这次任务的进程已经不在时，`stop` 不向任何进程发信号，即使它的 pid 已被别的进程占用 |
| `list [--limit N]` | 最近的运行记录，新的在前 |
| `show [runId]` | 结果和完整的对话记录，含每一步工具调用的输入输出 |
| `sessions [--cwd DIR] [--limit N]` | Codex 里已有的线程，用来找 `--session` 的 id。`--cwd` 只列那个目录下的 |
| `doctor [--no-probe]` | 环境自检，不调用模型。默认启动一次 app-server 问三件事。`--no-probe` 什么都不启动 |

`run` 和 `start` 的选项：

| 选项 | 说明 |
|---|---|
| `--cwd <dir>` | 任务的工作目录，必须是已存在的目录。默认是当前目录 |
| `--mode <mode>` | `guarded`、`build`、`edit`、`yolo`、`plan`。不带它时，新线程和续接的线程一样，审批策略都是 `on-request`，沙箱都是 `workspace-write`。线程在 plan 模式里时例外，见"无人值守时的默认行为" |
| `--session <id>` | 续接已有的线程，不新建。id 是一次结果的 `sessionId`，`codex-bridge sessions` 列出它们 |
| `--model <id>` | 模型的 id，以 Codex 的叫法为准。默认是你在 Codex 里配置的模型 |
| `--thought-level <level>` | 思考档位，模型接受的其中一个。默认是 Codex 给这个模型配的档位 |
| `--permission-policy <allow\|deny>` | 无人值守时怎样应答到达桥接的审批请求。默认 `allow` |
| `--interactive` | 启用本机交互控制，等待调用方处理阻塞问题和审批。与 `--permission-policy` 互斥 |
| `--approve-once <command>` | 仅限新交互任务。为指定工作区的一个已有产物预先批准一次 [macOS stat 检查](docs/unattended.md)。未命中时沿用交互流程 |
| `--interaction-timeout <sec>` | 仅用于 `--interactive`。每个请求的等待秒数，默认 300，须大于 0 且不超过 86400 |
| `--approvals-reviewer <user\|auto_review\|guardian_subagent>` | 谁先看审批请求。默认不发，沿用你 Codex 里的 `approvals_reviewer` |
| `--timeout <sec>` | 超时后中止任务。`0` 表示不限，这是默认值。可以是小数 |
| `--record-wire` | 把协议报文写到 `wire.ndjson`，供调试。账号标识写成 `<redacted>`。交互模式只记报文元数据。格式见 [docs/result.md](docs/result.md) |
| `--quiet` | stderr 不输出进度 |
| `--compact` | JSON 压成一行 |
| `--debug` | 命令抛出错误时，在 stderr 多打一行堆栈 |
| `--file <path>` | 从文件读任务文本 |

`--limit` 和 `--tail` 取 1 到 1000 的整数，`--limit` 默认是 50。

任务文本有三种给法：直接当参数（多个参数会以空格拼接）、`--file <路径>`，或者用 `-` 从 stdin 读（适合长 prompt）：

```bash
codex-bridge run - --cwd ~/code/my-repo <<'EOF'
检查 src/api 里没有处理的 promise 拒绝，
逐个修好，然后跑 npm test 并报告结果。
EOF
```

任务文本不加引号、中间夹着选项时，结果取决于选项带不带值。带值的选项把它后面那个词当成自己的值：`run fix the --thought-level handling` 跑的任务是 `fix the`，档位是 `handling`，退出码 `0`。不带值的选项后面还有词时（`run fix the --quiet flag`），命令拒绝执行，因为分不清那些词是文本还是选项，悄悄删短又会跑出另一个任务。文本里有 `--` 开头的词时，把它作为一个带引号的参数，用 `--file`，或者把选项放在文本前面。

默认 `status` 的 `result` 为有界摘要，包含执行结果及错误和计数，而不是原来的工具输出；依赖旧结构的脚本改用 `status --full`、`wait` 或 `show`。精简模式与控制 JSON 格式的 `--compact` 独立。`sessionId`、`lastActivityAt`、`subagents` 来自已观测的事件，不代表子代理的完整实时状态或心跳。没有新活动不等于卡死。

模型正常结束不证明项目验证成功。`status` 的 `projectVerification.state` 初始为 `not_run`，可以显式调用 `verify <runId> -- npm test` 记录独立的 `passed` 或 `failed` 结果。`verify` 仅执行调用者指定的程序和参数，无 shell 拼接，不自动采用模型生成的命令；它在调用者权限下运行，只应用于你信任的项目及命令，不要传入密钥。验证日志与原始模型结果独立保存，验证只说明那次命令的退出结果，不证明其他检验已完成。

### 在当前轮次里交互

以下行为按桥接源码和假 app-server 测试说明，尚未在真实 Codex 上实测。把 `start` 返回的 `runId` 填到下面的 `$runId`。前台 `run --interactive` 也可从另一个终端控制。除非传了 `--quiet`，它会把运行 id 打到 stderr。用 `list` 核对 id 和工作目录。

```bash
codex-bridge start "只读检查测试目录，先问我优先分析哪部分，再给计划" --cwd ~/code/my-repo --mode plan --interactive --approvals-reviewer user
codex-bridge status "$runId"
```

查看 `pending[]` 的 `kind`、`threadId`、`turnId`、`expiresAt` 和请求内容。把选中条目的 `id` 用作 `questionId` 或 `approvalId`。下面各行按需选用，所有控制命令都必须给出明确的 `runId`。

```bash
printf '%s\n' '优先分析登录测试' | codex-bridge answer "$runId" "$questionId"
codex-bridge deny "$runId" "$approvalId"
printf '%s\n' '请列出缺少的边界用例' | codex-bridge steer "$runId"
codex-bridge wait "$runId"
```

- `userInput` 是阻塞问题，状态为 `waiting_for_input`。同一请求有多题时逐题回答。`status: "staged"` 表示暂存在进程内，答齐才给原请求回一份应答。`status: "sent"` 表示桥接已发出应答。
- `approval` 的状态为 `waiting_for_approval`，同时有阻塞问题时优先显示此状态。逐条核对工具、命令、路径和权限范围，得到明确许可后才用 `approve`。`canApprove: false` 时只能拒绝，例如带 `grantRoot` 的补丁可能请求会话范围的权限。只处理到达桥接的请求，规则、钩子和自动审查者仍可能提前决定。
- `asyncQuestion` 是通知，任务可以继续 `running`。对它用 `answer` 会像 `steer` 一样向当前轮次发送一次 `turn/steer`。`status: "accepted"` 只确认服务端回了匹配的轮次 id，模型是否采纳要看最终结果。服务端不支持、拒绝或缺少匹配回执时，命令失败。桥接不会自动重发或另开一轮。
- 原轮确实完成但存在未答异步问题时，`status` 显示 `state: waiting_for_input`、`turnState: completed`，问题在 `deferredQuestions` 而不是 `pending`。原 `wait` 结果保持 `state: completed`，同时记录 `taskState: waiting_for_input`。只有 `disposition: awaiting_continuation` 可继续，收到不明确的回执时标为 `delivery_unknown`，绝不重发。明确取得调用者批准后才执行：

  ```bash
  printf '%s\n' '优先分析登录测试' | codex-bridge continue "$runId" "$questionId"
  ```

  这是原线程上的**新一轮**，消耗模型额度。原沙箱及审批设置必须保持不变，原轮必须仍是线程最新已完成轮。一个已完成运行只能 claim 一次（即使进程崩溃也不自动解除）；原状态的 `continuation` 记录新运行及新轮 ID。若有多题可在一次普通文本中补充上下文。

阻塞问题或审批到期时，桥接不授予权限并请求中断本轮。异步问题到期从活跃待办移除；原轮完成后仍可识别为待答问题。等待期间 `--timeout` 照常计时。`wait --timeout` 只限制这次查询。

控制命令在 stdout 返回一个 JSON 文档。`ok: true` 只说明这次操作达到了 `status` 所示阶段。跨运行、已处理或过期的条目都不能再答。失败或没收到回执时先查 `status`，不要自动重发。任务结果用 `wait` 取。

控制通道使用仅限本机当前用户的 Unix 套接字。同一用户下的其他进程也能操作任务，只在可信环境中启用。仅通过 stdin 传普通文本，最多 8192 个 UTF-8 字节，切勿输入密码、令牌等秘密。桥接不支持标为秘密的问题，Codex 自己的线程历史可能保留输入。

### 退出码

| 码 | 含义 | 怎么处理 |
|---|---|---|
| `0` | 这一轮正常结束，`state: "completed"` | 读 `response`。agent 说"工具不存在"或"做不到"时退出码也是 `0`，某一步被拒绝时也是 `0`，这时看 `warnings` |
| `1` | 任务失败：这一轮自己失败（`error.code` 是 Codex 的词），线程无法续接（`error.kind: "resume-failed"`），app-server 中途退出（`agent-exit`），或者后台进程异常退出（`worker-lost`） | 读 `error`。可以用 `--session` 追问，或者换新线程重试 |
| `2` | 用法错误，出在参数、目录或任务文本上 | 读 `error.message`，改命令。`run` 和 `start` 都在启动前检查：不启动 Codex，也不留下运行记录 |
| `3` | 环境问题，找不到 codex | 跑 `doctor` |
| `4` | 超时。任务超时或阻塞请求等待超时而被中止时，`state: "timeout"`。`wait --timeout` 到点时，运行还在继续 | 先读 `response`，它可能已经是一份完整的回答。查询超时可以再用 `wait` |
| `5` | 被手动中止，`state: "stopped"` | 无 |
| `6` | 找不到该 runId | 用 `list` 查 |

表外还有一个码。启动脚本找不到 Node.js 时，它只在 stderr 上说一句，退出码是 `127`。

任务结果中的 `4` 和 `5` 表示任务被中止。中止请求到达时，如果这一轮已经结束、桥接还在收尾，报告和退出码都是任务自己的，不会被改成 `timeout` 或 `stopped`。

### 结果文档

`run` 和 `wait` 打印的文档，与 `result.json` 里保存的是同一个，只少一个 `transcript`。下面是一次 `run` 打印的整份文档。它出自真实的 `bin/codex-bridge`，跑在单元测试的假 app-server 上，不是真的 Codex：字段和顺序由桥接决定，id、模型名、用量和回复文本是假 app-server 的，路径换成了占位符。真实 Codex 上的同类任务和逐个字段的细节见 [docs/result.md](docs/result.md)。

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

| 字段 | 说明 |
|---|---|
| `schema` | 结果文档的版本，现在是 `codex-bridge/run-result/1`。新增字段时这个值不变，读的一方忽略不认识的字段即可。删改字段或改语义时才换新值 |
| `runId` | 运行的 id，形如 `20261212-203149-30289f` |
| `state`、`ok`、`exitCode` | `completed` 表示这一轮正常结束。`failed`、`stopped`、`timeout` 都算未完成，此时 `ok` 为 `false` |
| `resultType` | Codex 自己对这一轮的结论：`success`、`cancelled`、`failed` |
| `sessionId` | Codex 的线程 id，续接时传给 `--session` |
| `turnId`、`inputId`、`turnCount`、`durationMs` | 这一轮的 id、`turnCount` 恒为 `1`、`inputId` 恒为 `null`（Codex 不接受调用方给的输入 id）、从发送任务到这一轮结束的毫秒数 |
| `usage`、`subagentUsage` | 这一轮自己的 token 用量，各次模型请求之和。`subagentUsage` 恒为 `null`，桥接只听任务所在的线程 |
| `toolCalls[]` | 每一次工具调用：工具名、可读的标题、输入、输出、状态、耗时。输出超过 4000 个字符时会截断，完整内容用 `show` 看。调用失败时 `status` 为 `error`，被拒绝时是 `declined`。`agentType` 恒为 `null` |
| `fileChanges[]` | 工作目录里改动过的文件及增删行数，是在目录上量出来的。`toolNames` 只有在补丁工具 `apply_patch` 写了它时才是 `[ "apply_patch" ]`，shell 命令写的文件是空数组 |
| `response` | agent 最后回复的文本。plan 模式下是计划本身。被中止时它可能为空，或者只是一条中间说明 |
| `error`、`stopReason` | 这一轮失败时的原因 `{message, code, data}`，`code` 是 Codex 的词，例如 `modelNotFound`。`stopReason` 是桥接自己记下的中止原因（`stopped` 或 `timeout`，没有中止时为 `null`） |
| `title`、`continuedSession`、`cwd` | 线程的名字，新线程是空字符串。本次是否续接了已有线程。工作目录 |
| `mode` | 你请求的模式。没有带 `--mode` 时，新线程是 `guarded`，续接的线程是 `null`，这一轮按 `guarded` 的设置跑 |
| `permissionMode`、`planMode`、`effectiveMode` | 线程的设置对应的模式名、这一轮是否在 plan 模式里跑、实际生效的模式。判断时用 `effectiveMode`。`guarded` 和 `edit` 在 Codex 里是同一组设置，报告的是你请求的那个名字 |
| `approvalPolicy`、`approvalsReviewer`、`sandbox` | 线程报告的审批策略、审查者、沙箱，原样 |
| `model` | 这一轮实际使用的模型和思考档位，`{providerId, modelId, options: {reasoningLevel}}`。不带 `--model` 时用你在 Codex 里配置的模型 |
| `permissions[]` | 到达桥接的每一个审批请求和桥接的答复，以及 Codex 自己的审查者做出的决定。`decidedBy` 标明来源，例如 `policy:allow`、`policy:deny`、`hook`、`interactive` 或 `codex:auto_review` |
| `questions[]` | agent 的提问和处理结果。交互时阻塞问题的 `answered` 和异步问题的 `steer_accepted` 对应不同的应答方式 |
| `warnings` | 没有中止任务、但会影响你怎么读这一轮的提示。任务没做成时先看这里。它记录被策略批准和拒绝的审批、Codex 自己的警告和重试、审查者不是 `user` 时的说明、续接 plan 线程时的说明，以及量工作目录时的说明 |
| `credentialSources` | 这一轮的模型请求用的是哪种登录：`["login"]` 是 ChatGPT 账号，`["api-key"]` 是 API 密钥。没有发出模型请求，或者没有登录时是 `[]` |
| `hostRequestsNotServed` | app-server 发来、桥接没有实现的请求，见 [docs/troubleshooting.md](docs/troubleshooting.md) 的"已知限制" |
| `agent` | 实际启动的是哪个 codex：来源 `source`、路径 `cli`、版本 `version`、所属的 app `app` |
| `files` | 本次运行的记录文件：`request`、`status`、`events`、`result`、`log` 各自的路径和目录 `dir`。带 `--record-wire` 时还有 `wire` |

`show <runId>` 输出的文档多一个 `transcript` 字段，它按顺序列出每条用户消息、助手回复和工具调用，含完整的输入输出。

用法错误、环境问题和找不到 run 都发生在任务开始之前，它们同样是 JSON，例如 `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`。

### 无人值守时的默认行为

以下是没有传 `--interactive` 时的默认行为。

| `--mode` | 审批策略 | 沙箱 | agent 能做什么 | 会有审批请求到桥接吗 |
|---|---|---|---|---|
| `guarded`（默认） | `on-request` | `workspace-write` | 在沙箱里读写工作目录、执行命令。沙箱拦住它时，由模型决定要不要申请提权 | 模型申请提权时才会 |
| `build` | `untrusted` | `workspace-write` | 同上。每条没有被规则明确允许的命令，执行前都要审批 | 会，普通命令也会 |
| `edit` | `on-request` | `workspace-write` | 与 `guarded` 相同，Codex 没有区分两者的策略。结果按请求的名字报告 | 同 `guarded` |
| `yolo` | `never` | `danger-full-access` | 不进沙箱，全程不问 | 不会 |
| `plan` | `on-request` | `read-only` | 只读，最后交出一份计划，`response` 就是计划 | 实测过的几轮里没有 |

到达桥接的审批请求由 `--permission-policy` 应答。默认的 `allow` 批准当次：桥接从不回 `cancel`，从不回 `acceptForSession`，也从不接受改写规则的提议，所以不会留下"以后都允许"的规则。传 `deny` 则一律拒绝。拒绝不结束这一轮。Codex 只告诉 agent 请求被一个人拒绝了，不告诉它原因（按源码，未实测），这一轮接着走（实测 0.177.1）。所以退出码是 `0`、`ok` 是 `true` 并不代表任务做完了。每次审批请求在 `permissions[]` 和 `warnings` 里各有一条记录，被拒绝的那一条写明任务可能没完成。

`workspace-write` 的边界取决于这台机器的规则文件。规则里显式 `allow` 的命令不进沙箱，有网络，也不产生审批请求（实测 0.177.1）。

另外几条默认值：

- 续接线程时不带 `--mode`，与新线程一样用 `guarded` 的审批策略和沙箱。线程不继承上一次的模式。带了 `--mode` 就用它的。
- plan 跟着线程走（实测 0.177.1）。续接一条 plan 线程而不带 `--mode`，它仍然只读，仍然只出计划，结果的 `planMode` 是 `true`、`effectiveMode` 是 `plan`，并有一条警告。带 `plan` 以外的任何一个 `--mode`，这一轮离开 plan 模式，线程从此不在 plan 模式里。
- agent 调用 `request_user_input` 时，桥接回一份空的回答。agent 发出的异步提问没有人回答。两种都记在 `questions[]` 里，agent 按自己的判断继续。
- MCP server 发来的表单一律拒绝。其余桥接没有实现的请求回一个错误，名字列在 `hostRequestsNotServed` 里。
- 线程的审查者不改，沿用你 Codex 里的 `approvals_reviewer`。它不是 `user` 时（例如 `auto_review`），Codex 自己的审查者先决定它有结论的请求，桥接看不到这些请求，`--permission-policy` 管不到它们。结果里 `approvalsReviewer` 写明它是谁，`warnings` 里有一条说明。`--approvals-reviewer user` 让每一个请求都由桥接决定并记录。
- 线程留盘。每一条任务的线程都留在你的 Codex 里，`codex-bridge sessions` 列得出它。

每个默认值的实测、依据和没有覆盖到的情形见 [docs/unattended.md](docs/unattended.md)。

### 模型与思考档位

`--model` 的 id 以 Codex 自己的叫法为准。`doctor` 的 `probe.model.models` 列出这个 Codex 能给的模型，`probe.model.id` 是默认的那个。`--thought-level` 取模型接受的档位，命令行只检查有值。

两样都不给时，用的是你 Codex 里配置的默认模型和它的默认档位，桥接不改它们。要当心的是默认模型：一个旧的二进制能完成握手，却不认识配置里的默认模型，任务到那一轮才以 `modelNotFound` 失败（实测 0.171.0）。`doctor` 会先指出这一种。

### 账号

桥接不读取也不传递任何凭据。登录态由 app-server 自己从 `CODEX_HOME`（默认 `~/.codex`）加载，所以要先在 Codex 里登录一次，`doctor` 会检查。

结果里的 `credentialSources` 写明这一轮的模型请求用的是哪种登录：`["login"]` 是 ChatGPT 账号，`["api-key"]` 是 API 密钥。这一轮没有发出模型请求，或者没有登录时，它是 `[]`。

真实任务消耗 ChatGPT 套餐的额度。桥接不读额度，也不排队等它恢复。额度用完时任务以 Codex 自己的错误失败（按源码，未实测），退出码 `1`，`error.code` 是 `usageLimitExceeded`。实测的一轮简单任务（0.171.0，建一个文件并运行）用了 67,630 token。

### 线程与续接

一次运行是一个线程里的一轮。线程由 Codex 留盘（实测 0.177.1），所以可以用 `--session <sessionId>` 续接，上下文保留。`sessionId` 是 Codex 的线程 id，`codex-bridge sessions` 列出已有的线程。桌面 app 是否在列表里显示别的进程起的线程，没有确认。

新线程没有名字，`title` 是空字符串。续接时 `title` 是线程的名字，线程没有名字时是第一条消息。

不要续接正在桌面 app 或桥接里运行的线程。两个进程同时驱动同一个线程是否安全，源码里没有读到保证。

### 子代理

Codex 可以派子代理。桥接从父线程的协作条目提取子代理活动状态，并用只读、短时限的 `thread/read` 获取已观测子代理的角色和昵称（协议字段依据本机生成的 schema，真实模型任务未实测）；不可用时为未知，不读取子代理对话或推断身份。桥接只听任务所在的线程，所以 `subagentUsage` 恒为 `null`，`toolCalls[].agentType` 恒为 `null`。与子代理有关的条目（`collabAgentToolCall`、`subAgentActivity`）作为工具调用列在 `toolCalls[]` 里。一轮起了子代理时，是否等它们结束这一轮才结束，没有确认。桥接等的是这一轮，没有别的。

## 配置

全部通过环境变量，通常一个都不用设：

| 变量 | 用途 |
|---|---|
| `CODEX_BRIDGE_CODEX` | 要启动的 codex 二进制，优先于下面三处。也可以给一个 `.js`、`.mjs`、`.cjs` 脚本，这时用运行桥接的 Node 执行它。单元测试的假 app-server 就是这样启动的 |
| `CODEX_APP` | 桌面 app 的 `.app` 目录。设置后不再查找默认位置，也就是 `/Applications` 和 `~/Applications` 下的 `Codex.app` 和 `ChatGPT.app` |
| `CODEX_BRIDGE_NODE` | 运行桥接的 Node 可执行文件 |
| `CODEX_BRIDGE_HOME` | 桥接自己的文件的根目录，默认 `~/.codex-bridge`。运行记录在它下面的 `runs/`，保留 14 天（`CODEX_BRIDGE_RETENTION_DAYS`，`0` 关闭） |
| `CODEX_HOME` | Codex 自己读的目录，配置和登录都在里面，默认 `~/.codex`。桥接不读它，只在 `doctor` 的报告里列出 |

桥接找 codex 二进制的顺序是 `CODEX_BRIDGE_CODEX`，桌面 app 自带的二进制，PATH 上的 `codex`，`~/.local/bin/codex`。第一个对 `--version` 有回答的被选中。结果里 `agent.source` 写明是哪一处：`env`、`app-bundle`、`path`、`known-path`。`doctor` 列出每一个候选和它报的版本。

桌面 app 的排在 PATH 前面，是因为 `~/.codex/config.toml` 跟着桌面 app 走。实测（2026-12-12，一台装了三个版本的机器）：它的默认模型变成了 CLI 0.171.0 不认识的那个，同一个默认任务在 0.171.0 上以 `modelNotFound` 失败，在 0.177.1 上完成。

其余环境变量原样传给 app-server，桥接一个都不剔除。

## 已知限制

全表和每条的实测范围见 [docs/troubleshooting.md](docs/troubleshooting.md) 的"已知限制"。最常碰到的几条：

- 协议是在 Codex 0.177.1 和 0.171.0 上实测的，只在 macOS 上验证过。Codex 升级后协议可能变化，升级后先跑一次 `doctor` 和 `npm test`。
- 真实服务端上只见过一种反向请求，就是命令审批。文件审批、权限请求、提问和 MCP 表单的应答，只有 Codex 的源码和假 app-server 为据。
- 线程的审查者是 `auto_review` 时，Codex 自己的审查者先决定一部分请求，桥接看不到，`--permission-policy` 管不到。审查者工作时桥接收到哪些通知，没有实测。
- 子代理：一轮起了子代理时是否等它们结束，没有确认。`subagentUsage` 恒为 `null`。
- 一次运行是一轮。实测的一轮简单任务（0.171.0）用了 67,630 token，按你的 ChatGPT 套餐计。
- 每一条任务的线程都留在你的 Codex 里。

## 故障排查

| 现象 | 处理 |
|---|---|
| `command not found: codex-bridge` | 没建软链接，或者这个 shell 的 `PATH` 里没有它。按"安装"建软链接，或者在命令里写仓库的全路径 |
| 退出码 `127`，stderr 上是 `no Node.js runtime found` | PATH 上的 `node` 不到 20。装 Node.js，或者设 `CODEX_BRIDGE_NODE` |
| 退出码 `3`，`Codex was not found` | 装桌面 app 或 CLI，或者设 `CODEX_BRIDGE_CODEX` |
| 退出码 `1`，`error.code` 是 `modelNotFound` | 这个 codex 不认识要用的模型。带 `--model`，或者用 `CODEX_BRIDGE_CODEX` 指向更新的 Codex |
| 退出码 `0`、`ok: true`，但 agent 说有一步没做 | 那一步被 `--permission-policy deny` 拒绝了，或者它提的问题没有人回答。`warnings`、`permissions[]` 和 `questions[]` 里写着是哪一条 |
| `--session` 之后这一轮只出了计划，没有改文件 | 线程在 plan 模式里，它自己留在那里。要它改文件，带 `plan` 以外的 `--mode` |
| `--session` 之后这一轮的沙箱和上一次的不一样 | 不带 `--mode` 的续接按 `guarded` 跑，线程不继承上一次的模式。要上一次的设置，再带一次那个 `--mode` |
| 退出码 `4`，`response` 却是半句话 | `--timeout` 到点时回答还在到。这份回答可能已经完整，加大 `--timeout`，或者改用 `start` + `wait` |
| 退出码 `2`，`has words on both sides of the option` | 任务文本不加引号，一个不带值的选项后面还有词，命令拒绝执行。把文本作为一个带引号的参数，用 `--file`，或者把选项放在文本前面 |

完整的退出码与 `error.kind` 的对照表、`doctor` 报告的读法和运行记录的读法见 [docs/troubleshooting.md](docs/troubleshooting.md)。任何不确定的情况，`codex-bridge doctor` 看环境，`codex-bridge status <runId>` 和 `log <runId>` 看任务，`show <runId>` 看完整过程。

## 开发

```bash
npm test                              # 单元测试：不启动 Codex、不调模型，约 21 秒
CODEX_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 Codex 任务，消耗 ChatGPT 套餐的额度
```

不设 `CODEX_BRIDGE_E2E=1` 时端到端整组跳过。它有 16 个用例，一次完整运行跑约 17 轮真实任务，在 Codex 0.177.1 上约 3 分钟（实测）。测试的内容、假 app-server 的场景、这个仓库的约定和怎么记录一次实测见 [docs/development.md](docs/development.md)。

## 作为 Node 库使用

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

包没有发布到 npm。要在别的项目里用这个名字，从检出安装：在那个项目里运行 `npm install <检出目录>`，它把 `codex-bridge` 写成 `file:` 依赖，并在 `node_modules` 里链到这份检出。2026-12-12 实测：之后 `import { runTask } from "codex-bridge"` 可用，`node_modules/.bin/codex-bridge` 也能用，检出目录里没有写入任何文件。

`runTask` 返回的对象与命令行打印的结果文档相同，多一个 `transcript`，没有 `files`。`--interactive` 和 `--interaction-timeout` 供命令行使用。库通过 `onPermission` 和 `onUserInput` 处理审批和提问。参数和错误的细节见 [docs/development.md](docs/development.md)。

## 文档

| 文件 | 内容 |
|---|---|
| [docs/result.md](docs/result.md) | 结果文档的完整示例、逐个字段的说明、其他命令打印的文档、运行留下的文件、`--record-wire` 的文件格式 |
| [docs/unattended.md](docs/unattended.md) | 无人值守时的行为：桥接替调用方做的决定、模式在 Codex 里是什么、审批与审查者、提问、plan 模式、续接、模型与档位、账号 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | 退出码与 `error.kind` 的对照、这一轮自己失败、后台运行、`doctor` 的报告、故障排查全表、已知限制全表 |
| [docs/development.md](docs/development.md) | 开发：测试、假 app-server、依据、协议绑定、记录实测、文件职责、约定、Node 库的参数 |
| [docs/protocol.md](docs/protocol.md) | Codex app-server 协议笔记：握手、线程与一轮、反向请求、审批与沙箱、plan 模式、留盘、错误、实测记录 |

`docs/` 下都是中文。

## 许可证

Apache-2.0，全文见 [LICENSE](LICENSE)。运行记录和命令行这一半的代码从 zcode-bridge 移植，[NOTICE](NOTICE) 记了出处。本项目不是 OpenAI 官方项目。
