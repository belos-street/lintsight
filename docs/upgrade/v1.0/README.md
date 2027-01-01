# lintsight · 后续升级路线（O1~O8）v0.1

> **状态：v1.0 归档（已完成/历史）**——O1~O8 已收口；当前活跃升级路线见 [`../v2.0/README.md`](../v2.0/README.md)。本目录保留历史工作分解与验收证据。

> 日期：2026-12-29 · 基线：`main@11fdeb5`（R1~R6 修复后）
> 来源：`docs/review-remediation-v0.1.md` 的 O1~O8 后续项；本目录给出可执行工作分解、改动落点、验收标准与依赖关系。
> 原则：先输出契约稳定（O4/O3 本地部分），再分析深度主线（O1）；小步交付、每项独立可验收、每项都进回归门禁。
> **范围口径（2026-12-29 确认）**：本仓只做**静态分析引擎本身 + JSON/text/SARIF 输出**，不做服务平台功能。O2 的平台抑制同步/协议评审、O3 的真实平台上传实测等属于消费方集成/参考 backlog，**不作为引擎默认排期**；需要时由平台侧另行立项。详见根目录 `AGENTS.md`「范围边界」与 `README.md`「范围边界」。

## 目录

| 编号 | 主题 | 优先级 | 预估（人日） | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| [O1](o1-analysis-depth.md) | 分析深度（绑定感知 → 过程内增强 → 跨过程/跨文件 taint）+ 引擎 checker 扩展 + TSX/JSX 一等支持（O1c） | P1（战略） | 25~45 | O4（跨文件事件指纹）、O5 | ✅ O1-M0/O1a/O1b/O1c 已完成（2026-12-30；跨文件 taint + 契约 v5） |
| [O2](o2-baseline-suppression.md) | 本地基线过滤（平台抑制同步/协议不属本仓排期） | P1（按需） | 4~7 | O4 | ✅ 本地引擎部分已完成（2026-12-30；实现时序契约 v4，O1c 后当前 v5 + report-v5 + CLI baseline）；平台向部分仅参考 backlog |
| [O3](o3-sarif-compliance-upload.md) | SARIF 合规（官方 schema/元数据）+ 平台上传实测（消费方参考） | P1（本地部分） | 2~4 | — | ✅ 本地引擎部分已完成（2026-12-30；官方 schema 校验 + URI/元数据）；上传实测为消费方参考 |
| [O4](o4-fingerprint-stability.md) | 指纹稳定性（context/relative-location v2） | P0（O2/O1 前置） | 3~5 | — | ✅ 已完成（2026-12-30；契约 v3 + report-v3 + SARIF 双键） |
| [O5](o5-robustness-testing.md) | 鲁棒性测试（属性/畸形输入/边界语料） | P2 | 3~5 | — | ✅ 已完成（2026-12-30；JSONC 属性/协议加固/Rust 边界/smoke） |
| [O6](o6-performance-benchmark.md) | 性能基准补强 + 热点优化 | P2 | 3~5 | — | ✅ 已完成（2026-12-31；warm cache/并发/import-heavy/真实子集 + NFR-1 报告） |
| [O7](o7-scan-scope.md) | 扫描面治理（`.gitignore` / 外部路径 / 去重） | P2 | 3~5 | — | ✅ 已完成（2026-12-31；`.gitignore` 默认启用 + 目录剪枝/外部路径/去重/symlink） |
| [O8](o8-delivery-ux.md) | 交付体验（migrate v1 已完成；观测 + Windows CI + release 脚本） | P2 | 2~4 | — | ✅ 已完成（2026-12-31；仅可选 eslintrc YAML/旧 JS 扩展留后续） |

## 推荐执行顺序

### 阶段 0（已完成，2026-12-28~29）

- R1~R6 Review 修复（见 `docs/review-remediation-v0.1.md`）
- 历史 `todo.md`（已归档至 `docs/archive/todo.md`）可在本地收尾的小项：
  - 引擎 `--concurrency`（含 Bun pipeline/CLI 透传）
  - `lintsight migrate --from eslint` v0（静态映射报告 + 初版配置）

### 阶段 1：输出契约收敛（建议 1~2 周内）

1. **O4 指纹 v2 设计 + 实现**：baseline、SARIF 与消费方集成都建立在此之上，先定口径。
2. **O3 本地 SARIF 官方 schema 校验 + URI 编码/元数据补全**（引擎输出质量，必做）。
3. **O2 本地基线过滤核心**（若确认需要 CLI 本地能力）：`--baseline`、`--update-baseline`、退出码语义；平台抑制同步、协议评审不在引擎排期。
4. **O8 缓存可观测 + Windows CI**（引擎交付体验；可穿插）。

阶段 1 出口：引擎输出的 JSON/SARIF 通过官方 schema 校验且字段完备；消费方可直接解析并自行接入 CI/平台。**真实平台上传实测、平台协议评审属于消费方/平台侧动作，不计入引擎出口条件。**

### 阶段 2：鲁棒性与性能（可与阶段 1 并行）

- **O5** 属性/畸形输入回归（先覆盖 JSONC、引擎 JSONL、异常编码/超大/超深文件）
- **O6** warm-cache / 真实语料基准补强，回调重放热点评估
- **O7** `.gitignore` 语义与扫描面边界治理

### 阶段 3：分析深度主线（O1，独立里程碑推进）

- **O1-M0（已完成，2026-12-29）**：binding-aware spike + 语料 FP/recall 基线（见 `docs/spikes/binding-aware-v0.1.md`、`binding-aware-v0.1-evidence.md`）。
- **O1a（已完成，2026-12-29）**：绑定感知的 import/source/sink 解析（strict；ESM/CJS/require/解构/`node:`/`fs/promises`/框架参数角色；语料仅 ghost FP -1，recall 17 保持）。
- **O1b（已完成，2026-12-29）** 过程内增强：字段/路径敏感、局部函数摘要、回调 span 索引、sanitizer/框架模型、type-aware spike 结论；TSX/JSX 一等支持 + 首批 2 条 checker（`no-html-injection` / `no-code-injection`）；见 `docs/spikes/taint-models-v0.1.md`、`docs/spikes/type-aware-taint-v0.1.md`。
- **O1c（已完成，2026-12-30）** 调用图 + 跨过程/跨文件 taint：`design-m4-v0.1.md` + `spikes/interproc-taint-v0.1.md`；摘要不动点 + `PathEvent.file`（契约 v5 + `report-v5.json`）；集成测试覆盖跨文件 TP/FP。

O1 不阻塞 O2~O8；除有明确业务需求外，不建议跳过阶段 1 直接投入 O1c。

## 统一门禁（每个 O 任务完成都必须通过）

```bash
bun run test                    # 含 build:rules
bun run lint
bun run format:check
bun run lint:rust               # cargo clippy --all-targets -- -D warnings
bun run test:rust
cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check
bun run bench                   # 涉及引擎/管线性能改动时必跑
bun run corpus:check            # 涉及规则/分析面改动时必跑（需先 corpus:sync）
```

## 交叉约束（所有计划共同遵守）

- 铁律 1~7 见 `AGENTS.md`：M1 不自建 Node 内核；规则不依赖具体 AST 类型；type-aware 不自实现；运行时 Bun；oxlint 精确锁；ruleId 命名空间；指纹口径变更走显式评审。
- 诊断契约变更（`CONTRACT_VERSION` 递增）必须同步更新 `packages/lintsight-cli/test/__golden__/report-v*.json` 与 SARIF 测试。
- 规则/分析面变动必须更新 `falsePositives`、注册表与语料基线（漂移需逐条归因）。
- 所有新增失败路径遵守 exit code 契约：0 无 error / 1 有 error / 2 运行错误（不得异常逃逸）。
- 外部依赖（平台凭证、GitLab/GitHub 账号）阻塞的任务标 `⏳ 外部阻塞`，不在本地 CI 里假装完成。
