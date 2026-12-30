# CLI 操作指南

[English](workflows.en.md)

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
/path/to/codex-bridge/bin/codex-bridge doctor
```

给 agent 看的使用说明在 [skills/codex-bridge/SKILL.md](../skills/codex-bridge/SKILL.md)。它是英文的，讲任务流程和常见错误。agent 从 `~/.agents/skills/` 读技能的话，装上它：

```bash
ln -s "$PWD/skills/codex-bridge" ~/.agents/skills/codex-bridge
```

## 给 agent 的最短用法

真实任务会消耗模型额度。无人值守时，桥接会自动批准到达它的审批请求。第一次运行使用只读计划模式，拒绝这些请求，并选择用户审查者。[审批策略](unattended.md)。

```bash
codex-bridge doctor                                  # 环境自检，不调用模型
codex-bridge run "列出 README.md 的前置条件。不要修改文件。" --cwd ~/code/my-repo --mode plan --permission-policy deny --approvals-reviewer user
```

`run` 一直阻塞到任务结束。stdout 只输出一个 JSON 文档。stderr 输出进度，可以忽略。判断结果看两处：

1. 退出码。`0` 表示这一轮正常结束，其余见[退出码](cli.md#退出码)。
2. JSON 里的 `ok`、`state`、`response`（agent 的最终回复）、`sessionId`、`toolCalls`、`fileChanges`、`warnings`。

任务可能超过 shell 的超时时间时放到后台。需要人工决定实施过程中的请求时，启动时启用交互模式。

```bash
codex-bridge start "重构支付模块并让测试通过" --cwd ~/code/my-repo --interactive --approvals-reviewer user   # 立即返回 {"runId": ...}
codex-bridge wait  <runId>                        # 阻塞到结束，打印结果 JSON
codex-bridge status <runId>                       # 随时看进度
codex-bridge stop  <runId>                        # 中止任务
```

得到调用方授权后，在原线程发起下一轮修改，显式选择交互模式。

```bash
codex-bridge run "给刚才的改动补一个单元测试" --cwd ~/code/my-repo --session <sessionId> --mode guarded --interactive --approvals-reviewer user
```

给 agent 的规则：

- 退出码为 `0` 且 `ok: true`，只说明这一轮正常结束。agent 说"做不到"、某一步被拒绝、它提的问题没有人回答时，退出码仍可为 `0`。每次都读 `warnings`，用 `toolCalls` 和 `fileChanges` 核对任务要的事做了没有，不要只凭 `response` 的措辞下结论。
- 可能超过 shell 超时时间的任务用 `start` + `wait`，不要让 `run` 阻塞你的 shell。
- 一个线程只处理一条任务线。交互任务执行中用 `steer` 追加要求，结束后用 `--session` 追问，换了话题就新开线程。
- 新线程默认是 `guarded`，在沙箱里干活。到达桥接的审批请求默认被批准，并记在 `permissions[]` 和 `warnings` 里，汇报时要告诉用户。只想要方案就用 `--mode plan`。
- 续接时不带 `--mode`，一般按 `guarded` 跑，plan 线程例外。
- plan 跟着线程走。续接一条 plan 线程而不带 `--mode`，它仍然只出计划。要它改文件，带 `--mode guarded`。
- 一次运行是一轮，桥接只等这一轮。每一轮都要花 token。不要为了看进度再发起运行，用 `status` 和 `log --follow`。
- 退出码是 `4` 或 `5` 时也读 `response` 和 `toolCalls`，到那时收到的内容都在。

## 在当前轮次里交互

活跃轮次的控制行为以桥接源码和假服务测试为据。[完成轮次后的续接](protocol.md#01800-alpha51-异步问题生命周期)在 Codex 0.180.0-alpha.5.1 上有一条真实记录。把 `start` 返回的 `runId` 填到下面的 `$runId`。前台 `run --interactive` 也可从另一个终端控制。除非传了 `--quiet`，它会把运行 id 打到 stderr。用 `list` 核对 id 和工作目录。

```bash
codex-bridge start "只读检查测试目录，先问我优先分析哪部分，再给计划" --cwd ~/code/my-repo --mode plan --interactive --approvals-reviewer user
codex-bridge watch "$runId" --json
codex-bridge status "$runId"
```

每次 watch 读取一份快照。下次把返回的 `cursor` 传给 `--cursor`。见到 `terminal: true` 后，用 `wait` 收取结果。此时运行进程可能还在收尾。[快照状态与终态审批计时](result.md#等待审批提问和本轮结束)。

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
- 原轮确实完成但存在未答异步问题时，`status` 显示 `state: waiting_for_input`、`turnState: completed`，问题在 `deferredQuestions` 而不是 `pending`。原 `wait` 结果保持 `state: completed`，同时记录 `taskState: waiting_for_input`。只有 `disposition: awaiting_continuation` 可继续，收到不明确的回执时标为 `delivery_unknown`，绝不重发。先确认 `status.alive: false`。得到调用者明确批准才开启新一轮。

  ```bash
  printf '%s\n' '优先分析登录测试' | codex-bridge continue "$runId" "$questionId"
  ```

  这是原线程上的**新一轮**，消耗模型额度。原沙箱及审批设置必须保持不变，原轮必须仍是线程最新已完成轮。一个已完成运行只能 claim 一次（即使进程崩溃也不自动解除）；原状态的 `continuation` 记录新运行及新轮 ID。若有多题可在一次普通文本中补充上下文。

阻塞问题或审批到期时，桥接不授予权限并请求中断本轮。异步问题到期从活跃待办移除；原轮完成后仍可识别为待答问题。等待期间 `--timeout` 照常计时。`wait --timeout` 只限制这次查询。

控制命令在 stdout 返回一个 JSON 文档。`ok: true` 只说明这次操作达到了 `status` 所示阶段。跨运行、已处理或过期的条目都不能再答。失败或没收到回执时先查 `status`，不要自动重发。任务结果用 `wait` 取。

控制通道使用仅限本机当前用户的 Unix 套接字。同一用户下的其他进程也能操作任务，只在可信环境中启用。仅通过 stdin 传普通文本，最多 8192 个 UTF-8 字节，切勿输入密码、令牌等秘密。桥接不支持标为秘密的问题，Codex 自己的线程历史可能保留输入。

## 线程与续接

一次运行是一个线程里的一轮。线程由 Codex 留盘（实测 0.177.1），所以可以用 `--session <sessionId>` 续接，上下文保留。`sessionId` 是 Codex 的线程 id，`codex-bridge sessions` 列出已有的线程。桌面 app 是否在列表里显示别的进程起的线程，没有确认。

新线程没有名字，`title` 是空字符串。续接时 `title` 是线程的名字，线程没有名字时是第一条消息。

不要续接正在桌面 app 或桥接里运行的线程。两个进程同时驱动同一个线程是否安全，源码里没有读到保证。

## 轮次结束后验证项目

用 `wait` 收取已完成的结果，再用 `status` 确认 `alive: false`。选择一条你信任的命令，在该运行的工作目录执行。

```bash
codex-bridge verify "$runId" -- npm test
```

验证以调用者权限执行，不插值 shell 文本，不调用模型。用 `projectVerification.state` 和验证日志查看命令结果，初始状态为 `not_run`。验证通过只说明这条命令成功退出。[验证记录](result.md#交互任务的待办和回执)。
