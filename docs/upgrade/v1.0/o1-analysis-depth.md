# O1 · 分析深度（绑定感知 → 过程内增强 → 跨过程/跨文件 taint）

> 优先级：P1（战略主线，拆成 O1a/O1b/O1c 独立里程碑） · 预估：25~45 人日 · 依赖：O4（跨文件证据链/指纹）、O5
> 现状基线：`crates/lintsight-engine/src/{taint,rules,context,arch,graph,main}.rs`

## 1. 现状与问题

| 能力 | 当前实现 | 主要边界 |
| --- | --- | --- |
| source/sink 识别 | O1a 起 `TaintTables` + 绑定感知 strict 解析（ESM/CJS/require/解构、`node:`/`fs/promises`、框架参数角色、tsconfig paths）；O1b 起 JSX/DOM sink | 动态 `require`、optional chaining/computed、TS 包装 callee、跨文件模块别名仍保守不报 |
| member source | 参数/解构/TS 类型标注角色 + 字段路径 `(SymbolId, FieldPath)`（深度 3；options `URL_KEYS`）；局部解构/任意对象不匹配 | 跨文件请求对象/框架中间件派生、动态字段链仍保守 |
| 污点传播 | CFG worklist + `(SymbolId, FieldPath)` 污染集 + 一层局部函数摘要 + span→node 回调索引；模板串/解构/for-of/回调/索引/options 对象 | 字段深度截断、赋值后旧污染不清除（单调只增）、嵌套局部函数不展开；无跨文件 |
| 过程间/跨文件 | 无；引擎只对单个文件独立 `analyze_file` | 无调用图；`PathEvent` 协议当前无 `file` 字段（`crates/lintsight-engine/src/protocol.rs`） |
| 规则面 | **11 条**（7 条 taint：path-traversal / command-injection / ssrf / prototype-pollution-merge / open-redirect / no-html-injection / no-code-injection；1 条 syntax：no-eval；3 条治理：arch-boundaries / no-import-cycle / no-deep-import） | 真实应用的「A 文件 source → B 文件 sink」类缺陷漏报（O1c） |

## 2. 总目标

- **O1a**：source/sink 解析从「名字匹配」升级为「导入绑定感知 + 作用域感知」，显著降低误报并补齐命名别名误报/漏报。
- **O1b**：过程内精度增强（字段敏感、框架/sanitizer 模型、局部函数摘要/返回传播），形成可重复的 FP/Recall 度量。
- **O1c**：构建词法+符号级调用图，支持跨过程/跨文件 taint 与完整证据链；产出 `design-m4` 与 spike 报告后再实现。

## 2.1 引擎 checker 扩展计划（规则面）

**口径**：当前引擎规则 **11 条**（7 条 taint：path-traversal / command-injection / ssrf / prototype-pollution-merge / open-redirect / no-html-injection / no-code-injection；1 条 syntax：no-eval；3 条治理：arch-boundaries / no-import-cycle / no-deep-import）。数量少是有意分工：oxlint 负责 865+ 语法/风格/正确性规则，JS 轨道补充 27 条 P0 语法安全规则，**Rust 引擎只做「oxlint 静态语法做不了」的 CFG/taint/图/架构规则**，不以规则数量对标 865+。

**checker backlog**（按投入产出与依赖排序；每条新规则继承现有注册表/`falsePositives`/语料门禁）：

| 优先级 | 规则（建议名） | CWE | 依赖能力 | 说明 |
| --- | --- | --- | --- | --- |
| P0（O1a 后即可做） | `lintsight-engine/no-sql-injection` | CWE-89 | 绑定感知 + 现有 taint 表 | 请求源 → `db.query`/`pool.query`/`knex.raw`/`sequelize.query` 等（框架表）；与 M1 `no-sql-concat` 语法版互补；是否登记 `supersedes` 需 FP 实测后评审 |
| P0 | `lintsight-engine/no-code-injection` | CWE-94/95 | 绑定感知 + 现有 taint 表 | 请求源 → `eval`/`Function`/`vm.runIn*Context` 等；把现有 `no-eval` 从语法版补成数据流版 |
| P0 | `lintsight-engine/no-html-injection` | CWE-79 | 绑定感知 + 现有 taint 表 | 服务端 HTML 输出 sink（`res.send`/`res.write` 等，需框架/响应层模型）与 DOM sink（`innerHTML`/`document.write`）分开评审，避免宽表误报；与 M1 `no-innerhtml-assignment` 互补 |
| P0 | `lintsight-engine/no-header-injection` | CWE-113 | 绑定感知 + 现有 taint 表 | 请求源 → `res.setHeader`/`res.cookie` 等响应头 sink |
| P1（O1b 后） | `lintsight-engine/no-nosql-injection` | CWE-943 | 字段敏感 | Mongo 查询对象/`$where` 等需要字段级污点，否则误报高 |
| P1 | `lintsight-engine/no-template-injection` | CWE-1336 | 字段敏感 + 框架模型 | 请求源 → 模板引擎渲染参数（EJS/Pug/Handlebars 等按需补表） |
| P1 | `lintsight-engine/no-unsafe-deserialization` | CWE-502 | sanitizer/模型表 | Node 反序列化库与 YAML unsafe load 等；先做危险 API 语法面 + 可控输入数据流面 |
| P2（O1c 后） | 现有 5 条 taint 规则的跨文件覆盖（`no-path-traversal` 等） | 同现有 | 调用图/跨文件 | 不是新增 ruleId，而是同一规则产出跨文件 `pathEvents`（`PathEvent.file` 协议演进） |
| P2 | `lintsight-engine/no-dynamic-require`（taint 版） | CWE-94 | 调用图/字段敏感 | 请求源 → `require`/`import()` 动态模块加载；与 M1 `no-non-literal-require` 语法版互补 |
| P2 | `lintsight-engine/no-regexp-injection` | CWE-1333 | 字段敏感/模型 | 请求源 → `RegExp` 构造（ReDoS/正则注入）；与 M1 `no-unsafe-regex` 语法版互补 |

**每条新规则的门禁**（与 rule-authoring 一致）：
- 先写规则提案（source/propagator/sanitizer/sink 表 + 误报场景自证 `falsePositives`），再登记 `TaintTables`（交叠校验）；规则 id 入 `registry` + `registry.test.ts` 自动源码校验；
- Rust 单测 3 bad / 2 good（TDD，位置断言）；TS fixture + `RuleTester` 契约；`corpus:check` 基线漂移逐条归因；必要时补 `corpus:recall` 目标挑战；
- 评估与 M1 同名/同域规则的双报（互补则共存；数据流版覆盖语法版时登记 `supersedes`）；
- 成本：在复用现有 `TaintTables` 时约 **1~3 人日/条**；需要新框架/sanitizer/字段敏感能力时 **3~5 人日/条**（先补能力再上规则）。

**推进节奏**：每个分析里程碑（O1a/O1b/O1c）允许附带 1~2 条高价值新规则，但不为凑数量堆规则；质量门禁（FP 预算、语料基线、证据链完整）优先于规则数。

> 进展（2026-12-29，O1b）：P0 首批已落地 `no-html-injection`（DOM `innerHTML`/`outerHTML` + `document.write` + React `dangerouslySetInnerHTML`；服务端响应 sink 经 FP 评审后留待独立框架模型）与 `no-code-injection`（`eval`/`Function`/`node:vm`，同位置 `supersedes` 抑制 `no-eval`），带绑定感知 + 字段/局部函数/JSX 能力与独立表/注册表/语料归因；其余 P0/P1/P2 backlog 保留待排期（`no-sql-injection` 需独立 DB/ORM 接收者框架模型评审）。

## 2.2 TSX/JSX 支持计划（纳入 O1b，不作为独立大项）

**O1b 前现状（2026-12-29 核对；以下缺口已在本 O1b 完成，见下方工作项与验收）**：
- `packages/lintsight-cli/src/pipeline.ts` 的 `SCAN_EXTS` 已包含 `.tsx` / `.jsx`；
- `crates/lintsight-engine/src/context.rs` 用 `SourceType::from_path(rel_path)`，oxc parser 按扩展名支持 TSX/JSX（JSX 也支持）；
- `lintsight-vue-processor` 支持 `<script lang="tsx|jsx">` 虚拟块；图规则扩展名剥离已覆盖 `.tsx/.jsx`；
- 但仓库 `fixtures/` 目前只有 `.ts` / `.vue`，**没有 TSX/JSX 专项回归用例**；`rules-core` 与引擎规则也没有 JSX/React 专属 sink/检查；`config-bridge` 暂不支持透传 `plugins`（React/JSX 内置插件的规则配置面未打通）；语料库没有 React/JSX 应用样本。

**目标**：把「能被扫描」升级为「有测试契约、有 JSX 语义模型、有对应安全规则」的一等支持；不新增解析器（继续复用 oxc/oxlint，遵守铁律 1/2/3）。

**工作项**
- [x] **基础解析/扫描回归**：新增 `fixtures/tsx/`、`fixtures/jsx/` 契约用例（合法 TSX/JSX；注意 `.jsx` 不含 TS 类型注解）；补 CLI pipeline 扫描测试、引擎 `context.rs`/`no-eval` 等 TSX/JSX 解析测试、Vue `lang="tsx"` 虚拟块测试。
- [x] **配置面**：`config-bridge` 增加可选 `plugins?: string[]`（校验后透传到 `.oxlintrc.plugins`），允许启用 oxlint 的 `react`/`jsx-a11y` 等插件；若只依赖默认插件则文档化边界。是否写入 `builtinMapping` 默认集需评审（避免破坏现状语料基线）——本批不写默认集，仅透传用户显式配置。
- [x] **JSX 语义模型**：`taint/eval.rs` 支持 JSX 属性/子表达式传播（如 `dangerouslySetInnerHTML={{ __html: req.query.x }}`、`<a href={req.query.url}>`、JSX expression container）；`taint/resolve.rs` 解析 JSX 组件/属性绑定（React/Preact/Next 常见组件形态按框架表登记）。
- [x] **JSX/React 规则补位**（接在 §2.1 checker backlog）：
  - `lintsight-engine/no-html-injection` 增加 React `dangerouslySetInnerHTML` / DOM `innerHTML` sink 模型（与 M1 语法版互补）；
  - 评估 oxlint react 插件已端口规则（如 `react/no-danger` 等）优先复用，不自研重复规则（铁律 3 同理：type-aware/生态已有规则不重复造）——通过 `plugins` 透传启用，不重复实现语法版；
  - 可选：`href/src` 的 `javascript:` 协议与 `target="_blank"` 安全属性检查，按规则提案与误报门禁决定是否新增——本批评估后不默认新增（避免宽表误报），保留 backlog。
- [x] **测试与语料**：TSX/JSX fixture + RuleTester/引擎单测；增加至少一个 React/JSX 风格小语料样本（不引大依赖）跑 `corpus:check` 归因；在命令验证中特意用 `.jsx` 含 TS 注解的负例锁定「解析错误归类」行为（`corpus/react-sample/` + `packages/lintsight-cli/test/tsx-jsx.test.ts`）。
- **验收标准**：CLI 扫描 `.tsx/.jsx` 无解析错误且能命中规则自有诊断；JSX 专项规则/语法路径有测试；`plugins` 配置校验/翻译测试；`bun run test`、`cargo test`、`corpus:check` 全绿；README 支持矩阵更新为「JS/TS/JSX/TSX/Vue SFC（基础支持 + O1b React/DOM 规则）」。

## 3. O1a：绑定感知解析（先做，预估 5~10 人日）

> 状态（2026-12-29）：✅ **已完成**（O1-M0 spike + O1a 实现；strict 默认，未启用低置信 fallback；证据见 `docs/spikes/binding-aware-v0.1.md` 与 `binding-aware-v0.1-evidence.md`）。

**目标**：每个表达式/调用点先解析到真实绑定（本地符号 → import 声明 → 模块/导出名），再判 source/sink/sanitizer；只有无法解析时按显式配置回退到名字匹配（并记录低置信标记）。

**工作项**
- [x] `crates/lintsight-engine/src/context.rs` 增加绑定查询助手：
  - `ImportBinding { local: SymbolId, module: String, imported: ImportedName }`（named / default / namespace / type-only）
  - 支持 ESM `import`、`export { x } from`、`require('x')` 字面量 + 解构，`node:` 前缀归一保留。
  - 复用 `arch::resolve_target` 相对路径与 tsconfig paths 解析做模块归一规范化（`./fs`、`node:fs`、`fs` 区分本地文件与内置模块）。
- [x] `taint/` 新增 `resolve_call_target(expr) -> Option<ResolvedTarget>`：
  - `fs.readFileSync` 要求 `fs` 绑定到 `node:fs`/`fs`（或解构 `import { readFileSync } from 'node:fs'` 绑定）；
  - `cp.exec`/裸 `exec` 要求绑定到 `node:child_process`；
  - `axios.*`/`fetch`/`http.*` 同样按绑定判断；`fetch` 允许未导入的全局内置（需可配置白名单）。
  - member source：`req.query` 需要 `req` 是**当前文件可识别的请求参数/解构名**（或显式框架配置），排除任意对象上的 `foo.req.query`；`request`/`ctx` 同样处理。
- [x] 解析失败策略：默认不报（漏报优于误报）还是 fallback 名字匹配需在实现前做一次语料对比实验，记录到 `docs/spikes/binding-aware-v0.1.md`；建议：
  - 有明确 import 声明但绑定不匹配 → 不报；
  - 无任何 import/require 且确实是全局 API（`fetch`/`eval`）→ 允许；
  - 其余未解析名字 → 走 `confidence=low` 开关（默认关闭或仅提示）。
- [x] 规则表改造：`TaintTables` 的函数表从 `("fs","readFileSync")` 扩展为 `ResolvedTarget::ModuleCall { module, export }` / `ResolvedTarget::Global`；保留现有表形状兼容测试，避免一次性重写。
- [x] 测试与回归：
  - Rust 单测（`rules/taint/*.rs`/`taint/`）：自定义 `function exec(x){}` 不命中；`import { exec as run } from 'node:child_process'; run(req.query.cmd)` 命中；`import * as fsx from 'node:fs'` 命中；`const { readFileSync: rf } = require('fs')` 命中；动态 `const fs = getFs(); fs.readFileSync(tainted)` 默认不命中（记录边界）。
  - 语料回归：`bun run corpus:check` 漂移逐条归因；`bun run corpus:recall` 不漏 juice-shop 已有召回。
- **验收标准**：所有既有 cargo 测试通过；新增 ≥12 个绑定用例；juice-shop recalled 不下降（≥17）；corpus FP 不上升；README/规则 `falsePositives` 边界更新。

## 4. O1b：过程内增强（预估 8~15 人日）

> 状态（2026-12-29）：✅ **已完成**（字段敏感 + 局部函数 + 回调索引 + sanitizer/框架模型 + TSX/JSX + 首批 2 条 checker；证据见 `docs/spikes/taint-models-v0.1.md`、`docs/spikes/type-aware-taint-v0.1.md`）。

**目标**：把过程内 taint 从「变量级」推到「字段/路径级 + 常用框架模型」，并评估 type-aware taint 可用性。

**工作项**
- [x] 字段/属性敏感传播（`taint/`）：
  - `BlockState` 污染集从 `SymbolId` 扩展为 `(SymbolId, FieldPath)`（字段链有限深度，如 2~3 层），支持 `req.body.user.name`、`const { user } = req.body`、对象字面量 `{ url: tainted }` 的精确传播。
  - 保留 options 对象 URL_KEYS 语义为字段敏感的封装；避免把整个 `req.body` 污染传播到无关字段。
  - 索引访问 `files[i]` 仍按容器污染（动态键默认保守）。
- [x] 局部函数/回调摘要：
  - `function sanitize(x)`/箭头函数在同文件被调用时，基于参数→返回值/副作用建立摘要（仅同文件、一层；递归用不动点截断）。
  - 替换当前 `replay_callback_body` 的全量节点扫描：为 `FileContext` 建 span→node 索引（按 body range 二分或预分组），解决 O6 的 O(n²) 热点。
- [x] 框架/sanitizer 模型扩展（`rules/taint/*.rs` 表 + `docs/spikes/` 依据）：
  - 依据 semgrep-rules / CodeQL 语料补表（遵守 rule-authoring skill 的补表纪律：登记期交叠校验、过宽 source 备案不吸收）——模型口径与边界见 `docs/spikes/taint-models-v0.1.md`。
  - sanitize 例：`path.basename`（已有）、`parseInt`/`Number`/白名单校验器（仅当类型/范围可判定）；框架：Express/Koa/Hono 请求源、`res.redirect` 等——新增 `parseInt`/`parseFloat`/`Number` 数值 sanitizer；其余白名单校验器按局部函数摘要/保守边界处理。
- [x] type-aware taint spike（`docs/spikes/type-aware-taint-v0.1.md`）：
  - 评估如何在引擎侧消费 tsgolint 类型事实（当前只做 oxlint `--type-aware` 编排，铁律 3 禁止自实现 type-aware 规则）；
  - 若不满足铁律边界，明确记录为「不自研，走 oxlint type-aware 规则」并关闭该方向（已按此结论关闭）。
- **验收标准**：新增字段敏感/局部函数用例 ≥15 个；`cargo test`、`bun run test` 全绿；corpus 基线漂移逐条说明（允许新增真阳性/去除 FP，不得有未归因漂移）；回调重放基准无回退。

## 5. O1c：调用图 + 跨过程/跨文件 taint（预估 15~30 人日，先设计再实现）

> 状态（2026-12-30）：✅ **已完成 v0**——设计 [design-m4-v0.1.md](../../design/design-m4-v0.1.md) + 证据 [interproc-taint-v0.1.md](../../spikes/interproc-taint-v0.1.md)；摘要不动点 + `PathEvent.file`（契约 v5 + `report-v5.json`）。

**前置**：先产出 `docs/design/design-m4-v0.1.md` 与 spike（`docs/spikes/interproc-taint-v0.1.md`），评审通过后拆执行级任务。

**设计与协议关键点**
- [x] 分析阶段拆分（`crates/lintsight-engine/src/main.rs`）：
  1. 单文件 parse/semantic 产出函数表、import/export 绑定、本地 import 调用点（`analyze.rs` + `taint/interproc.rs::collect_file_info`）；
  2. 解析 import/reexport 别名图（`interproc.rs::resolve_export_key`），确定需摘要的 `(module, export)` 键；
  3. 过程间摘要/不动点传播（`taint/interproc.rs`：参数 marker → 返回/sink 摘要，`interproc.rs` 最多 6 轮收敛；复用 O1b Analyzer 求值）；
  4. 带 `InterprocEnv` 扫描调用方，按 sink 文件/span 回填跨文件诊断并与过程内去重。
  - 并发策略：Stage 1 沿用 rayon 文件并行；摘要/Stage 3 当前顺序确定性实现（仅按需解析被本地 import 引用的文件；bench 生成语料无本地 import 走快路径）；后续可按 SCC/并行轮次优化。
- [x] 跨文件证据链协议演进：
  - `PathEvent` 新增可选 `file`（相对 root POSIX 路径；省略 = 诊断同文件）；
  - 采用方案 A：向后兼容，`CONTRACT_VERSION` 升 `5`（O2 后）；方案 B `crossFilePathEvents` 否决（双轨消费面复杂）；
  - SARIF `codeFlows`/`relatedLocations` 按事件文件 URI 输出（O3 预留 `ev.file ?? d.file`）；golden 切换 `report-v5.json`；缓存 `contract@5` 盐。
- [x] 调用图覆盖边界（写入 `design-m4` 与文档）：
  - 仅静态可解析本地 import/require（ESM named/default/namespace、CJS 字面量 require 解构）；动态 import、对象方法、高阶函数/回调跨文件、解构参数/rest 保守跳过；
  - 递归/互递归用摘要不动点（`MAX_ROUNDS=6` + 确定性排序）；
  - 上下文敏感度：v0 定稿为 0-CFA 函数摘要（参数 marker 替换）；1-CFA/k-limited 留后续，有真实语料收益再评估。
- [x] 新规则与验证：
  - 现有 7 条 taint 规则跨文件变体自动生效（wrapper sink / 返回 source / passthrough / 多跳 / re-export / default / namespace；含 path-traversal / command-injection 集成断言）；
  - 语料回归：`corpus:check` 3453 诊断基线一致（无漂移）；`corpus:recall` 17 保持；`bench` 门禁通过。
- **验收标准（已达成）**：
  - `PathEvent.file` 时 SARIF/JSON 消费面正确（协议/ SARIF 测试 + `report-v5.json`）；
  - 集成测试 `tests/interproc.rs` 覆盖 ≥3 跨文件真阳性 + ≥3 跨文件 FP 防护（wrapper sink/返回 source/passthrough/多跳/规则泛化；字面量/ sanitizer/clean helper/未污变量/缺失模块）；
  - corpus 漂移逐条归因（无漂移）、`corpus:recall` 不下降、bench 门禁通过；
  - 设计评审通过并落地（无否决）。

## 6. 里程碑与出口

| 里程碑 | 交付 | 出口标准 | 预估 |
| --- | --- | --- | --- |
| O1-M0 | binding-aware spike + 语料对比 | 方案评审通过、FP/召回基线数字 | 2~3 人日 |
| O1a | 绑定感知解析 | ≥12 用例；recall 不降；FP 不升 | 5~10 人日 |
| O1b | 字段敏感 + 局部摘要 + 回调索引优化 | ≥15 用例；bench 无回退；type-aware spike 有结论 | 8~15 人日 |
| O1c | design-m4 + 跨文件 taint | 上述验收全过或显式否决 | 15~30 人日 |

## 7. 风险

- 绑定感知误杀：模块解析对 tsconfig paths/嵌套包/条件导出不完整时可能漏报 → 保留明确 fallback 增值与 `confidence` 调整通道；用 corpus 逐条复核。
- 跨文件协议扩展影响 SARIF/golden/平台 → 先做 O4 指纹与 O3 schema，契约变更走评审。
- 分析复杂度爆炸（调用图上下文敏感）→ 严格限定 v0 边界，按 SCC 摘要截断，性能预算先行。
