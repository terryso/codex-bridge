# codex-bridge

让外部程序（脚本、其他 agent）在 OpenAI Codex 里发起任务并拿到结构化结果的命令行工具 + Node 库。零依赖，不修改 Codex：它扮演 Codex 桌面 app 的"host"，通过 app-server 协议（JSON-RPC 2.0，stdio）驱动真正的 agent。

- **用法**：[中文首页](README.md)和 [English quickstart](README.en.md)从环境自检和只读计划开始。详细内容见[操作指南](docs/workflows.md)、[CLI](docs/cli.md)、[结果](docs/result.md)和[审批策略](docs/unattended.md)。各参考页有英文版。
- **协议依据与实测记录**：[docs/protocol.md](docs/protocol.md)。Codex 升级后桥接出问题时，先对照它判断是协议变了还是环境变了。

## 这里怎么做事情

```bash
npm test                              # 单元测试，不启动 Codex、不调模型
CODEX_BRIDGE_E2E=1 npm run test:e2e   # 端到端：真实启动 Codex 任务，消耗用户的 ChatGPT 套餐额度。不设这个变量时整组跳过
```

- **单元测试里需要 app-server 时，用 `test/fixtures/fake-codex.mjs`**（讲同一套 JSON-RPC 协议，不调模型）。给它加场景，而不是另写一个夹具。
- **开发过程不启动真实 Codex。** 真实任务花用户的套餐额度。只有 `CODEX_BRIDGE_E2E=1` 的端到端测试和有意的实测会启动它，一次实测只跑一轮小任务。
- **你自己写的、会以任何方式启动桥接的脚本，第一行调用 `test/fixtures/insist-on-fake.mjs` 的 `insistOnFake(env)`**，传入桥接将要读取的那个环境对象（启动 `bin/codex-bridge` 时传给 spawn 的 `env`，进程内调用 `main()`、`executeTask` 或驱动函数时传的 `env`）。它发现环境没有指向假 app-server 就抛错。只调用一次的脚本也要加：2026-12-12 有一个临时脚本在进程内调用 `main()` 时漏设了沙箱的 HOME，找到了桌面 app 的 Codex，真的启动了一个任务。
- 端到端测试在干净环境里调用真实的 `bin/codex-bridge`：`PATH` 上只有 Node.js 所在的目录、`/usr/bin` 和 `/bin`，家目录是用户的，桥接的记录和工作目录各在临时目录下。这是外部调用方的真实条件。
- 实测和源码不一致时以实测为准，并把差异记进 `docs/protocol.md`。

## 约定

- **任务和状态命令的 stdout 只输出一个 JSON 文档**，进度走 stderr。帮助、版本和纯文本日志是例外。这是给调用方的契约，别往 stdout 打日志。
- **协议是双向的**：app-server 会反过来请求 host（授权、提问、MCP 表单、刷新令牌、动态工具）。新的反向请求要在 `src/codex/host.js` 里显式处理，或在结果里如实列进 `hostRequestsNotServed`。
- **写明审批边界**。无人值守的默认 `allow` 会批准到达桥接的审批请求。对新手示例先说明这个行为，再用计划模式、拒绝策略与用户审查者。
- **不改 Codex 本身，不写 Codex 的私有数据**（`~/.codex/` 下的状态库和会话文件）。会话只通过 app-server 协议读。线程留盘是 Codex 自己做的事，桥接不读也不写那些文件。
- **桥接不读 `~/.codex/auth.json`，不向 Codex 传递任何凭据。** 登录态由 app-server 自己加载。密钥、邮箱、账号 id 不能出现在结果文档、事件、日志、`error` 和 `--record-wire` 的报文里。诊断输出只写字段名和形状，不写值。`account/read` 只在 `includeToken` 和 `refreshToken` 都为 false 时调用。新增会经过账号信息的路径时，补一条"账号标识不出现在任何记录里"的单元测试。
- **文档里的每条行为陈述都要有依据**：实测过，或标明依据是源码或假 app-server。实测要写明 Codex 的版本。文档里不写某台机器的路径。
- `README.md` 和 `README.en.md` 改一份就改另一份。结果文档（`src/result.js` 的 `RESULT_SCHEMA`）是公开契约，改字段要同步改 [result.md](docs/result.md) 和 [result.en.md](docs/result.en.md) 的字段表。`test/unit/readme.test.js` 核对两份的结构、数字、字段表、选项、命令、退出码和链接。
- 代码注释解释"为什么"，尤其是那些反直觉的地方（它们通常对应一次实测）。
- 许可证是 Apache-2.0。本项目不是 OpenAI 官方项目。
