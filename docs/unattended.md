# 无人值守时的行为

[English](unattended.en.md)

默认情况下没有人值守。桌面 app 会弹窗的地方，桥接按下表应答，并把决定记进结果。只有显式传入 `--interactive` 的命令行任务才等待本机调用方。

依据分三种，文中逐条标明：

- **实测**：在真实 Codex 上跑过，写明版本。证据是 [protocol.md](protocol.md) 引用的实验日志，那份日志是实测机器上的本地文件，不随仓库发布。
- **按源码，未实测**：读自 openai/codex 的源码（tag `rust-v0.171.0`）或它生成的类型文件，出处在 protocol.md 里。
- **假 app-server**：只在单元测试的假 app-server（`test/fixtures/fake-codex.mjs`）上走过。假的说的是桥接怎么应答，不是 Codex 怎么反应。

## 桥接替调用方做了哪些决定

本表适用于默认的无人值守模式。

| 事情 | 默认 | 怎么改 | 在结果里怎么看 |
|---|---|---|---|
| 命令和补丁的审批请求 | 批准当次 | `--permission-policy deny`，或库的 `onPermission` | `permissions[]`，`warnings` |
| 权限请求（`request_permissions`） | 批准所请求的权限，只对这一轮 | 同上 | `permissions[]` 里 `kind` 为 `permissions` 的条目 |
| `request_user_input` 的提问 | 回一份空的回答 | 库的 `onUserInput` | `questions[]`，`resolution` 为 `unanswered` |
| 异步提问 | 不回答 | 没有办法 | `questions[]`，`kind` 为 `asyncQuestion` |
| MCP server 发来的表单 | 拒绝 | 没有选项 | `questions[]`，`kind` 为 `elicitation` |
| 其他的反向请求 | 回一个 JSON-RPC 错误 | 没有选项 | `hostRequestsNotServed` |
| 新线程的审批策略和沙箱 | `guarded` | `--mode` | `mode`、`effectiveMode` |
| 续接线程的审批策略和沙箱 | 同新线程的默认值：`guarded` 的两项设置 | `--mode` | `mode` 是 `null`。`permissionMode`、`approvalPolicy`、`sandbox` 写明实际用的 |
| 线程的审查者 | 沿用 Codex 里的配置 | `--approvals-reviewer` | `approvalsReviewer`，`warnings` |
| 模型和思考档位 | Codex 里配置的默认值 | `--model`、`--thought-level` | `model` |
| 线程留盘 | 留 | 没有选项 | `sessionId` |

## 显式等待本机调用方

交互 RPC 行为依据桥接源码及假 app-server；Codex 桌面 App bundle 0.180.0-alpha.5.1 已实测异步提问在原轮完成后仍未答的场景。协议依据见 [protocol.md §15](protocol.md#15-交互控制的协议依据)，待办和回执字段见 [result.md](result.md)。

- 在 `run` 或 `start` 上选 `--interactive`，同时指定 `--permission-policy` 会报用法错误。前台和后台都由持有原 app-server 连接的进程处理控制请求。不能把正在执行的无人值守任务临时切换成交互模式。库仍使用钩子。
- 阻塞问题和审批保持原 RPC 等待。回答一组问题时，每个本地 id 只能提交一次，答齐后才回整组。确认是普通文本才能传给 `answer`。若有任一题标记为秘密，桥接不向调用方转发整组，回空答案并记 `unsupported`。交互模式不处理显式非阻塞的反向提问，也回空答案。MCP 表单仍拒绝。
- `approve` 和 `deny` 只处理指定的审批，`answer` 或 `steer` 不能替代决定。先核对 `status.pending` 的命令、工作目录、补丁或权限及作用域。`canApprove: false` 时只能拒绝，例如命令没有可用的单次批准选项、缺少补丁内容或申请了未知权限类别。命令和补丁最多批准本次，权限申请最多授予本轮。不会批准整个会话或添加规则。
- `--interaction-timeout` 以秒计，每个请求默认 300 秒，范围大于 0 且不超过 86400。多题共用一个截止时间，部分回答不延期。到期不再接受决定，先请求中断本轮，对仍在等待的审批拒绝授权，阻塞问题回空答案。已经发往服务端的操作不能撤回。总时限 `--timeout` 包含等待时间。`wait --timeout` 只结束这次查询。
- 异步消息没有阻塞 RPC。它可能很快被模型自行处理。`answer` 仅向仍在进行的这一轮追加文本。原轮成功完成后，未答问题保存在 `deferredQuestions`；活跃问题过期也撤下待办而在完成后保留。明确的 inactive-turn 拒绝表示尚未发送，保持待答；不明确的回执标为 `delivery_unknown`，不可重发。只有得到调用者明确批准，才使用 `continue <runId> <questionId>` 从 stdin 读取回答并在原线程开启新一轮；会消耗模型额度，原轮结果仍为已完成。桥接原子 claim，验证原沙箱、审批策略、审查者和最新轮次，拒绝自动重试、重复 continuation 或对已前进的线程开新轮。

等待只约束发到桥接的请求。其它并发工作可以继续，规则、钩子和自动审查者仍可能提前决定。需要人工审查时显式选择 `--approvals-reviewer user`。该选项也不能强制所有操作经过审批。`--interactive` 不改变沙箱、线程持久化或 `--mode yolo` 的含义。

只在可信的本机用户环境里使用。相同系统用户下能访问该套接字的进程也能给出决定，包括有相应访问权的工具进程。不要把这条通道当成隔离不可信代码的安全边界。控制文本只从 stdin 读。不要传入秘密，Codex 自己可能把输入保存在对话里。桥接拦截一些看起来像凭据的输入，无法识别任意秘密或模型改写后的内容。

### 给一项测试产物检查预先授权

按桥接源码和假 app-server 测试，尚未在真实 Codex 上验证命中。仅适用于 macOS 新任务。须传 `--interactive --mode build --approvals-reviewer user` 和绝对规范 `--cwd`，省略 `--session`，每个选项只传一次。操作者须事先确认工作目录和具体产物属于这次任务。已有 `F1.png` 时，可授权检查一次文件大小。

```bash
codex-bridge start "检查 F1.png 的大小" --interactive --mode build --approvals-reviewer user \
  --cwd "$(pwd -P)" --approve-once '/usr/bin/stat -f %z F1.png'
```

另一个支持的命令是 `/usr/bin/stat -f %HT F1.xcresult`，检查测试结果目录的类型。只允许替换文件名主体，使用英文字母、数字、下划线和非首位的连字符。产物必须直接位于指定目录下。工作目录和产物必须归当前用户所有，不允许组或其他人写入、特殊权限位或符号链接。PNG 必须是不可执行的普通文件，且只有一个硬链接。参数或初始文件不符合要求时返回用法错误。

桥接在启动时记录目录和产物的文件身份，审批前再次核对。只有同一活动轮次中新条目的首次本机普通命令审批可能命中。原始命令、工作目录、条目、参数和单次批准选项都要匹配。线程必须确认用户审查、`untrusted` 及无网络的标准工作区沙箱。脚本、shell 包装、提权理由、额外权限或无法确认的字段均不自动批准。见 [协议记录](protocol.md#4-反向请求)，真实 Codex 0.177.1 观察到的 `/bin/zsh -lc` 规则建议不会命中。

未命中时沿用交互处理。命中只向原 RPC 回一次 `accept`，发送前消耗授权，发送失败也不会重试。不会授予会话权限、安装规则或传给续接。后台任务通过父子进程的专用通道接收这次任务和授权，修改运行记录无法添加授权。相同系统用户和本机 app-server 仍须可信。审批和执行之间路径可能变化，因此只允许上述查看元数据的命令。不能用它授权运行测试或项目代码、启动模拟器、读出图片、签名或部署。

## 模式在 Codex 里是什么

一个模式是两样东西：线程的审批策略和线程的沙箱。plan 另加一样，写在那一轮上。

| `--mode` | 审批策略 `approvalPolicy` | 沙箱 `sandbox` | 这一轮的 `collaborationMode` |
|---|---|---|---|
| `guarded` | `on-request` | `workspace-write` | 不发 |
| `build` | `untrusted` | `workspace-write` | 不发 |
| `edit` | `on-request` | `workspace-write` | 不发 |
| `yolo` | `never` | `danger-full-access` | 不发 |
| `plan` | `on-request` | `read-only` | `plan` |

这张表在 `src/codex/driver.js` 的 `MODES` 里。每一行都在真实服务端上跑过：`guarded` 是 0.171.0 和 0.177.1 上的普通任务，`build` 是 0.177.1 上的两次（`m3-untrusted-accept.ndjson`、`m3b-untrusted-decline.ndjson`），`edit` 与 `guarded` 是同一组设置，所以也是实测过的那一组，`yolo` 是 0.177.1 上的一次（`m11-plan-persist.ndjson` L453-L532），`plan` 是 0.177.1 上的几次（`m5b-plan-turn.ndjson`、`m11-plan-persist.ndjson` L4-L106）。

### `on-request`：`guarded` 和 `edit`

模型自己决定什么时候申请提权（按源码，未实测）。实测（0.177.1，`m10-escalation-decline.ndjson`）：沙箱拦住了一次往家目录的写入，模型申请提权，请求到了桥接，带着模型写的理由。桥接拒绝后模型没有再试，这一轮以 `completed` 结束，文件没有生成。有记录的实测里，`item/commandExecution/requestApproval` 到过桥接三次，都是 protocol.md §4 列出来的三种情形：`untrusted` 下的一次普通命令、同一设置下被拒绝的一次、`on-request` 下的一次提权申请。其余的任务没有带来审批请求。

Codex 把没有命中规则的命令按策略处理（按源码，未实测）：`never` 下危险的命令被拒绝，其余策略下要审批；`on-request` 下文件系统受限时，模型没有要求升级就放行，要求升级才审批。

`guarded` 和 `edit` 对 Codex 是同一组设置。Codex 没有策略能区分这两个名字，结果里报告的是请求的那一个（`src/bridge.js` 的 `permissionModeOf`）。`guarded` 在这里没有 zcode-bridge 那样的一份危险命令名单。

### `untrusted`：`build`

没有被规则明确允许的命令都要审批（按源码，未实测）。实测（0.177.1）：在工作目录里建一个文件这样一条普通命令，执行前也先请求审批。桥接回 `accept`，命令执行，文件生成。桥接回 `decline`，条目以 `declined` 结束，文件没有生成，这一轮仍是 `completed`。

沙箱里跑失败之后，`untrusted` 会请求审批，理由是 `"command failed; retry without sandbox?"`（按源码，未实测）。

### `never`：`yolo`

从不审批，失败直接交回模型（按源码，未实测）。沙箱是 `danger-full-access`，也就是不进沙箱。实测（0.177.1）：一条命令直接执行，桥接没有收到任何请求。

### `plan`

线程是 `on-request` 加 `read-only`，这一轮用 `collaborationMode` 起在 plan 模式里（实测 0.177.1，`m5b-plan-turn.ndjson` L13）。`collaborationMode` 是 `turn/start` 上的 experimental 字段，桥接在握手里声明了 `experimentalApi`。

实测（0.177.1）：agent 先跑了一条只读命令，然后交出一个 `plan` 条目，整份计划在它的 `text` 里。这一轮自己以 `completed` 结束，没有最终消息，没有向桥接发任何请求，没有写文件。所以 `response` 就是计划，不需要桥接拒绝什么。

计划模式下模型会不会改文件，源码里没有硬性的保证。桥接同时给 `read-only` 沙箱。这一组实测过（0.177.1，`m11-plan-persist.ndjson` L4-L106）：任务要它建一个文件，它只跑了一条只读命令，然后交计划。模型没有尝试写，所以沙箱拒绝写入这一步没有被走到。`read-only` 沙箱单独拦住写入，没有实测。

计划模式下 `update_plan` 工具不可用，`request_user_input` 可用；别的模式下模型得到 `request_user_input is unavailable in … mode`（按源码，未实测）。

### `workspace-write` 沙箱的边界

实测（0.177.1 和 0.171.0）：往家目录写文件得到 `Operation not permitted`，文件没有生成。沙箱里的命令没有网络，域名解析失败。

这个边界不是绝对的。每一段命令都被用户规则文件里一条显式的 `allow` 规则命中时，这条命令跳过审批，也不进沙箱，所以有网络（按源码，未实测）。实测（0.177.1）：单独一条 `curl … https://example.com` 打印 `200`，有记录的两次都是，桥接没有收到任何请求（`m1b.ndjson` L82、`e1-reviewer-user.ndjson` L76）。那台机器的规则文件里有 62 条 `allow` 规则，其中一条是 `pattern=["curl", "-sS"]`，它覆盖了这条命令。所以同一台机器上，一条命令能不能联网取决于规则文件。想看加载了哪些规则文件，把 `RUST_LOG` 里的 `codex_core::exec_policy` 设成 `trace`。

网络审批不能悄悄放行，它要么产生一次审批，要么拒绝（按源码，未实测）。

沙箱对象的四个字段来自 Codex 的配置 `[sandbox_workspace_write]`：`writableRoots`、`networkAccess`、`excludeTmpdirEnvVar`、`excludeSlashTmp`（按源码，未实测）。桥接只发模式名，字段由 Codex 按配置填。

## 审批请求与 `--permission-policy`

命令审批是 `item/commandExecution/requestApproval`，补丁审批是 `item/fileChange/requestApproval`。桥接对两种的应答一样：`accept` 或 `decline`。

桥接从不回 `cancel`，从不回 `acceptForSession`，也从不回带改写规则的应答（`src/codex/host.js`）。`cancel` 会中止这一轮，`decline` 只是让这次调用失败，这一轮接着走（按源码，未实测）。`acceptForSession` 和改写规则会在这一轮之后继续起作用，那是人该做的决定。

实测（0.177.1，`m3b-untrusted-decline.ndjson`）：请求的 `availableDecisions` 里没有 `decline`，桥接回 `decline`，服务端照样接受。

拒绝不改变这一轮的结果。实测（0.177.1）：桥接拒绝之后，条目以 `declined` 结束，这一轮 `completed`，退出码是 0，`ok` 是 `true`。所以每个决定都记在两个地方：

- `permissions[]`，每个请求一条，带 `decision` 和 `decidedBy`。
- `warnings`，每类决定一条汇总：被策略拒绝的，`onPermission` 拒绝的，被策略批准的，单次产物检查的授权或送达未知，Codex 自己的审查者决定的。被拒绝的那一条写明任务可能没完成，要读 `response`。

一条汇总最多列出 8 次调用，命令截到 120 个字符；`permissions[]` 里每个命令都是完整的（`src/codex/host.js` 的 `LISTED_CALLS` 和 `PREVIEW_CHARS`）。

**agent 得不到拒绝的理由。** Codex 的审批应答里只有 `decision`，没有放理由的位置（0.171.0 和 0.177.1 的类型文件相同）。agent 收到的是 Codex 自己的那句 `rejected by user`。想让 agent 知道没有人能批准，把这句话写进任务文本。`src/codex/host.js` 里有一句现成的，常量名是 `UNATTENDED_DENY_REASON`。这个常量没有从库的入口导出。

**经 `onPermission` 转给人。** 钩子拿到请求本身：`requestId`、`threadId`、`kind`、`toolName`、`reason`、`command`、`cwd`、`itemId`、`grantRoot`、`availableDecisions`。它返回 `"allow"` 或 `"deny"`，返回别的都算 `"deny"`。它抛出错误时请求被拒绝，`warnings` 里有一句说明。人批准的不在 `warnings` 里重复，人拒绝的重复一次，因为它解释了结果里缺的一步。

**权限请求。** 模型调用 `request_permissions` 时是 `item/permissions/requestApproval`。`allow` 批准它所请求的权限，范围是这一轮（`scope: "turn"`）。`deny` 什么都不批准，回一个空的权限对象。应答时去掉了请求里值为 `null` 的成员（按源码，未实测：带着 `null` 可能被读成形不对的应答）。这个请求没有在真实服务端上见过。

**补丁审批**也没有在真实服务端上见过。假 app-server 上它是 `kind: "fileChange"`、`toolName: "apply_patch"`，应答的办法与命令审批相同。

`kind` 是 `humanCommand` 的审批必须由人决定（按源码，未实测）。桥接在握手里不声明 `requiredHumanApproval`，所以不承诺提供这样的人。这样的请求真的来了，策略照命令审批应答它。

## Codex 自己的审查者

Codex 有一个配置键 `approvals_reviewer`，默认是 `user`。它是 `auto_review` 时，审批请求先交给一个自动审查的子代理。子代理给出结论的那些请求不再发给桥接，没有结论的才回落到桥接（按源码，未实测）。审查的预算由 `auto_review.timeout_ms` 定，默认 90,000 毫秒（按源码，未实测）。

桥接不改这个配置。实测机器上它就是 `auto_review`：不带参数开线程，应答里是 `auto_review`（0.171.0，`log-turn-0.171.0.ndjson` L12；0.177.1 上 `e1-reviewer-user.ndjson` 那次记下的配置也是它）。桥接若替用户把它改成 `user`，等于用桥接的盲目策略换掉用户自己配的审查者。所以结果里报告它，并且在它不是 `user` 时给一条警告。带 `--approvals-reviewer auto_review` 跑一轮（假 app-server）：

```json
{
  "approvalsReviewer": "auto_review",
  "permissions": [],
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.",
    "Unattended run: this thread's approvalsReviewer is \"auto_review\", so Codex's own reviewer decides the approval requests it has a verdict for, and the bridge is asked for none of them. --permission-policy and permissions[] cover only the requests that reviewer leaves open. Pass --approvals-reviewer user to have every request decided by the bridge and on record."
  ]
}
```

第三条是桥接给的那一句。审查者那一句给人看的警告（`guardianWarning`）是 Codex 发来的，不是这一条。

想让本会交给自动审查者的请求改由用户审查，传 `--approvals-reviewer user`。规则、钩子和沙箱仍可能在请求发出前决定。实测（0.177.1）：配置是 `auto_review` 时，带 `"user"` 的请求得到的应答是 `user`（`e1-reviewer-user.ndjson`）。`auto_review` 的旧名 `guardian_subagent` 也接受，结果按线程报告的原词写。

审查者做的决定，桥接从 `item/autoApprovalReview/completed` 通知里读，记进 `permissions[]`，`decidedBy` 是 `codex:auto_review`（假 app-server）。审查通过是 `allow`，审查拒绝和审查中止都是 `deny`。中止算拒绝这一条读自 0.171.0 的源码，未实测。审查者给的那句给人看的警告（`guardianWarning`）进 `warnings`。

**没有实测的**：审查者替桥接做决定时，桥接究竟收到哪些通知（protocol.md §13）。实测到 `auto_review` 生效的那一轮里，命令靠 `allow` 规则绕过了沙箱，没有产生审批。

## 提问

**`request_user_input`。** 模型调用这个工具时是 `item/tool/requestUserInput`。桥接回一份空的 `answers`，这是合法的应答，这一轮接着走（按源码，未实测）。问题记在 `questions[]` 里，`resolution` 是 `unanswered`。这个请求本身没有在真实服务端上见过，桥接的应答只在假 app-server 上走过。

**异步提问。** 实测（0.177.1，`m9-userinput.ndjson`），当时不在计划模式，模型发了一条带 `questions` 的消息（`phase` 是 `final_answer`，`delivery` 是 `"async"`），然后是一个 30 秒的 `sleep` 条目，再按自己的判断继续。无人值守时桥接把它记进 `questions[]`，`kind` 是 `asyncQuestion`，`resolution` 是 `unattended`。

**把回答交给它。** 库的 `onUserInput` 收到 `{ threadId, questions, isBlocking }`，返回协议形状的整份回答，形如 `{ answers: { <问题的 id>: { answers: […] } } }`。命令行没有这个钩子。知道答案时，带 `--session` 再跑一轮，把答案写进任务文本。

## 没有实现的请求

app-server 还有别的请求会发给 host。桥接对它们都回 JSON-RPC 错误 `-32601`，并把方法名记进 `hostRequestsNotServed`：

| 方法 | 什么时候会来 | 桥接为什么遇不到 |
|---|---|---|
| `item/tool/call` | host 在 `thread/start` 里登记了动态工具 | 桥接不登记 |
| `account/chatgptAuthTokens/refresh` | host 用 `account/login/start` 自己交过令牌，之后一次请求回了 401 | 桥接不交令牌，登录态是 app-server 自己加载的 |
| `attestation/generate` | host 同意接收 | 桥接声明 `requestAttestation: false` |
| `execCommandApproval`、`applyPatchApproval` | 旧的 API 起的轮次 | 桥接不用旧 API |

前三行的依据是 protocol.md §1、§4、§7（按源码，未实测）。实测记录的全部日志里，真实服务端只发过一种反向请求：`item/commandExecution/requestApproval`，一共三次。

Codex 收到错误应答后怎么办，各请求不同（按源码，未实测）：`item/tool/call` 当作 `success: false`，令牌刷新当作用不了，证明头里带一个失败状态。桥接不依赖这三样，所以任务照常进行。假 app-server 上，一个没被应答的请求之后这一轮照常 `completed`。

## plan 跟着线程走

plan 是线程的状态，不是某一轮的。实测（0.177.1，`m11-plan-persist.ndjson`）：

- 计划那一轮之后，同一进程里的下一轮不带 `collaborationMode`，仍然只出计划（L115-L169）。
- 换一个进程 `thread/resume` 这条线程，应答里的 `collaborationMode.mode` 是 `plan`（L197）。随后不带 `collaborationMode` 的一轮仍然只出计划（L198-L262）。
- `thread/resume` 只带 `on-request` 和 `workspace-write` 这两个覆盖，改变不了这一点，那一轮照样只出计划（L274-L355）。
- 这一轮明写 `collaborationMode: { mode: "default", … }`，命令执行，文件写出（L364-L391）。之后这条线程不再回到 plan 模式，再续接一次应答里是 `default`（L438）。

所以对桥接的调用方来说：

```bash
codex-bridge run "给出方案" --cwd ~/code/my-repo --mode plan                    # 只读，response 是计划
codex-bridge run "按你的计划实施" --cwd ~/code/my-repo --session <id>           # 没带 --mode：还是计划，不改文件
codex-bridge run "按你的计划实施" --cwd ~/code/my-repo --session <id> --mode guarded   # 离开 plan 模式，这一轮会改文件
```

不带 `--mode` 续接一条 plan 线程，这一轮与 `--mode plan` 一样只计划、不改文件。区别有两处：`mode` 是 `null`，并且多启动一次 app-server。假 app-server 上续接一条 plan 线程，任务文本要它建一个文件，结果是：

```json
{
  "mode": null,
  "planMode": true,
  "effectiveMode": "plan",
  "permissionMode": "plan",
  "approvalPolicy": "on-request",
  "sandbox": { "type": "readOnly", "networkAccess": false },
  "toolCalls": [],
  "fileChanges": [],
  "response": "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.",
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.",
    "The resumed thread is in Codex's plan mode, so its turns plan instead of changing files."
  ]
}
```

桥接先按 `guarded` 的两项设置续接，从应答里才看到线程在 plan 模式里。一个进程里同一条线程只有第一次续接生效，所以桥接关掉这个 app-server，换一个按 `plan` 的两项设置（沙箱 `read-only`）再续接一次，然后发任务。这一次运行因此比别的多启动一个 app-server。多花多少时间，没有量过。

带了 `--mode`（`plan` 以外的任何一个），这一轮离开 plan 模式，线程从此也不在 plan 模式里（实测 0.177.1，L364-L391、L438）。`warnings` 里有一句 `The resumed thread was in Codex's plan mode. Mode "<mode>" runs this turn out of it, and Codex keeps the thread out of plan mode.`。要再回到计划，传 `--mode plan`。

## 续接线程时的设置

一条续接的线程，总是带着一个模式的两项设置去续接。带了 `--mode`，就是那个模式的；不带，就是 `guarded` 的（审批策略 `on-request`，沙箱 `workspace-write`），与新线程不带 `--mode` 时一样。模式不被继承：上一轮用 `--mode yolo` 跑过的线程，不带 `--mode` 续接时按 `guarded` 跑。plan 模式是线程自己的状态，由 Codex 保持，见上一节。

这样定是因为 Codex 不给不带设置的续接还回线程原来的设置，而桥接在续接之前没法知道该给哪一组。实测（0.177.1，protocol.md §9，日志 `m12-resume-defaults.ndjson`）：

- 不带参数续接一条以 `workspace-write` 启动的线程，应答里的沙箱是 `readOnly`。另一条以 `danger-full-access` 启动的线程，应答里不设沙箱。这是 Codex 内部的回退值，不是线程上一次的设置。
- 一个进程里，同一条线程只有第一次 `thread/resume` 生效。先带一组设置续接，再带另一组续接，应答仍是第一次的。
- 续接时给的设置会写回线程。带 `untrusted` 和 `read-only` 续接过（之后没有跑任何一轮）的线程，新进程不带参数续接，应答是 `untrusted` 和 `readOnly`。
- `thread/read` 的应答不说线程在不在 plan 模式。

所以桥接每次都明写两项设置，不依赖 Codex 的回退值；发现线程在 plan 模式里而需要只读的沙箱时，换一个进程再续接一次。

不带 `--mode` 续接一条上一轮用 `--mode yolo --thought-level low` 跑过的线程（假 app-server）：

```json
{
  "sessionId": "th-1ac87ceb",
  "title": "scenario:echo",
  "continuedSession": true,
  "mode": null,
  "permissionMode": "guarded",
  "planMode": false,
  "effectiveMode": "guarded",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "user",
  "sandbox": { "type": "workspaceWrite", "writableRoots": [], "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false },
  "model": { "providerId": "fake", "modelId": "fake-model", "options": { "reasoningLevel": "low" } }
}
```

`mode` 是 `null`，因为没有给 `--mode`。`permissionMode`、`effectiveMode`、`approvalPolicy` 和 `sandbox` 说的是这一轮实际用的设置。模型和档位是线程自己报的：档位是第一次运行时给的 `low`。

其余选项在续接时照样发出：

- `--model` 和 `--approvals-reviewer` 留不留在线程上，没有区分出来（protocol.md §13）。
- `--thought-level` 是随每一轮发的 `effort`，对那一轮和之后的轮次都起作用（按源码，未实测）。
- 只带审批策略和沙箱中的一项去续接时，另一项是什么，没有量过。桥接总是两项一起发。

不要续接正在桌面 app 里运行的那个线程。两个 app-server 进程同时写同一个线程是否安全，源码里没有读到保证。

## 模型与思考档位

不带 `--model` 时，线程用 Codex 里配置的默认模型。不带 `--thought-level` 时，用 Codex 给那个模型配的默认档位（按源码，未实测）。桥接两个都不改。

- `--model` 的 id 以 Codex 自己的叫法为准。`doctor` 的 `probe.model.models` 列出这个 Codex 能给的模型，包括界面上隐藏的那些；`probe.model.id` 是默认的那个。
- `--thought-level` 只检查有值，是哪一个词由模型决定。实测（0.171.0，一个账号）：八个模型，多数接受 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`，两个没有 `ultra`。实测（0.177.1）：带 `includeHidden` 时 `model/list` 给 13 个模型，其中 4 个是隐藏的；不带时给 9 个（protocol.md §3）。
- `ultra` 不直接发给上游，服务端把它换成这个模型的 `max`，没有就取最后一个非 `ultra` 的档位（按源码，未实测）。
- 模型不认时，任务在那一轮里失败，`error` 是 Codex 的原话，退出码是 1（实测 0.171.0，`modelNotFound`）。档位不认时也是这样（按源码，未实测）。

**默认模型要当心。** 实测（0.171.0，`m1.ndjson`）：一个二进制完成了握手，而它的 `model/list` 里没有配置里的默认模型。握手不暴露这件事，那一轮以 `modelNotFound` 失败。所以 `doctor` 问 app-server 一个不花 token 的问题：新线程用哪个模型，它在不在这个二进制的列表里。问的时候开的是一个不留盘的线程。

## 账号与凭据

桥接不读 `~/.codex/auth.json`，不向 app-server 传递任何凭据，也不在请求里覆盖 model provider。登录态是 app-server 自己从 `CODEX_HOME`（默认 `~/.codex`）加载的。实测（0.171.0）：host 自己没有登录，一轮照样用本机已登录的账号跑完。

桥接对账号只问一件事，`account/read`，并且两个标志都是 `false`：`{ includeToken: false, refreshToken: false }`。实测用的是一模一样的参数，应答里没有令牌。应答里有邮箱、用户 id 和工作区路由，`readAccount` 只留下账号的种类和套餐（`src/codex/driver.js`）。诊断输出只写字段名和形状。

结果里的 `credentialSources` 按账号的种类写：

| Codex 报的账号种类 | `credentialSources` | 说明 |
|---|---|---|
| `chatgpt` | `["login"]` | ChatGPT 账号。实测机器上是这一种 |
| `apiKey` | `["api-key"]` | API 密钥。只在假 app-server 和单元测试里走过 |
| `amazonBedrock`、`gcp`，或别的词 | 照原词 | 按源码，未实测 |
| 没有登录，或者这一轮没有发出模型请求 | `[]` | |

真实任务会消耗模型额度。Codex 0.171.0 的一轮简单任务（创建和运行一个文件）实测用了 67,630 token。桥接不读额度。`account/rateLimits/updated` 通知它不处理，也没有排队的逻辑。额度用完时任务以 Codex 自己的错误失败：`UsageLimitReached` 对应 `usageLimitExceeded`，这类错误服务端不重试（按源码，未实测）。退出码是 1，`error.message` 是 Codex 的原话。

当前 model provider 不需要 OpenAI 账号时，`account/read` 报 `requiresOpenaiAuth: false`（按源码，未实测：这个标志取自 model provider 的设置，protocol.md §7）。它是 `false` 时没有登录也不是问题，`doctor` 只在它为 `true` 而没有账号时才报"没有登录"。

密钥、邮箱和账号 id 不出现在任何记录里。结果文档、事件、日志里没有，`--record-wire` 的报文记录里写成 `<redacted>`。有单元测试守着这一点。

## 留给用户 Codex 配置的东西

桥接发给 app-server 的只有：握手的 `clientInfo` 和 `capabilities`，一次不带令牌的 `account/read`，开线程或续接线程时的模式、模型和审查者，以及任务本身。它不传 `config` 覆盖，不登记动态工具，不过滤环境变量。其余全由 Codex 自己的配置决定：

- `~/.codex/config.toml`：默认模型和档位，`approvals_reviewer`，model provider，MCP server，以及 `workspace-write` 沙箱的四个字段（`[sandbox_workspace_write]`）。它里面的 `approval_policy` 和 `sandbox_mode` 不决定线程的设置：桥接每次开线程和续接都明写这两项（"模式在 Codex 里是什么"一节的每一行都在真实服务端上跑过，线程按请求的设置运行）。
- 规则文件：`~/.codex/rules/default.rules` 是用户层的，项目层的规则要求项目被信任。它们决定哪些命令跳过审批和沙箱。
- `~/.codex/hooks.json` 的钩子。实测（0.171.0）：每一轮里都有 `hook/started` 和 `hook/completed`。
- 用户配置里的 MCP server。实测（0.171.0）：开线程之后，每个线程都会收到 `mcpServer/startupStatus/updated`（protocol.md §2）。server 发来的表单桥接一律拒绝。
- skills。实测（0.171.0）：加载失败的 skill 在 stderr 上有一行。

线程的 `source` 是 `vscode`，因为桥接不带 `--session-source` 启动 app-server（实测 0.171.0）。线程的 `originator` 是 `codex-bridge`，来自握手的 `clientInfo.name`（实测 0.171.0）。只对第一方名字打开的功能（例如用户验证）对这个名字不开放（按源码，未实测）。

线程留盘是桥接替调用方做的又一件不可撤销的事：每一条真实任务的线程都留在用户的 Codex 里。`doctor` 例外，它开的线程不留盘。

## 没有覆盖到的情形

下面这些在真实服务端上没有试过，用之前先验证（protocol.md §13 有全表）：

- `item/fileChange/requestApproval`、`item/permissions/requestApproval`、`item/tool/requestUserInput`、`mcpServer/elicitation/request`、`item/tool/call`、`account/chatgptAuthTokens/refresh`、`attestation/generate`。桥接的应答只有源码和假 app-server 为据。
- 审查者是 `auto_review` 时，桥接收到哪些通知。
- `request_user_input` 的 `isBlocking` 和自动超时怎样生效。MCP 表单的确切放行条件。
- 一轮起了子代理时，是否等到子代理结束才 `turn/completed`。桥接只等这一轮。
- `thread/resume` 给的审查者和模型是否写回线程。审批策略和沙箱写回，实测（protocol.md §9）；只带其中一项续接时另一项是什么，也没有量。
- 桌面 app 是否列出别的进程起的线程。两个 app-server 进程同时写同一个 `~/.codex` 是否安全。
- 有界 watch 快照、限定为 stat 的单次审批和终态审批等待统计以桥接源码和假服务测试为据，未实测真实协议命中率或时长。
