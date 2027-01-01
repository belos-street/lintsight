# lintsight · Review 修复与优化清单 v0.1

> 日期：2026-12-28 · 来源：项目多维度 Review（`main@348a354`）
> 目标：先修复会静默漏报 / 破坏契约的正确性问题，再收敛工程门禁与文档漂移；分析深度增强单独列为后续路线，不在本轮强行扩面。
> 状态图例：⬜ 待办 / 🔄 进行中 / ✅ 已完成 / ⏭ 后续优化（本轮不做）

## 1. 本轮修复项（按优先级依次执行）

### R1 缓存正确性重构（P1）

**问题**
1. 引擎降级（crash / 超时 / 协议损坏）时，纯 M1 结果仍写入正常缓存；下次同内容文件缓存命中后不再调用引擎，引擎诊断永久缺失。
2. 引擎诊断按文件缓存，全局图规则（`no-import-cycle`）在缓存部分命中时只收到 miss 文件，import 图不完整；环另一头的缓存诊断也会陈旧。
3. 缓存键缺少 `tsconfig` / tsgolint 版本等 type-aware 环境影响成分。
4. 无诊断的干净文件不写缓存条目，每次运行都会重新扫描（缓存覆盖不完整）。

**根因**：引擎诊断与 oxlint 诊断混在同一份按文件缓存里，且引擎只对 cache miss 文件执行。

**修复方案**
- 缓存只承载 **oxlint（M1）诊断**，条目版本升到 `v=2`；引擎诊断每轮基于**全部扫描单元**重算后合并（过程内引擎成本极低），天然保证降级恢复、全局图规则完整、引擎配置/tsconfig/package.json 变更即时生效。
- 干净文件也写空诊断数组，缓存真正覆盖全量文件。
- `typeAware: true` 时把 tsconfig 文件内容 + tsgolint 包版本指纹并入缓存键（type-aware 诊断来自 oxlint/tsgolint，仍受缓存影响）。
- 移除缓存键中不再有意义的引擎二进制指纹；更新 `cache.ts` 注释。

**验收 / 测试**
- 降级→恢复：首轮引擎失败（缓存 M1），第二轮引擎健康且文件内容不变 → 引擎诊断出现。
- 图规则 + 部分缓存：首轮无环（缓存全量）→ 改一个文件制成 `a↔b` 环（另一文件缓存命中）→ 仍报 2 条环诊断；再改回无环 → 旧环诊断消失。
- 干净文件二轮缓存命中（oxlint 扫描次数/诊断行为验证）。
- `typeAwareFingerprint` 变化 → 缓存键变化。

### R2 错误路径统一 exit 2 契约（P2）

**问题**：`.vue` 读取失败、`.gitignore` 写入失败、`--output` 写盘失败等异常会逃逸；`cli.ts` 顶层未兜底，进程以 exit 1 + 堆栈退出，与「发现 error 诊断」语义撞车。

**修复方案**
- `runPipeline` 外层统一 try/catch，任何未预期异常收敛为 `{ exitCode: 2, report: null, error }`（保留原 finally 清理语义）。
- `cli.ts` 对 `--output` 写盘失败显式 catch → stderr + exit 2。
- 补不可读 `.vue` 的 pipeline 契约测试；保留原有 exit 2 用例全绿。

### R3 子进程超时 + 引擎协议结构校验（P2）

**问题**
- `oxlint` / `lintsight-engine` spawn 后无限等待，卡死即阻塞 CI。
- `runEngine` 只粗判 `type/ruleId`，畸形 `span` 可能让下游报告或 SARIF 构造抛错；未知记录/缺 summary 被静默吞掉。

**修复方案**
- 两个 bridge 增加可配置超时（默认 120s，测试经 `timeoutMs` 注入短超时）；超时 kill 进程：oxlint 返回失败（pipeline exit 2），engine 返回 degraded（fail-open 纯 M1）。
- `runEngine` 严格校验 JSONL 记录：diagnostic 的 `ruleId/severity/message/file/span`（及可选 `pathEvents`）类型完整、summary 必须存在且 `rules` 为字符串数组；任何不符合 → `{ diagnostics: null, degraded: true }`。

**验收 / 测试**
- 假 engine 睡眠 + 短超时 → `degraded=true` 且快速返回。
- 假 oxlint 睡眠 + 短超时 → `ok=false` / pipeline exit 2。
- 缺 `span` 的 diagnostic、未知记录类型、缺 summary → degraded。

### R4 跨平台路径解析（P2）

**问题**：`oxlint-bridge.ts` / `engine-bridge.ts` / `rule-sdk/testing.ts` 用 `new URL(...).pathname`，Windows 盘符与含空格/中文路径会被破坏（`%20` 编码、`/C:/...`）。

**修复方案**：改用 `node:url` 的 `fileURLToPath`，候选路径用 `path.join` 组装；脚本侧同口径顺手替换。

### R5 crate 门禁收敛：clippy / 测试警告清零（P3）

**问题**：`cargo clippy --all-targets` 因 `taint.rs` 的永假循环 `never_loop` 直接失败，另有 `needless_return`、`if let Some` 冗余、测试常量命名警告。

**修复方案**
- `member_name` 去掉无效循环/死分支；清理 `eval` 冗余 `return`；`main.rs` flatten；测试常量改名 `READDIR_JOIN_READ`。
- 目标：`cargo clippy --all-targets -- -D warnings` 与 `cargo fmt --check` 通过；`package.json` 增补 `lint:rust` / `test:rust` 脚本便于本地/CI 直接复用。

### R6 测试与文档漂移收敛（P3）

**问题**
- 注册表「引擎规则面同步」用手工清单，漏掉 M3 新增的 `lintsight-engine/no-open-redirect`。
- SARIF `relatedLocations` 未给唯一 `id`，部分消费者依赖该字段做路径跳转。
- README 仍写「4 条 taint + 3 条治理」与 1.39M LOC/s，与实际 9 条引擎规则 / 181 万 LOC/s 不一致；M3 状态仍写「规划中」；缓存说明未反映新模型。

**修复方案**
- 注册表测试改为扫描 `crates/lintsight-engine/src/*.rs` 中的 `lintsight-engine/*` 字面量，做源 ↔ 注册表双向自动校验（防手工清单再漂移）。
- SARIF `relatedLocations` 补 `id`（1-based）；测试断言锁定。
- README / 文档同步口径与缓存模型；`docs/todo.md`（已归档至 `docs/archive/todo.md`）增加本轮修复记录入口。

## 2. 后续优化项（⏭ 本轮不改，按价值排序）

| 编号 | 方向 | 说明 |
| --- | --- | --- |
| O1 | 分析深度 | 绑定感知的 import/source/sink 解析（解决同名属性/裸名 `exec` 误报边界）；跨过程/跨文件 taint（调用图/IFDS 类传播）；字段/路径敏感与更多框架模型；这是企业级 SAST 的核心竞争力 |
| O2 | 基线抑制与平台闭环 | baseline / suppression 文件（行级、指纹级）、抑制同步、平台对接协议评审；目前缓存不是抑制机制 |
| O3 | SARIF 合规与实测 | 引入官方 `sarif-2.1.0` JSON Schema 做 CI 校验（当前仅结构断言）；GitHub Code Scanning / GitLab SAST 真实上传实测；URI 编码与规则 `fullDescription` 等元数据补全 |
| O4 | 指纹稳定性 | 当前指纹含绝对 offset+line+message，上方插行/文案微调即漂移；设计 context/relative-location 指纹并版本化 |
| O5 | 鲁棒性测试 | 解析器/taint/协议 JSONL 的模糊测试或属性测试；大文件/超深嵌套/异常编码文件回归 |
| O6 | 性能基准补强 | 真实仓库语料基准纳入常规回归（`--concurrency` 已于 2026-12-29 完成）；回调重放的 O(n²) 热点评估；详见 `docs/upgrade/v1.0/o6-performance-benchmark.md` |
| O7 | 扫描面治理 | 原生 `.gitignore` 语义支持（当前靠显式 ignore/默认目录名）；外部目录扫描的路径归一化边界 |
| O8 | 交付体验 | `lintsight migrate` v0 已完成（2026-12-29）；剩余缓存命中率可观测输出、Windows 真机回归、migrate v1；详见 `docs/upgrade/v1.0/o8-delivery-ux.md` |

> 各项的详细工作分解、文件落点与验收标准见 [`docs/upgrade/v1.0/README.md`](upgrade/v1.0/README.md)（v1.0 归档）；当前活跃路线见 [`docs/upgrade/v2.0/README.md`](upgrade/v2.0/README.md)。

## 3. 执行记录（2026-12-28）

- [x] **R1 缓存正确性重构**
  - `cache.ts`：`ENTRY_VERSION=2`；条目只存 oxlint 诊断；移除引擎二进制指纹；新增 typeAware 环境指纹进 `engine` 盐。
  - `pipeline.ts`：`m1Results` 写缓存（含干净文件空数组），引擎每轮基于**全量 units**（含缓存命中文件）执行并单独合并；FR-304 tsPaths 提前到缓存初始化前计算一次复用。
  - `engine-bridge.ts`：抽出 `collectTsconfigFiles`；新增 `typeAwareEnvFingerprint`（tsconfig 内容 + tsgolint package 指纹）。
  - 测试：降级→恢复回归、图规则部分缓存 a↔b 环/消环回归、空诊断文件缓存条目计数、typeAware 指纹变化击穿。
- [x] **R2 错误路径统一 exit 2**
  - `pipeline.ts`：`runPipeline` 外层 try/catch 包裹 `runPipelineInner`（`PipelineOptions` 导出）；不可读 `.vue` 回归测试确认返回 exit 2 而非抛异常。
  - `cli.ts`：`--output` 写盘失败 → 日志 + exit 2。
- [x] **R3 子进程超时 + 引擎协议结构校验**
  - `oxlint-bridge.ts` / `engine-bridge.ts`：默认 120s 超时、`detached` 进程组 + SIGKILL 进程树、`timeoutMs` 可注入；oxlint 超时 `ok=false`，engine 超时降级。
  - `engine-bridge.ts`：严格校验 diagnostic/summary 字段（含 `span`/`pathEvents`），未知记录、畸形记录、缺 summary 均判 degraded。
  - 新增 `bridge-robustness.test.ts`（6 例，覆盖双超时 + 3 类协议坏形态 + 合规对照）。
- [x] **R4 跨平台路径解析**
  - `oxlint-bridge.ts` / `engine-bridge.ts` / `rule-sdk/testing.ts` / `scripts/bench.ts` / `scripts/corpus-sync.ts` 全部改 `fileURLToPath`；候选二进制路径用 `path.join`。
- [x] **R5 Rust 门禁收敛**
  - `taint.rs`：去掉 `member_name` 死循环（clippy `never_loop`），清理冗余 `return`。
  - `main.rs`：`file_results.into_iter().flatten()`；`rules.rs` 测试常量改名 `READDIR_JOIN_READ`；`cargo fmt` 全量格式化 crate。
  - `package.json`：新增 `lint:rust`（clippy `-D warnings`）/ `test:rust`。
- [x] **R6 测试与文档漂移收敛**
  - `registry.test.ts`：引擎规则面改为扫描 `crates/lintsight-engine/src/*.rs` 规则 id 字面量，源 ↔ 注册表双向校验（覆盖 `no-open-redirect`）。
  - `sarif.ts`：`relatedLocations` 补 1-based 唯一 `id`；`sarif.test.ts` 锁定断言。
  - `README.md` / `docs/todo.md`（归档至 `docs/archive/todo.md`）：M2 规则计数/性能口径、M3 状态、缓存模型说明、文档索引同步。
- [x] **全量验证**（2026-12-28）：
  - `bun run test`：**179 pass / 0 fail**（20 文件，776 expects）
  - `bun run lint` / `bun run format:check`：通过
  - `bun run test:rust`：**52 pass / 0 fail**
  - `bun run lint:rust`（`cargo clippy --all-targets -- -D warnings`）：通过
  - `cargo fmt -- --check`：通过
  - `cargo build --release`：通过
  - `bun run bench`：CLI 204ms（Δ-1.4%）、引擎 7.3ms / 1.46M LOC/s（Δ-8.4%），双回退门禁通过
