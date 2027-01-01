# AGENTS.md · lintsight

> 面向 AI 编码代理与本仓贡献者的工作约定。改代码前先读本文件；详细设计见「文档索引」。

## 项目一句话

**lintsight**：面向企业级大规模 JS/TS 代码库的静态分析引擎（SAST），M1 = oxlint 基座 + Bun 封装（自有规则走 oxlint JS Plugins），M2 = Rust 深度分析引擎（sidecar 双引擎，taint/DFG/调用图）。

## 范围边界（2026-12-29 确认）

- **只聚焦引擎本身的能力**：JS/TS 静态分析（语法规则、CFG/taint/数据流、架构/图规则）与 CLI 输出契约（`json` / `text` / `SARIF`）。
- **不做服务平台功能**：平台上传/托管集成、CI 平台对接服务、长驻 worker/服务化 API、基线/抑制同步平台、AI 研判平台、Web 控制台、LSP/IDE 插件等。
- 对外只需保证 **JSON 报告 + SARIF 2.1.0 输出可被消费方解析**；平台消费、上传实测、协议同步、账号/权限/存储等由消费方或平台侧自行负责。
- `README.md` 中的 GitHub Actions / GitLab YAML 只是消费示例，不是引擎交付物；`docs/upgrade/v1.0/` 归档中涉及平台消费/上传/协议同步的条目仅作为历史参考 backlog，**默认不排入引擎工作计划**；当前活跃路线为 `docs/upgrade/v2.0/README.md`；如平台侧提出明确需求，另行单独立项。
- 动机：避免把有限的引擎研发投入耗在平台功能上，保持分析内核、规则质量、输出契约的可验证与可组合。

## 铁律（违反即停）

1. **M1 不自建 Node 内核**——解析/调度/并行/规则宿主全部复用 oxlint，封装层只做编排与桥接。
2. **规则代码禁止直接依赖具体 parser 的 AST 类型**——JS 轨道走 ESLint 兼容 API 面（oxlint JS Plugins），Rust 轨道走引擎 IR API 面。这是解析器可替换的唯一保障。
3. **type-aware 规则不自实现**——`program` 级需求一律映射 oxlint `--type-aware`（tsgolint）规则集（M2 生效）。
4. **运行时绑死 Bun**（DR-7）——全仓使用 Bun API（`Bun.file`/`Bun.Glob`/`bun test`），禁止引入 Node.js 运行时依赖；`node:` 模块仅用 Bun 兼容子集。
5. **oxlint 版本精确锁定**（当前 `1.83.0`，无脱字符）——升级必须走 `.agents/skills/oxc-toolchain` 的 version-policy 门禁 + 重跑竖切测试套件。
6. **Rule ID 命名空间**——自有规则物理 id 一律 `lintsight/<rule-name>`，category 走 meta 不进 id。
7. **指纹口径**（M1-DR2）——`sha256(ruleId + file + span + message 文本)`；规则 `messages` 文案变更视同 breaking，走显式评审。

## 工程结构

```
lintsight/
├─ packages/                      # Bun workspaces（Bun 按 member 依赖把 @lintsight/* 链接在各包 node_modules 下）
│  ├─ lintsight-cli/              # @lintsight/cli：CLI 参数面 + pipeline 编排 + oxlint spawn 桥接
│  │  └─ test/                    #   闭环测试 / RuleTester / exit 2 契约 / golden 报告
│  ├─ lintsight-config-bridge/    # @lintsight/config-bridge：lintsight.config.json(JSONC) → .oxlintrc + 内置映射清单
│  ├─ lintsight-diagnostic/       # @lintsight/diagnostic：统一诊断模型 / 归一化 / 指纹 / 规则注册表
│  ├─ lintsight-formatter/        # @lintsight/formatter：json / text 报告器
│  ├─ lintsight-rule-sdk/         # @lintsight/rule-sdk：defineRule / definePlugin 契约校验 + RuleTester
│  ├─ lintsight-shared/           # @lintsight/shared：logger
│  ├─ lintsight-vue-processor/    # @lintsight/vue-processor：SFC 虚拟块 + 位置回映射
│  └─ rules-core/                 # @lintsight/rules-core：自有规则源码（每规则一文件，纯 JS）
├─ plugins/
│  └─ lintsight-rules/            # 规则集构建产物（bun build 聚合，自包含单文件，提交 git）——oxlint 嵌入式 runtime 不支持相对 import，禁止手改此文件
├─ crates/lintsight-engine/       # M2 Rust 深度引擎（sidecar，oxc crates 直连）
│  └─ src/
│     ├─ main.rs                  #   CLI 参数（--root/--concurrency）+ 编排 + 图后处理
│     ├─ protocol.rs              #   JSON Lines 协议 DTO / emit / fatal
│     ├─ analyze.rs               #   单文件分析驱动 + 诊断整形
│     ├─ context.rs               #   FileContext / LineMap（IR 消费面）
│     ├─ taint/                   #   taint 引擎能力（mod/state/resolve/eval，不含规则 id）
│     ├─ rules/                   #   规则层：mod.rs（EngineRule/registry）+ 单规则一文件 + tests.rs
│     └─ analysis/                #   通用分析：arch.rs / graph.rs / pkgexports.rs
├─ fixtures/                      # 规则用例契约（断言依赖行/列布局——禁止格式化此目录；首行 // @ts-nocheck 是 IDE 对故意坏代码的静音标记，勿删）
├─ lintsight.config.json          # 引擎自身 dogfood 配置（config-bridge 消费）
├─ docs/
│  ├─ assets/                     # README 资产（architecture.svg 双引擎架构图，源文件同目录维护）
│  ├─ requirements/               # 需求与总体技术设计（v0.x 版本化）
│  ├─ design/                     # 里程碑设计文档（design-m1-v0.1.md）
│  ├─ spikes/                     # spike/竖切验证报告（可验证证据）
│  ├─ upgrade/                    # 升级路线：v2.0/ 活跃计划（U1~U4），v1.0/ 归档（O1~O8）
│  ├─ review-remediation-v0.1.md  # 多维度 Review 修复/优化清单
│  └─ archive/todo.md             # 历史执行 Todo（M1~M3，已归档）
├─ corpus/                        # 回归语料库（M0 交付物，暂未建）
└─ .agents/skills/                # 工程技能（oxc-toolchain / rule-authoring / belos-street）
```

## 常用命令

```bash
bun install                 # 安装（bun.lock 提交，禁 npm/pnpm/yarn）
bun run test                # 全部 Bun 测试（先自动构建规则集产物；⚠️ 用 bun run test 而非裸 bun test——后者会扫到 corpus/ 里第三方库的测试）
bun run cli -- <paths>      # 扫描（exit: 0 无 error / 1 有 error / 2 运行错误）
bun run cli -- migrate --from eslint [--config <file>] [--output <lintsight.config.json>] [--mapping-report]  # ESLint 配置迁移报告（v1）
bun run lint                # dev-lint（按目录收窄到 packages+plugins，勿全仓扫——fixtures 是故意的坏代码）
bun run lint:fix
bun run format              # oxfmt（fixtures 已排除）
bun run test:rust           # Rust 引擎测试（cargo test --manifest-path crates/lintsight-engine/Cargo.toml）
bun run lint:rust           # Rust 门禁（cargo clippy --all-targets -- -D warnings）
bun run build:rules         # 规则源（packages/rules-core）聚合为自包含产物（bun test 已自动执行）
bun run build:binary        # 先 cargo build --release 引擎 + bun build --compile 单文件（产物 59MB，dist/ 已 gitignore）
bun run bench               # hyperfine 万行基准（--no-cache 冷扫；<10s 硬门禁 + 回退 >15% 拦截）
bun run corpus:sync         # 语料库同步（10 个锁定 tag 浅克隆到 corpus/repos/）
bun run corpus:check        # 语料库基线：全量扫描 + 双报率 0 断言 + 指纹级基线 diff（-- --save 重建基线）
bun run external:sync       # 按 manifest commit 拉取外部安全测试集（benchmarks/external/，不入库）
bun run external:bench -- --suite secbench,ossf-cve --limit 20  # 外部测试集运行（定时/手动，PR CI 隔离）
```

环境变量：`OXLINT_BIN` 显式指定 oxlint 可执行文件（平台 worker / CI 镜像场景）；`OXLINT_ENGINE_BIN` 显式指定深度引擎二进制（缺失/失败 fail-open 降级纯 M1）。

## 代码风格

- oxfmt：单引号 / 无分号 / 无尾逗号 / 2 空格 / 80 列 / LF（`.oxfmtrc.jsonc`）。
- oxlint dev-lint：correctness=error、suspicious=warn、perf=warn（`.oxlintrc.json`）；0 警告基线，新警告必须修复或显式豁免。
- ⚠️ **oxlint `ignorePatterns` 严格相对「配置文件所在目录」解析**（实测报错原文：`patterns are resolved within the config file's directory`，且 `..` 形态会被直接拒绝）——lintsight 生成的 oxlintrc 位于 `.lintsight-cache/`（比项目根深一层），故**任何项目根相对的用户 ignore 模式在 oxlint 侧都不可达**。`lintsight.config.json` 的 `ignore` / 内置默认忽略 / 打包产物启发式一律由 pipeline 侧过滤执行（`packages/lintsight-cli/src/pipeline.ts`）；不要往生成配置里写 ignorePatterns。

## 开发纪律

- **写规则前必读** `.agents/skills/rule-authoring`（用例先行 → meta 完备 → 语料库门禁 → 注册表登记）。
  - JS 规则：`packages/rules-core/src/rules/<rule>.js` + fixture + 注册表；
  - Rust 引擎规则：`crates/lintsight-engine/src/rules/` 下按域放单文件（taint 规则放 `rules/taint/<rule>.rs` 并登记到 `rules/taint/mod.rs`），能力算法放 `taint/`/`analysis/` 不写规则 id；行为测试放 `rules/tests.rs`（或对应模块子目录），登记后 `registry.test.ts` 会递归扫描源码自动校验。
- **动 oxlint 配置 / spike / 升级前必读** `.agents/skills/oxc-toolchain`。
- **写码 / review / 写文档前**参考 `.agents/skills/belos-street`。
- spike 任务必须产出可验证证据（`docs/spikes/` 报告）才算完成。
- 文档版本化：requirements-v0.x.md / design-*-v0.x.md 带修订记录；决策记录（DR）必须含备选与否决理由。
- fixtures 是规则的用例契约：改实现不改用例 = 没改对；放宽断言必须在 PR 说明。
- 报告 golden file：`packages/lintsight-cli/test/__golden__/report-v5.json`（契约 v5 / O1c 跨文件 PathEvent.file + O2 baseline + O4 双指纹）——报告 schema 或规则面变化的 diff 即评审信号；重新生成：删除该文件重跑 `bun test`。
- ⚠️ **Bun workspaces 链接坑**：member 的 package.json 依赖变更后 `bun install` 可能不重建链接（报 no changes 但模块找不到）——删除该 member 的 `node_modules/` 再 `bun install`。
- 提交前全绿：`bun run format && bun run lint && bun run test`，以及 Rust 侧 `cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check && bun run lint:rust && bun run test:rust`。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/requirements/requirements-v0.2.md](docs/requirements/requirements-v0.2.md) | 总体技术设计（选型/架构/里程碑/风险） |
| [docs/design/design-m1-v0.1.md](docs/design/design-m1-v0.1.md) | M1 实现设计（M1-DR1~7 决策、S1~S7 切片） |
| [docs/design/p0-rules-proposal-v0.1.md](docs/design/p0-rules-proposal-v0.1.md) | P0 规则清单提案（差异化 24+1 条，CWE/OWASP 映射，待评审） |
| [docs/design/design-m2-v0.1.md](docs/design/design-m2-v0.1.md) | M2 实现设计（sidecar 协议/taint 模型/M2-DR1~5，待评审） |
| [docs/design/rule-sdk-rfc-v0.1.md](docs/design/rule-sdk-rfc-v0.1.md) | rule-sdk 接口 RFC（T1.0a，待评审） |
| [docs/design/fingerprint-v2-v0.1.md](docs/design/fingerprint-v2-v0.1.md) | O4 指纹 v2 设计（候选 A 上下文指纹/字段名/稳定性实验/迁移） |
| [docs/design/sarif-compliance-v0.1.md](docs/design/sarif-compliance-v0.1.md) | O3 本地 SARIF 2.1.0 合规（官方 schema vendor/校验器/URI 编码/元数据） |
| [docs/design/robustness-testing-v0.1.md](docs/design/robustness-testing-v0.1.md) | O5 鲁棒性测试（JSONC 属性/协议加固/Rust 边界/smoke） |
| [docs/design/baseline-v0.1.md](docs/design/baseline-v0.1.md) | O2 本地 baseline 过滤（格式/CLI/缓存/SARIF 抑制；实现时契约 v4，O1c 后当前 v5） |
| [docs/design/platform-protocol-v0.1.md](docs/design/platform-protocol-v0.1.md) | 平台对接协议参考草案（消费方 backlog） |
| [docs/design/design-m4-v0.1.md](docs/design/design-m4-v0.1.md) | O1c/M4 跨过程跨文件 taint（摘要不动点/0-CFA/契约 v5 PathEvent.file） |
| [docs/design/scan-scope-v0.1.md](docs/design/scan-scope-v0.1.md) | O7 扫描面治理（`.gitignore` 语义/优先级/目录剪枝/外部路径/去重/symlink） |
| [docs/release-runbook.md](docs/release-runbook.md) | O8 发布产物命名/构建/校验/下载验收 runbook |
| [docs/spikes/nfr-1-performance-v0.1.md](docs/spikes/nfr-1-performance-v0.1.md) | O6 NFR-1 性能报告（冷扫/warm/并发/import-heavy/真实子集/回调索引） |
| [docs/spikes/vertical-slice-m1.md](docs/spikes/vertical-slice-m1.md) | 竖切验证报告（技术可行性实证 + oxlint 行为实测） |
| [docs/spikes/oxc-crate-poc.md](docs/spikes/oxc-crate-poc.md) | spike ①：oxc crate 直连 PoC（M2 路线验证，性能/内存/CFG 实测） |
| [docs/spikes/tsgolint-spike3.md](docs/spikes/tsgolint-spike3.md) | spike ③：tsgolint 类型感知实测（跑通性/兼容坑/no-misused-promises/sourceCode 能力） |
| [docs/spikes/taint-poc-spike5.md](docs/spikes/taint-poc-spike5.md) | spike ⑤：taint 竖切预演（CFG worklist 传播模型/sanitizer/不动点） |
| [docs/spikes/taint-models-v0.1.md](docs/spikes/taint-models-v0.1.md) | O1b taint 模型依据（字段敏感/局部函数/sanitizer/JSX DOM 模型与语料归因） |
| [docs/spikes/type-aware-taint-v0.1.md](docs/spikes/type-aware-taint-v0.1.md) | O1b type-aware taint spike（结论：不自研，走 oxlint `--type-aware`） |
| [docs/spikes/interproc-taint-v0.1.md](docs/spikes/interproc-taint-v0.1.md) | O1c 跨过程/跨文件 taint 实现证据（TP/FP/协议/语料/bench） |
| [benchmarks/README.md](benchmarks/README.md) | 外部安全/规则测试集（SecBench.js / OpenSSF CVE / BugsJS / CodeQL / Semgrep；与 PR CI 隔离） |
| [docs/upgrade/v2.0/README.md](docs/upgrade/v2.0/README.md) | 当前活跃升级路线 v2.0（U1~U4：分析深度/规则精度/评测/base 工程） |
| [docs/upgrade/v1.0/README.md](docs/upgrade/v1.0/README.md) | v1.0 升级路线归档（O1~O8，已完成/历史） |
| [docs/review-remediation-v0.1.md](docs/review-remediation-v0.1.md) | 多维度 Review 修复与优化清单（R1~R6 已落地 + 后续路线） |
| [docs/archive/todo.md](docs/archive/todo.md) | 历史执行 Todo（M1~M3，已归档） |
| [docs/assets/architecture.svg](docs/assets/architecture.svg) | README 双引擎架构图（SVG 源文件） |
