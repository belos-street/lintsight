# U3 · 评测与 benchmark

> 优先级：P0（先建评测基础设施） · 预估：12~18 人日 · 依赖：无（可与 U1/U2 并行）

## 1. 现状与目标

现状：外部 benchmark 脚本与定时 workflow 已接入，但：
- 只能看全量 JSON，没有“两次 report 对比/丢失 case/新增噪音”工具；
- OSSF 只拉单文件，跨文件 helper/guard/sanitizer 不可见被混入 miss；
- post 分类只存在于代码 map + report 字段，缺少可审计的标注数据/验收门禁；
- 没有真实业务诊断的人工精度标注集，无法对外声称高精度。

目标：建立**可重复、可对比、可审计、防过拟合**的评测体系，让 2.0 的召回/精度提升有证据、回归可发现。

## 2. 工作项

### U3.1 报告对比工具 `external:compare`

- 新增 `scripts/external-bench-compare.ts` + 纯函数库（可单测）：
  - 输入 `--base <report.json> --head <report.json>`，支持 `--format md|json`、`--out`；
  - 按 suite / class / rule 输出指标差异（mappedNear、fileHits、noiseOnly、miss、sinkMissing、post 分类计数等）；
  - 基线元数据单一来源：[`baselines/phase1-summary.json`](baselines/phase1-summary.json) 记录 commit/hash/冻结指标，脚本不复制固定数字；逐 case diff 仍读 raw report，二者不一致时以基线摘要的 report hash 校验为准；
  - 列出 **lost cases**（旧 `hit-mapped` → 新 miss/noise-only）、**new hits**、**new noise-only**、post 分类变化；对 SecBench 输出丢失 case 的 className/package/sink/规则；
  - **回归判定抽成纯函数**（如 `judgeRegression(base, head, thresholds)` → `{ regression: boolean, violations: [{suite, metric, base, head, threshold, message}] }`），输入输出只含纯数据、不读文件/不写输出/不依赖时间；CLI 退出码只由该纯函数结果决定；
  - 退出码：默认仅报告（0）；`--fail-on-regression` 可选用于定时/发布门禁（总 mapped 下降、lost case、noise 增长或指定护栏破坏 → 非 0）；`--fail-on-regression` 的阈值/规则以 JSON 配置或内置文档化常量提供；
  - 新增 `package.json: external:compare`，并在 `benchmarks/README.md` 记录。
- 单测：纯函数单测覆盖回归/非回归边界（总 mapped 持平/下降、noise-only 增加、post true-fp 变非 0、空 diff、缺失 suite/字段的容错），以及最小 report JSON 验证 lost/new/noise/post 分类差异、排序确定性。
- 用途：每次规则/引擎改动后对比 `report-phase1.json` / 上次全量报告；外部定时 workflow 上传 `report.json + compare.md` artifact（不进入 PR CI）。

### U3.2 外部 benchmark runner 口径增强

- 保持隔离：外部数据集与脚本不进入 PR CI；`benchmarks/external/` 始终 gitignore。
- OSSF：
  - `single-file-limit` / `unsupported` / `unavailable` / `unmapped` 分别计数，不混入召回分母；`out-of-scope` 对确实无对应规则的 32 例做显式分类；
  - 可选 `--ossf-context`（或 manifest 配置）：按 CVE 的 repo/commit 拉取目标文件所在目录（限深度/文件数，缓存到 `.cache`）以覆盖跨文件 helper/sanitizer；网络失败/超限降级单文件并标记；报告中区分单文件模式与上下文模式指标；
  - post 分类数据化（**唯一数据源 JSON**）：将 `OSSF_POST_CLASSIFICATIONS` 从 TS 代码 map 迁移到受版本控制的 `benchmarks/labels/ossf-post.json`；runner（`external-bench-lib.ts`）只从该 JSON 读取，不再保留第二份硬编码 map（或构建时从 JSON 生成且单测断言无重复副本）；JSON 只存 case id/路径/规则/classification/短 reason，不含第三方源码正文；要求每个 `mappedNearHit` 必有 classification；`unclassified` 非 0 时报告级警告（或 `--strict-post` 门禁），禁止静默；
  - post 分类计数保持：true-fp / guard-unrecognized / residual-risk / syntax-ban-expected / unclassified；禁止 suppression residual-risk；分类变更必须修改 JSON 并在 git history 可审计；
  - OSSF 目标拆解按 [README §3.1](README.md#31-目标拆解去重口径) 的逐 case 去重口径验收，不把多标签 CWE miss 相加。
- SecBench：
  - 保留 `sink-file-missing`、`sinkPathRemapped`、`noise-only`、`sinkNearHits`（参考）分列；
  - 报告/对比中加入 `mappedRuleFileHits` 与 `mappedRuleNearHits` 差异，便于定位定义行/使用行位置问题；不得把 file-hit 直接算作 near；
  - 维持与 npm registry/npmmirror 缓存及 sink basename 回退逻辑，确保可复现。
- BugsJS：
  - 增加唯一文件/行视角（同时保留 buggy/fixed 成对总览），避免重复快照放大噪音判断；
  - 按规则汇总 top noise 并标记需人工复核的新增簇。
- 验收：对比工具单测覆盖；外部全量报告字段稳定；`report-phase1` 与新报告对比无未解释异常；workflow 仍隔离 PR CI。

### U3.3 真实精度审计（关键新增）

目标：补齐“语料诊断面基线不等于精度”的空白，建立可持续的真实代码精度样本。

- 抽样框与可复现设计：
  - **抽样框限定为自有规则** `lintsight/*` 与 `lintsight-engine/*`（security/correctness 类诊断）——这是 2.0 自有规则精度承诺的范围；oxlint 内置安全/correctness 规则如要审计，作为独立 stratum 单列，不与自有规则混算；
  - 从 corpus 10 个真实项目 + React 样本中按 `ruleId × project` 分层抽取；生成脚本固定随机种子（如 `seed: 20270102`），样本 ID = `sha256(project + relativePath + ruleId + line + messageHash)` 截断，保证重跑/抽样顺序稳定可复现；
  - 抽样参数（seed、frame 规则前缀白名单、样本量、版本）落盘 `corpus/labels/precision-audit-config.json`；抽样结果 ID 列表落盘，标注文件只存 ID/项目相对路径/规则/行号/标签/短理由，不含第三方源码；
  - 首期 ≥200 条人工标注（v2.0 期间扩展到 ≥300）；每个自有规则至少覆盖其真实诊断样本，样本不足的规则标注覆盖率并单列；低置信/advisory 规则单独分层，不与高置信规则混算；
  - 任何新增规则或显著行为变更必须额外抽样 ≥10 条真实诊断并记录标签。
- 标注 rubric（统一书面定义，标注前冻结）：
  - `TP`：按规则文档声明的风险语义，真实存在可被攻击者/外部输入触发的风险，或明确需要修复的缺陷；
  - `FP`：规则触发条件成立但实际不构成该风险（如安全 guard 已覆盖、静态常量、非外部输入、测试/示例代码误判且未豁免）；
  - `acceptable`：风险成立但受上下文限制/低影响/预期用法，团队接受不修（如受控动态加载、沙箱预期用途）；
  - `uncertain`：缺少上下文、跨文件/类型信息不足，标注者无法在 5 分钟内判定；禁止用 `uncertain` 代替明显 FP；
  - 每条标签附 ≤200 字理由与可选代码形态关键词（不贴源码）；抽样复核：≥10% 二次标注，分歧通过仲裁记录，仲裁规则写入报告。
- `uncertain` 与分母口径：
  - 主指标 `precision = TP / (TP + FP)`（`uncertain` 不进主分母，但必须同时报告 `uncertain` 绝对数与 `uncertain / 总样本` 比例；若 `uncertain` > 总样本 10%，该规则/批次的精度结论标记为“样本不足”，需扩样或补充上下文后重标）；
  - 同时报告保守下界 `precision_worst = TP / (TP + FP + uncertain)` 与 `acceptable_rate = (TP + acceptable) / (TP + FP + acceptable)`，防止用 `uncertain` 稀释误报；
  - 低置信/advisory 规则单独统计，不与高置信规则合并；
  - 指标与结论以 `precision` 为主、`precision_worst` 与 `uncertain` 比例公开；高置信规则门槛为 `precision ≥85%` 且 `acceptable_rate ≥90%` 且 `uncertain ≤10%`；
  - 误差高于阈值的规则降级/加选项/文档化，并回流 U2。
- 数据与工具：
  - 汇总报告 `docs/quality/precision-audit-v2.0.md` + 受控标注文件 `corpus/labels/precision-audit-v1.json`（仅静态路径/规则/标签，不含源码）；
  - `scripts/precision-audit.ts` 读取 config + labels 计算 per-rule / per-severity 的 TP/FP/acceptable/uncertain、precision、precision_worst、acceptable_rate 与需复核规则列表；
  - 审计样本不进入 PR CI 自动门禁（避免大盘慢/标注不可自动）；发布/里程碑前跑并记录结论。
- 验收：完成首期 ≥200 条标注并落盘报告（含 seed、样本 ID、rubric、uncertain 比例）；识别出 ≥2 个可修复误报簇/规则并回流 U2；外部 benchmark 指标与真实精度审计无相反趋势。

### U3.4 外部指标验收与反过拟合

- 发布前固定跑全量 5 suite：SecBench/OSSF 目标达标、BugsJS/Corpus 噪音不回归、CodeQL/Semgrep parseErrors 不上升。
- 防过拟合规则：
  - 禁止在规则中按 package name / CVE id / 特定文件名特判；
  - 外部新增推理需人工复核后进入通用规则/guard 模型；
  - 新增 benchmark case 命中需同时落在真实精度审计样本或至少独立 fixture 中验证；
  - 外部指标（proxy）与真实精度审计冲突时以真实精度为准并记录偏离原因。

### U3.5 测试与 CI 编排

- CI 常规 workflow 不变（不抓外部数据）；外部 workflow 保持定时/手动触发：
  - 阶段 0 先落 `external:compare`；后续可在定时任务中上传 `report.json` + `compare.md` 并保留 artifact；
  - 可选 `--fail-on-regression` 仅用于外部定时/发布门禁，需连续基线稳定后开启；
  - 外部数据/缓存不提交仓库，报告摘要/标注文件提交需注意无第三方源码内容。
- 验收：外部 workflow 绿灯且下载 artifact 可复现对比；PR CI 时长不增加。

## 3. 验收标准

- `external:compare` 可用且有单测；对比报告能解释每次召回/噪音变化；
- OSSF post 全部 `mappedNearHit` 有分类，true-fp=0；unmapped 32 有 out-of-scope/映射归因；
- 真实精度审计首期 ≥200 条完成，高置信规则 precision ≥85%、可接受率 ≥90%；
- 外部 benchmark 目标：SecBench mapped≥53%（≥285/536）、prototype≥25/167、redos≥25/77、OSSF pre≥30%（≥59/197，按 README §3.1 去重拆解）、post true-fp=0；BugsJS/corpus 噪音达标；CI 隔离不破坏。

## 4. 风险

- 抽样偏差/标注主观性：冻结书面 rubric，固定 seed/样本 ID/抽样框，≥10% 双标仲裁，报告 uncertain 比例与 precision_worst；关键指标采用口径说明而非单一数字。
- 外部数据集/网络波动：缓存、timeout、SOFT skip 标记；context 模式可选、失败降级且报告区分。
- 过度优化 proxy 指标：反过拟合规则 + 真实精度审计双门禁；禁止包名/CVE 特判。
- 标注文件泄漏第三方源码：标注只存指纹/路径/规则/标签/短结论，不提交外部仓库文件正文。
