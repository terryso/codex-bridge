# 结果文档

[English](result.en.md)

`run` 和 `wait` 打印的文档，与 `result.json` 里保存的是同一个，只少一个 `transcript`。这一页有一份完整的示例、逐个字段的说明、几种结局下的字段、任务开始前的错误文档、其他命令打印的文档，以及一次运行留下的文件。[CLI 简表](#结果文档)把几个字段合并为一行。

## 示例从哪里来

这一页的 JSON 示例，都是真实的 `bin/codex-bridge` 对着单元测试的假 app-server（`test/fixtures/fake-codex.mjs`）跑出来的，不是真的 Codex。字段、字段的顺序和取值的规则由桥接决定，这部分是真的。id、模型名、用量数字和回复文本是假 app-server 给的。示例只改了三处：工作目录的路径换成了 `/path/to/my-repo`，运行记录的目录换成了以 `…` 开头的路径，几个短对象压成了一行。

真实 Codex 上跑过的是同一类任务，记录见 [protocol.md](protocol.md) 的 §14。0.171.0 上一轮（建 `hello.py` 并运行）以 `completed` 结束，用了 10,977 毫秒和 67,630 token，文件由 shell 命令建出。桥接自己也跑过同一类任务（端到端测试的 `run` 用例，0.177.1），那一轮的输出没有留档，所以这里不引用它的数字。

## 完整示例

任务文本 `scenario:file hello.py` 是假 app-server 的写法：第一个词选场景，这里选的是"用一条 shell 命令建一个文件"。`show <runId>` 打印的文档就是 `result.json`：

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
  "transcript": [
    {
      "type": "userMessage",
      "id": "msg-f5494b3e",
      "text": "scenario:file hello.py",
      "startedAtMs": 1797078709722,
      "completedAtMs": 1797078709723
    },
    {
      "type": "agentMessage",
      "id": "msg-d06f54d2",
      "text": "I’ll create `hello.py` with a shell command and verify its contents.",
      "phase": "commentary",
      "startedAtMs": 1797078709724,
      "completedAtMs": 1797078709725
    },
    {
      "type": "commandExecution",
      "startedAtMs": 1797078709726,
      "completedAtMs": 1797078709727,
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
    },
    {
      "type": "agentMessage",
      "id": "msg-0b8d7d88",
      "text": "Created `hello.py` containing exactly `hi`.",
      "phase": "final_answer",
      "startedAtMs": 1797078709728,
      "completedAtMs": 1797078709729
    }
  ],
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

这一次没有需要审批的操作，也没有提问，所以 `permissions` 和 `questions` 是空数组。文件是一条 shell 命令写的，所以 `fileChanges[0].toolNames` 是空的。`warnings` 的第一条说的是工作目录不在 git 仓库里，这一条在仓库里跑时没有。

## 字段

下面的顺序就是文档里的顺序。

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | 字符串 | 结果文档的版本，现在是 `codex-bridge/run-result/1`，定义在 `src/result.js` 的 `RESULT_SCHEMA`。新增字段时这个值不变，读的一方忽略不认识的字段。删改字段或改语义时才换新值 |
| `runId` | 字符串或 `null` | 运行的 id，形如 `20261212-203149-30289f`：本地时间到秒，加 6 位十六进制的随机数。作为库调用而没有给 `runId` 时是 `null` |
| `state` | 字符串 | `completed`、`failed`、`stopped`、`timeout` 之一 |
| `ok` | 布尔 | 只有 `completed` 是 `true` |
| `exitCode` | 数字 | 进程的退出码。任务自己的结果里只会是 `0`、`1`、`4`、`5` |
| `resultType` | 字符串 | Codex 对这一轮的结论，桥接转写成自己的词：`success`、`cancelled`、`failed`。没有等到 `turn/completed` 时也是 `cancelled` |
| `sessionId` | 字符串 | Codex 给的线程 id。续接时传给 `--session`。示例里是假 app-server 的短 id，真实的 id 以 `sessions` 列出的为准 |
| `turnId` | 字符串或 `null` | 这一轮的 id。任务开始前就被中止时是 `null` |
| `inputId` | `null` | 恒为 `null`。Codex 的 `turn/start` 不接受调用方给的输入 id |
| `turnCount` | 数字 | 恒为 `1`。任务开始前就被中止时是 `0` |
| `durationMs` | 数字 | 从发出 `turn/start` 到这一轮结束的毫秒数 |
| `usage` | 对象 | 这一轮自己的 token 用量，是每条 `thread/tokenUsage/updated` 里 `last` 的和。字段是 `modelRequestCount`、`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningOutputTokens`、`totalTokens`。`inputTokens` 已经含有 `cacheReadTokens`（实测 0.171.0）。`outputTokens` 是否含有 `reasoningOutputTokens` 没有确认 |
| `subagentUsage` | `null` | 恒为 `null`。桥接只听任务所在的线程，子代理的用量它拿不到 |
| `toolCalls` | 数组 | 每一次工具调用，按完成的先后排列，见下一节 |
| `fileChanges` | 数组 | 工作目录里改动过的文件，按路径排序，见"`fileChanges[]`"一节 |
| `response` | 字符串 | 最后回复的文本，取法见"`response` 的取法"一节。被中止时它可能为空，也可能只是一条中间说明 |
| `error` | 对象或 `null` | 这一轮失败时的原因，见"这一轮自己失败"一节。没有失败时是 `null` |
| `stopReason` | 字符串或 `null` | 桥接自己记下的中止原因，`stopped` 或 `timeout`。中止请求到达时这一轮已经结束的话，这里是 `null`，结果算任务自己的 |
| `title` | 字符串 | 线程的名字。线程没有名字时是第一条消息，新起的线程在第一轮里还没有它，所以是空字符串 |
| `continuedSession` | 布尔 | 这次是否续接了已有的线程 |
| `cwd` | 字符串 | 工作目录，绝对路径 |
| `mode` | 字符串或 `null` | 请求的模式。新线程不带 `--mode` 时是 `guarded`，桥接替调用方填上了。续接的线程不带 `--mode` 时是 `null`，这时它和新线程一样，按 `guarded` 的两项设置运行；线程在 plan 模式里时按 `plan` 的。实际用的看 `permissionMode`、`effectiveMode`、`approvalPolicy` 和 `sandbox` |
| `permissionMode` | 字符串 | 线程的审批策略和沙箱对应的模式名。`guarded` 和 `edit` 在 Codex 里是同一组设置，报告的是请求的那个名字。线程在 plan 模式里时是 `plan`，不论有没有请求它。线程的设置不是任何模式时，这里是 Codex 自己的两个词，例如 `on-request/readOnly`。线程没有报告这两项时是 `unknown` |
| `planMode` | 布尔 | 这一轮是否在 plan 模式里跑 |
| `effectiveMode` | 字符串 | 判断时用它。`planMode` 为 `true` 时它是 `plan`，否则同 `permissionMode` |
| `approvalPolicy` | 字符串或 `null` | 线程报告的审批策略，原样：`on-request`、`untrusted`、`never` 等 |
| `approvalsReviewer` | 字符串或 `null` | 线程报告的审查者：`user`、`auto_review`，或旧名 `guardian_subagent` |
| `sandbox` | 对象、字符串或 `null` | 线程报告的沙箱，原样。`workspace-write` 是一个对象，`type` 为 `workspaceWrite` |
| `model` | 对象 | `{ providerId, modelId, options: { reasoningLevel } }`。`reasoningLevel` 是 `--thought-level` 给的档位，没有给时是线程自己报的档位 |
| `transcript` | 数组 | 这一轮的每一条消息和工具调用，按完成的先后排列。`run` 和 `wait` 不打印它，`show` 打印，`result.json` 里有 |
| `permissions` | 数组 | 到达桥接的每一个审批请求和桥接的答复，以及 Codex 自己的审查者做出的决定。见"`permissions[]`"一节 |
| `questions` | 数组 | 提问，以及每个是怎么结束的。见"`questions[]`"一节 |
| `warnings` | 字符串数组 | 没有中止任务、但会影响你怎么读这一轮的句子。顺序固定，见"`warnings` 的顺序"一节 |
| `credentialSources` | 字符串数组 | 这一轮的模型请求用的是哪种登录：`["login"]` 是 ChatGPT 账号，`["api-key"]` 是 API 密钥。这一轮没有发出模型请求，或者没有登录时是 `[]`。Codex 报出别的种类时照原词写 |
| `hostRequestsNotServed` | 字符串数组 | app-server 发来、桥接没有实现的请求的方法名，按字母排序。它们都被回了一个 JSON-RPC 错误 |
| `agent` | 对象 | 启动的是哪个 codex：`source` 是找到它的位置（`env`、`app-bundle`、`path`、`known-path`），`cli` 是它的路径，`version` 是它对 `--version` 的回答，`app` 是它所属的 `.app` 目录，别处来的没有这一项，值是 `null` |
| `files` | 对象 | 这次运行的记录文件的路径：`dir`、`request`、`status`、`events`、`result`、`log`，带 `--record-wire` 时还有 `wire`。命令行和后台进程加上它，库的返回值里没有 |

交互运行的结果还可以在 `files` 前带下列字段。基本示例不包含这些可选字段。

| 可选字段 | 说明 |
|---|---|
| `deferredQuestions` | 有界的异步问题记录，可以为空 |
| `taskState` | 完成轮次留有可续接的未答异步问题时为 `waiting_for_input` |
| `continuationOf` | 新续接运行引用原 `runId`、`questionId`、`threadId` 和 `turnId` |

续接线程时这几个字段怎么读，见 [unattended.md](unattended.md) 的"续接线程时的设置"：不带 `--mode` 的续接与不带 `--mode` 的新线程得到同样的设置，`mode` 是 `null`，`permissionMode` 说实际用的是 `guarded`；线程在 plan 模式里时是 `plan`。

`permissionMode` 是 `on-request/readOnly` 的情形，桥接只在假 app-server 上见过：线程报告 `on-request` 和 `read-only`，而又不在 plan 模式里。真实 Codex 上没有遇到过。

## `toolCalls[]`

每一次工具调用的字段：

| 字段 | 说明 |
|---|---|
| `toolCallId` | 这一轮里这次调用的 id，与 `permissions[].itemId` 对得上 |
| `tool` | 桥接给这次调用起的名字，见下表 |
| `title` | 给人看的一行，见下表。没有内容时就是工具名 |
| `input` | 调用的参数，见下表 |
| `output` | 调用的产出，字符串或 `null`。超过 4000 个字符时截断，截断处写明截了多少，完整的内容在 `transcript` 里（`src/bridge.js` 的 `MAX_OUTPUT_CHARS`） |
| `status` | `completed`、`error`、`declined` 或 `interrupted`。被中止时还在跑的调用是 `interrupted` |
| `durationMs` | Codex 报的毫秒数，它没有报时是两个时间戳之差，再没有就是 `null` |
| `agentType` | 恒为 `null`。Codex 的条目上没有子代理的角色名 |

Codex 的条目怎样变成一次调用（`src/codex/items.js`）：

| Codex 的条目 | `tool` | `title` | `input` | `output` |
|---|---|---|---|---|
| `commandExecution` | `shell` | 命令本身，去掉 Codex 包在外面的登录 shell（例如 `/bin/zsh -lc`），只有第一行，最长 80 个字符 | `{ command, cwd }`，`command` 是完整的命令行 | 合并后的输出。命令没有跑、被拒绝或还在跑时是 `null` |
| `fileChange` | `apply_patch` | 改动的路径，逗号分隔 | `{ changes }`，每个含 `path`、`kind`、`diff` | 条目自己的 `status` |
| `mcpToolCall` | `<server>/<tool>` | 工具名 | 调用的参数 | 结果或错误 |
| `webSearch` | `web_search` | 搜索词 | `{ query }` | `null` |
| `imageView` | `image_view` | 图片的路径 | `{ path }` | `null` |
| `dynamicToolCall` | `<namespace>/<tool>` | 工具名 | 调用的参数 | 内容条目 |
| `collabAgentToolCall` | 条目自己的 `tool`，例如 `spawnAgent` | 同左 | `null` | `null` |
| `subAgentActivity` | `subAgentActivity` | 同左 | `null` | `null` |
| `sleep` | `sleep` | `sleep` | `{ durationMs }` | `null` |

真实的条目里，实测见过的是 `userMessage`、`agentMessage`、`reasoning`、`commandExecution`、`plan` 和 `sleep`。其余几种的形状读自生成的类型文件 `v2/ThreadItem.ts`，只在假 app-server 上走过。`dynamicToolCall` 只有 host 在 `thread/start` 里登记了动态工具才会出现，桥接不登记。

Codex 可以派子代理。桥接只报告父线程协作事件和短时限、仅取元数据的 `thread/read` 所见角色与昵称。缺失的元数据记为未知，不读取子代理对话或推断身份。字段形状依据生成的协议类型和假服务测试，真实模型任务未实测。父轮是否等待子代理全部结束仍未确认。

`transcript` 里的条目按类型分开：工具调用与 `toolCalls[]` 里是同一份，前面多出 `type`、`startedAtMs`、`completedAtMs`。其余条目是 `userMessage`、`agentMessage`、`reasoning`、`plan` 这类，带 `type`、`id`、`text`（有文本时）、`phase` 和 `questions`（有这两项时），以及 `startedAtMs`、`completedAtMs`。

## `fileChanges[]`

Codex 的协议不说明一轮写了哪些文件：模型用 shell 写了文件时只有一个 `commandExecution` 条目（实测 0.171.0）。所以 `fileChanges` 是在工作目录上量出来的（`src/worktree.js`）：运行前拍一次快照，运行后再量一次，内容变了的文件才列出来。只改了时间戳的文件不算，改了又改回去的也不算。

| 字段 | 说明 |
|---|---|
| `path` | 绝对路径 |
| `additions`、`deletions` | 增加和删除的行数。量不出来时是 `null`，原因在 `warnings` 里：文件超过 5 MiB，旧内容拿不到，或者新内容读不出来 |
| `binary` | 是二进制文件时为 `true`，这时增删都是 `0` |
| `toolNames` | 写过这个文件的工具。只有 `apply_patch`：一个 `fileChange` 条目点名了这个文件，并且它以 `completed` 结束。shell 命令写的文件协议里没有名字，这里是空数组 |

行数是按行统计的差，不是最小的编辑脚本：只是换了位置的行不算改动，原地改写的一行算一删一增。所以两份内容不同的文件可以是 0 增 0 删，例如整个文件倒过来。

量的时候有四个上限（都在 `src/worktree.js`）：文件清单最多 50,000 个，内存里最多保存 64 MiB 的文件内容，单个文件超过 5 MiB 不算行数，二进制的判断看前 8000 个字节里有没有 NUL。被截断时 `warnings` 里有一句说明。工作目录在 git 仓库里时，清单来自 git，被忽略的文件不量；不在仓库里时按目录遍历，跳过 `.git`、`node_modules`、`.hg`、`.svn`。量的时候不往被量的目录里写任何东西。

## `response` 的取法

`response` 是最后一条 `phase` 为 `final_answer`、并且不是异步提问的消息。没有这样的消息时，是最后一条 `agentMessage`。一条都没有时，是最后一个 `plan` 条目的 `text`：plan 模式的一轮以 `completed` 结束，交出计划，没有最终消息（实测 0.177.1）。再没有就是空字符串。

异步提问要跳过，是因为它自己也是一条 `final_answer` 的消息：实测（0.177.1，`m9-userinput.ndjson`）一轮里有两条这样的消息，第一条带 `questions` 和 `delivery: "async"`，是提问，最后一条才是回复。

## `permissions[]`

到达桥接的每个审批请求占一条，Codex 自己的审查者做出的每个决定也占一条。

| 字段 | 说明 |
|---|---|
| `requestId` | 反向请求的 id，Codex 给的数字或字符串。审查者的决定用的是 `reviewId` |
| `threadId` | 线程 id |
| `kind` | 命令审批是 Codex 给的 `kind`，实测见过的是 `command`。补丁审批是 `fileChange`，权限请求是 `permissions`。审查者的决定是它看的那次动作的类型 |
| `toolName` | 桥接给这次调用起的名字：`shell`、`apply_patch`、`request_permissions`。审查者看的 MCP 工具写成 `<server>/<tool>` |
| `reason` | Codex 转来的理由，是模型写的句子。模型没有给时是 `null` |
| `command` | 命令审批的完整命令，其余是 `null` |
| `cwd` | 这次请求所在的工作目录，补丁审批是 `null` |
| `itemId` | 请求针对的条目，与 `toolCalls[].toolCallId` 对得上 |
| `availableDecisions` | Codex 列出的可选应答，原样。审查者的决定里是 `null` |
| `decision` | `allow` 或 `deny` |
| `decidedBy` | `policy:allow` 和 `policy:deny` 来自无人值守策略。`policy:once` 表示已写出[单次授权](unattended.md)的决定，带原因后缀表示发送未确认。`hook` 来自 `onPermission`，`codex:auto_review` 来自 Codex 的审查者。`interactive` 表示已写出调用方的决定。`interactive:<原因>` 表示请求结束或写入异常，见下文 |

一条被拒绝的补丁审批，来自假 app-server：

```json
{
  "toolCalls": [
    {
      "toolCallId": "patch-8661ef24",
      "tool": "apply_patch",
      "title": "notes.txt",
      "input": {
        "changes": [
          {
            "path": "notes.txt",
            "kind": {
              "type": "add"
            },
            "diff": "+hello\n"
          }
        ]
      },
      "output": "declined",
      "status": "declined",
      "durationMs": 1,
      "agentType": null
    }
  ],
  "response": "I couldn’t add `notes.txt` because the change was rejected.",
  "permissions": [
    {
      "requestId": 0,
      "threadId": "th-03de5ccc",
      "kind": "fileChange",
      "toolName": "apply_patch",
      "reason": "Allow adding a file in the workspace?",
      "command": null,
      "cwd": null,
      "itemId": "patch-8661ef24",
      "availableDecisions": null,
      "decision": "deny",
      "decidedBy": "policy:deny"
    }
  ]
}
```

真实的命令审批请求里，`availableDecisions` 是 `["accept", {"acceptWithExecpolicyAmendment": {…}}, "cancel"]`，里面没有 `decline`，桥接回 `decline` 服务端照样接受（实测 0.177.1，`m3b-untrusted-decline.ndjson`）。桥接从不回 `cancel`，也不回 `acceptForSession` 和改写规则的提议。

## `questions[]`

| 字段 | 说明 |
|---|---|
| `requestId` | 请求的 id。异步提问是那条消息自己的 id |
| `threadId` | 线程 id |
| `kind` | `userInput` 是 `request_user_input` 工具发的请求。`asyncQuestion` 是一条带 `questions` 的异步消息。`elicitation` 是 MCP server 发来的表单 |
| `toolName` | 前两种是 `request_user_input`，表单是 MCP server 的名字 |
| `questions` | Codex 给的问题。交互模式只保留问题和选项等展示字段。表单和不支持的秘密问题是空数组 |
| `resolution` | `answered` 表示钩子给了回答或交互模式已写出阻塞请求的回答。`unanswered` 表示回了空答案。`unattended` 表示没有人处理异步提问。`declined` 是表单被拒绝。交互模式的其它取值见下文 |

一条异步提问，来自假 app-server：

```json
{
  "questions": [
    {
      "requestId": "call-c7b7a6c9",
      "threadId": "th-3199e1a1",
      "kind": "asyncQuestion",
      "toolName": "request_user_input",
      "questions": [
        {
          "title": "What should the new file be named?",
          "options": [
            "a.py",
            "b.py"
          ]
        }
      ],
      "resolution": "unattended"
    }
  ],
  "response": "I chose `a.py` and created it as an empty file."
}
```

## `warnings` 的顺序

1. 运行前量工作目录时的说明，例如目录不在 git 仓库里。
2. 运行后再量时的说明，例如有文件没有行数。
3. 这一轮里 Codex 自己说的话：`warning`、`configWarning`、`guardianWarning` 通知，以及它准备重试的错误。
4. 线程的说明：续接的线程在 plan 模式里。给没给 `--mode`，是两句中的一句。
5. 审查者那一条警告，只在审查者不是 `user` 时有，只有一条。
6. 替调用方做出的决定，按这个顺序各至多一条：被策略拒绝的审批，`onPermission` 拒绝的审批，被策略批准的审批，单次产物检查的授权或送达未知，Codex 自己的审查者做的决定。

第 6 组是调用方发现"退出码是 0 而任务没做完"的地方。每条警告在出现时也作为 `warning` 事件说过一次。

## 几种结局

plan 模式的一轮，交出的计划就是 `response`：

```json
{
  "mode": "plan",
  "permissionMode": "plan",
  "planMode": true,
  "effectiveMode": "plan",
  "approvalPolicy": "on-request",
  "sandbox": { "type": "readOnly", "networkAccess": false },
  "toolCalls": [],
  "fileChanges": [],
  "response": "## Add `greet(name)` and tests\n\n1. Create `greet.py`.\n2. Create `test_greet.py`.\n3. Run the tests.",
  "warnings": [
    "/path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.",
    "Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings."
  ]
}
```

这一轮自己失败时，`state` 是 `failed`，`error` 是 `{ message, code, data }`。`message` 和 `code` 是 Codex 的原话，`code` 是它的 `codexErrorInfo`，是一个词或者一个转成 JSON 的对象：

```json
{
  "state": "failed",
  "ok": false,
  "exitCode": 1,
  "resultType": "failed",
  "response": "",
  "error": {
    "message": "You've hit your usage limit. Try again at 7pm.",
    "code": "usageLimitExceeded",
    "data": null
  },
  "usage": { "modelRequestCount": 0, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "reasoningOutputTokens": 0, "totalTokens": 0 }
}
```

```json
{
  "state": "failed",
  "ok": false,
  "exitCode": 1,
  "resultType": "failed",
  "error": {
    "message": "Connection failed.",
    "code": "{\"httpConnectionFailed\":{\"httpStatusCode\":502}}",
    "data": {
      "additionalDetails": "Retry in 5 seconds.",
      "misalignment": null
    }
  }
}
```

超时和被中止时，到那时已经收到的内容都在结果里：

```json
{
  "state": "timeout",
  "ok": false,
  "exitCode": 4,
  "resultType": "cancelled",
  "stopReason": "timeout",
  "response": "The file is in place and the tests ",
  "toolCalls": []
}
```

```json
{
  "state": "stopped",
  "ok": false,
  "exitCode": 5,
  "resultType": "cancelled",
  "stopReason": "stopped",
  "response": "I’ll run the command in the foreground and wait for it to finish.",
  "toolCalls": [
    {
      "toolCallId": "exec-6f0a9ca6",
      "tool": "shell",
      "title": "sleep 45 && echo SLEEP_DONE",
      "input": {
        "command": "/bin/zsh -lc 'sleep 45 && echo SLEEP_DONE'",
        "cwd": "/path/to/my-repo"
      },
      "output": "waiting\n",
      "status": "interrupted",
      "durationMs": null,
      "agentType": null
    }
  ]
}
```

被中止的那一轮里，`response` 是一条中间说明，不是最终回复。被中断时还在跑的命令没有收到 `item/completed`（实测 0.177.1），桥接自己把它收尾成 `interrupted`，输出是到那时收到的部分。

## 任务开始前的错误

用法错误、环境问题、找不到 run、线程无法续接、app-server 中途退出，都发生在任务开始之前或者一轮之外。它们也是 JSON，字段是 `schema`、`runId`、`state`、`ok`、`resultType`、`exitCode`、`response`、`error`、`hint`，其中 `error` 是 `{ kind, message, code, data }`，比任务内的 `error` 多一个 `kind`。`runId` 在请求被记录之后才有值。任务已经记录、随后失败的，文档里还有 `files`。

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

上面这个文档的 `runId` 是 `null`：请求还没有被记录，所以也没有 `files`。下面这个是请求被记录之后才失败的，例如找不到 codex，于是有 `runId`，也有 `files`：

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

每个 `error.kind` 的含义和处理办法见 [troubleshooting.md](troubleshooting.md)。

## 其他命令打印的文档

`start` 立即返回，退出码是 `0`：

```json
{
  "runId": "20261212-203153-bf736a",
  "state": "starting",
  "pid": 62186,
  "cwd": "/path/to/my-repo",
  "mode": "guarded",
  "sessionId": null,
  "promptPreview": "scenario:async-question 800",
  "files": { "dir": "…/runs/20261212-203153-bf736a", "request": "…/runs/20261212-203153-bf736a/request.json", "status": "…/runs/20261212-203153-bf736a/status.json", "events": "…/runs/20261212-203153-bf736a/events.ndjson", "result": "…/runs/20261212-203153-bf736a/result.json", "log": "…/runs/20261212-203153-bf736a/worker.log" },
  "next": {
    "wait": "codex-bridge wait 20261212-203153-bf736a",
    "status": "codex-bridge status 20261212-203153-bf736a",
    "log": "codex-bridge log 20261212-203153-bf736a --follow",
    "stop": "codex-bridge stop 20261212-203153-bf736a"
  }
}
```

`state` 是 `starting` 或 `running`，后台进程可能已经改过它。`promptPreview` 是任务文本压成一行后的前 120 个字符。

`status` 合并生命周期文件及独立事件活动记录；`alive` 表示运行进程是否还在，`progress` 是最近 15 行进度，每项是 `{ t, line }`，默认每行截断。已结束的 `result` 是摘要（`codex-bridge/status-result/1`），包含执行结果、计数及短回复，没结束时为 `null`；`status --full` 仍附带旧版完整结果（不含 `transcript`）。`projectVerification` 独立于模型结果，未运行用户指定门禁时为 `{ state: "not_run" }`：

```json
{
  "runId": "20261212-203153-bf736a",
  "state": "running",
  "pid": 62186,
  "sessionId": null,
  "cwd": "/path/to/my-repo",
  "mode": "guarded",
  "promptPreview": "scenario:async-question 800",
  "createdAt": "2026-12-12T12:31:53.493Z",
  "updatedAt": "2026-12-12T12:31:53.557Z",
  "finishedAt": null,
  "alive": true,
  "progress": [
    {
      "t": "2026-12-12T12:31:53.633Z",
      "line": "warning: /path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped."
    }
  ],
  "result": null
}
```

`sessionId` 在收到 session 事件后即可从 `status` 读取；`turnId` 在收到 turn.started 后更新。`lastActivityAt` 是最新已记录事件时间，不是心跳；`subagents` 是父线程事件及短时限的 metadata-only thread/read 观测，最多保留最近观测的 50 个，未知角色不猜测。活动记录独立于生命周期状态，worker 崩溃时可从事件日志恢复。`start` 打印的文档里，sessionId 是请求给的那个 id，新线程为 null。

### 等待审批、提问和本轮结束

以下行为以桥接源码和假 app-server 测试为据，未用真实 Codex 实测。对新版本启动的任务执行 `codex-bridge watch <runId> --json [--cursor C] [--timeout S]`。每次只读一份快照。等待默认 30 秒，最多 300 秒，支持小数。设为 0 可立即查询。一次查询成功返回 0，包括等待到期或任务失败。任务退出码仍由 `wait` 返回。

`schema` 为 `codex-bridge/watch/1`。每份快照含 `runId`、`cursor`、`reason`、`terminal`、`state` 和 `pending`。待办只列本地 `id` 和 `kind`，包括 `approval`、`userInput` 和 `asyncQuestion`。异步问题可以出现在 `running` 状态。

1. 首次省略游标。已有待办或出现新待办时，`reason` 为 `pending`。使用 `status` 核对仍然有效的请求、内容、范围及期限，再决定如何回应。
2. 把上次的 `cursor` 原样传给同一次运行的 `--cursor`。桥接在待办版本或当前集合变化时返回 `changed`。待办在两次查询间增加再消失，列表也可能与上一次相同。重连时只返回最新集合，中间多次变化会合并。按本地 id 去重，切勿重发没有确认回执的操作。
3. `timeout` 只表示查询到期，任务继续。继续等待时带上返回的游标。省略游标可再次查看仍在等待的项目。
4. `terminal: true` 时 `reason` 为 `terminal`，`pending` 为空。停止等待，调用 `wait` 收取结果。结果落盘时进程可能还在收尾。重连仍返回终态。进程丢失时返回 `failed` 和 `error.kind: worker-lost`。已完成轮次的未答异步问题另有 `taskState: waiting_for_input`，续接认领后变为 `continuation_claimed`。

`events.ndjson` 含文本，部分撤销和到期事件也没有待办 id。桥接把集合版本和待办一起写入 `status.json`，监听目录中的原子替换，定时复核进程和结果。它不重放日志，不发送控制请求。游标还含待办摘要。旧进程只靠摘要区分集合，无法识别两次读取之间先增加又撤销的待办。

按源码和假服务测试，只有交互任务的终态 watch 快照可带 `approvalWait`。运行进程用单调时钟测量相邻待办快照之间的时间，从公布审批到将它移出待办。人工决定在写出前就移除待办。撤销、超时或结束时，以清理后的快照为准。只统计进入待办的审批，排除提问、直接批准和等待写出回执的时间。旧记录、进程丢失或没有完整记录时省略这个字段。

- `count` 是进入待办的审批数。
- `cumulativeMs` 是各次等待毫秒数之和，同时等待会重复计时。
- `wallMs` 是至少有一条审批在等待的总毫秒数，重叠部分只算一次。

两项时长分别取整。等待时其他工作可能仍在执行。这些数字不能表示命令或测试耗时，也不能直接用来推算可节省的时间。原来的 `durationMs` 不变。假服务测试覆盖桥接行为。真实协议命中率和时长尚未实测。

### 交互任务的待办和回执

本节按桥接源码和 [CLI 的假服务测试](../test/unit/interactive.test.js) 说明，真实 Codex 未实测。0.180.0-alpha.5.1 真实 Codex 的续接观察另见[协议记录（中文）](protocol.md#01800-alpha51-异步问题生命周期)。交互增加运行状态和记录内容，最终结果仍用原来的 `codex-bridge/run-result/1`。

- `interactive: true` 表示启动时已选择交互。`controlActive: true` 表示查到了当前活跃轮次的控制通道。每次用 `status` 获取最新的 `pending[]`。已经结束或失去运行进程时，列表为空。进程意外消失且没有结果时，`status` 报告 `alive: false` 和 `worker-lost`，用 `wait` 收取并记录错误。
- 每个待办都有本地 `id`、`threadId`、`turnId`、`kind` 和 UTC 时间 `expiresAt`。用本地 `id` 回答，不能用 `questions[].requestId`、`permissions[].requestId` 或 `itemId` 替换它。这些协议 id 在不同连接间可能重复。
- `kind: "userInput"` 表示阻塞问题，状态是 `waiting_for_input`。每题一个待办，含 `question` 及可选的 `header`、`options`、`isOther`。`asyncQuestion` 是可能继续执行的通知，单独出现时状态仍为 `running`。
- `kind: "approval"` 表示审批，状态 `waiting_for_approval` 优先于阻塞问题。核对 `toolName`、`approvalKind`、`reason`、`command`、`cwd` 和 `canApprove`。视请求还会有 `changes`、`grantRoot`、`environmentId`、`networkApprovalContext`、`additionalPermissions`，或 `permissions` 和 `scope: "turn"`。
- 最多 16 条待办。每项详情的 JSON 最多 3072 字节，另有包含路由 id 的总长限制。放不下整组时不截断让人批准。桥接拒绝审批，或给阻塞问题回空答案，记 `unsupported`。异步问题不再提供待办。

`answer`、`approve`、`deny`、`steer` 成功时退出码为 0，stdout 的单一 JSON 含 `ok: true`、`command`、`runId`、`threadId`、`turnId`、`opId` 和 `status`。处理指定待办时还带 `id`。

| `status` | 能确认的事情 |
|---|---|
| `staged` | 一组题目中还有其它题待答，本题答案只在进程内 |
| `sent` | 桥接已将整份回答或本次决定写入原 RPC 的管道。协议没有再确认模型是否采纳 |
| `accepted` | 追加请求收到了匹配的轮次 id。异步提问完整追加后记 `steer_accepted`，不能据此认定模型采用了回答 |

失败时退出码非零，读 `error.kind`。例如 `not-pending`、`wrong-kind`、`inactive-turn`、`approval-unavailable`、`steer-busy`、`steer-unsupported`、`steer-rejected`、`ack-mismatch`、`delivery-unknown` 和 `control-unavailable`。同一时间只允许一次追加。等待追加回执最多 5 秒，连接失效或超时时无法判断对方是否收到，不要自动重发。一个轮次至多接收 4096 个有操作 id 的变更请求，超限或重复会拒绝。新调用的 `steer` 是新请求。

问题的 `resolution` 或审批的 `interactive:` 后缀说明结束原因。`withdrawn` 表示服务端已撤回待办，`stopped` 和 `timeout` 表示桥接发起中断，`cancelled` 表示轮次已结束，`expired` 表示异步提问已过期。追加失败时用对应的错误种类。`write-failed` 和 `write-timeout` 表示向原 RPC 写入失败或超过时限。写入途中结束时，`decision` 只能说明当时准备发送的决定，是否送达未知。尚未作决定的审批不会被批准。

`verify <runId> -- npm test` 只在模型轮次完成且 worker 退出后执行调用者指定的程序；将独立结果、命令、时间、退出码和日志路径记录在独立文件，原 result.json 不变。检查通过只说明该命令成功退出。并发验证会被拒绝。移除中断遗留的锁之前，要确认进程已退出。

| 命令 | 文档 |
|---|---|
| `list` | `{ "runs": [ … ], "total": N }`。每一项是 `runId`、`state`、`sessionId`、`cwd`、`mode`、`promptPreview`、`createdAt`、`finishedAt`、`lastActivityAt`、`hasResult`。新的在前 |
| `show` | 运行结束时是 `result.json` 本身，含 `transcript`。没结束时与 `status` 的文档相同 |
| `sessions` | `{ "sessions": [ … ], "total": N }`。每一项是 `sessionId`、`title`、`cwd`、`createdAt`、`updatedAt`、`model`、`modelProvider`、`originator`、`source`、`status`。时间是 Unix 秒，新的在前 |
| `doctor` | `ok`、`bridge`、`environment`、`probe`、`problems`，见 [troubleshooting.md](troubleshooting.md) 的"`doctor` 的报告"一节 |
| `stop`、`wait` | 任务自己的结果文档，退出码随它 |

## 运行留下的文件

每次运行一个目录，默认在 `~/.codex-bridge/runs/<runId>/` 下，`CODEX_BRIDGE_HOME` 可以改根目录：

```
~/.codex-bridge/runs/<runId>/
  request.json   任务请求
  status.json    生命周期状态（原子写入，别的进程可以直接轮询）
  launcher.json  后台任务的启动进程写入的 worker pid
  activity.json  从事件整理出的线程、轮次及最近活动
  events.ndjson  进度事件，一行一个 JSON
  worker.log     可读的进度日志，以及 app-server 写到 stderr 的行
  result.json    最终结果，含 transcript
  wire.ndjson    协议报文，只有带 --record-wire 的运行才有
```

目录的权限是 `0700`，文件是 `0600`。里面有任务的文本、工具的输入输出，可能含代码里的敏感内容。

- `request.json` 是请求本身：`text`、`cwd`、`mode`、`sessionId`、`model`、`thoughtLevel`、`permissionPolicy`、`approvalsReviewer`、`timeoutMs`、`recordWire`、`runId`。没有给的选项不出现在里面。
- `status.json` 从 `starting` 进入 `running`，最后是 `completed`、`failed`、`stopped`、`timeout` 之一。交互期间还会进入和离开上述两种等待状态。待办检查点只存定位信息，详情由 `status` 向运行进程查询。不要根据磁盘里的旧待办采取行动。
- 结束了的运行保留 14 天，之后由下一条读写运行记录的命令删除。`CODEX_BRIDGE_RETENTION_DAYS` 改天数，`0` 关掉清理。没有结束的运行不会被删，哪怕它的进程早就不在了。
- 后台任务是一个独立进程，它拥有自己的 app-server，启动它的 shell 可以退出。交互模式的 `request.json` 另存 `interactive` 和 `interactionTimeoutMs`。只有交互模式会创建本机 Unix socket，进程正常结束时关闭，不监听 TCP 端口。

## 进度、日志和事件

`run` 不带 `--quiet` 时，stderr 上每个事件一行，前面是本地时间。上面的示例运行打印的是：

```
20:31:49 warning: /path/to/my-repo is not in a git repository, so its files were found by walking the directory. .git, node_modules, .hg, .svn are skipped.
20:31:49 session th-837fc308 created · mode guarded · model fake/fake-model$medium
20:31:49 warning: Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.
20:31:49 ▶ shell: printf 'hi' > hello.py && cat hello.py
20:31:49 ✓ shell · ok · 0 ms
20:31:49 done in 0.0 s · 1 tool call · 1 file changed · 40,972 tokens
```

同样的行写进 `worker.log`，`log <runId>` 打印的就是它，`log --follow` 跟到运行结束。后台任务不往 stderr 打进度，只写 `worker.log`。

`events.ndjson` 只收整理过的事件，一行一个 `{ "t": "…", "type": "…", … }`，`t` 是 UTC 时间：

| `type` | 带的内容 |
|---|---|
| `session` | 线程开了：`threadId`、`continued`、`permissionMode`、`planMode`、`effectiveMode`、`approvalPolicy`、`sandbox`、`approvalsReviewer`、`model` |
| `turn.started` | `turnId` |
| `control` | 交互任务的 `runId` 和 `action`，按需带 `turnId`、本地 `id`、`kind`、`expiresAt`。用 `opId` 关联控制回执与暂存、写出和追加事件 |
| `tool.start`、`tool.end` | `toolCallId`、`tool`、`title`，结束时还有 `success`、`output`、`durationMs` |
| `permission` | `permissions[]` 里的一条 |
| `question` | `questions[]` 里的一条 |
| `warning` | `message` |
| `text` | 回复的文本片段，攒到 2000 个字符或 500 毫秒写一行 |
| `timeout` | `timeoutMs`，到点了，正在停 |
| `stop.failed` | `message`，中断没有送达 |
| `done` | `state`、`ok`、`exitCode`、`durationMs`、`toolCallCount`、`fileChangeCount`、`totalTokens`、`message` |

作为库使用时，`onEvent` 收到的事件多出 `text.delta`（逐片的文本）、`agent.stderr`（app-server 的 stderr，逐行）和带 `recordWire` 时的 `wire`。

## `--record-wire` 的文件格式

交互模式只记录 `t`、`dir`、报文类别 `type` 和可用的方法名、数字 id，省去载荷。桥接也不记 app-server 的 stderr、流式文本事件和对话记录里的用户消息正文，过滤部分原文回显。已经公开的选项文字可继续出现在后续审批里。若待办详情需要遮盖，桥接按 `unsupported` 处理，避免让人批准缺少内容的请求。初始任务仍保存在 `request.json`，工具和模型输出仍可能包含敏感信息，切勿输入秘密。下文描述无人值守的报文记录，回答字段 `answers` 和标记为秘密的题目也会被遮盖。

带 `--record-wire` 时，桥接把协议报文写到 `wire.ndjson`，两个方向都记，每帧一行，形如 `{"t": …, "dir": "in" | "out", …报文本身}`。`t` 是毫秒时间戳，`dir` 是方向。第一行是桥接发出的 `initialize`。

键名以 `email`、`token`、`userId`、`accountId` 结尾的值（不分大小写）一律写成 `<redacted>`。布尔值不抹：桥接自己发出的 `account/read` 请求在记录里是 `{"includeToken":false,"refreshToken":false}`，两个值都看得到。这份文件是拿来分享的调试记录，所以先抹掉再写，事件和结果里也都没有这些值（`src/codex/driver.js` 的 `withoutAccountIdentifiers`）。

### 完成轮次的异步问题

`deferredQuestions[]` 是已完成轮的有限、安全问题数据，不是活动 RPC。每项包括原 `id`、`threadId`、`turnId`、`question`、可选 `options`、时间与 `disposition`。已有 `expiresAt` 只表示先前活跃轮的期限。未答或已明确拒绝追加的项为 `awaiting_continuation`，回执不明确为 `delivery_unknown`（不得重复发送）。若前者存在，`status` 为 `waiting_for_input`、`turnState: completed`、`pending: []`；原 `wait`、`show` 仍为 `state: completed`，携带 `taskState: waiting_for_input`。此时不存在等待服务器 RPC 的进程。

先用 `status` 确认原进程已退出（`alive: false`）。仅在调用者明确授权新一次模型调用时，以 stdin 普通文本运行 `continue <runId> <questionId>`。原线程的设置、最新轮次及完成状态必须匹配。原运行的 `continuation` 是持久化的单次 claim/执行回执；新运行的 `continuationOf` 引用原运行、问题、线程和轮。失败/进程丢失后也不得自动重发。注意 `continue` 启动新轮而非原轮恢复；其退出码遵照 `run`。

## 结果文档

`run` 和 `wait` 打印的文档，与 `result.json` 里保存的是同一个，只少一个 `transcript`。下面是一次 `run` 打印的整份文档。它出自真实的 `bin/codex-bridge`，跑在单元测试的假 app-server 上，不是真的 Codex：字段和顺序由桥接决定，id、模型名、用量和回复文本是假 app-server 的，路径换成了占位符。真实 Codex 上同类任务的版本和记录见[示例从哪里来](#示例从哪里来)。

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
| `turnId`、`inputId`、`turnCount`、`durationMs` | 轮次 id、轮次数（启动后为 `1`，开始前中止为 `0`）、恒为 `null` 的输入 id，以及从发送任务到本轮结束的毫秒数 |
| `usage`、`subagentUsage` | 这一轮自己的 token 用量，各次模型请求之和。`subagentUsage` 恒为 `null`，桥接只听任务所在的线程 |
| `toolCalls[]` | 每一次工具调用：工具名、可读的标题、输入、输出、状态、耗时。输出超过 4000 个字符时会截断，完整内容用 `show` 看。调用失败时 `status` 为 `error`，被拒绝时是 `declined`。`agentType` 恒为 `null` |
| `fileChanges[]` | 工作目录里改动过的文件及增删行数，是在目录上量出来的。`toolNames` 只有在补丁工具 `apply_patch` 写了它时才是 `[ "apply_patch" ]`，shell 命令写的文件是空数组 |
| `response` | agent 最后回复的文本。plan 模式下是计划本身。被中止时它可能为空，或者只是一条中间说明 |
| `error`、`stopReason` | 这一轮失败时的原因 `{message, code, data}`，`code` 是 Codex 的词，例如 `modelNotFound`。`stopReason` 是桥接自己记下的中止原因（`stopped` 或 `timeout`，没有中止时为 `null`） |
| `title`、`continuedSession`、`cwd` | 线程的名字，新线程是空字符串。本次是否续接了已有线程。工作目录 |
| `mode` | 你请求的模式。没有带 `--mode` 时，新线程是 `guarded`，续接时省略该选项是 `null`，一般按 `guarded` 的两项设置运行，plan 线程例外 |
| `permissionMode`、`planMode`、`effectiveMode` | 线程的设置对应的模式名、这一轮是否在 plan 模式里跑、实际生效的模式。判断时用 `effectiveMode`。`guarded` 和 `edit` 在 Codex 里是同一组设置，报告的是你请求的那个名字 |
| `approvalPolicy`、`approvalsReviewer`、`sandbox` | 线程报告的审批策略、审查者、沙箱，原样 |
| `model` | 这一轮实际使用的模型和思考档位，`{providerId, modelId, options: {reasoningLevel}}`。不带 `--model` 时用你在 Codex 里配置的模型 |
| `permissions[]` | 到达桥接的每一个审批请求和桥接的答复，以及 Codex 自己的审查者做出的决定。`decidedBy` 标明来源，例如 `policy:allow`、`policy:deny`、`hook`、`interactive` 或 `codex:auto_review` |
| `questions[]` | agent 的提问和处理结果。交互时阻塞问题的 `answered` 和异步问题的 `steer_accepted` 对应不同的应答方式 |
| `warnings` | 没有中止任务、但会影响你怎么读这一轮的提示。任务没做成时先看这里。它记录被策略批准和拒绝的审批、Codex 自己的警告和重试、审查者不是 `user` 时的说明、续接 plan 线程时的说明，以及量工作目录时的说明 |
| `credentialSources` | 这一轮的模型请求用的是哪种登录：`["login"]` 是 ChatGPT 账号，`["api-key"]` 是 API 密钥。没有发出模型请求，或者没有登录时是 `[]` |
| `hostRequestsNotServed` | app-server 发来、桥接没有实现的请求，见 [docs/troubleshooting.md](troubleshooting.md) 的"已知限制" |
| `agent` | 实际启动的是哪个 codex：来源 `source`、路径 `cli`、版本 `version`、所属的 app `app` |
| `files` | 本次运行的记录文件：`request`、`status`、`events`、`result`、`log` 各自的路径和目录 `dir`。带 `--record-wire` 时还有 `wire` |

`show <runId>` 输出的文档多一个 `transcript` 字段，它按顺序列出每条用户消息、助手回复和工具调用，含完整的输入输出。

用法错误、环境问题和找不到 run 都发生在任务开始之前，它们同样是 JSON，例如 `{ "state": "failed", "ok": false, "exitCode": 3, "error": { "kind": "environment", "message": "…" }, "hint": "…" }`。
