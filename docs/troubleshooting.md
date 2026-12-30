# 故障排查与已知限制

[English](troubleshooting.en.md)

页中的 JSON 示例来自真实的 `bin/codex-bridge` 对单元测试的假 app-server 的一次运行，路径换成了占位符，与 [result.md](result.md) 的说明相同。

## 先看哪里

1. 退出码。`0` 表示这一轮以 `completed` 结束，不表示任务做完了。
2. `error.kind`。有它，说明错误出在任务开始之前或者这一轮之外，下一节按它查。
3. `error.code`。没有 `kind` 而有 `code`，说明这一轮自己失败了，见"这一轮自己失败"。
4. `hint` 和 `error.message`。
5. `warnings`、`permissions[]`、`questions[]`，尤其是退出码是 `0` 而结果不对的时候。

## 退出码与 `error.kind`

| 退出码 | `error.kind` | 什么时候出现 | 怎么处理 |
|---|---|---|---|
| `0` | 没有错误 | 这一轮 `completed`。审批被拒绝、提问没有回答，都不改变它 | 读 `warnings`，用 `toolCalls` 和 `fileChanges` 核对任务要的事做了没有 |
| `1` | 没有 `kind` | 这一轮自己失败，`state` 是 `failed`，`error.code` 是 Codex 的词 | 读 `error.message`，按 `error.code` 查下一节 |
| `1` | `resume-failed` | `--session` 的线程续接不了。Codex 回 `-32600`，写 `no rollout found for thread id …` | 用 `sessions` 找有效的 id |
| `1` | `agent-exit` | app-server 在这一轮结束前退出，或者没来得及应答桥接的请求 | `error.message` 的末尾是 app-server 写到 stderr 的最后 40 行。跑 `doctor` |
| `1` | `spawn` | codex 二进制起不来，或者在握手完成前就退出 | 跑 `doctor` |
| `1` | `protocol` | app-server 对桥接的某个请求回了一个错误，或者没有说它开了哪个线程、哪一轮 | `error.message` 是 Codex 的原话，`error.code` 是 JSON-RPC 的错误码。对照 [protocol.md](protocol.md) 的 §10 |
| `1` | `write` | 桥接发不出请求，app-server 正在退出 | 重试。反复出现就跑 `doctor` |
| `1` | `worker-lost` | 后台进程没有了，没有留下结果：被 kill，或者机器重启过 | 读 `files.log`，重跑 |
| `1` | `bridge` | 运行记录读不出来，`status.json` 不是一个 JSON 对象。或者 `stop` 了一个不在运行、也没有结果的运行 | `error.message` 写明是哪个文件、哪次运行 |
| `2` | `usage` | 参数、目录或任务文本有错 | 读 `error.message`，对照 `codex-bridge --help`。`run` 和 `start` 在启动前检查，不留运行记录，也不启动 Codex |
| `3` | `environment` | 找不到 codex，或者 `start` 起不了后台进程 | 跑 `doctor` |
| `4` | `timeout` | `wait --timeout` 到点了，运行还在继续。或者 app-server 在 120 秒内没有应答桥接的一个请求 | 前一种 `hint` 里写着运行没有被停，再 `wait` 一次。后一种跑 `doctor` |
| `4` | 没有 `kind` | 任务的 `--timeout` 到点，`state` 是 `timeout`，`stopReason` 是 `timeout` | 先读 `response`，它可能已经是一份完整的回答。加大 `--timeout`，或者改用 `start` + `wait` |
| `5` | 没有 `kind` | `stop`、Ctrl-C 或 SIGTERM 中止了任务，`state` 是 `stopped` | 无 |
| `5` | `stopped` | `stop` 等了 30 秒任务没有停，后台进程被 `SIGKILL`。或者它收到停止后没有写结果就退出了 | 读 `files.log` |
| `6` | `run-not-found` | runId 不存在，或者形状不对，例如 `../x` | 用 `list` 查。`error.message` 里写着一个 run id 长什么样 |
| `127` | 没有 JSON | 启动脚本在 PATH 上找不到 Node.js 20 或更新的版本 | 装 Node.js，或者用 `CODEX_BRIDGE_NODE` 指定。这一行只在 stderr 上 |

`127` 那一行不是 JSON 文档。除此之外，除了 `--help`、`--version` 和 `log`，每条命令的 stdout 都是一个 JSON 文档。出错时 stderr 上另有一行 `codex-bridge: error: …`。

一个用法错误的文档，以及一个找不到 codex 的文档：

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

`runId` 有值的那一种是请求已经被记录之后的失败，文档里还有 `files`。

## 这一轮自己失败

退出码 `1`，`state` 是 `failed`，`ok` 是 `false`，`resultType` 是 `failed`。`error` 是 `{ message, code, data }`：`message` 是 Codex 的原话，`code` 是它的 `codexErrorInfo`，`data` 在 Codex 给了更多细节时才有。到失败时为止收到的内容都在结果里：`toolCalls`、`fileChanges`、`usage`、`warnings`。

`error.code` 常见的几个（全表见 [protocol.md](protocol.md) 的 §10）：

| `error.code` | 意思 | 怎么处理 | 依据 |
|---|---|---|---|
| `modelNotFound` | 这个 codex 不认识线程要用的模型。实测（0.171.0，`m1.ndjson`）：配置里的默认模型不在它的列表里，不带 `--model` 的一轮以它失败 | 带 `--model` 给一个它认识的 id，或者用 `CODEX_BRIDGE_CODEX` 指向认识这个模型的 Codex。先跑 `doctor`，它专门查这一种 | 实测 |
| `usageLimitExceeded` | 套餐额度用完。服务端不重试这类错误 | 等额度重置后再跑。桥接不读额度，说不出什么时候重置；`error.message` 里有没有这个时间，没有实测 | 按源码，未实测 |
| `rateLimitExceeded` | 被限流，服务端重试之后仍然失败 | 少几个任务同时跑。服务端自己重试的那几次在 `warnings` 里，每句以 `Codex is retrying after an error:` 开头 | 按源码，未实测 |
| `contextWindowExceeded` | 线程的上下文超限。服务端不重试 | 新开一个线程，不续接这一条 | 按源码，未实测 |
| `httpConnectionFailed`、`responseStreamConnectionFailed`、`responseTooManyFailedAttempts` | 连不上模型服务 | 查网络和代理。桥接把环境变量原样传给 app-server | 按源码，未实测 |
| `unauthorized` | 登录失效 | 在 Codex 里重新登录 | 按源码，未实测 |
| `sandboxError` | 沙箱出了错 | 读 `response`，看 agent 自己怎么说 | 按源码，未实测 |

`code` 也可能是一个对象，这时它是转成 JSON 的字符串，例如 `{"httpConnectionFailed":{"httpStatusCode":502}}`。

## 退出码是 0，但任务没做完

这一轮以 `completed` 结束，而 agent 没有做任务要的事。四种常见的原因，都在结果里：

| 现象 | 在结果里的样子 | 处理 |
|---|---|---|
| 一条命令或一个补丁被拒绝 | `permissions[]` 里有 `decision` 为 `deny` 的条目。`warnings` 里有一条以 `Unattended run: Codex asked for approval before … and nobody could give it` 开头，末尾列出被拒绝的调用 | 这一步没有执行。agent 只知道请求被拒绝了，不知道原因，可能就此停下。要由人判断是否允许，用交互模式或库的 `onPermission`。想让它换办法，把原因写进任务文本 |
| 一条命令被 Codex 自己的审查者拒绝 | `permissions[]` 里 `decidedBy` 是 `codex:auto_review`。`warnings` 里有一条以 `Codex's auto_review decided …` 开头 | 同上。传 `--approvals-reviewer user` 让到达桥接的请求由 host 处理 |
| agent 提过问 | `questions[]` 里有条目 | 它按自己的判断继续了。知道答案就带 `--session` 再跑一轮，把答案写进任务文本 |
| 某个工具用不了 | `hostRequestsNotServed` 不是空的，或者 `warnings` 里有一句以 `Codex's reason` 开头 | 列在 `hostRequestsNotServed` 里的请求桥接不实现，见 [unattended.md](unattended.md)。MCP 工具来自你的 Codex 配置，桥接不登记工具，也没有授信的命令 |

## 后台运行

`start` 启动一个独立的后台进程，它拥有自己的 app-server，启动它的 shell 退出也不受影响。

- `wait <runId>` 等到结束，打印与 `run` 相同的文档，退出码随任务。省略 runId 取最近的一次。
- `wait --timeout <秒>` 到点时退出码是 `4`，`error.kind` 是 `timeout`，运行没有被停。`hint` 里写着再 `wait` 一次。默认是 `0`，一直等。
- `stop <runId>` 向后台进程发 SIGTERM，这一轮被中断，运行以 `stopped` 收尾，退出码 `5`。`stop` 打印的就是任务自己的结果。
- 任务在 `stop` 到达前已经结束了，`stop` 直接打印任务自己的结果，不会把结果改成"已中止"。
- 跑这次任务的进程已经不在了（崩溃或重启之后），`stop` 不向任何进程发信号，即使它的 pid 已经被别的进程占用。它报一个 `bridge` 错误，退出码 `1`，并把这次运行标成失败。
- `wait` 发现进程没有了而结果还没写出，报 `worker-lost`，退出码 `1`，`error.message` 指向 `worker.log`。
- `stop` 等了 30 秒任务没有停，就 `SIGKILL`，再等 2 秒确认进程消失，然后读一次结果：这之间写下的结果照常打印；没有结果就报 `stopped` 错误，退出码 `5`（`src/cli.js` 的 `STOP_GRACE_MS` 和 `KILL_WAIT_MS`）。
- 中止请求到达时这一轮已经结束、桥接还在收尾，报告和退出码都是任务自己的，不会被改成 `timeout` 或 `stopped`。
- `run` 收到 SIGINT 或 SIGTERM 也是这样收尾。SIGINT 是 Ctrl-C。

认一次运行的进程，看的是它在 `ps` 里的命令行，不看 pid：`start` 启动的后台进程，命令行以后台进程文件和这次运行的 id 结尾；`run` 启动的任务，进程拿到 id 后给自己改名，名字里有 id。所以机器上另一份安装里的命令也认得这次运行。认进程要跑 `/bin/ps`，这个文件不存在的系统上，看一个进行中的运行的命令都会报错（按代码，没有在这样的系统上试过）。

## 运行记录

每次运行留下哪些文件，字段各是什么，见 [result.md](result.md) 的"运行留下的文件"。用 `status <runId>` 看状态和最近 15 行进度，`log <runId>` 看事件整理出的纯文本进度，`show <runId>` 看结果和对话记录。交互模式不保存 app-server 的 stderr，报文记录只保留元数据。

交互控制的问题按桥接源码和假服务测试排查，真实 Codex 的已完成轮次续接观察见[操作指南](workflows.md#在当前轮次里交互)。先核对运行 id、系统用户、`CODEX_BRIDGE_HOME` 和 `controlActive`。本机需要允许 `/bin/ps` 查询及 Unix 套接字通信。`steer-unsupported` 表示服务端不认识该方法，`steer-rejected` 表示服务端拒绝了请求。`ack-mismatch`、`delivery-unknown` 和连接中断都不能判断模型是否采纳。不要自动重发。等待任务结束后再考虑用 `--session` 续接。

- 记录默认保留 14 天，只删结束了的。一个运行的状态停在 `starting` 或 `running`，而它的进程早就不在了，`list` 会一直列着它，清理也不会删它。对它跑一次 `wait` 或 `stop`，它被标成失败，之后按期删除。
- `status.json` 读不出一个 JSON 对象时，`status`、`show`、`stop`、`wait` 和 `log --follow` 报 `bridge` 错误，退出码 `1`，`error.message` 指出这个文件。
- 状态已是结束而 `result.json` 读不出来时，`wait` 报错返回，`log --follow` 打印原因后以退出码 `1` 结束，都不会一直等下去。
- runId 的形状不对时，命令不拿它拼路径，直接答 `run-not-found`，退出码 `6`。

## `doctor` 的报告

`doctor` 打印一个 JSON 文档，没问题时退出码是 `0`，有问题时是 `3`。

| 字段 | 内容 |
|---|---|
| `ok` | 有没有问题 |
| `bridge` | 桥接自己的版本、Node 的版本和路径、运行记录的目录（`version`、`node`、`nodePath`、`runsDir`） |
| `environment` | 找到的 codex（`found`、`bin`、`source`、`version`、`app`），每一个候选和它对 `--version` 的回答（`candidates`，答不上的 `version` 是 `null`），Codex 的配置目录（`codexHome`），以及问题（`problems`） |
| `probe` | 探测的结果：`ok`、`durationMs`、握手的应答（`handshake`），账号的种类和套餐（`account`），新线程默认用哪个模型、它在不在这个 codex 的列表里（`model`）。带 `--no-probe` 时是 `null` |
| `problems` | 每个问题一句 `message` 和一句 `fix` |

候选里有的答不上 `--version`、而另一个答上了，这不算问题：桥接不启动答不上的那些。

`doctor` 不调用模型，不花 token。默认它启动一个 app-server，问三件不花钱的事：握手能不能完成，有没有登录，新线程默认用哪个模型。第三件是因为实测（0.171.0，`m1.ndjson`）一个二进制能完成握手，却不认识配置里的默认模型，一轮以 `modelNotFound` 失败，而握手不暴露这件事。问的时候开的是一个不留盘的线程。`--no-probe` 只运行候选的版本检查，不启动 app-server。

报告里不会有邮箱和账号 id。`account` 只有 `authMode`、`planType` 和 `requiresOpenaiAuth`。

## 常见现象

| 现象 | 原因 | 处理 |
|---|---|---|
| `command not found: codex-bridge` | 没有建软链接，或者这个 shell 的 `PATH` 里没有它 | 按[安装指南](workflows.md#安装)建软链接，或者在命令里写仓库的全路径 |
| stderr 上 `codex-bridge: no Node.js runtime found`，退出码 `127` | 启动脚本找不到 Node.js 20 或更新的版本 | 装 Node.js，或者设 `CODEX_BRIDGE_NODE` |
| 退出码 `3`，`Codex was not found` | 四处都没有 codex | 装桌面 app 或 CLI，或者设 `CODEX_BRIDGE_CODEX` |
| 退出码 `1`，`error.kind` 是 `spawn` | 找到的二进制起不了 app-server。`CODEX_BRIDGE_CODEX` 指错了东西时常见 | 跑 `doctor`，它会列出每个候选 |
| 退出码 `1`，`error.code` 是 `modelNotFound` | 这个 codex 不认识要用的模型 | 见"这一轮自己失败" |
| 退出码 `1`，`error.kind` 是 `resume-failed` | `--session` 的 id 不存在 | `sessions` 查有效的 id |
| 退出码 `0`、`ok` 是 `true`，agent 说有一步没做 | 那一步被拒绝了，或者它提的问题没有人回答 | 见"退出码是 0，但任务没做完" |
| `--session` 之后这一轮只出了计划，没有改文件 | 线程在 plan 模式里，它自己留在那里 | 这正是不带 `--mode` 的含义。要它改文件，带 `--mode guarded`、`build`、`edit` 或 `yolo`，线程从此离开 plan 模式 |
| `--session` 之后这一轮能改文件了，我以为还是只读 | 不带 `--mode` 的续接与不带 `--mode` 的新线程一样，按 `guarded` 跑，线程不继承上一次的模式 | 要只读就带 `--mode plan` |
| `warnings` 里有一条 `Unattended run: this thread's approvalsReviewer is …` | 线程的审查者不是 `user`，Codex 自己的审查者先决定它有结论的请求 | `permissions[]` 只记桥接被问到的和审查者决定的。传 `--approvals-reviewer user`，让到达桥接的请求由 host 处理 |
| 退出码 `4`，`response` 是半句话 | `--timeout` 到点时回答还在到 | 先读 `response`。加大 `--timeout`，或者改用 `start` + `wait` |
| `wait` 退出码 `4`，运行还在跑 | `wait --timeout` 到点了 | 再 `wait` 一次，不带 `--timeout` 就一直等 |
| 退出码 `1`，`error.kind` 是 `agent-exit` | app-server 退出了 | 读 `error.message` 末尾的 stderr，跑 `doctor` |
| 退出码 `1`，`error.kind` 是 `worker-lost` | 后台进程没有了 | 读 `files.log`，重跑 |
| `list` 里有一个运行一直是 `running` | 它的进程已经不在了 | 对它跑一次 `wait` 或 `stop` |
| 退出码 `2`，`has words on both sides of the option` | 任务文本没有加引号，一个不带值的选项两边都有词，命令拒绝执行 | 把文本作为一个带引号的参数，用 `--file`，或者把选项放在文本前面 |
| 任务文本被截短了，退出码却是 `0` | 一个带值的选项把它后面那个词当成了自己的值。实测于单元测试：`run fix the --thought-level handling` 跑的任务是 `fix the` | 同上 |
| 退出码 `2`，`--limit expects an integer between 1 and 1000` | `--limit` 或 `--tail` 的值不对 | 给一个 1 到 1000 的整数。`--limit` 默认是 50 |
| 退出码 `6` | runId 不存在 | `list` 查 |
| stdout 不是合法 JSON | 有别的输出混进了 stdout | 只捕获 codex-bridge 这一个进程的 stdout。进度在 stderr |
| 工作目录不在 git 仓库里时，每次 `warnings` 的第一条都说这件事 | 桥接按目录遍历找文件，并照实说明 | 在仓库里跑就没有这一条。跳过的目录是 `.git`、`node_modules`、`.hg`、`.svn` |

任何不确定的情况：`codex-bridge doctor` 看环境，`codex-bridge status <runId>` 和 `log <runId>` 看任务，`show <runId>` 看完整过程。

## 已知限制

这些是实测或者读源码确认的边界。

1. 协议是在 Codex 0.177.1 和 0.171.0 上实测的，另对 0.174.0-alpha.17 做过只读探测。Codex 升级后协议可能变。升级后先跑一次 `doctor` 和 `npm test`。三个版本上握手都成立，`initialize` 的应答是同样的四个键。
2. 只在 macOS 上验证过。桌面 app 自带的二进制按 macOS 的 bundle 布局找，别的平台上的安装没有见过。查找在 linux 上也做，在其他系统上不做（按代码，未实测）。
3. `workspace-write` 沙箱的边界取决于这台机器的规则文件。用户规则里显式 `allow` 的命令不进沙箱，有网络（实测 0.177.1）。所以 `guarded` 拦不住这样的命令，它们也不产生审批请求。
4. 真实服务端上只见过一种反向请求，`item/commandExecution/requestApproval`，一共三次。文件审批、权限请求、`request_user_input`、MCP 表单、动态工具、令牌刷新和 attestation 的应答只有源码和假 app-server 为据。Codex 对这些应答怎样反应，没有实测。
5. 线程的审查者是 `auto_review` 时，桥接收到哪些通知没有实测。实测到的那一轮里命令靠 `allow` 规则绕过了沙箱，没有产生审批。
6. 子代理。桥接只听任务所在的线程，等的是这一轮，没有别的。一轮起了子代理时是否等到子代理结束才 `turn/completed`，没有确认。`subagentUsage` 恒为 `null`，`toolCalls[].agentType` 恒为 `null`。
7. `read-only` 沙箱单独拦住写入，没有实测。实测过的是它和 plan 模式一起用，那一轮模型没有尝试写。
8. 续接线程时的设置。续接时给的审批策略和沙箱会写回线程（实测 0.177.1）。有三点没有区分出来：`--model` 和 `--approvals-reviewer` 留不留在线程上；只带审批策略、沙箱两项中的一项去续接时，另一项是什么；桌面 app 里正在运行的同一条线程被另一个进程续接会怎样。不要续接正在桌面 app 里运行的那个线程。
9. 线程留盘。每一条真实任务的线程都留在用户的 Codex 里。桌面 app 是否列出别的进程起的线程，没有确认；`codex-bridge sessions` 列得出它。两个 app-server 进程同时写同一个 `~/.codex` 是否安全，源码里没有读到保证。
10. `doctor` 只查三件事：握手、登录、默认模型。模型认不认某个思考档位、某个 MCP server 能不能连上，它不查，要到一轮任务里才知道。
11. 桥接不读额度，也不排队等它恢复。额度用完时任务失败，退出码 `1`。
12. 成本。实测的一轮简单任务（0.171.0，建一个文件并运行）用了 67,630 token，耗时 10,977 毫秒（protocol.md §14）。0.177.1 上的同类任务跑过，输出没有留档，没有可引用的数字。按你的 ChatGPT 套餐计。
13. 环境变量原样传给 app-server，桥接一个都不剔除。从 Codex 自己的终端里调用时，Codex 注入的变量也在里面，这种情况没有测过。
14. 不带 `--mode` 续接一条 plan 线程，比别的运行多启动一个 app-server。多花多少时间，没有量过。原因见 [unattended.md](unattended.md) 的"续接线程时的设置"。
15. 有界 watch 快照、限定为 stat 的单次审批、终态审批等待统计以桥接源码及假服务测试为据，未实测真实协议命中率或时长。
