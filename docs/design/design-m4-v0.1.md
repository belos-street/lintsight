# M4 设计：O1c 调用图 + 跨过程/跨文件 taint v0.1

> 日期：2026-12-30 · 状态：✅ 实现完成（本地引擎；设计 + spike 证据见 [interproc-taint-v0.1.md](../spikes/interproc-taint-v0.1.md)）
> 依据：[o1-analysis-depth.md](../upgrade/v1.0/o1-analysis-depth.md) §5 · 依赖：O4 指纹 v2、O3 SARIF/URI、O5 协议健壮性、O2 baseline
> 配套：[taint-models-v0.1.md](../spikes/taint-models-v0.1.md)、[binding-aware-v0.1.md](../spikes/binding-aware-v0.1.md)

## 1. 目标与范围（v0 定稿）

构建**静态可解析的模块/符号调用图 + 函数摘要不动点**，让现有 taint 规则（7 条 taint 规则）产出跨过程/跨文件诊断与完整证据链；不新增规则，不改变过程内报告面。

**v0 明确边界（漏报优于误报）**：

- 只解析本地模块静态绑定：ESM named/default/namespace、CJS 字面量 `require` 的**导入绑定面**（含解构 `const { f } = require('./m')`）；`module.exports = { f }` 这类 CJS 导出建模、`const m = require('./m'); m.f()` 命名空间成员调用不解析；动态 `require`/import 表达式、裸 npm 包、未解析别名跳过；
- 只对**顶层导出函数**建摘要：`export function`、`export const f = (...) => ...`/`function`、`export default function/arrow`、`export { local as alias }`；
- re-export 支持静态 `export { x as y } from` 与 `export * from`（解析为实际 (module, export) 键）；`export * as ns`/循环 re-export 保守跳过；
- 函数摘要参数按**位置 marker**（0-based）符号化，仅直接标识符/带默认值参数；解构参数、rest、对象方法、类方法、高阶函数/回调跨文件、框架路由注册等作为保守边界（文档记录）；
- 上下文敏感度：v0 采用 **0-CFA 风格函数摘要**（每个导出的 `(module, export)` 对每条规则一个摘要；调用点只做 marker→实参污点替换，不区分调用栈），迭代上限 `MAX_ROUNDS = 6`，单调传播，确定性排序；
- 递归/互递归：摘要不动点自然截断，不引入额外调用栈展开；候选上下文敏感方案（1-CFA/k-limited）留后续（需先有真实语料收益证据）。

## 2. 分析阶段（实现落点）

1. **Stage 1 单文件采集**（`analyze.rs` 内复用已解析 `FileContext`，无额外 parse）：
   - `taint/interproc.rs::collect_file_info(ctx)` 产出 owned `FileInterprocInfo`：`module_key`（路径剥扩展名）、`reexports`、`imported_calls: Set<(module_key, export)>`（AST CallExpression 被解析到本地 import 绑定的调用点）；
   - 快路径：源码无 `import`/`require`/`export…from` 时仅填 `module_key`，跳过 AST 扫描（bench 生成文件几乎零额外成本）；
   - 现有过程内规则 `analyze_file` 输出保持不变（`tests/rules/tests.rs` / 既有 golden 诊断面零漂移）。
2. **Stage 2 摘要不动点**（`interproc.rs::analyze_cross_file`）：
   - 解析所有本地 import/reexport 别名 → 需要的 `(module_key, export)` 键（去重排序）；
   - 按规则（复用 `rules::taint::interproc_rules()` 的 7 张 `TaintTables`）逐轮计算摘要：
     - `taint::interproc::summarize_exports_in_context` 重新解析目标文件（arena 隔离），为每个导出函数构造 `Analyzer`（复用 O1b 字段敏感/局部函数/callback/JSX 求值）；
     - 参数符号注入 marker（`\0lintsight-param:i`），遍历函数体节点（过滤嵌套函数体避免声明执行；返回值单独求值），产出：
       - `returns: Vec<TaintFact>`：含 marker 或函数内部 source 的返回污点链（附 `return <export>` 边界传播事件）；
       - `sinks: Vec<SummarySink>`：仅保留**依赖本函数参数 marker** 的 sink 效果（内部 source 的 sink 已由过程内规则报告，避免重复）。
     - 每轮收集所有键摘要，与上轮相等则提前收敛；`MAX_ROUNDS=6` 上限保证有环/异常输入不挂起；
   - 摘要计算阶段同样可解析对其它导出函数的 import 调用（通过 `InterprocEnv` 上轮摘要），所以支持多跳 `C → A → B(sink)`。
3. **Stage 3 调用方分析 + 跨文件诊断回填**：
   - 候选文件 = 其 `imported_calls` 命中任一摘要键的文件；
   - 用带 `InterprocEnv` 的 `taint::run_interproc_hits` 重跑 taint worklist：Analyzer 在 `eval`/`process_node` 遇到本地 import 调用时：
     - 实参求值 → `instantiate_return_facts`（marker 替换实参 facts，保留字段路径/证据链）作为返回值继续传播；
     - 实例化摘要 sink 效果（`instantiate_sink_chain`：实参链 + `call <export>` 调用点事件插在实参之后、摘要事件之前），命中记录带 `SinkHit.file/line/column`；
   - 仅保留**跨文件命中**：sink 在其它文件，或证据链含其它文件事件；过程内命中不重复输出；
   - 事件 `file` 规范化：仅当事件所在文件 ≠ 诊断（sink）文件时输出 `file`（同文件省略）；本地事件 line/column 用调用方 `FileContext::line_col` 补齐；
   - 诊断与过程内/跨文件之间按 `(rule_id, file, span.offset)` 去重（同 sink 位置多调用点合并，最小时序确定性优先）；跨文件候选按文件排序、seen 键保证确定性输出。

## 3. 协议演进（契约 v5，方案 A）

- `protocol::PathEvent` 新增可选 `file: Option<String>`（`skip_serializing_if=None`）：跨文件事件为相对 root 的 POSIX 路径；省略 = 与诊断同文件；
- `CONTRACT_VERSION = "5"`；诊断模型/contract v5；golden 切换 `report-v5.json`（移除 v4，默认扫描无跨文件诊断时仅契约版本变化）；
- 缓存 `ENTRY_VERSION = 5` + 缓存键 `contract@5` 盐；跨文件诊断不进 M1 缓存（引擎诊断每轮重算），无脏缓存风险；
- **方案 B 否决**：新增 `crossFilePathEvents` 字段会让 JSON/SARIF/平台消费面双轨、需要全量迁移；方案 A 向后兼容且 O3 SARIF `eventLocation` 已按 `ev.file ?? diagnostic.file` 输出；
- 指纹：跨文件诊断以 sink 所在文件 + 行文本/规则/occurrence 生成 v2 指纹（O4 口径），baseline（O2）直接可用；跨文件事件的文件位置进入证据链但不改指纹键（如需跨文件上下文指纹留后续 `contextHash`）。

## 4. SARIF / 报告消费面

- JSON：跨文件诊断 `pathEvents[]` 的跨文件事件带 `file`（同文件省略）；
- SARIF：O3 已实现 `eventLocation` 使用 `ev.file ?? d.file`，`artifactLocation.uri` 经 `toArtifactUri` 编码；`codeFlows`/`relatedLocations` 自动按事件文件输出；官方 schema 校验测试扩展跨文件事件；
- baseline：`--update-baseline` 将跨文件诊断按 sink 文件 fingerprintV2 纳入基线，二次扫描稳定抑制。

## 5. 测试与验收

- Rust 集成：`crates/lintsight-engine/tests/interproc.rs`（3 个测试）：
  - TP：wrapper sink（source 调用方/ sink 被调方，`PathEvent.file` 验证）、helper 返回 source、passthrough、default/namespace/re-export 调用、多跳 C→A→B、跨文件 path traversal；
  - FP：字面量实参、sanitizer helper、clean helper、未污染变量、缺失模块 import 全部不报；
  - 确定性：同输入两次输出逐字节一致；
- 协议健壮性：`protocol-robustness.test.ts` 覆盖 `pathEvents[].file` 合法/非法校验；
- 消费面：O3 `sarif.test.ts` 已锁定跨文件 `PathEvent.file` 输出与 schema 合规；golden `report-v5.json`；
- 全量门禁：`bun run test` / `cargo test` / lint / format / clippy / fmt / `corpus:check`（3453 诊断基线无漂移）/ `corpus:recall`（17 保持）/ `robustness:smoke` / `bench` 通过（详见 spike 报告）。

## 6. 风险与后续

- 0-CFA 摘要对多调用点共享同 sink 的摘要等价，可能跨调用点合并污点（保守/误报边界）；当前语料未出现漂移，后续如出现可按 1-CFA 或调用点过滤细化；
- 仅导出函数建模；模块内部非导出 helper 仍走 O1b 同文件一层局部函数摘要；跨文件多跳局部 helper 链不在 v0（容易爆炸）；
- 回调/高阶函数跨文件（如 `map(importedFn)`）v0 不会建立调用边，保守漏报；
- 字段投影在 marker 层面按 whole 保守传播（参数对象字段敏感跨文件边界）；`options_url_keys` 路径保留在摘要 sink 链实例化中；
- re-export 解析按静态映射 + 分支独立 visited 防环；本地直接导出优先，`export *` 多分支逐个校验目标确实导出该符号后才采用（避免首个 `export *` 无该符号即漏报）；若同一模块同名本地导出与 `export *` 并存，本地导出遮蔽；
- 内部 source 返回事实（如 `export function get(req) { return req.query.cmd }`）无条件传播，调用方传清洁对象仍会报（沿用 O1a 参数名/类型角色启发式的既有语义，属已知 FP 边界；后续可按调用点实参约束细化）；
- 性能：摘要按需只解析被本地 import 引用的文件/导出，bench 生成语料无本地 import 走零开销快路径；真实大仓如需优化可按 SCC/并行轮次（设计预留）。

## 7. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-30 | 初版：摘要不动点 + 0-CFA 决策、三阶段落点、契约 v5 PathEvent.file、边界与验收 |
