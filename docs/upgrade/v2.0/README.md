# lintsight · v2.0 升级路线

> 日期：2027-01-02 · 基线：`main@0904267`（v1.0.0 发布后外部 benchmark 归因修复）
> 输入：v1.0.0 交付基线、`docs/upgrade/v1.0/` 收口记录、[`inputs/external-benchmark-optimization-plan.md`](inputs/external-benchmark-optimization-plan.md)（历史输入）、[`inputs/external-benchmark-report-v1.0.md`](inputs/external-benchmark-report-v1.0.md)（历史输入）、[`baselines/phase1-summary.json`](baselines/phase1-summary.json)（当前冻结基线摘要）与本地原始报告 `dist/external-bench/report-phase1.json`
> 目标：在**不扩张平台范围**的前提下，把 lintsight 从“工程成熟度高于分析深度的轻量引擎”推进为**轻量、工程级、高性能、可持续迭代、分析能力中档偏上的 JS/TS 静态安全分析引擎**，在 JS/TS 安全规则面、基础跨函数数据流、guard/sanitizer 精度与评测工程上达到可对标社区主流开源方案实用的水平。

## 1. 2.0 定位

### 1.1 要成为什么

- **轻量工程级**：单二进制/单 CLI 交付，JSON/text/SARIF 输出；无服务端依赖、无平台功能、无可观测性平台耦合。
- **高性能**：保持 Rust 引擎百万 LOC/s 量级与 CLI 低延迟；新增能力必须有预算、基准和回退门禁。
- **中档偏上分析能力**：语法规则 + 字段/路径敏感 taint + 跨过程/跨文件摘要 + guard/sanitizer 建模 + 可配置的库入口 mode；在 JS/TS 安全领域覆盖社区开源 Semgrep/CodeQL JS 规则集中最常见的安全类目。
- **可持续迭代**：规则生命周期、契约版本、语料/外部 benchmark/真实精度审计、对比工具形成闭环；新增规则/能力可被门禁验证，不靠肉眼判断。

### 1.2 不做什么（范围边界）

严格沿用 `AGENTS.md` 的范围边界：

- 不做平台上传/托管/账号/控制台/LSP/IDE 插件/服务化 API。
- 不做多语言（仍聚焦 JS/TS/JSX/TSX/Vue SFC）；不重写 parser（继续 oxc/oxlint + oxlint JS Plugins）；type-aware 仍映射 `--type-aware`，不自行实现。
- 不做完整 CodeQL 查询语言/全语义平台；2.0 的“追上社区开源能力”定义为：**JS/TS 安全规则实用覆盖、跨函数 taint 可用性、guard/sanitizer 精度、SARIF/CI 工程体验、性能与可评测性对标社区主流开源 SAST 的 JS/TS 子集**，不是全功能替代 CodeQL。
- 不为了指标堆规则；每条新规则必须带 fixture、`falsePositives`、语料复核、外部 benchmark 归因和性能预算。

## 2. 当前基线（`0904267`）

### 2.1 能力与工程质量基线

| 维度 | 当前状态 |
| --- | --- |
| 规则面 | 自有规则 38 条（JS 轨道 27 + Rust 引擎 11）+ oxlint 内置规则面 865+ |
| 测试 | Bun `280 pass / 0 fail`；Rust 116 tests；golden `report-v5.json`、SARIF/SARIF 回归、robustness smoke |
| 语料基线 | 10 个真实仓库 + React 样本：9132 文件 / 4178 诊断；双报率 0；juice-shop recall 17 |
| 性能 | Rust 引擎约 1M LOC/s；CLI 冷扫 ~230ms（相对基线门禁 `max(20%, 8ms)` 内）；warm ~83ms |
| 输出契约 | JSON contract v5、SARIF 2.1.0、baseline 过滤、fingerprint v2、SARIF 官方 schema 校验 |
| CI 隔离 | PR CI 只跑单测/bench/corpus；外部测试集（SecBench/OSSF/BugsJS/CodeQL/Semgrep）独立定时/手动工作流 |

> 性能口径说明：根 `README.md` 的 **1.46M LOC/s** 是历史某次 `bun run bench` 引擎直测读数，NFR-1 报告同口径约 **950k LOC/s**；本计划采用更保守的 **~1M LOC/s** 作为跨机器/跨批次规划基线，2.0 验收下限为 **≥800k LOC/s** 且以 `bun run bench` 相对门禁为准，不要求复现某次绝对峰值。

### 2.2 外部 benchmark 基线

受控冻结快照见 [`baselines/phase1-summary.json`](baselines/phase1-summary.json) 与 [`baselines/phase1-summary.md`](baselines/phase1-summary.md)（来自全量 `limit=0` 的本地 `dist/external-bench/report-phase1.json`，SHA-256 `485195a1…892f3a`）：

| suite | 当前结果 |
| --- | --- |
| `secbench` | scanned 536；mappedNear **250/536（46.6%）**；noiseOnly 35、sinkMissing 30、unavailable 6 |
| — path-traversal | 129/165（78.2%） |
| — command-injection | 80/96（83.3%） |
| — code-injection | 26/31（83.9%） |
| — redos | **15/77（19.5%）** |
| — prototype-pollution | **0/167（0%）** |
| `ossf-cve` | preMappedNear **47/197（23.9%）**；preMappedFileHits 66；unmapped 32；postMappedNear 14 |
| — post 分流 | true-fp 0 / guard-unrecognized 6 / residual-risk 3 / syntax-ban-expected 5 / unclassified 0 |
| `bugjs` | 3058 诊断 / parseErrors 0；fs 32、redos 25、no-non-literal-require 188、floating-promise 24 等残余噪音 |
| `codeql-js` | 8758 诊断 / parseErrors 169（夹具自身非法语法/重复声明为主） |
| `semgrep-rules` | 952 诊断 / parseErrors 66（夹具自身非法语法） |

### 2.3 能力短板 → v2.0 工作流映射

| 短板 | 对应工作流 |
| --- | --- |
| taint source/sink 表硬编码且覆盖不均（如 path-traversal source 仅 `fs.readdirSync`），库函数参数入口不可见；taint 在 SecBench/OSSF 库级 CVE 失声 | [U1 分析深度与 taint](u1-analysis-depth-and-taint.md) |
| prototype-pollution 0/167；ReDoS 19.5%；XSS/path/command 仍有覆盖缺口 | [U1](u1-analysis-depth-and-taint.md)、[U2 规则精度与覆盖](u2-rule-precision-and-coverage.md) |
| guard/sanitizer 靠单条规则启发式，跨规则/跨语言模型不统一；规则缺分层与噪音预算 | [U1.3](u1-analysis-depth-and-taint.md#u13-guardsanitizer-建模)、[U2.5](u2-rule-precision-and-coverage.md#u25-真实代码噪音治理与规则分层) |
| 外部 benchmark 只看数值，缺少对比/丢失 case/真实精度审计 | [U3 评测与 benchmark](u3-evaluation-and-benchmark.md) |
| JS 规则各自维护 CJS/ESM 绑定解析；报告位置（定义行 vs 使用行）语义不统一 | [U4 工程基础](u4-engineering-foundations.md) |
| 性能/规模/契约回归需长期制度化 | [U4](u4-engineering-foundations.md) |

## 3. v2.0 目标指标与门禁

> 冻结基线：[`baselines/phase1-summary.json`](baselines/phase1-summary.json) / [`.md`](baselines/phase1-summary.md)（commit `0904267`，`report-phase1.json` SHA-256 `485195a10995f0f851e65c23f0819d46ac197270ed668d9693c8778ee5892f3a`；`dist/` 不入库，原始报告按 pinned manifest 复现）。

> 原则：外部 benchmark 指标用于趋势与回归，不替代真实精度审计；所有指标必须同时满足护栏，禁止用牺牲精度/性能换召回。

| 指标 | 当前基线 | v2.0 目标 | 护栏 |
| --- | --- | --- | --- |
| SecBench mappedRuleNearHits | 250/536（46.6%） | **≥53%（≥285/536）**；≥55% 仅列为 stretch（不属 2.0 硬目标） | 硬底线不低于 250；noise-only 不计命中；sinkMissing 不增加；目标拆解见 §3.1 |
| SecBench prototype-pollution | 0/167 | **≥25/167（≈15%）**（阶段 2 首达；冲刺 ≥40） | 不新增 BugsJS/语料误报簇 |
| SecBench redos | 15/77 | **≥25/77（≈32%）** | BugsJS `no-unsafe-regex` ≤25 或逐条人工复核 |
| SecBench path-traversal / command / code | 129 / 80 / 26 | 不低于当前；按 U1/U2 尽量提升 | 不因收紧/放宽安全启发式丢失旧命中；丢失清单必须逐条归因 |
| OSSF preMappedNear | 47/197（23.9%） | **≥30%（≥59/197）** | single-file-limit/unmapped 不计入召回分母；post true-fp 不上升 |
| OSSF post 分流 | 14 条：fp0 / guard6 / residual3 / syntax5 | 所有命中分类完整；**true-fp = 0**；guard-unrecognized 不增加或逐条说明 | 不为 residual-risk 降噪；syntax-ban-expected 单列 |
| 真实精度审计 | 未建立样本 | **≥200 条分层人工标注**；抽样框限定 `lintsight/* + lintsight-engine/*`，固定 seed/样本 ID；高置信规则 precision ≥85%（`TP/(TP+FP)`，`uncertain` 单列并报 `precision_worst`），低置信/advisory 单列 | rubric/`uncertain` 分母/双标仲裁落盘；不只看 corpus 总数 |
| 语料库 | 4178 诊断；双报率 0；recall 17 | 双报率 0；**recall ≥20**；漂移逐条归因 | 不新增未归类诊断簇 |
| BugsJS 噪音 | 3058 诊断；require 188、fs32、redos25 | 旧规则不新增噪音簇、parseErrors 0；`no-non-literal-require` **默认行为/severity 不变**，配置 `allow` + opt-in advisory 分组示例下验证 ≤100（见 U2.5） | 新增规则诊断单独列示；≤100 不是默认行为静默变更或全量硬 KPI |
| CodeQL/Semgrep parseErrors | 169 / 66 | 不高于基线；Vue TS SFC 0 | 新增 parse-error 必须分类（引擎/夹具） |
| 性能 | 引擎 ~1M LOC/s；CLI bench 门禁通过 | 引擎 ≥800k LOC/s（目标 1M）；CLI/冷/暖相对门禁通过；新增 10k 文件规模基准 | 任何回退阻断合入；无 O(n²) 热点 |
| 测试规模 | Bun 280 / Rust 116 | Bun ≥330 / Rust ≥140（随能力增长） | `bun run test`、Rust fmt/clippy/test、corpus、bench 全绿 |

### 3.1 目标拆解（去重口径）

**SecBench：250 → 285/536（+35，正式目标 ≥53%；≥55% 不在 2.0 硬验收内）**

| 类别 | 当前 | 2.0 目标 | 增量 | 来源 |
| --- | ---: | ---: | ---: | --- |
| path-traversal | 129/165 | ≥129（护栏） | 0 | U1.3/U1.6 guard 修复不丢旧命中；若提升按实绩计，不要求 |
| command-injection | 80/96 | ≥80（护栏） | 0 | U1.3/U2.3 保持 |
| code-injection | 26/31 | ≥26（护栏） | 0 | 保持 |
| redos | 15/77 | ≥25/77 | +10 | U2.1 ReDoS（阶段 1 先达到 ≥20/77） |
| prototype-pollution | 0/167 | ≥25/167 | +25 | U1.4 语法 + U1.1/U1.2 library-entry/engine |
| **合计** | **250/536** | **≥285/536（53.2%）** | **+35** | 各类别按 task 独立验收，不重复累计 |

**OSSF preMappedNear：47/197 → 59/197（+12，≈30%）**

> 注意：OSSF 单条 case 可带多 CWE 标签，因此下表同时列出两种口径：**primary**（每个 miss case 只归一个主类，合计 = 132 miss）与 **any-label**（按 case 携带的每个 CWE 标签分别计数，同 case 可计入多行，不可相加）；三处数字与 [`baselines/phase1-summary.json`](baselines/phase1-summary.json) 一致。**验收只按逐 case 去重后的 mappedNear 增量**（`external:compare` 输出 new hits case 列表）。

| 目标 CWE / 维度 | miss：primary（去重，合计 132） | miss：any-label（可重叠，不可相加） | 2.0 新增 mappedNear（去重） | 归属与去重约定 |
| --- | ---: | ---: | ---: | --- |
| CWE-079/79 XSS/HTML | 65 | 65（CWE-079） | **+4** | U2.2 规则/sanitizer 3 例 + U1.1 library-entry 1 例（**U2.2 不另计这 1 例**） |
| CWE-022/23 path | 19 | 19（CWE-022 19 / CWE-023 12，重叠） | **+3** | U1.3/U1.6 guard 2 例 + U1.1 library-entry 1 例（path source/sink 补齐为前置） |
| CWE-078 command | 5 | 27 | **+3** | U2.3 guard/白名单 2 例 + U1.1 library-entry 1 例 |
| CWE-730/400 ReDoS/resource | 24 | 46（CWE-400 46 / CWE-730 17，重叠） | **+2** | U2.1 ReDoS 2 例；受单文件限制的归 U3 context/标注，不硬凑 |
| 其他 CWE（020/074/089/094/327/338/502/601/918） | 19 | 见 JSON 完整 22 个标签统计 | +0（不计入硬目标） | U3 归为 out-of-scope / single-file-limit / 后续 backlog |
| **合计** | **132** | **335 标签次（不可相加）** | **+12 → 59/197（30%）** | 每条 case 在新增目标中只归一个 bucket；U1.1 的 OSSF 贡献固定为 3 例（不再另写 5~10 例 KPI） |

> 口径定义（与 `phase1-summary.json` 的 `cweCounting` 一致）：primary 规则 = `CWE-079 > CWE-730/400 > CWE-022/23 > CWE-078 > 其余取数值最小 CWE`，每个 miss case 只归一个 bucket（合计 132 = `miss` cases）；any-label = 统计每个 miss case 的 `cwes` 列表中各 CWE 出现次数，同一 case 可计入多个 CWE（总标签次 335，不可相加）；未单列的目标桶外标签（如 CWE-116/094/915）保留在 `missByCweAnyLabel` 作定位参考。

## 4. 工作流目录

| 文档 | 主题 | 优先级 | 主要交付 |
| --- | --- | --- | --- |
| [U1 分析深度与 taint](u1-analysis-depth-and-taint.md) | library-entry source、可配置 taint 模型、guard/sanitizer、原型污染深合并、engine checker 扩展、跨文件 guard | P0（战略） | 2.0 分析深度跃迁；让引擎从“语法辅助”变为“数据流可用” |
| [U2 规则精度与覆盖](u2-rule-precision-and-coverage.md) | ReDoS/XSS/path/command/prototype 规则升级；规则分层；真实代码噪音治理；规则库存 | P0/P1 | SecBench/OSSF 召回与精度目标；噪音预算 |
| [U3 评测与 benchmark](u3-evaluation-and-benchmark.md) | report compare 工具、OSSF 上下文/口径、post 分类数据化、真实精度审计、外部 CI 回归 | P0（阶段 0 前置） | 可持续评测闭环；防隐性回归 |
| [U4 工程基础](u4-engineering-foundations.md) | 共享 JS 绑定解析器、报告位置/relatedLocations 契约、性能与规模、规则生命周期/契约/发布 | P1 | 可持续迭代底座；契约 v6 评估 |

> 编号建议：后续任务可引用 `U1.1`、`U2.3` 等；v1.0 的 O1~O8 文档归档在 [`../v1.0/README.md`](../v1.0/README.md)。

## 5. 分阶段路线与出口

### 阶段 0：基线冻结与设计（约 1 周）

- [x] 冻结 `0904267` 作为 v2.0 基线，已落盘 [`baselines/phase1-summary.json`](baselines/phase1-summary.json) / [`phase1-summary.md`](baselines/phase1-summary.md)（含 commit/数据集 pin/命令/report SHA-256/suite·class·rule 指标；无第三方源码正文）；外部 benchmark 对比工具在阶段 0 补齐。
- [ ] 写三份 RFC（先设计后实现；逐项拍板后方可进入实现）：
  - `docs/design/taint-model-config-v0.1.md`（taint 唯一 schema/版本字段、profile/preset 与用户覆盖优先级、未知字段/冲突处理、benchmark per-suite 配置叠加；同时冻结规则 `options`/`allow` 与 opt-in `advisory` 分组 schema，服务 U2.5）；
  - `docs/design/library-entry-taint-v0.1.md`（导出函数识别、source 语义、`no-path-traversal` source/sink 补齐范围、FP 风险、benchmark 集成）；
  - `docs/design/report-location-semantics-v0.1.md`（定义/使用位置策略、指纹/baseline 迁移、relatedLocations 可行性与 2 人日 timebox；JS plugin 不支持则只固定位置策略、保持 v5，不阻塞 2.0）。
- [ ] 实现 `bun run external:compare` 对比工具 + 单测；建立真实精度审计抽样/标注模板。
- [ ] 出口：上述 RFC 评审通过；baseline 对比工具可用；现有门禁保持全绿。

### 阶段 1：规则精度/覆盖收口（约 2~3 周）

- [ ] U2：ReDoS 提升至 ≥20/77（阶段目标）→ 2.0 收口 ≥25/77；XSS 补充 jQuery/insertAdjacentHTML/DOMPurify 条件；path/command guard-aware 与允许模式复核；原型污染深合并语法规则第一阶段（目标 ≥25/167）；`no-unsafe-regex` 位置策略按 U4.2 RFC 执行。
- [ ] U3：OSSF post 分类数据化、unmapped 32 归类、OSSF 单文件限制标注；真实精度审计首批样本（≥100 条）。
- [ ] U2.5：规则分层/配置（confidence/severity/options/preset）与高噪音规则治理（`no-non-literal-require` 默认 severity/confidence 不变；`allow` + opt-in advisory 分组示例配置下 ≤100）。
- [ ] 出口：SecBench mappedNear ≥280/536（≥52%；ReDoS ≥20/77、prototype ≥25/167）；OSSF pre ≥25%；BugsJS 不新增噪音簇；corpus/双报/bench 全绿。

### 阶段 2：分析深度跃迁（约 3~4 周）

- [ ] U1.1：library-entry source mode（默认关闭，配置/preset 开启），覆盖 ESM/CJS/对象方法/原型方法导出函数；接入 SecBench/OSSF benchmark config。
- [ ] U1.2：可配置 taint 模型（source/sanitizer/sink 叠加 + 交叠/冲突校验）与 guard/sanitizer 模型统一；prototype-pollution deep-merge 引擎支持。
- [ ] U1.5：首批新 engine checker（从 backlog 选 2~3 条：如 `no-header-injection`、`no-sql-injection`/`no-nosql-injection`、`no-unsafe-deserialization` 中按 ROI 评审）。
- [ ] U4.1：共享 JS 绑定解析器落地并迁移 fs/child_process/regex/require 规则；U4.3 性能基准扩展。
- [ ] 出口：SecBench prototype ≥25/167、ReDoS ≥25/77、总 mapped ≥53%（≥285/536）；OSSF pre ≥30%（≥59/197，按 §3.1 CWE 拆解去重）；测试/性能门禁全绿。

### 阶段 3：深度加固与 2.0 发布（约 2~3 周）

- [ ] U3：OSSF 可选上下文拉取（目标目录/相邻依赖）与 `single-file-limit` miss 复测；post guard 误报清零或逐条分类；真实精度审计 ≥200 样本并达成高置信 precision 目标。
- [ ] U1.6：跨文件 helper/guard 摘要追踪（如 `getFileNameFromUrl`、`allowPath` 类）与递归 guard 安全判定；引擎字段路径/sanitizer 精度补强。
- [ ] U2.5/U4：残余噪音治理复核；报告位置策略按 RFC 落地（JS plugin 不支持 relatedLocations 时只改位置策略、保持 v5；engine 侧 v6 仅在明确立项时实施并同步 golden/SARIF/缓存测试）。
- [ ] 端到端验收：全部质量门禁、外部全量 bench、真实精度报告、性能/规模报告落盘；发布 v2.0 说明与迁移指南（保持 v1 CPU 规则/输出向后兼容）。
- [ ] 出口：第 3 节全部目标达成或显式记录偏差与理由；无未归因 corpus 漂移；无平台功能越界。

> 预估总投入：**约 62~91 人日**（U1 25~35 + U2 15~22 + U3 12~18 + U4 10~16 直接相加，不含平台/多语言/IDE；部分任务可并行，关键路径约 50~70 人日）。各阶段必须完整通过最低验证流程。

## 6. 最低验证流程（所有改动）

```bash
bun run format:check
bun run lint
bun run test
cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check
bun run lint:rust
bun run test:rust
bun run corpus:check
bun run bench
bun run robustness:smoke
# 涉及规则/引擎/评测口径：
bun run external:bench -- --suite secbench,ossf-cve --limit 0 --out dist/external-bench/report-next.json
bun run external:compare -- --base dist/external-bench/report-phase1.json --head dist/external-bench/report-next.json
```

规则/分析面变更必须同步：registry、`falsePositives`、fixtures、golden（契约变更时）、corpus 基线归因、外部 benchmark 对比、文档。

## 7. 风险总表

| 风险 | 应对 |
| --- | --- |
| 追指标导致规则过拟合（按包名/基准特判） | 禁止按包名/CVE 特判；每个新特征必须有通用 fixture + 真实精度审计 + 独立样本；外部指标与真实精度联合门禁 |
| library-entry 模式放大误报 | 默认关闭；仅配置/preset 开启；先 corpus/BugsJS 开关对照，再纳入 SecBench/OSSF 报告；输出模式标记 |
| taint 配置破坏默认确定性/性能 | 先 RFC；模型注册表校验、交叠检查、确定性排序；默认只读 builtin；配置解析失败 exit 2；bench 门禁 |
| 跨文件上下文拉取造成外部 workflow 超时/网络不稳定 | 缓存、limit、超时；仅 external workflow 可选开启；失败降级为单文件并标记 `single-file-limit` |
| 报告契约/relatedLocations 破坏消费者 | 契约 v6 仅显式评审后推进；SARIF/JSON/golden 同步；保留 v1 字段语义；oxlint plugin 能力先 spike 再决定 |
| 性能回退（新规则/guard/taint 开销） | 新能必须提前测；引擎 ≥800k LOC/s 与 bench 相对门禁；热点 profile；避免每次全 AST 遍历（快路径） |
| 噪音治理削弱安全默认语义 | 规则 ID/message 稳定；用 options/preset/confidence/severity 分层，不轻易改默认 severity；变更走 breaking review |

## 8. 关键原则回顾

1. **范围边界不动**：只做引擎与 JSON/text/SARIF，平台消费方自行集成。
2. **语法规则仍守铁律**：不自建 Node 内核/parser；规则只依赖 ESLint 兼容 API / SDK；type-aware 仍走 oxlint tsgolint。
3. **证据驱动**：每个能力/规则都有 fixture、真实语料、外部 benchmark、精度审计和性能证据；没有指标证据不宣称“追上社区”。
4. **先测量后优化**：先建对比工具/样本/基准，再做规则与 taint 扩展。
5. **可持续迭代优先于一次性堆功能**：共享基础、契约、门禁、文档与回归自动化是 2.0 的一等交付物。
