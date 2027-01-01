# O5 · 鲁棒性测试（属性/畸形输入/边界语料）

> 优先级：P2（可与阶段 1 并行） · 预估：3~5 人日 · 依赖：无
> 现状：✅ **已完成（2026-12-30）**——设计/证据见 [docs/design/robustness-testing-v0.1.md](../../design/robustness-testing-v0.1.md)；`bun run test` 229 用例、`cargo test` 109 用例；新增固定种子 JSONC 属性测试、协议/归一化加固、Rust 边界/预算/回调深度测试与 `bun run robustness:smoke`。

## 1. 目标

对「解析器边界 + 协议边界 + 引擎异常输入」建立确定性、可重复、低成本的回归防线，优先拦住 panic/hang/静默吞错而不是追求覆盖率数字。

## 2. 工作分解

### 2.1 JSONC 解析属性测试（config-bridge）

- [x] 新增 `packages/lintsight-config-bridge/test/jsonc.property.test.ts`（固定种子 mulberry32，无外部依赖，`JSONC_PROP_ITERS` 可覆盖，CI 默认 200 组，实测 ~0.1s）：
  - 随机合法 JSON 对象/数组/字符串（含引号、反斜杠、中文、emoji），合法位置插入空白、`//` 与 `/* */` 注释、尾随逗号；断言 `parseJsonc` 深相等；
  - 随机截断/未闭合字符串/未闭合注释（含未闭合块注释）必须抛 Error 而非挂起/越界；
  - `stripJsonComments`/`stripTrailingCommas` 对字符串内 `//`、`/*`、`,`、转义引号不误伤；
  - 边界 bug 修复：未闭合 `/*` 不再静默吞掉（抛 `unterminated block comment`），块注释保留空格分隔。

### 2.2 引擎 JSONL 协议健壮性（cli/engine-bridge）

- [x] 将 `parseEngineRecord` 导出为可测函数，新增 `test/protocol-robustness.test.ts` 边界/随机畸形记录集（固定种子 200 组）：
  - 缺字段、类型错（span 字符串、pathEvents 非数组/kind 非法）、u32 范围/负数/小数/超大数字/NaN/Infinity、多 summary、summary 后记录、空行、CRLF、1MB 超长行、非法 UTF-8 输出；
  - 断言：`parseEngineRecord` 永不 throw；`runEngine` 畸形返回 `{ diagnostics: null, degraded: true }`；超时路径已有测试；512KB stderr 并发消费不阻塞（读流压力小样本）；stdin EPIPE 被吞掉不产生未处理拒绝。
  - 协议加固：strict UTF-8 解码、summary 唯一且为尾记录、span/事件 u32 整数范围校验。
- [x] oxlint bridge：非 JSON/截断 JSON/JSON 形状错/超大 stderr 输出 → `output=null`，pipeline exit 2 契约保持；`OxlintJsonOutput` 形状校验；`normalizeDiagnostics` 防御跳过无 `filename` 诊断（回归：非 UTF-8 文件不再致 `normalizeFilePath` 崩溃）与坏 labels 零 span 兜底。

### 2.3 Rust 引擎边界输入（crates/lintsight-engine）

- [x] 单测/回归语料（`rules/tests.rs` 单测 + `tests/robustness.rs` 集成）：
  - 空文件、仅注释、100k 超长单行、深度 200 嵌套括号/数组/对象/三元不 panic/不栈溢出；
  - 非法 TS/JS 语法、非 UTF-8 文件（读入失败跳过且不计入 scanned）、无权限文件（chmod 000，按实际可读性断言）；
  - 异常路径参数：`--root` 缺值/不存在目录、stdin 空/截断 JSON、`--concurrency` 缺值/0/非数字 → exit 2 + stderr 可读；
  - 100 项交替重复 `files` 数组：两次输出逐字节一致、50 个 no-eval 诊断确定。
- [x] worklist `max_iters` 触限测试（`run_with_budget`：正常 loop 收敛不触限，预算 0/1 立即触发截断不挂起）；`replay_callback_body` 新增 `MAX_CALLBACK_DEPTH = 8` 并测试限内命中/超限截断（回调参数不回写外层状态，避免顶层线性遍历绕过限制）。
- [x] 用确定性生成器在测试内代码生成（不污染 `fixtures/` 布局契约）；新增 `scripts/robustness-smoke.ts` 与 `bun run robustness:smoke`：固定种子 0x5eed，生成 JSONC 配置/空/长行/深嵌套/坏语法/特殊文件名/非 UTF-8/随机文件/ignore，真实 CLI 两次 `--no-cache --format json` 校验 exit 1/契约 v3/确定性。

### 2.4 回归纪律

- [x] 每个修复的边界 bug 已落最小回归测试（未闭合块注释、oxlint 无 filename 非 UTF-8 诊断、协议形状/多 summary/非法 UTF-8、`--root` 校验、回调深度），见设计文档 §2。
- [x] 测试耗时门禁：JSONC 属性测试 ~0.1s、协议健壮性测试 ~1.1s，合计 < 2s（CI 不拖慢）；失败输出含 seed/输入可最小化定位。
- **验收标准（已达成）**：上述测试全部落地并通过；`bun run test` 229 pass / `cargo test` 109 pass 全绿；随机种子固定保证可复现；无外部依赖（除已锁定的工具链）。

## 3. 风险

- 属性测试不稳定/flaky → 固定种子 + 确定性生成；CI 迭代次数可控。
- 深度嵌套 file 可能触发 oxc/浏览器侧真实栈溢出 → 发现时作为 bug 修复或显式深度上限并文档化，不要简单 catch 吞掉。
- 不要因为 fuzz 降低 `bun run test` 速度：重样本放单独脚本/手工触发，CI 只跑固定小规模。
