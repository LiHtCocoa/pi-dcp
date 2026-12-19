# pi-dcp

[![CI](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Pi Coding Agent](https://github.com/earendil-works/pi) 的**分支感知层次化上下文压缩**扩展。
模型用一个工具 `compress` 把已完成的工作折叠成可嵌套的摘要块，而不是任由一次线性压缩把细节冲掉。

*[English](README.md) · 中文*

*定位方案与真实 Pi 评测摘要：[docs/locator-evaluation.md](docs/locator-evaluation.md)。*

## 为什么需要它

Pi 内置的压缩会把会话前缀整体摘要化，这种损失有特定形状：所有细节都变成同等二手的信息，
随着工作推进无法回头复核，也回不到原始措辞。

pi-dcp 保留的是**层次**：

```
m1..m20   ──compress──▶  #b1  "auth 竞态根因"
m21..m48  ──compress──▶  #b2  "修复与验证"
#b1,#b2   ──compress──▶  #b3  "auth 模块里程碑"
```

每个块都是模型自己写的摘要，粒度由它决定，且块可以继续嵌套。原始消息在会话 JSONL 中原封不动，
因此任何块都能随时展开回原文（见[召回](#召回展开折叠块)）。

## 设计一览

| 部件 | 作用 |
| --- | --- |
| 形式化验证内核 | Dafny 4.11.0 证明的折叠/投影/投递核心（`kernel/*.dfy`），预编译为随包提交的 `build/core.cjs` |
| 统一行为与知识面（`src/surface.ts`） | 将 `(locator.mode, inlineReferences)` 一次编译为穷尽代数类型 `AddressingBehavior × ReferenceBehavior`，原子化派生工具 schema、系统提示、压力提醒、`/dcp` 页首与运行时语义 |
| `compress` 工具 | 把一段连续的消息和/或顶层块折叠成一个摘要块；默认采用无注入 `line-prefix`（`start`/`end`），并 100% 兼容旧 `seq`（`startId`/`endId`） |
| 空间拓扑（`src/ranges.ts`） | 定位器无关的 `SpaceTopology`，以 O(blocks+runs) 渲染 `Visible Timeline`（无注入）或 `ID Space`（`seq`）决策快照 |
| 持久化 | 分支局部 custom entry：`pi-dcp:block`、`pi-dcp:nudge` 与 `pi-dcp:user-origin`（schema v1） |
| 投影 | `context_with_system`：折叠已覆盖消息、展示摘要块；无注入模式下活跃消息零标记注入，`seq` 模式下追加 `@mN@`，并重放锚定提醒 |
| 被动裁剪 | 可选、无状态、偏激进：工具结果去重、写覆盖、旧错误参数清理 |
| 召回 | `tool_result` 钩子：`session_search` 命中折叠块时按当前定位模式展开原文 |
| 上下文上限 | 可选：用量越过 `minContextLimit` 后锚定注入 `<dcp-system-reminder>` 提醒，达 `maxContextLimit` 升级为紧急提醒 |
| 系统提示 | `before_agent_start` 在 `compress` 启用时注入与当前配置严格一致的 DCP 提示段 |
| 回显剥离 | `message_end` 剔除 assistant 输出里回显的提醒标签（以及注入模式下的 `@mN@` 标记） |

块是分支绑定的 custom entry，所以 `/undo`、`/tree`、fork 天然正确：回退到压缩之前，
这些块就不在该分支上了。

## 安装

需要 Pi **1.7.0** 或更高版本（Node **22+**）。普通用户**无需**安装 Dafny 或执行任何构建步骤：
预编译后的验证内核（`build/core.cjs`）已直接随包分发。

```bash
pi install git:github.com/LiHtCocoa/pi-dcp
# 或：pi install npm:pi-dcp
# 或：pi install ./pi-dcp
```

手动安装：复制或软链到 `~/.pi/agent/extensions/`，然后 `/reload`。
应能看到 `compress` 工具和 `DCP: …` 状态项。

配合 [pi-session-search](https://github.com/LiHtCocoa/pi-session-search) 可形成完整闭环
（压缩 → 检索 → 展开）。两者互不依赖，单独安装任一都能正常工作。

## `compress` 工具

默认配置（`locator.mode: "line-prefix"`）采用**无注入行前缀定位**：不再往对话消息里注入 `@mN@` 或 `#bK` 标记。模型只需复制起止消息任意可见行的唯一前缀（或已折叠块的标题），可选附带 `user:` / `assistant:` / `tool:` / `block:` 角色前缀消歧（若原文本身以如 `"user: ..."` 开头，角色限定未命中时自动回退到全角色字面匹配）。

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `start` | string，必填（无注入模式） | — | 起始消息可见行唯一前缀（或块标题）；可选 `user:`/`assistant:`/`tool:`/`block:` 前缀 |
| `end` | string，必填（无注入模式） | — | 结束消息可见行唯一前缀（或块标题，含该条） |
| `startOccurrence` / `endOccurrence` | `"earliest"` \| `"latest"` \| number | — | 前缀在多轮重复出现时的可选消歧参数 |
| `startId` / `endId` | string，必填（兼容 `seq`） | — | 当 `locator.mode` 为 `"seq"` 时的注入 ID 边界（`m5`、`@m5@`、`b1`） |
| `title` | string，必填 | — | 该子任务的简短语义标题（超过 80 字符截断） |
| `summary` | string，必填 | — | 自包含摘要：关键决策、精确路径、符号名、已验证事实、未决约束 |
| `excerpts` | array，可选（`mode: "structured"`） | — | 结构化逐字摘录（`{ ref, lineContains?, pattern?, flags? }`），单条消息/块内作用域正则 |
| `priority` | number，1–5 | `3` | 1 = 关键架构决策，5 = 低价值探索 |
| `obligations` | record<string, string>，可选 | — | 本块需保留的硬性键值约束/事实；写入前由形式化验证内核校验其与 `summary` 一致 |
| `resolvedObligations` | string[]，可选 | — | 重折子块时明确已解除的既有 obligation 键列表 |

典型流程（默认无注入 `line-prefix`）：

```text
1. …… 完成一个自包含的子任务 ……
2. compress start="排查 auth 竞态问题" end="14 个 auth 测试全部通过"
            title="auth 竞态根因" summary="<摘要>"
   → [DCP] Compressed range -> new summary block ("auth 竞态根因", depth: 0, ……)
3. 之后：compress start="auth 竞态根因" end="修复与验证"
            title="auth 模块里程碑" summary="<摘要>"
   → new block ("auth 模块里程碑", depth: 1)
```

旧方案 `seq`（`"locator": { "mode": "seq" }`）100% 保持兼容原有的 `@mN@` / `#bK` 与 `startId` / `endId` 工作流；项目配置在 `session_start` 覆写 `locator.mode` 或 `inlineReferences` 时会自动重新注册 `compress` 工具 schema。

### 定位模式与统一行为/知识面

工具行为与面向模型的知识声明不再散落各处，而是在 `src/surface.ts` 中由单一穷尽代数类型 `CompressBehavior = AddressingBehavior × ReferenceBehavior` 统一编译，原子化派生：

- `compress` 工具参数 schema、描述与 `promptSnippet`
- `before_agent_start` 注入的 DCP 系统提示段
- `<dcp-system-reminder>` 提醒动作文案、`![[self]]` 提示与快照标题
- `/dcp` 浏览器页首标签（`Visible Timeline` / `ID Space`）与块展示格式
- 运行时区间校验、静默 toolCall 自动闭合与召回增强格式

| 配置分支 | 寻址族 | 标记注入 | 工具端点参数 |
| --- | --- | --- | --- |
| `locator.mode: "line-prefix"` *（默认）* | `zero-injection` | 无（严格 0 标记泄漏） | `start`、`end`（支持可选 `role:` 前缀与字面回退） |
| `locator.mode: "seq"` *（旧方案兼容）* | `injected-id` | `@mN@` / `#bK` | `startId`、`endId` |

### 调用非法时

写入之前会由形式化验证内核同时校验范围与良好压缩不变量。空白 `title`、空白或展开后坍缩为空的 `summary`、非法 obligation 键值、遗漏或篡改必需 obligation（含被重折子块携带且未列入 `resolvedObligations` 的条目）、或 `summary` 未提及必需 obligation 事实的调用，均直接拒绝（`isError: true`）且不修改会话历史。若仅终点切开了 tool batch，`compress` 会自动向后闭合到匹配的 toolResult（`details.autoExpandedEnd`）；在无注入模式下，若 `start` 落在某个 `toolResult` 上且其前驱 assistant 回合只有静默 `toolCall`/thinking（无可见正文可锚定），`compress` 会自动将起点闭合到该静默 assistant 回合，同时对可见正文拆分或并行工具半批拆分仍严格 fail-closed。

范围非法或无法安全闭合时，错误返回包含：

* **Visible Timeline**（无注入模式）或 **Valid ID Space (SSOT)**（`seq`）—— 按 O(blocks+runs) 生成的当前分支决策快照（含 `Block merge candidate` 与 `Safe tail`）；
* **可直接复制重试的合法范围 / 预设**。

旧 `seq` 模式的容错解析仍将 `@m0012@`、`#b01`、`m12:3`、` M5 ` 归一化为规范 ID。

### 上下文原文引用（`inlineReferences`，可选）

默认关闭（`inlineReferences: { enabled: false }`），同时支持无注入与 `seq` 两种定位族：

- **`mode: "structured"`** —— 在 `compress` 上增加可选 `excerpts` 数组，按单条消息/块作用域精确摘录行片段或正则匹配，不引入自定义 Markdown 宏语法。
- **`mode: "inline"`** —— 兼容原有的 `![[...]]` 内联摘要语法（`seq` 下为 `![[m12]]` / `![[b3]]` / `![[m12.text]]` / `![[match(...)]]`，无注入下为 `![[quote:<prefix>]]` / `![[match(quote:<prefix>, /re/flags)]]`）。`allowSelf` 在关闭或 `structured` 模式下强制为 `false`，在 `inline` 模式下可显式配置（`allowSelf: false | true`）；提示词与提醒中出现 `![[self]]` 严格当且仅当 `inline` 且 `allowSelf: true` 生效。

在全局 `~/.pi/agent/pi-dcp.json` 或可信项目的 `.pi/pi-dcp.json` 中开启：

```json
{
  "inlineReferences": { "enabled": true, "mode": "structured" }
}
```

或使用兼容旧 `seq` 的内联引用：

```json
{
  "locator": { "mode": "seq" },
  "inlineReferences": { "enabled": true, "mode": "inline", "allowSelf": true }
}
```

在 `mode: "inline"` 下，摘要 Markdown 可以混合自然语言和原文摘录：

```markdown
关键实现：
![[m12]]

失败的测试：
![[match(m18, /^FAIL.*$/gm)]]

此前的决策见 [[b2]]。
```

- `![[mN]]` / `![[bK]]`（或无注入下的 `![[quote:<prefix>]]`）仅展开本次压缩区间内、当前 DCP 投影可见的正文。引用已有摘要块时只读取其当前正文，不展开隐藏的子块。工具调用参数以普通文本表示；不复制图片、私有推理及 DCP 控制信息。
- `![[mN.text]]` 仅展开消息 `mN` 的可见正文文本块，不包含 `[toolCall:...]` JSON（纯工具调用消息会报告 `unresolved`），也可与 `match(...)` 组合使用，如 `![[match(m12.text, /^Error:.*$/gm)]]`。
- `![[self]]`（仅在 `mode: "inline"` 且 `allowSelf: true` 时启用）展开紧邻本次 `compress`（或外层 `codemode`）调用之前的可见 assistant 文本块，先剥离回显的 DCP 标记，再对其中的 `![[...]]` 做单次非递归展开。若 `allowSelf` 关闭或非 inline 模式，活跃 `![[self]]` 会显式报错而不会持久化字面量 `"![[self]]"`。
- `match` 使用原生 JS 正则，严格限定在单条目标消息/块内；默认返回第一个完整匹配，`g` 返回全部匹配并以换行分隔，支持嵌套 `match`。
- 不可见、范围外、非法或超时的表达式原样保留；合法正则无匹配时插入空文本。诊断出现在成功的工具结果中，不因这些情况拒绝压缩。
- 遵循 CommonMark 的代码跨度、围栏/缩进代码块和反斜杠转义规则。普通 `[[mN]]` 不展开。允许重复引用和任意顺序，只求值新摘要中的表达式，插入的文本不再次解析。
- 求值结果仍然持久化为 schema v1 普通 Markdown。之后的压缩、分支切换、召回或关闭该功能不会重新解释已保存的摘要；需要历史信息时通过 `session_search` 召回。

正则在有资源上限的独立 Worker 中运行，不执行任意代码。启用时只在 DCP 系统提示中介绍当前模式的语法（若系统提示未关闭），不增加工具或迁移旧会话。

### 使用 `/dcp` 浏览上下文

在 Pi 交互界面运行 `/dcp`，即可只读浏览当前分支的快照。
页首自动感知当前定位模式（无注入模式显示 `Visible Timeline`，`seq` 显示 `ID Space`），复用 `compress` 工具的同源快照与块渲染器；按 `i` 展开/收起，按 `Tab` 在展开的页首与 topic 索引之间切换焦点。
索引按压缩时间（最新优先）排列，区分当前活跃块、已折叠至父块的历史记录，以及因原生压缩等原因不再活跃的记录。
选中 topic 按 `Enter`，使用 Pi 原生 Markdown 渲染保存的摘要。方向键、Page Up/Down、Home/End 支持导航与滚动，Esc 返回索引或关闭窗口。
命令不向模型发送消息、不展开隐藏子块，也不修改会话。

## 投影：模型实际看到什么

每次请求都经过一个纯函数（不写盘、不改输入）：

1. **折叠** —— 被顶层块覆盖的消息替换成块头 + 摘要，块出现在其覆盖范围的起始位置；
2. **角色归一** —— 相邻块占位符、以及紧贴活跃用户消息之前的块，会合并以保持角色交替合法；
3. **被动裁剪**（可选）—— 见下节，只作用于活跃未压缩消息；
4. **定位与标记** —— 默认无注入 `line-prefix` 模式下活跃消息保持完全干净（零注入标记）；旧 `seq` 模式下在活跃消息尾部追加稳定标记 `\n@mN@`。

未变动的前缀保持字节稳定，因此 prompt cache 持续命中。

## 真实 Pi 评测结果摘要

在真实 Pi 环境（`cliproxy/deepseek-flash`、全部 13 个原生工具启用、24 项多波次审计 + 9 题综合推理 + 4 槽逐字保真基准）下完成了 M3B、M3C 与生产打磨回归（`post-polish-v1`，6/6 完整运行、0 删失、独立只读审计 `AUDIT_VERDICT: PASS`），完整数据与审计裁决见 [docs/locator-evaluation.md](docs/locator-evaluation.md)：

| 维度 | 真实 Pi 实测证据（`cliproxy/deepseek-flash`） |
| --- | --- |
| 零标记泄漏 | 横跨 M3B/M3C 与 `post-polish-v1`，无注入臂中 `pi-dcp` 自身产出严格 **0** `@mN@`/`#bK`/`@xxxx@` 泄漏且可见文本标记回显为 **0**；对比 `seq` 控制组 pre-strip 回显 **6–30 轮/场**（`post-polish-v1` 为 9–23 轮/场） |
| 静默 toolCall 边界闭合 | 引入静默起点自动闭合后，`rangeBoundary` 拒绝从 M3B 的 **15/56（26.8%）** 降至 M3C 的 **0/13（0%）** 与 `post-polish-v1` 的 **0/22（0%）**（M3C + `post-polish-v1` 累计 raw 核验 18 次静默起点闭合；`post-polish-v1` 中 4 次 `endpointNotFound` 全部在 1–2 回合内自动恢复） |
| 统一 `line-prefix` 与任务准确率 | `post-polish-v1` 中全部 4 场 `line-prefix-*` 运行（`off` 与 `structured`）均达成 **24/24（100%）** 审计准确、**9/9（100%）** 综合问答、**4/4（100%）** 逐字保真、**0** 陈旧值错误；裸字面锚点（41/44）与可选 `user:`/`tool:` 前缀（3/44）均准确解析 |
| `inlineReferences` 默认关闭依据 | 横跨 M3B + M3C + `post-polish-v1` 共 32 场真实运行，`excerpts` 与 `![[...]]` 采用次数均为 **0**，直接写摘要已达成 100% 逐字保真；默认关闭可避免无谓的 prompt/schema token 开销 |

## 被动裁剪（需显式开启）

当有效容量比缓存复用更重要时使用（本地模型、大工具输出）。三条规则均无状态，
且都会跳过最近 `protectedRecentTurns` 轮用户消息。

| 规则 | 效果 |
| --- | --- |
| `deduplicateTools` | 相同 `(工具, 规范参数)` 只保留最后一次结果，更早的替换为 `[DCP deduped: …]` |
| `supersedeWrites` | 同一文件被反复 `write` 时，较早那次保留参数但清空 `content`（`[DCP superseded: …]`） |
| `purgeErrors` | 早于 `purgeErrorAfterTurns` 的 `isError` 结果保留错误文本，但清空失败调用中超过 500 字符的入参 |

## 召回：展开折叠块

`session_search` 检索的是原始日志，命中可能落在模型已看不到的消息上。pi-dcp 会在模型读到结果前改写它：

* **祖先链** —— 例如 `#b3 (top-level) -> #b1 (leaf)`，并附每块的标题与深度；
* **叶子展开** —— 把命中所在叶子块的原始消息内联展开，同一块多次命中只展开一次；
* **溢出落盘** —— 展开内容超过 `maxInlineChars` 时，只在行内保留每个命中附近的局部窗口，
  完整记录写入临时文件并回传路径；超过 `tempFileRetentionDays` 的文件在会话启动时清理。

## 配置

两级合并（项目覆盖全局）：

1. `~/.pi/agent/pi-dcp.json`
2. `<工作区>/.pi/pi-dcp.json`

默认值：

```json
{
  "enabled": true,
  "locator": { "mode": "line-prefix" },
  "inlineReferences": { "enabled": false, "allowSelf": false, "mode": "inline" },
  "disabledModels": [],
  "modelRoles": {},
  "roles": {},
  "passivePruning": {
    "enabled": false,
    "deduplicateTools": true,
    "supersedeWrites": true,
    "purgeErrors": true,
    "purgeErrorAfterTurns": 4,
    "protectedRecentTurns": 4,
    "protectedTools": ["compress"]
  },
  "contextLimits": {
    "enabled": true,
    "minContextLimit": 100000,
    "maxContextLimit": 200000,
    "minContextPercent": 50,
    "maxContextPercent": 80,
    "modelMinLimits": {},
    "modelMaxLimits": {},
    "nudgeStepPercent": 10,
    "nudgeStepTokens": 25000,
    "minCompressibleTokens": 1000,
    "iterationNudgeThreshold": 12,
    "nudgeForce": "soft",
    "summaryBuffer": true
  },
  "prompts": {
    "injectSystemPrompt": true
  },
  "recall": {
    "maxInlineChars": 20000,
    "overflowSnippetRadius": 1500,
    "tempFileRetentionDays": 7
  },
  "ui": {
    "showStatusBar": true
  }
}
```

不符合校验的值回落为默认值；`session_start` 时若有告警（文件无法解析、类型不对、或
`maxContextPercent` 不大于 `minContextPercent`），会在 UI 里提示。

两种起手式：

* **云端 API / 在意 prompt cache** —— 保持 `passivePruning.enabled: false`（默认），投影前缀字节稳定，缓存继续命中。
* **本地模型 / 在意容量** —— 开启 `passivePruning`，接受缓存命中率下降。

`ui.showStatusBar: false` 可关掉 `DCP: 2 blks (~3.1k tokens saved)` 状态项。

### 总开关

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。为 `false` 时所有钩子退化为空操作：不投影、不提醒、不注入系统提示、不剥回显。 |
| `disabledModels` | `[]` | `"provider/modelId"` 列表，对这些模型等同于 `enabled: false`。 |

### 被动裁剪

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `passivePruning.enabled` | `false` | 裁剪总开关（参见上文）。 |
| `deduplicateTools` | `true` | 被后续相同调用取代的 tool 结果压成一行指针。 |
| `supersedeWrites` | `true` | 被后续写入/重编辑取代的旧文件内容移除。 |
| `purgeErrors` | `true` | 工具报错失去价值后移除。 |
| `purgeErrorAfterTurns` | `4` | 报错保持可见的轮数，之后才进入候选。 |
| `protectedRecentTurns` | `4` | 末尾若干轮永不裁剪。 |
| `protectedTools` | `["compress"]` | 结果永不裁剪的工具。`compress` 始终受保护，因此范围不会建立在被裁掉的历史上。 |

### 上下文上限与提醒

`compress` 也会被主动提示，只有两档：**soft**（顺手就折叠）与 **critical**（立即制动）。
用量越过 soft 阈值、且确实有东西可压时，pi-dcp 把 `<dcp-system-reminder>` 渲染到**当前的尾部消息**上。
提醒始终内嵌完整的权威 ID 空间，模型一开始就能看到合法的 `mN`/`bK` 边界，不必先猜错再靠报错重试：

```
<dcp-system-reminder>
Context budget: 112.0k / 200.0k tokens (past 100.0k soft target).
Consider folding completed ranges with `compress` using the IDs below.

--- Current ID Space ---
Timeline: [b1] -> [b2] -> [m5..m10]
Top-level blocks:
- b1 (depth:0, 2 msgs, p:3): Inspect projector pipeline
- b2 (depth:0, 2 msgs, p:3): Fix recall enricher overflow
Active uncompressed ranges: m5..m10 (6 msgs, ~10.0k tokens)
- Latest user message: m10
- Compressible before latest user msg: m5..m9
</dcp-system-reminder>
```

分数上下都是**配置的预算**，绝不用模型硬窗口作分母。把窗口当分母，正是 1M 窗口模型在 230k
用量时被打出「MAX LIMIT REACHED (23%)」的原因。三个变体只有原因子句不同——`past <N> soft
target`、`<N> assistant turns since the last user message`、`exceeded: … (configured ceiling)`；
其中只有 ceiling 变体会提到模型窗口。

只动尾部一条消息：快照不写进历史，所以更早的前缀保持字节稳定，prompt cache 不受影响。
模型若回显提醒文本，`message_end` 会再剥一次。

所有体量统一用 **token** 展示，按 4 字符/token 估算（`src/tokens.ts`）。持久化字段
`DcpBlockRecord.estimatedSavedChars` 与 `BranchMessageNode.textLength` 仍然存字符数，
因此已有会话文件 100% 兼容、无需迁移 schema；换算只发生在展示与门控时，且按总数换算一次，
不按单条消息分别累加。

阈值三级解析：按模型映射 → **全局绝对值与 `*ContextPercent` 取较小者**。取小值才能让百分比旋钮在
小窗口上真正生效（128k 模型得到 min = 64k / max = 102.4k，而不是绝对默认的 100k / 200k）。
上限可写 token 数或百分比字符串（如 `"60%"`）。

在 soft 区间内，只有用量自上次提醒以来真的涨过才会再次触发：**窗口百分比涨够 `nudgeStepPercent`
或涨够 `nudgeStepTokens` 个 token，二者满足其一即可（OR）**。因此单次大输出会立刻触发，而几乎不增长的
闲聊会保持安静。执行 `compress` 或用量的回落至 soft 阈值以下都会重置该基准线。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `contextLimits.enabled` | `true` | 提醒总开关。 |
| `minContextLimit` | `100000` | 全局下限，低于它不发提醒。 |
| `maxContextLimit` | `200000` | 全局上限，达到即发“已到上限”提醒。 |
| `minContextPercent` | `50` | 下限的百分比兜底。 |
| `maxContextPercent` | `80` | 上限的百分比兜底，必须大于 `minContextPercent`。 |
| `modelMinLimits` | `{}` | 按模型覆写下限，如 `{"anthropic/claude-sonnet-4": 120000}`。 |
| `modelMaxLimits` | `{}` | 按模型覆写上限。 |
| `nudgeStepPercent` | `10` | OR 条件 1：自上次提醒以来用量需净增的窗口百分点。`null` 或 `0` 关闭该分支。 |
| `nudgeStepTokens` | `25000` | OR 条件 2：自上次提醒以来用量需净增的 token 数。`null` 或 `0` 关闭该分支。 |
| `minCompressibleTokens` | `1000` | 净收益门控：安全前缀内至少有这么多可压 token（按 4 字符/token 估算），或已有 2 个以上顶层块可合并，才发提醒。杜绝空转催促。旧字段 `minCompressibleChars` 仍被接受，加载时自动折算。 |
| `blockMergeDominancePercent` | `50` | 顶层 `b` 块占安全可压上下文的最小比例（>0 且 <=100），达到且至少有 2 个顶层块时快照和预设才推荐合并块（也支持在 `roles.<role>.contextLimits` 按角色覆写）。 |
| `iterationNudgeThreshold` | `12` | soft 区间内，连续多少个没有用户输入的 assistant 步后可发迭代提醒。 |
| `nudgeFrequency` | `5` | **已废弃**，不再生效；仅保留以便旧配置文件继续加载。 |
| `nudgeForce` | `"soft"` | 历史遗留字段；仍兼容加载，但不再决定投递策略。 |
| `summaryBuffer` | `true` | 比较上限前先扣除活跃摘要的估算体积，避免摘要本身触发连锁紧急提醒。 |
| `reminderTiming` | `"legacy"` | 可选经济性提醒门控模式：`"legacy"`（默认，行为完全不变）、`"shadow"`（旁路记录冷却与门控诊断，输出零差异）或 `"economic"`（仅对非临界 soft/iteration 提醒做只过滤门控，永不代发或拦截 `critical`）。见 [docs/economics/README.md](./docs/economics/README.md)。 |
| `prompts.injectSystemPrompt` | `true` | 注入 DCP 系统提示段（仅当 `compress` 是启用工具时）。内容为防回显约定与何时该压缩的判断标准。 |

若 `nudgeStepPercent` 与 `nudgeStepTokens` 同时被关闭，加载配置时会告警并回退到默认值——否则 soft 档只会触发一次就永远失灵。

### 静态模型角色

通过精确的 `provider/modelId` 键将模型绑定到角色。角色只配置已有的上下文上下阈值和压力提醒文案，其他配置及触发机制沿用全局。

也可用 `regex:` 前缀对完整的 `provider/modelId` 应用 JavaScript 正则（不带分隔符或标志）。精确键优先，否则取合并后声明顺序中的首个匹配。需要全串匹配时使用 `^` 和 `$`。空或无效的表达式会告警并跳过。

```json
{
  "modelRoles": {
    "openai/gpt-5": "planner",
    "regex:^openai/gpt-.*$": "worker",
    "anthropic/claude-sonnet-4": "worker"
  },
  "roles": {
    "planner": {
      "contextLimits": { "minContextLimit": 80000, "maxContextLimit": 150000 },
      "prompts": { "pressure": {
        "softAction": "适时压缩已完成的子任务。",
        "iterationAction": "归纳已完成的规划步骤。",
        "ceilingAction": "继续前先压缩已完成的工作。"
      } }
    },
    "worker": {
      "contextLimits": { "minContextLimit": 120000, "maxContextLimit": 180000 }
    }
  }
}
```

没有默认角色、运行时角色命令、CLI 参数或环境变量。未映射的模型直接使用全局配置（含原有的按模型阈值覆写）。已映射模型的角色阈值优先于对应的旧按模型阈值，支持相同的 token 数或百分比字符串。角色未填写的字段继承全局策略，包括三种提醒文案（也可在顶层 `prompts.pressure` 配置）。未知角色在加载配置时告警并回退全局。

全局及可信项目的角色按字段合并，模型映射按键合并（项目级 `null` 可移除继承的绑定）。配置在会话启动时加载，角色只由当前模型静态查表决定。

## 使用的钩子

| 钩子 | 用途 |
| --- | --- |
| `session_start` | 加载配置、按配置动态同步 `compress` 工具 schema 与行为面、报告校验告警、重建块树、刷新状态栏、清理过期临时文件 |
| `session_tree` | `/tree` 或 `/undo` 后重建，并丢弃过期的提醒基准线 |
| `session_shutdown` | 释放缓存、提醒追踪器与状态项 |
| `before_agent_start` | 添加或移除 DCP 系统提示段（`prompts.injectSystemPrompt`） |
| `input`、`message_end` | 识别扩展注入的用户消息；剔除 assistant 输出里回显的 `@mN@` 标记与提醒标签 |
| `turn_start`、`agent_end` | 在用户消息落盘后刷入待记录的 `pi-dcp:user-origin` 标记 |
| `context_with_system` | 刷入来源标记、投影历史、重放提醒并在触发时提交新提醒 |
| `tool_call`、`tool_execution_end`、`turn_end` | 跟踪调用批次以支持内联引用，并在回合结束时清理请求级状态 |
| `tool_result` | 增强 `session_search` 结果（未安装该扩展时为空操作） |

## 校验规则概要

范围必须：ID 存在、保持时间线顺序、不撕开 tool call 与 result、不切掉块的一部分、不包含当前轮次、
不跨分支。块可自由嵌套，`depth` 由系统推导，不接受传入。

## 形式化验证内核

核心状态机不变量使用 Dafny 4.11.0 规约并证明（`kernel/Core.dfy`、`kernel/Economics.dfy`、`kernel/Kernel.dfy`、`kernel/Proofs.dfy`、`kernel/EconomicsProofs.dfy`、`kernel/Demo.dfy`），
编译为确定性、LF 归一化的 `build/core.cjs`，经 `src/kernel.ts` 接入运行时：

* 分区唯一归属与连续性（`P1`）、选区外不变与保护后缀隔离（`P2`）、工具调用/结果配对原子性（`P3`）、
  单调版本防过期提交（`P4`）、确定性前缀重放（`P5`）、折叠严格进展（`P6`）以及精确授权等价（`P7`）。
* 对齐校验投影计划、无泄漏召回切片、内联引用身份核对、被动裁剪资格、至多一次提醒投递门控，
  以及只过滤经济性冷却与任意精度整数证书门控（`E1`–`E4`）。

定理映射与宿主前提见 [docs/SPEC.md](./docs/SPEC.md)，内核与 TS/Pi 适配层的端到端验收矩阵见 [docs/CONTRACTS.md](./docs/CONTRACTS.md)，
经济性时机模型与术语见 [docs/economics/README.md](./docs/economics/README.md) 与 [GLOSSARY.md](./GLOSSARY.md)，
架构决策见 [docs/adr/0001-filter-only-economic-gate.md](./docs/adr/0001-filter-only-economic-gate.md)。

## 开发

重构前请阅读[代码规范与行数统计口径](./CONTRIBUTING.md)。

```bash
npm install
npm run check:js   # 仅检查 TS / 测试 / Pi 宿主冒烟（无需安装 Dafny）
npm run check      # 完整检查：Dafny 格式/审计/验证/演示/构建 + check:js
npm run format     # 格式化 .dfy（Dafny）与 .ts/.mjs（Prettier）
npm run size       # 统计 src、kernel、proof、tests、generatedRuntime 物理行数
```

修改 `kernel/Core.dfy`、`kernel/Economics.dfy` 或 `kernel/Kernel.dfy` 时，请安装 Dafny 4.11.0、运行 `npm run build` 并一并提交更新后的
`build/core.cjs`（CI 会执行 `git diff --exit-code build/core.cjs` 校验一致性）。

目录结构：

```text
kernel/
  Core.dfy            # 纯折叠状态机与分区语义
  Economics.dfy       # 纯冷却重放、BigInt 证书校验与只过滤门控类型
  Kernel.dfy          # 编译到 build/core.cjs 的可执行核接口
  Proofs.dfy          # Dafny 证明（P1–P7、投影、召回、裁剪、投递；含 EconomicsProofs）
  EconomicsProofs.dfy # 账单分解、最优时机树、良好压缩与 E1–E4 证明
  Demo.dfy            # 可执行反例与经济性门控见证
docs/
  SPEC.md             # 形式化规约与宿主假设
  CONTRACTS.md        # 内核 / 精化 / 宿主 / 产品契约矩阵
  locator-evaluation.md # 无注入定位方案与真实 Pi 评测精炼报告
  adr/                # 架构决策记录（ADR-0001）
  economics/          # 经济性时机模型、序列最优性与验证记录
GLOSSARY.md           # 折叠与提醒经济性领域词表
build/
  core.cjs            # 预编译的 LF 归一化 JS 内核（随仓库提交，用户零构建安装）
src/
  index.ts            # 扩展入口：钩子 + 动态 compress 工具 + /dcp 命令
  surface.ts          # 穷尽 AddressingBehavior x ReferenceBehavior -> 工具/提示/提醒/浏览器统一表面
  locators/           # 定位器策略注册表与生产实现（line-prefix、seq）
  locator.ts          # 干净槽位正文提取与公共定位工具
  kernel.ts           # build/core.cjs 的薄 ABI 适配层
  economics.ts        # 分支冷却事实重放、无注入候选区段可达性与只过滤经济门控适配
  history.ts          # 分支恢复、区间、别名、工具配对与 Checkpoint 导入
  compression.ts      # 范围授权、静默 toolCall 自动闭合、摘录/内联展开与块提交
  ranges.ts           # 定位器无关 SpaceTopology、安全前缀统计、快照与合法预设
  projection.ts       # 对齐、折叠、被动裁剪、标记注入与提醒重放
  session.ts          # 分支缓存、压力水位、提醒投递与提交协调
  config.ts           # 配置合并、校验、静态模型角色与提示词模板
  inline.ts           # CommonMark 内联解析、作用域核对与正则 Worker
  regex-worker.mjs    # 隔离执行正则匹配的 Worker 线程
  messages.ts         # 标准消息操作、token 估算与回显剥离
  protocol.ts         # 持久化 v1 TypeBox 结构与跨扩展协议
  browser.ts          # 只读 /dcp 交互浏览器
  recall-enricher.ts  # session_search 的 tool_result 增强与溢出管理
scripts/
  link.mjs            # 将 Dafny JS 产物封装为确定性 LF 归一化的 build/core.cjs
  host.mjs            # Pi 1.7 真实扩展加载器冒烟测试
  size.mjs            # 物理行数分布统计
  economics/          # 数值见证、时机逆推/桥接、配对证据与适配对拍脚本
test/
  refinement.test.ts        # 以显式叶集合为 oracle 的有限模型精化检查
  contracts.test.ts         # 端到端黑盒产品契约测试
  economics.test.ts         # 经济核 ABI、重放不变量与宿主集成测试
  browser.test.ts           # 只读 /dcp 浏览与导航
  inline.test.ts            # Markdown 解析、作用域与正则 Worker 边界
  c4-nudges.test.ts         # 提醒持久化、重放与投递边界
  tokens.test.ts            # token 估算与展示
  tree-store.test.ts        # 别名分配、分支重建与稀疏记录
  projector.test.ts         # 折叠、纯函数性与三条裁剪规则
  policy.test.ts            # 策略解析与角色优先级
  nudges-and-config.test.ts # 上限解析、步进门控、配置合并与信任门控
  strip.test.ts             # 回显剥离、幂等性与误伤检查
  recall-enricher.test.ts   # 祖先链、去重、溢出与清理
  interop.test.ts           # pi-dcp 单独运行 + 跨扩展全流程
```

跨扩展集成测试仅在存在同级 `pi-session-search` 检出时运行（`../pi-session-search`，
或设置 `PI_SESSION_SEARCH_PATH`），否则自动跳过，保证本仓库可独立克隆。

宿主提供的包（`@earendil-works/pi-coding-agent`、`@earendil-works/pi-agent-core`、
`@earendil-works/pi-tui`、`typebox`）声明在 `peerDependencies`（Pi 运行时注入），同时列进
`devDependencies` 以便本地针对真实 API 做类型检查与宿主冒烟。

## 更新日志

见 [CHANGELOG.md](./CHANGELOG.md)。2.0.0 引入 Dafny 形式化验证内核（100% 兼容原有 v1 会话持久化格式），
并将包根导出收窄为默认 `piDcpExtension`。

## 已知限制

* 块是摘要，天然有损——这正是它的定位，需要原文时用 `session_search` 找回。
* ID 空间是分支局部的。`/undo` 或 `/tree` 之后，被放弃分支上的标记即失效，下次报错里的 SSOT 会告诉你当前合法范围。
* 被动裁剪是启发式的，且对当次请求不可逆（磁盘上的原始历史不受影响）。

## 许可

[MIT](LICENSE)
