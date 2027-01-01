# O5 设计：鲁棒性测试（属性/畸形输入/边界语料）v0.1

> 日期：2026-12-30 · 状态：✅ 实现完成
> 依据：[o5-robustness-testing.md](../upgrade/v1.0/o5-robustness-testing.md)
> 原则：确定性、可重复、无外部依赖（除已锁定工具链）；优先拦 panic/hang/静默吞错，不追覆盖率数字。

## 1. 交付总览

| 面 | 落点 | 覆盖 |
| --- | --- | --- |
| JSONC 解析属性测试 | `packages/lintsight-config-bridge/test/jsonc.property.test.ts` | 固定种子 200 组合法往返（注释/空白/尾逗号/转义/中文/emoji）；截断/未闭合字符串/未闭合块注释抛错；`strip*` 不误伤字符串 |
| 引擎 JSONL 协议 | `packages/lintsight-cli/src/engine-bridge.ts` + `test/protocol-robustness.test.ts` | `parseEngineRecord` 边界 + 随机畸形记录；严格 UTF-8；CRLF/空行；多 summary/尾后记录；超长行/超大 stderr；超时（已有） |
| oxlint bridge / 归一化 | `packages/lintsight-cli/src/oxlint-bridge.ts`、`packages/lintsight-diagnostic/src/index.ts` + 测试 | JSON 形状校验（非 JSON/截断/形状错 → output=null，pipeline exit 2）；无 filename 诊断防御跳过；坏 labels 零 span 兜底；非 UTF-8 文件回归 |
| Rust 引擎边界 | `crates/lintsight-engine/src/main.rs`、`src/taint/*`、`src/rules/tests.rs`、`tests/robustness.rs` | `--root`/stdin/`--concurrency` exit 2；空/注释/长行/深嵌套/非法语法/非 UTF-8/无权限/超大重复 files；worklist 预算哨兵；回调递归深度上限 |
| 全链路 smoke | `scripts/robustness-smoke.ts`（`bun run robustness:smoke`） | 固定种子生成临时项目 → 真实 CLI 两次 `--no-cache --format json` → 确定性 + exit code + JSONC/ignore/非 UTF-8 边界 |

## 2. 发现的边界 bug 与修复（回归纪律）

1. **未闭合块注释被静默接受**：`stripJsonComments` 对 `/*` 未闭合时会循环到末尾并继续，`{} /* unclosed` 可被解析成 `{}`。修复：`indexOf('*/')` 找不到即抛 `Error('unterminated block comment')`；块注释替换为单个空格（避免 token 粘连）。最小回归：`jsonc.property.test.ts` 非法输入用例 + 明确文案断言。
2. **oxlint 非 UTF-8 文件诊断无 `filename` → `normalizeFilePath` 崩溃**（实测 `Failed to open file ... stream did not contain valid UTF-8`，`labels: []`，无 `filename`/`code`）：原 `normalizeDiagnostics` 直接 `d.filename.startsWith` 抛 TypeError，整轮扫描 exit 2。修复：`normalizeDiagnostics` 防御性跳过无 `filename` 诊断、`labels` 非数组/坏 span 兜底零值；`runOxlint` 增加 `OxlintJsonOutput` 形状校验（`diagnostics` 必须数组、`number_of_files` 非负整数），形状错 → `output=null` → pipeline exit 2 契约。最小回归：`diagnostic.test.ts` 畸形条目用例 + `protocol-robustness.test.ts` 非 UTF-8 pipeline 用例 + 形状错用例。
3. **引擎协议校验偏宽**：原 `parseEngineRecord` 只校验 finite number，接受负数/小数/超大数；多 summary 会覆盖、summary 后诊断仍被接收；`Response.text()` 宽松解码会把非法 UTF-8 变替换字符。修复：u32 整数范围校验、summary 必须唯一且为最后记录、stdout 严格 UTF-8 解码、CRLF 兼容、stdin EPIPE 吞掉避免未处理拒绝。最小回归：`protocol-robustness.test.ts` 全表 + 假脚本用例。
4. **`--root` 不存在时静默 exit 0**：原来直接读文件失败跳过并输出空 summary。修复：`parse_root_arg` 校验缺值与目录存在性，失败 `fatal` exit 2 + 可读 stderr。最小回归：`main.rs` 单测 + `tests/robustness.rs` 集成。
5. **嵌套回调重放无深度上限**：`replay_callback_body` 递归重放嵌套 `map/forEach` 回调可深层递归；同时回调参数会写回外层状态，使顶层 `block_nodes` 线性遍历后续嵌套调用可绕过嵌套限制。修复：新增 `MAX_CALLBACK_DEPTH = 8` 递归上限；回调参数只注入派生态，`merge_excluding` 不回写外层，回调体内对唯一外层符号的副作用仍回写（词法作用域更准确）。最小回归：`replay_callback_body_recursion_depth_is_bounded`（限内命中、超限截断）；全语料基线仍一致。

## 3. 工作流与门禁

- **JSONC 属性**：mulberry32 固定种子列表 `[1, 42, 1337, 20261230, 0xdeadbeef]`，默认 200 组（`JSONC_PROP_ITERS` 可覆盖），合法生成器只在 JSON 语法允许位置插入空白/`//`/`/* */` 与可选尾逗号；失败信息包含 seed 与完整输入便于最小化。耗时 ~0.1s。
- **引擎协议**：`parseEngineRecord` 导出供纯函数边界/固定种子随机畸形测试；假脚本用 POSIX sh 快速启动，覆盖超时/大输出/非法字节。耗时 ~1.1s（<2s 预算）。
- **Rust worklist 预算测试钩子**：`taint::run_with_budget`（`#[cfg(test)]`）复用真实 `run_with_budget_inner`，返回 `(hits, hit_iteration_limit)`；正常 loop 收敛不触限，预算 0/1 立即截断。
- **Rust 集成测试**：`tests/robustness.rs` 通过 `CARGO_BIN_EXE_lintsight-engine` 真实进程验证 exit 2／stderr、边界文件（非 UTF-8 跳过计数、无权限按实际可读性断言）、100 个重复路径输出确定性；深嵌套 200 层单测 + 100k 长行单测。
- **Smoke**：`scripts/robustness-smoke.ts` 固定默认 seed `0x5eed`（24301），生成项目含 JSONC 配置（注释/尾逗号）、ignore、空/注释/长行/深嵌套/坏语法/特殊文件名/非 UTF-8/随机文件和 `plugins` symlink；CLI 两次输出必须逐字节一致，断言 exit 1、契约 v3、规则命中与 ignore 生效。实测 ~0.26s。

## 4. 验收证据（2026-12-30）

- `bun run test`：**229 pass / 0 fail**（27 文件；新增 JSONC 属性 3 例 + 协议健壮性 12 例 + 诊断归一化回归并入既有文件）
- `cargo test --manifest-path crates/lintsight-engine/Cargo.toml`：**109 pass**（105 单测 + 4 集成）
- `bun run robustness:smoke`：`ok (seed=24301, files=8, diagnostics=148, ~260ms)`
- `bun run corpus:check`（重建 release 引擎后）：5588 文件 / 3453 诊断 / 双报 0 / 基线一致
- JSONC 属性测试 ~0.1s、协议健壮性测试 ~1.1s（新增测试合计 < 2s 预算）
- `bun run lint` / `format:check`、`cargo clippy --all-targets -- -D warnings` / `cargo fmt --check` 全绿（agent 收尾核验）

## 5. 边界与后续

- Rust 引擎对深嵌套输入当前依赖 oxc 解析器行为（200 层实测稳定）；若未来升级解析器出现更深递归风险，再评估显式深度上限（不 catch 吞错）。
- 属性测试迭代数可经 `JSONC_PROP_ITERS` 临时放大；重样本/更长时间 fuzz 仍建议放独立手工脚本，不拖慢 CI。
- callback 深度上限是保守截断（>8 层嵌套回调可能漏报），属安全边界；如后续语料出现真实需求再评估提高或做迭代重放。

## 6. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-30 | 初版：JSONC 属性测试、协议/归一化加固、Rust 边界/预算/回调深度测试、smoke 脚本与证据 |
