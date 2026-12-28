# lintsight · 后续升级路线（O1~O8）v0.1

> 日期：2026-12-29 · 基线：`main@11fdeb5`（R1~R6 修复后）
> 来源：`docs/review-remediation-v0.1.md` 的 O1~O8 后续项；本目录给出可执行工作分解、改动落点、验收标准与依赖关系。
> 原则：先产品化闭环（O2/O3/O4）再分析深度主线（O1）；小步交付、每项独立可验收、每项都进回归门禁。

## 目录

| 编号 | 主题 | 优先级 | 预估（人日） | 依赖 | 状态 |
| --- | --- | --- | --- | --- | --- |
| [O1](o1-analysis-depth.md) | 分析深度（绑定感知 → 过程内增强 → 跨过程/跨文件 taint） | P1（战略） | 25~45 | O4（跨文件事件指纹）、O5 | ⏳ 设计/拆分后启动 |
| [O2](o2-baseline-suppression.md) | 基线抑制 + 平台对接闭环 | P0（落地阻塞） | 4~7 | O4 | ⏳ 待启动 |
| [O3](o3-sarif-compliance-upload.md) | SARIF 合规（官方 schema）+ 平台上传实测 | P1 | 2~4 | — | ⏳ 本地校验可先做；上传需平台凭证 |
| [O4](o4-fingerprint-stability.md) | 指纹稳定性（context/relative-location v2） | P0（O2/O1 前置） | 3~5 | — | ⏳ 优先设计 |
| [O5](o5-robustness-testing.md) | 鲁棒性测试（属性/畸形输入/边界语料） | P2 | 3~5 | — | ⏳ 可并行 |
| [O6](o6-performance-benchmark.md) | 性能基准补强 + 热点优化 | P2 | 3~5 | — | ⏳ `--concurrency` 已完成 |
| [O7](o7-scan-scope.md) | 扫描面治理（`.gitignore` / 外部路径 / 去重） | P2 | 3~5 | — | ⏳ 待启动 |
| [O8](o8-delivery-ux.md) | 交付体验（migrate v0 已完成；观测 + Windows + 完整版） | P2 | 2~4 | — | 🔄 v0 已完成，余项待做 |

## 推荐执行顺序

### 阶段 0（已完成，2026-12-28~29）

- R1~R6 Review 修复（见 `docs/review-remediation-v0.1.md`）
- 历史 `todo.md`（已归档至 `docs/archive/todo.md`）可在本地收尾的小项：
  - 引擎 `--concurrency`（含 Bun pipeline/CLI 透传）
  - `lintsight migrate --from eslint` v0（静态映射报告 + 初版配置）

### 阶段 1：小闭环验证（建议 1~2 周内）

1. **O4 指纹 v2 设计 + 实现**：baseline 与 SARIF/平台契约都建立在此之上，先定口径。
2. **O2 基线抑制核心**：`--baseline`、`--update-baseline`、退出码语义、报告字段。
3. **O3 本地 SARIF 官方 schema 校验 + URI 编码/元数据补全**。
4. **O8 缓存可观测 + Windows CI**（可穿插；CI 工作流一落地即可长期收益）。
5. 外部动作并行推进：O3 真实平台上传实测（需要仓库/凭证）；O2 平台对接协议评审（需要平台团队参与）。

阶段 1 出口：真实项目可以通过「首次建基线 → 后续只拦新增问题」接入 CI；SARIF 可被官方 schema 校验且完成一次平台上传实测。

### 阶段 2：鲁棒性与性能（可与阶段 1 并行）

- **O5** 属性/畸形输入回归（先覆盖 JSONC、引擎 JSONL、异常编码/超大/超深文件）
- **O6** warm-cache / 真实语料基准补强，回调重放热点评估
- **O7** `.gitignore` 语义与扫描面边界治理（在引入 baseline 后避免旧基线噪声）

### 阶段 3：分析深度主线（O1，独立里程碑推进）

- **O1a** 绑定感知的 import/source/sink 解析（收敛误报/漏报边界）——建议先做，投入产出比最高。
- **O1b** 过程内增强：字段/路径敏感、更多框架/sanitizer 模型、type-aware taint spike。
- **O1c** 调用图 + 跨过程/跨文件 taint（需先产出 `design-m4` / spike 报告，并处理 `PathEvent.file` 协议演进）。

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
