# CLI 参考

[English](cli.en.md)

任务和状态命令的 stdout 只输出一个 JSON 文档，进度走 stderr。`log`、`--help` 和 `--version` 输出纯文本。

## 命令

| 命令 | 作用 |
|---|---|
| `run [text] [选项]` | 跑一个任务，等它结束，打印结果 |
| `start [text] [选项]` | 在后台跑一个任务，立即返回 `runId` 和接下来几条命令 |
| `wait [runId] [--timeout S]` | 等后台任务结束并打印结果。省略 runId 表示最近一次 |
| `watch <runId> --json [--cursor C] [--timeout S]` | 等待待办变化或本轮结束，返回[一份精简快照](result.md#等待审批提问和本轮结束)。省略游标时，已有待办立即返回 |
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
| `doctor [--no-probe]` | 环境自检，不调用模型。默认启动一次 app-server 问三件事。`--no-probe` 不探测 app-server，仍检查候选的版本 |

`run` 和 `start` 的选项：

| 选项 | 说明 |
|---|---|
| `--cwd <dir>` | 任务的工作目录，必须是已存在的目录。默认是当前目录 |
| `--mode <mode>` | `guarded`、`build`、`edit`、`yolo`、`plan`。不带它时，新线程和续接的线程一样，审批策略都是 `on-request`，沙箱都是 `workspace-write`。线程在 plan 模式里时例外，见[无人值守行为](unattended.md) |
| `--session <id>` | 续接已有的线程，不新建。id 是一次结果的 `sessionId`，`codex-bridge sessions` 列出它们 |
| `--model <id>` | 模型的 id，以 Codex 的叫法为准。默认是你在 Codex 里配置的模型 |
| `--thought-level <level>` | 思考档位，模型接受的其中一个。默认是 Codex 给这个模型配的档位 |
| `--permission-policy <allow\|deny>` | 无人值守时怎样应答到达桥接的审批请求。默认 `allow` |
| `--interactive` | 启用本机交互控制，等待调用方处理阻塞问题和审批。与 `--permission-policy` 互斥 |
| `--approve-once <command>` | 预先批准一次 [macOS stat 检查](unattended.md#给一项测试产物检查预先授权)。仅限新任务，须传 `--interactive --mode build --approvals-reviewer user` 和显式绝对规范 `--cwd`，省略 `--session`，每个选项只传一次。未命中时沿用交互流程 |
| `--interaction-timeout <sec>` | 仅用于 `--interactive`。每个请求的等待秒数，默认 300，须大于 0 且不超过 86400 |
| `--approvals-reviewer <user\|auto_review\|guardian_subagent>` | 谁先看审批请求。默认不发，沿用你 Codex 里的 `approvals_reviewer` |
| `--timeout <sec>` | 超时后中止任务。`0` 表示不限，这是默认值。可以是小数 |
| `--record-wire` | 把协议报文写到 `wire.ndjson`，供调试。账号标识写成 `<redacted>`。交互模式只记报文元数据。格式见 [docs/result.md](result.md) |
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

## 退出码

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

[按错误种类排查](troubleshooting.md#退出码与-errorkind)。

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
