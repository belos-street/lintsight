# U4 · 工程基础

> 优先级：P1 · 预估：10~16 人日 · 依赖：无（与 U1/U2/U3 并行）

## 1. 目标

让 2.0 的分析能力**可持续迭代**：共享基础组件、统一位置/契约语义、性能预算、规则生命周期与发布工程化；避免每条规则/每次补丁都复制绑定解析、位置口径和测试脚本。

## 2. 工作项

### U4.1 共享 JS 绑定解析器（规则 SDK 层）

**问题**：`no-child-process-nonliteral`、`no-non-literal-fs-filename`、`no-non-literal-require`、`no-unsafe-regex` 等各自维护 ESM/CJS import/require/别名/解构/成员匹配逻辑，行为漂移且重复 bug（SecBench 漏报曾来自 CJS 别名缺口）。

**方案**
- 在 `packages/rules-core/src/lib/` 新增共享 helper（规则打包为单文件，不引入运行时依赖）：
  - `collectModuleBindings(program)`：解析 `import default/named/namespace`、`require('module')`、解构 rename、链式 `require('x').method`、局部别名；
  - `resolveCall(callee, bindings)`：识别模块/全局 API/成员调用（如 `cp.exec`、`fs.readFileSync`、`new RegExp`）；
  - `resolveAssignmentTarget(node)` / `collectMemberAliases`（对象属性/成员赋值，用于 regex/member tracking）；
  - 统一处理 TS 包装表达式（`TSAsExpression`/`NonNull`/`ChainExpression`）、属性字面量/标识符 key；
- 遵守铁律 2：只消费 Rule SDK/ESTree 兼容节点字段（`type/name/property/parent` 等），不依赖 oxc 内部 AST 类型；不在规则里新建 parser；
- 迁移：
  - **迁移前先落 parity fixture**：为每条待迁移规则准备覆盖 ESM/CJS import/require/解构 rename/链式成员/全局 API/TS 包装/遮蔽/动态 require 的固定样例集，并记录迁移前基线的诊断输出（ruleId/file/line/column/message 逐条一致）；迁移后 parity 输出必须 byte-identical（只允许显式评审的 bug 修复差异），作为 PR 门禁；
  - `no-child-process-nonliteral`、`no-non-literal-fs-filename` 优先迁移；`no-unsafe-regex` 成员/变量追踪复用；后续新增规则默认复用；
  - 保持规则输出的位置/消息/规则行为不变；迁移 PR 用 parity fixture + corpus + 外部 benchmark 对比；
- 测试与性能：
  - helper 单测覆盖 ESM/CJS/别名/解构/遮蔽/动态 require 保守边界；
  - **保留 Program 级快路径**：节点访问前按 `Program` 一次性收集/缓存绑定信息，无相关 import/require/keyword 时 O(1) 跳过、不新增全 AST 二次遍历；helper 预扫描结果按文件缓存一次，禁止每节点重算；
  - bench 前后对比必须通过现有 CLI/engine 相对门禁，并在 PR 记录共享 helper 引入的额外耗时。
- 验收：迁移前 parity fixture 基线建立且迁移后全绿；BugsJS/corpus 逐条无未归因漂移；bench 无回退；规则间不再各自实现同类 alias 逻辑。

### U4.2 报告位置语义与 relatedLocations（契约 v6 评估）

**问题**：`no-unsafe-regex` 等规则在定义行/使用行位置之间摇摆，外部 benchmark near/file-hit 差异、消费者定位体验不一致；JS plugin 报告能否携带 relatedLocations 需先 spike 验证。

**方案（先 RFC `docs/design/report-location-semantics-v0.1.md`）**
- 定义统一位置策略：
  - **使用/ sink 规则**（`no-unsafe-regex` 使用行、`no-innerhtml-assignment` 赋值行、taint sink）：主位置为使用/赋值行；
  - **定义/声明规则**（未使用变量、纯字面量特征、导出 API 参数模式）：主位置为定义/声明行；
  - 对“定义-使用分离且都有解释价值”的诊断，若可行则附带 `relatedLocations`（定义、使用、source/sink 证据）；不可行则规则文档固定位置策略并在 benchmark 以 fileHit 单列。
- 契约评估（**timebox 2 人日**）：
  - 先以 spike 验证 oxlint JS Plugin JSON 输出是否能透传 `relatedLocations` 等额外字段；**若不支持（预期结论），JS 侧明确只改/固定位置策略 + benchmark fileHit 指标，不新增字段、不升契约版本、保持 v5**；不得为了给 JS 插件补 `relatedLocations` 而升级契约；
  - Rust engine 诊断已有 `pathEvents`，可评估在 diagnostic 上增加 `relatedLocations`（或复用 SARIF `relatedLocations` 映射）；即使 engine 支持，也需单独评审是否值得升级契约，**2.0 默认不改契约版本**；若最终决定改 schema：`CONTRACT_VERSION` 升 `6` + golden `report-v6.json` + SARIF/JSON/CLI 测试 + SARIF schema 校验 + 兼容说明，不破坏旧消费方默认字段；
  - **位置策略与指纹/baseline 迁移**：RFC 必须列出受位置策略影响的规则（首批 `no-unsafe-regex`；其他规则如 `no-innerhtml-assignment`/taint sink 仅确认使用/sink 行）与 before/after 指纹样例（fingerprint v1 = `sha256(ruleId+file+span+message)`）；若调整位置（如模块级常量改为仅定义行）导致指纹变化，必须提供 baseline 失效清单/重建或迁移步骤、golden 更新与 release note，禁止静默变更；
  - 缓存 `ENTRY_VERSION` 仅在报告/位置语义确实改变且落 v6 时同步 bump；仅文档化位置策略不变缓存版本。
- 与 benchmark 联动：U3.2 对比工具区分 near/file-hit；位置变更后用 full report 对比确认无意外召回丢失；ReDoS 保持 file-hit 单列，不硬凑 near。
- 验收：2 人日内给出 RFC 结论（支持/不支持 relatedLocations 的实测证据）；JS 侧只落实位置策略不升 v5；若 engine 侧推进 v6 则全部契约/SARIF/golden/缓存测试通过；位置变更的指纹/baseline 迁移说明完整；benchmark lost cases 有解释。

### U4.3 性能、规模与确定性

**目标**：扩大分析能力后仍保持“轻量高性能”产品标签。

- 基准扩展：
  - 保留现有 `bun run bench`（CLI cold/warm、engine、concurrency 1/4、import-heavy、真实子集）；
  - 新增 10k 文件规模场景（合成、确定性生成，固定文件大小/目录深度分布）；**先测后冻结阈值**：先落测量脚本与基线报告（≥3 次运行，记录 median、p95、峰值 RSS、引擎 LOC/s、CLI cold/warm、并发 1/4），在 `docs/spikes/` 记录机器与噪声后，再在后续 PR 冻结相对/绝对阈值；冻结前只报告/对比不设硬门禁；不引入平台依赖；
  - 记录引擎 LOC/s 目标 ≥800k（目标 1M）；新增 taint 规则/配置解析/guard 的前后对比在 PR 中说明；
- 热点与预算：
  - 新规则严格遵守 Program 快路径（无相关 import/keyword 不全 AST walk）；共享绑定 resolver 缓存每文件一次；
  - 配置解析/guard 判定不得在每节点重复编译正则/查表；必要时预索引；
  - 保持确定性（rayon 顺序、摘要不动点排序、JSON/SARIF 输出稳定）；并发 1/4 byte-identical 继续测试；
- 观测：`--stats-json` / cache 统计保持；引擎侧若 library-entry/config 开启提供 summary 计数（分析模式、降级状态），不污染报告主契约；
- 验收：现有 bench 相对回退门禁全绿；新规模基准落地报告（`docs/spikes/`）；无 O(n²) 热点回归；测试含大文件/深嵌套/多文件规模。

### U4.4 规则生命周期与元数据门禁

- 规则 registry/meta 自动校验继续强化：
  - `confidence`/`defaultSeverity`/`tags`/`description`/`rationale`/`falsePositives` 与插件 meta 一致（已有 registry.test.ts 基础）；
  - 新规则必须附 fixture 文件清单/最小 bad-good 数（可在测试/脚本中统计检查，不改变 rule SDK 契约）；
  - 规则 options schema 校验；option 变更兼容文档；
  - 规则分层/preset 配置元数据（U2.5）统一登记，避免散落代码。
- 规则文档生成/检查（可选轻量脚本）：输出规则清单/置信度/默认 severity/映射 CWE/benchmark 映射供 README/发布说明使用；不引入外部文档平台。
- 验收：新增规则缺 fixture/meta/映射时 CI 拦截；registry 双向校验保持；文档无漂移。

### U4.5 契约、配置与向后兼容

- 配置 schema 版本化：`lintsight.config.json` 新增 `taint`/规则 preset/options 时保持旧配置可用；未知字段/非法值 exit 2 明确错误路径；
- 报告契约：v5 保持兼容；JS plugin 不支持 relatedLocations，默认只改进位置策略不升 v6；仅 U4.2 明确立项的 engine 侧 relatedLocations 才评估升 v6；SARIF 2.1.0 字段映射与官方 schema 校验持续通过；
- 指纹/规则消息：默认不改 ruleId/message；确需改走 breaking review + 基线重建说明；
- 外部 benchmark 配置与引擎配置分离：benchmark preset 不写入用户默认配置。

### U4.6 发布与工程运维

- v2.0 版本号/文档/变更日志/迁移指南（含从 v1 升级说明：默认行为兼容、opt-in 开关说明、契约版本、外部 benchmark 基线）；
- `release.yml` 产物/校验沿用；CI 矩阵保持三平台测试 + ubuntu bench/corpus；外部 workflow 保持隔离并上传 compare artifact；
- 文档索引更新：v2.0 计划、RFC/设计文档、评测报告/精度审计报告落盘；
- 不引入平台化/服务化代码；控制 runner 依赖（Bun/Rust/stdlib 为主）。

## 3. 验收标准

- 共享绑定解析器落地并至少迁移 2 条规则；fixture/corpus/bench 全绿；
- 报告位置 RFC 完成（2 人日 timebox）；JS plugin 不支持 relatedLocations 时只改位置策略、保持契约 v5；v6 仅在 engine 侧明确立项时实施且 golden/SARIF/缓存/兼容测试全部通过；
- bench 门禁保持通过；新增 10k 文件规模基准报告；引擎 ≥800k LOC/s（目标 1M）；
- 规则元数据/契约/配置校验自动化；v2.0 发布文档与迁移指南完成；
- 所有改动遵守范围边界，无平台/LSP/多语言扩展。

## 4. 风险

- 共享 helper 抽象过度或放错层：先迁移 2 条真实规则验证，不一次性重写所有规则；保持单文件 bundle 与性能；
- relatedLocations 受 oxlint 插件输出能力限制：2 人日 spike 后决定，不支持则只固定位置策略不改 v5；避免为契约完美破坏 v1 消费兼容；
- 性能场景受机器噪声：沿用 hyperfine medians + 相对门禁 + 重复基线校准；新场景先测量后冻结阈值；
- 范围膨胀：把平台/多语言/IDE 需求明确挡在 v2.0 外，优先引擎能力与评测闭环。
