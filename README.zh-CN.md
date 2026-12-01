# pi-dcp

[![CI](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Pi Coding Agent](https://github.com/earendil-works/pi) 的**分支感知层次化上下文压缩**扩展。
模型用一个工具 `compress` 把已完成的工作折叠成可嵌套的摘要块，而不是任由一次线性压缩把细节冲掉。

*[English](README.md) · 中文*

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
| `compress` 工具 | 把一段连续的消息（`@mN@`）和/或顶层块（`#bK`）折叠成一个块 |
| ID 空间 | `@mN@` 为分支内消息号，`#bK` 为顶层块号，均按分支单调分配 |
| 持久化 | 每块一条 Pi custom entry（`pi-dcp:block`，schema v1），追加到**当前分支** |
| 投影 | 纯函数 `context` 钩子：折叠已覆盖消息、注入块头、给其余消息打 `@mN@` |
| 被动裁剪 | 可选、无状态、偏激进：工具结果去重、写覆盖、旧错误参数清理 |
| 召回 | `tool_result` 钩子：`session_search` 命中折叠块时展开原文 |

块是分支绑定的 custom entry，所以 `/undo`、`/tree`、fork 天然正确：回退到压缩之前，
这些块就不在该分支上了。

## 安装

需要 Pi **1.4.0** 或更高版本。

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

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `startId` | string，必填 | — | 范围起点：消息标记（`m5`、`@m5@`）或顶层块锚点（`b1`） |
| `endId` | string，必填 | — | 范围终点（含），语法同上，需在 `startId` 之后 |
| `title` | string，必填 | — | 该子任务的简短语义标题（超过 80 字符截断） |
| `summary` | string，必填 | — | 自包含摘要：关键决策、精确路径、符号名、已验证事实、未决约束 |
| `priority` | number，1–5 | `3` | 1 = 关键架构决策，5 = 低价值探索 |

典型流程：

```text
1. …… 完成一个自包含的子任务 ……
2. compress m3 m14 "auth 竞态根因" "<摘要>"
   → [DCP] Compressed (m3..m14) -> new block #b1 ……
3. 之后：compress b1 b2 "auth 模块里程碑" "<摘要>"
   → new block #b3，depth 1
```

### 调用非法时

写入之前会先校验 ID。范围非法、ID 指向被撕开的 tool call / tool result 配对、或范围会吞掉当前轮次时，
工具返回的错误里包含：

* **Valid ID Space (SSOT)** —— 当前分支上真实存在的内容快照；
* **开箱可用的合法预设** —— 保证能通过校验的范围，重试只需照抄。

容错解析让 `@m0012@`、`#b01`、`m12:3`、` M5 ` 都归一化成同一个 ID。

## 投影：模型实际看到什么

每次请求都经过一个纯函数（不写盘、不改输入）：

1. **折叠** —— 被顶层块覆盖的消息替换成块头 + 摘要，块出现在其覆盖范围的起始位置；
2. **角色归一** —— 相邻块占位符、以及紧贴活跃用户消息之前的块，会合并以保持角色交替合法；
3. **被动裁剪**（可选）—— 见下节，只作用于活跃未压缩消息；
4. **标记注入** —— 剩余活跃消息尾部追加 `\n@mN@`，供下一次 `compress` 引用。

标记注入是稳定的：新增一轮对话不会改写先前消息的标记，未变动的前缀因此保持 prompt cache 命中。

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
  "passivePruning": {
    "enabled": false,
    "deduplicateTools": true,
    "supersedeWrites": true,
    "purgeErrors": true,
    "purgeErrorAfterTurns": 4,
    "protectedRecentTurns": 4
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

两种起手式：

* **云端 API / 在意 prompt cache** —— 保持 `passivePruning.enabled: false`（默认），投影前缀字节稳定，缓存继续命中。
* **本地模型 / 在意容量** —— 开启 `passivePruning`，接受缓存命中率下降。

`ui.showStatusBar: false` 可关掉 `DCP: 2 blks (~12.4k chars saved)` 状态项。

## 使用的钩子

| 钩子 | 用途 |
| --- | --- |
| `session_start` | 加载配置、重建块树、刷新状态栏、清理过期临时文件 |
| `session_tree` | `/tree` 或 `/undo` 后重建 |
| `session_shutdown` | 释放缓存与状态项 |
| `context` | 上述纯函数投影 |
| `tool_result` | 增强 `session_search` 结果（未安装该扩展时为空操作） |

## 校验规则概要

范围必须：ID 存在、保持时间线顺序、不撕开 tool call 与 result、不切掉块的一部分、不包含当前轮次、
不跨分支。块可自由嵌套，`depth` 由系统推导，不接受传入。

## 开发

```bash
npm install
npm run typecheck
npm test
npm run check
```

目录结构：

```text
src/
  index.ts            # 扩展入口：钩子 + compress 工具
  types.ts            # 块记录、运行时状态、配置结构与消息收窄
  config.ts           # 两级配置加载与合并
  tree-store.ts       # 从 getBranch() 重建块树、分配 mN/bK
  validator.ts        # ID 归一化与范围校验
  id-space.ts         # SSOT 快照 + 保证合法的重试预设
  projector.ts        # 纯函数投影（折叠、裁剪、标记）
  recall-enricher.ts  # session_search 的 tool_result 增强
test/
  tree-store.test.ts             # 别名分配、分支重建
  validator-and-id-space.test.ts # 校验与预设生成
  projector.test.ts              # 折叠、纯函数性、三条裁剪规则
  recall-enricher.test.ts        # 祖先链、去重、溢出、清理
  interop.test.ts                # pi-dcp 单独运行 + 跨扩展全流程
```

跨扩展集成测试仅在存在同级 `pi-session-search` 检出时运行（`../pi-session-search`，
或设置 `PI_SESSION_SEARCH_PATH`），否则自动跳过，保证本仓库可独立克隆。

宿主提供的包（`@earendil-works/pi-coding-agent`、`@earendil-works/pi-agent-core`、`typebox`）
声明在 `peerDependencies`（Pi 运行时注入），同时列进 `devDependencies` 以便本地针对真实 API 做类型检查。

## 已知限制

* 块是摘要，天然有损——这正是它的定位，需要原文时用 `session_search` 找回。
* ID 空间是分支局部的。`/undo` 或 `/tree` 之后，被放弃分支上的标记即失效，下次报错里的 SSOT 会告诉你当前合法范围。
* 被动裁剪是启发式的，且对当次请求不可逆（磁盘上的原始历史不受影响）。

## 许可

[MIT](LICENSE)
