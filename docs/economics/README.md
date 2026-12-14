# 经济性时机与冷却内核（`docs/economics/`）

本目录记录 `pi-dcp` 在 v2.0.0 形式化验证折叠内核之上扩展的**经济性冷却与软提醒门控**模型、证明边界与实验验收规范。

> 核心架构决策见 [ADR-0001: Filter-only economic reminder gate in the verified kernel](../adr/0001-filter-only-economic-gate.md)。
> 领域统一词表见 [GLOSSARY.md](../../GLOSSARY.md)。

## 实现与证明布局

| 层级 | 文件 | 职责 |
| --- | --- | --- |
| 验证可执行核 | [`kernel/Economics.dfy`](../../kernel/Economics.dfy)、[`kernel/Kernel.dfy`](../../kernel/Kernel.dfy) | 纯状态机 `Mark`/`Fact`/`Advance`/`RunFacts`、整数区间证书 `Cert`/`Compare`/`BillCert`/`UpliftCert`、多场景下界 `PositiveBundle`、冷却谓词 `Cool`、只过滤门控 `Screen`/`Assess`/`GateTrigger`/`GateOffer`/`GateFinish` 及良好压缩校验 `ValidateCompression`，随 `build/core.cjs` 预编译分发 |
| 形式化证明 | [`kernel/EconomicsProofs.dfy`](../../kernel/EconomicsProofs.dfy)（经 [`kernel/Proofs.dfy`](../../kernel/Proofs.dfy) 纳入 `npm run verify`） | 账单分解 `Difference`、回本边界 `FirstNonLoss`、加权收益 `PositiveGain`、重放结合律 `ReplayFacts`、受限树最优时机 `ExpectedOptimal`/`Improve`、良好压缩 `Compose`/`Collision` 及运行时定理 `E1`–`E6`、`G1`–`G3` |
| TS 适配与接入 | [`src/kernel.ts`](../../src/kernel.ts)、[`src/economics.ts`](../../src/economics.ts)、[`src/compression.ts`](../../src/compression.ts)、[`src/config.ts`](../../src/config.ts)、[`src/session.ts`](../../src/session.ts) | 窄 ABI 绑定、分支事实重放与结构闭环检测（`findClosedCandidateSpan`）、只读/只过滤接入 `contextLimits.reminderTiming` 与 `DcpSessionOptions`、生产 `compress` 工具良好压缩硬义务校验 |
| 反例测试与对拍脚本 | [`test/counterexamples.test.ts`](../../test/counterexamples.test.ts)、[`scripts/economics/`](../../scripts/economics/) | 生产反例套件（良好压缩拒绝 + 经济门控拦截）、账单与 DP 见证（`check.mjs`）、逆推 vs 穷举与 Dafny JS 桥接（`timing.mjs`/`bridge.mjs`）、配对实验证据（`evidence.mjs`）、质量探针（`quality.mjs`）、生产适配对拍（`shadow.mjs`/`integration.mjs`）、本地单分支观测（`trace.mjs`） |

## 阅读导航

1. **[GLOSSARY.md](../../GLOSSARY.md)** —— 先对齐术语（配对续程、净投影减量、超额重建量、提醒增益、冷却锚、等待价值、良好压缩等）。
2. **[ADR-0001](../adr/0001-filter-only-economic-gate.md)** —— 理解为什么采用「只过滤、默认 `legacy`、整数证书在编译核内验证」的分层架构。
3. **[model.md](./model.md)** —— 账单分解恒等式、折叠报价、提醒增益、冷却锚状态转移与契约边界。
4. **[timing.md](./timing.md)** —— 序列时机最优性、等待价值、受控配对证据门与良好压缩的证伪标准。
5. **[validation.md](./validation.md)** —— 可复现验证命令、Dafny 证明与审计结果、数值见证、Dafny-JS 桥接及实测轨迹口径。

## 快速验证

```bash
npm run verify:economics         # 无需 Dafny：全部算术、时机、证据、质量与适配对拍
npm run verify:economics:bridge  # 需 Dafny 4.11.0：编译 kernel/EconomicsProofs.dfy 并在 2,044 个实例上对拍
npm run check                    # 全量 CI：Dafny 格式/审计/验证/演示/构建 + 桥接 + TS/单测/宿主冒烟
```
