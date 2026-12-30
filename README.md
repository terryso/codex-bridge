# codex-bridge

[English](README.en.md)

让脚本或其他 agent 在 OpenAI Codex 中发起任务，并取得结构化结果。codex-bridge 是零依赖的命令行工具，也可用作 Node 库。它通过 stdio 上的 JSON-RPC 驱动 `codex app-server`。本项目为非官方项目。

## 安装

使用 Node.js 20 或更新版本，并登录 Codex 桌面 app 或 CLI。真实任务会消耗模型额度。`doctor` 不调用模型。

从检出的仓库目录运行启动脚本。也可以[把命令放到 PATH 上](docs/workflows.md#安装)。

```bash
git clone https://github.com/terryso/codex-bridge.git
cd codex-bridge
./bin/codex-bridge doctor
```

**审批默认值。** 省略 `--interactive` 时，桥接会自动批准到达它的审批请求。第一次运行请使用只读计划模式，拒绝这些请求，并选择用户审查者。规则和钩子可能在请求到达桥接前生效。[审批与沙箱规则](docs/unattended.md)。

```bash
./bin/codex-bridge run "读取 README.md 并列出前置条件。不要修改文件。" \
  --cwd . --mode plan --permission-policy deny --approvals-reviewer user
```

## 用法

`run` 等待一轮结束。stdout 只输出一个 JSON 文档，进度走 stderr。读 `response` 获取计划或回复，读 `warnings` 了解影响这一轮的情况。

退出码 `0` 和 `ok: true` 只表示这一轮正常结束。用 `toolCalls` 和 `fileChanges` 核对请求的工作。即使某一步被拒绝、问题没有得到回答，或回复说无法完成工作，这一轮仍可能正常结束。[退出码](docs/cli.md#退出码) · [结果字段与示例](docs/result.md)。

### 给 agent 的最短用法

脚本反复调用时，见 [agent 操作指南](docs/workflows.md#给-agent-的最短用法)。

### 命令

| 何时用 | 命令 |
|---|---|
| 在前台等待 | [`run`](docs/cli.md#命令) 返回本轮结果 |
| 在后台启动 | [`start`](docs/cli.md#命令) 返回 `runId` |
| 收取结果 | [`wait <runId>`](docs/cli.md#命令) 返回结果和任务退出码 |
| 看进度或核查请求 | [`status <runId>`](docs/cli.md#命令) 读取当前状态 |
| 等待变化 | [`watch <runId> --json`](docs/result.md#等待审批提问和本轮结束) 返回一份有界快照 |
| 在当前轮次回答或审批 | [`--interactive` 与交互命令](docs/workflows.md#在当前轮次里交互) |

### 在当前轮次里交互

用 `start` 返回的 `runId` 执行 `status`、`watch`、`wait` 或 `stop`。带上一次的 watch 游标等待下一次变化。收到 `terminal: true` 后，用 `wait` 取任务结果。[后台与交互流程](docs/workflows.md)。

要在原线程开启下一轮，把结果的 `sessionId` 传给 `--session`。plan 线程会留在计划模式，直到你显式传入另一种模式。[续接线程](docs/workflows.md#线程与续接)。

### 结果文档

用 `show` 查看完整对话和工具记录。用 `verify` 在模型轮次结束后独立执行可信的项目检查。[结果格式](docs/result.md) · [独立验证项目](docs/workflows.md#轮次结束后验证项目)。

<a name="退出码"></a><a name="无人值守时的默认行为"></a>
<a name="目标"></a><a name="原理"></a>
<a name="模型与思考档位"></a><a name="账号"></a>
<a name="线程与续接"></a><a name="子代理"></a>
<a name="配置"></a><a name="已知限制"></a>
<a name="故障排查"></a><a name="开发"></a>
<a name="作为-node-库使用"></a>

## 文档

| 指南 | 内容 |
|---|---|
| [操作指南](docs/workflows.md) · [English](docs/workflows.en.md) | 安装、运行、等待、交互、续接与验证 |
| [CLI 参考](docs/cli.md) · [English](docs/cli.en.md) | 命令、选项、环境变量与退出码 |
| [结果参考](docs/result.md) · [English](docs/result.en.md) | JSON、watch 与 status、完整对话和运行文件 |
| [无人值守与交互策略](docs/unattended.md) · [English](docs/unattended.en.md) | 审批、沙箱、模型、账号与计划模式 |
| [故障排查](docs/troubleshooting.md) · [English](docs/troubleshooting.en.md) | 错误、诊断与已知限制 |
| [开发与 Node 库](docs/development.md) · [English](docs/development.en.md) | 库 API 与假服务测试 |
| [协议笔记与历史实测（中文）](docs/protocol.md) | app-server 内部协议与对应版本的证据 |

[Agent 技能（英文）](skills/codex-bridge/SKILL.md) · [同类工具 zcode-bridge](https://github.com/terryso/zcode-bridge)

## 许可证

Apache-2.0。见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。
