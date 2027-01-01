# U1 · 分析深度与 taint

> 优先级：P0（战略主线） · 预估：25~35 人日 · 依赖：U4.1 共享绑定解析、U3 评测基线
> 现状：intraprocedural CFG taint + 字段/路径敏感 + 局部函数摘要 + 跨文件 0-CFA 摘要不动点已落地，但 source/sink/sanitizer 表写死、库入口不可见、guard/sanitizer 模型不统一。

## 1. 现状与核心缺口

| 能力 | 现状 | 边界/问题 |
| --- | --- | --- |
| source 模型 | 各规则表独立定义请求/来源，绑定感知 strict 解析；但覆盖不均（如 `no-path-traversal` 当前 `sources` **仅 `fs.readdirSync`**，连 `req.*` 都不在表内） | 默认没有库入口 source；path-traversal 对 HTTP 请求/导出参数均失声；**JS 语法规则的 `no-non-literal-fs-filename` 命中不等于引擎 path-traversal taint 命中** |
| sink 模型 | 7 条 taint 规则：path / command / ssrf / prototype merge / open redirect / html / code injection | sink 仍以固定库 API 为主；自定义 merge helper、框架响应 sink、wrapper 较多依赖静态 import 关系 |
| sanitizer/guard | `path.basename`、`parseInt`/`parseFloat`/`Number`、局部函数摘要、部分 redirect 前缀锚定；JS 语法规则另有 `startsWith`/`path.relative`/`isPathInside` 启发式 | 两轨语义不一致；缺少配置化、可复用 guard 判定；跨文件 guard（如 `getFileNameFromUrl`）不可见 |
| prototype pollution | 语法规则覆盖字面量/计算键 `__proto__`、`constructor.prototype`；engine taint 需要 `req.*` 源 | SecBench prototype-pollution **0/167**；自定义深合并/`key.split('.')`/递归 merge helper 大量 miss |
| 跨文件 | 静态 ESM/CJS import/require 顶层导出函数摘要（最多 6 轮） | 动态 import、对象方法、高阶/回调跨文件、解构参数、第三方 helper 保守跳过；guard/allowlist helper 不可见 |
| 配置面 | 规则表硬编码在 Rust `TaintTables` 与 JS rule 代码 | 用户/benchmark 不能扩展模型；library-entry 等评估模式无标准入口 |

## 2. 目标

1. **让 taint 在真实库代码/跨文件场景可用**：增加 opt-in 的 library-entry source 模式，同时保持默认 Web 模式的精度与兼容性。
2. **建立可配置、可校验、可叠加的 taint/guard 模型**：source/sanitizer/sink/guard 从硬编码升级为“内置表 + 配置覆盖”，默认行为不变。
3. **收敛 benchmark 最大缺口**：SecBench prototype-pollution ≥25/167、ReDoS 交由 U2；OSSF pre 召回提升到 ≥30%；跨文件 guard/helper 可识别。
4. **只做少数高价值新 engine checker**：以质量优先，新增 2~3 条能复用现有 taint 基础的高价值规则，不追求规则数量。

## 3. 工作项

### U1.1 Library-entry source mode

**问题**：SecBench/OSSF 的漏洞主体是 npm 库导出 API 的参数；当前引擎对多数规则依赖请求/固定 source，`no-path-traversal` 甚至只有 `fs.readdirSync` source；库入口与 HTTP 入口都不可见，导致 `no-prototype-pollution-merge`、`no-path-traversal`、`no-command-injection`、`no-code-injection` 等在库级基准上接近 0 命中。

**方案（阶段 0 先 RFC `docs/design/library-entry-taint-v0.1.md` 定稿，再实现）**
- 配置开关（默认关闭；唯一配置形态见 U1.2，不在文档/代码中并列多种字段）：
  - 使用 `taint.schemaVersion: 1` + `taint.profile: "libraryEntry"`（默认 `"web"`）；RFC 冻结后实现，未知字段/未知 profile 严格报错 exit 2；
  - 仅显式启用时生效，避免默认放大业务代码误报。
- **前置阻塞项（path-traversal source/sink 补齐）**：
  - 当前 `crates/lintsight-engine/src/rules/taint/path_traversal.rs` 的 `PATH_TRAVERSAL_TABLES.sources` 只有 `("fs","readdirSync")`；U1.1 开始前必须补：
    - HTTP/请求 source：`req.query/body/params/url/pathname` 等 member source（按现有绑定感知角色/框架参数识别）；
    - 库入口 source：导出函数参数（libraryEntry profile 开启后）；
    - sink 扩展：`fs.createReadStream`/`fs.createWriteStream`/`fs.open`/`fs.stat` 等 fs 读写形态；框架层 `res.sendFile`/`res.download` 需单独框架表评审（先保守/可配置）；
    - 同步更新 Rust 单测、`PATH_TRAVERSAL_TABLES` 注册表与 `message()`（当前消息/单测写死引用 `sources[0]`，多 source 后需按实际 source 生成），否则 U1.1 对 path-traversal 不会产生有效召回。
- 导出面识别（ESM/CJS）：
  - `export function` / `export default function` / `export const fn = (...) => ...`；
  - `module.exports = function`、`module.exports = fn`、`exports.foo = function`、`module.exports.foo = function`；
  - 对象字面量方法/属性、类原型方法（`Foo.prototype.bar = function`、class method）；
  - 未导出的私有 helper 仍不把参数当 source（与现有 T1.19 规则对齐）；跨文件 helper 通过摘要传播。
- 语义：
  - 导出函数参数以“外部输入”标记为 source（字段级敏感保留；对象/字符串参数按 sink 类型做最小必要污染）；
  - 默认只向现有 sink 表传播（path/command/prototype merge/code/html）；不默认生成新规则；
  - 报告输出需带 mode 可解释性（诊断 message 保持稳定，mode 记录在引擎 summary/日志或配置上下文中，避免改变指纹口径）。
- 安全阀：
  - fixture：库导出函数参数 → path/proto/command sink（bad）；带 `path.basename`/guard/校验器（good）；私有 helper 不触发；
  - 开关对照 corpus/BugsJS：默认 off 必须零漂移；on 时在 SecBench/OSSF 跑趋势，报告单独列指标，不直接把 library 模式噪声灌进默认 corpus 基线；
  - benchmark runner 生成 per-suite 配置叠加（SecBench/OSSF 可开启 libraryEntry，BugsJS 默认关闭；复用 `ensureBenchConfig`，不手改 `.cache` 文件）。
- 验收：SecBench prototype-pollution 阶段 1 由 U1.4 语法层先达 ≥25/167，阶段 2 叠加 library-entry 后保持/提升且按去重口径计；OSSF 新增按 [README §3.1](README.md#31-目标拆解去重口径) 去重后贡献 **3 例**（XSS/path/command 各 1，分别计入对应 CWE 行，不重复 KPI）；默认 off 全门禁零漂移。

### U1.2 可配置 taint 模型（source / sanitizer / sink）

**目标**：模型从编译期硬编码变为可配置、可版本化、可校验的引擎配置；用户/benchmark/未来规则无需改 Rust 代码即可扩展。

- 先写 RFC `docs/design/taint-model-config-v0.1.md`，**一次性冻结唯一 schema**（本计划采用的候选形态，实现以此为准，不再并列 `taint.preset`/`taint.libraryEntry`/`taintModelVersion` 等变体）：
  ```jsonc
  {
    "taint": {
      "schemaVersion": 1,
      "profile": "web",              // "web"（默认）| "libraryEntry"（opt-in）
      "sources": [],                 // 追加项（带稳定 id 可选）
      "sanitizers": [],
      "sinks": [],
      "guards": [],
      "disable": []                  // 显式禁用内置项，如 "sanitizers:path.basename"
    }
  }
  ```
  - 语义：内置 profile 为只读 base；用户条目 additive；同 `id` 用户覆盖（用户优先）且冲突重复条目报错；未显式 `disable` 不得删除内置；`schemaVersion` 唯一版本字段；未知字段/profile/规则名严格校验 → 配置错误 exit 2（不走 JSONC 静默忽略）；
  - 匹配语义复用 U4.1 的绑定/模块解析口径：模块名 + 导出名 + 调用/成员形态；禁止按任意变量名/包名乱配；
  - 登记期交叠检查（同位置同规则重复、冲突 sanitizer/sink、未解析配置）→ exit 2 或启动期错误（不能静默）；
  - 确定性：配置排序/去重固定；不影响未配置项目的缓存指纹/结果；
  - benchmark per-suite 配置：扩展 `ensureBenchConfig()` 按 suite 生成独立配置（如 `lintsight-bench.<suite>.config.json`），只在 SecBench/OSSF 打开 `libraryEntry`，BugsJS 保持 `web`/默认；报告记录 profile，不手改缓存配置文件。
- 实现落点：
  - 同一 RFC 冻结规则 `options`/`allow` 与 opt-in `advisory` 分组 schema（服务 U2.5），规则配置与 taint 配置同样要求未知字段/非法值 exit 2；
  - Rust `TaintTables` 从静态表支持 builtin overlay；配置解析走 JSONC/JSON schema（reuse config-bridge 或 engine stdin summary config）；
  - JS 规则 guard 模型（path/command/ReDoS 安全判定）尽量与配置共享语义文档，但 JS 规则仍遵守铁律不依赖 parser；需要共享 helper 的放 U4.1。
- 验收：配置校验单测 ≥10；默认配置零漂移；示例配置（追加自定义 sanitizer/sink）集成测试；非法配置 exit 2；文档覆盖边界与示例。

### U1.3 Guard/Sanitizer 建模

**目标**：统一“真正安全”的判定，减少 JS 规则启发式与 Rust taint sanitizer 的口径割裂。

| 类目 | 认可安全形态 | 不认可（保留风险） | 落点 |
| --- | --- | --- | --- |
| 路径 | `path.basename(x)`；`path.resolve` 后用 `path.relative` + `..`/`startsWith(base + sep)` 拒绝；`isPathInside`/`allowPath` 等显式 guard | 单次 `replace('..','')`、`safe*`/`clean*` 命名、`path.join(base, user)` 直接拼接 | JS `no-non-literal-fs-filename`、engine `no-path-traversal` sanitizer/guard 表 |
| 命令 | `execFile`/`spawn` **无 shell**；固定字面量命令；显式白名单数组/严格校验（可配置） | 任意 `exec(cmd + x)`、`shell: true` 动态命令、仅 `parseInt` 前的字符串拼接 | `no-child-process-nonliteral`、engine `no-command-injection` |
| DOM/XSS | `DOMPurify.sanitize`、明确 sanitizer 名 + 调用形态；`textContent`；静态字面量/全大写模板常量 | 任意 `.sanitize()` 名盲信；仅命名 `safe*` 变量；未验证的自定义 sanitizer | `no-innerhtml-assignment`、engine `no-html-injection` |
| 重定向 | 字面量前缀锚定 `/path/`；严格白名单 host/path 校验 | 非常量前缀拼接、仅以 `startsWith(http)` 等模糊判断 | engine `no-open-redirect` |
| 原型污染 | `Object.hasOwn`/`__proto__`/`constructor`/`prototype` 键过滤；`Object.create(null)`/`Map`/`defineProperty` | 对象字面量 `__proto__` 静态原型；仅过滤单层/仅字符串 `replace` | `no-prototype-pollution-syntax`、engine `no-prototype-pollution-merge` |
| ReDoS | 互斥前缀分隔、有限次数量词、锚定非重叠字符类；安全分组 | 嵌套量词、可空重复、重叠 alternation、动态拼接正则（需静态判定） | U2.1 |

- 跨文件 guard：对静态 import 的 helper 做轻量摘要/模式表，识别常见命名形态与参数关系（如在 helper 内检测 `path.relative`/`startsWith`），默认仍保守；benchmark OSSF 中 `getFileNameFromUrl`、`allowPath` 类 case 可复测。
- 验收：每类 guard 至少 3 bad / 3 good fixtures（JS 与 Rust 同步）；corpus/BugsJS 零未归类漂移；OSSF post true-fp=0 保持。

### U1.4 Prototype-pollution 深合并与计算键

**问题**：SecBench prototype-pollution 当前 0/167；主体是自定义深合并/深设置中的 `obj[key] = value`、`key.split('.')` 递归赋值、merge 库参数入口，且源不是 `req.*`。

**方案（双轨，先语法后 taint）**
1. **JS 语法/模式规则扩展**（`no-prototype-pollution-syntax` 或独立规则，先写提案）：
   - 识别：递归/循环中的计算属性写入 `target[key] = value`、`key.split('.')` 路径逐层赋值、`for...in`/`Object.keys(src)` merge 模式；要求存在导出/外部对象参数或递归 merge 入口，降低普通 `obj[key]` 误报；
   - 安全守卫：检测对键的白名单/黑名单过滤（`__proto__`、`constructor`、`prototype`），`Object.create(null)`/`Map`/`Object.defineProperty` 跳过；
   - 报告位置对齐 sink 赋值行（使用行策略，见 U4.2）。
2. **Engine taint 扩展**：
   - 将同文件/跨文件可识别的 merge helper 加入 prototype-pollution merge sink 模型；配合 U1.1 libraryEntry 把导出函数参数作为 source；
   - 字段/路径污染传播支持 `key.split('.')` 多段写入的保守合并（不精确时保守但需 FP 预算控制）。
- 指标：语法层先覆盖 ≥25/167（同时检查 BugsJS `no-prototype-pollution-syntax` ≤4 或不新增簇），taint 层继续补分；严禁按包名/CVE 特判。
- 验收：新增 fixture（自定义 deep merge bad、带键过滤/Object.create(null)/Map good、library-entry bad/good）；corpus/BugsJS 解释归因；SecBench prototype ≥25/167（阶段 1 语法层先达 ≥25/167，阶段 2 engine 叠加不重复计）。

### U1.5 Engine checker backlog（精选，不堆数量）

当前引擎规则 11 条；2.0 最多新增 3 条。**选择门槛（阶段 0/1 逐条评审通过才能进入实现）**：
1. 有 OSSF/CodeQL/Semgrep/SecBench mapped miss 或明确 CWE 缺口证据，且能复用现有 taint 表/字段敏感能力（不新增 parser、不重写分析架构）；
2. 能给出 FP 预算与 representative good fixtures；不得依赖宽表/裸名字匹配；
3. 必须给出与现有规则的 **双报/`supersedes` 方案与测试**：同 span 且语义被覆盖时才登记 `supersedes`；否则保留双规则但需文档/规则消息区分并及时去重；
4. 每条规则必须：Rust 单测 ≥3 bad / 2 good、registry、`falsePositives`、TS fixture / RuleTester（若跨 JS 面）、corpus 漂移逐条归因、外部 benchmark 对比；不满足则不立项/不默认启用。

| 优先级 | 候选规则 | CWE | 依赖 | 双报/supersedes 预判 | 说明 |
| --- | --- | --- | --- | --- | --- |
| P0 | `lintsight-engine/no-header-injection` | CWE-113 | 现有 taint 表 + response 模型 | 与 JS `no-insecure-cookie` 语义不同（注入 vs 缺失 HttpOnly/Secure）→ 共存、无 supersedes；若同 span 则按双报门禁评审 | 请求源 → `res.setHeader`/`res.cookie`/header 写入 |
| P0/P1 | `no-sql-injection` / `no-nosql-injection` | CWE-89/943 | DB/ORM 接收者表（字段敏感） | 与 JS `no-sql-concat`：先做重叠样例对照；若同 span 且数据流版覆盖语义才可 `supersedes: ['lintsight/no-sql-concat']`，否则两规则文档分工、可配置二选一，未定不默认 | 请求源 → `db.query`/`pool.query`/`knex.raw`/Mongo 查询对象；首期 SQL/NoSQL 只选一条实测 |
| P1 | `no-unsafe-deserialization` | CWE-502 | sanitizer/危险 API 表 | 无现有同名规则 → 无需 supersedes | `node-serialize`/YAML unsafe load/`js-yaml` 等 |
| P1 | `no-regexp-injection`（taint 版） | CWE-1333 | 字段敏感/模型 | 与 `no-unsafe-regex` 互补（tainted 构造 vs 模式特征）→ 共存，同 span 双报样例需评审 | 请求源 → `new RegExp` 拼接 |
| P2 | `no-dynamic-require`（taint 版） | CWE-94 | 调用图/字段敏感 | 与 JS `no-non-literal-require`：若同调用 span 可评估 `supersedes`，否则文档分工；未验证前不默认 | 请求源 → 动态 `require`/`import()` |
| P2 | `no-html-injection` 服务端响应 sink 扩展 | CWE-79 | 框架响应模型 | 与 JS `no-innerhtml-assignment` 语义重叠但位置可能不同；同 span 才走 supersedes，否则双报门禁 | Express/Koa `res.send`/模板输出；严格框架表 + FP 评审 |

**2.0 结束规则面目标：自有规则约 44~48 条（JS + engine 合计），不是硬 KPI；质量门禁优先。**

### U1.6 跨文件 helper / guard 追踪

- 复用并扩展现有 interproc 摘要：
  - 静态 import/require helper 的 **guard/sanitizer 返回值摘要**（wrapper sink / passthrough / sanitizer 已有基础，补 guard 布尔函数模式）；
  - 识别跨文件 containment helper（如返回 safe path 的 `getFileNameFromUrl`）时，优先通过显式配置/模式表而非泛化名字猜；
  - 限制：动态 import/对象方法/高阶回调仍保守，文档明确边界；
- OSSF 可选上下文拉取属于 U3，但“单文件限制” miss 的规则能力归 U1.6 复测。

## 4. 验收标准

- SecBench prototype-pollution ≥25/167；OSSF preMappedNear ≥30%（≥59/197，按 README §3.1 去重拆解）；至少 2 个跨文件 guard case 在复测中从 `guard-unrecognized` 转为安全或准确召回；
- 新增 library-entry/config 测试 ≥15 个；非法配置/冲突配置错误路径 exit 2；
- 默认配置下 corpus/BugsJS 基线零未归因漂移；library-entry 模式单独报告不污染默认指标；
- Rust `cargo test`、fmt、clippy、Bun tests、bench、corpus、robustness smoke 全绿。

## 5. 风险与边界

- **库入口模式误报高**：默认关闭 + 配置/preset 显式开启；基准单独报告；业务项目可按需启用并配合 baseline；
- **source 模型扩展破坏绑定感知精度**：新增 source 必须走绑定解析，禁止裸名字匹配；source/sink 表登记期交叠校验；
- **深合并规则泛化过度**：先语法模式后 taint；要求外部入口/递归条件；不允许按包名特判；每个 FP 簇逐条复核；
- **跨文件分析成本**：guard 摘要复用现有不动点框架，限制轮次与文件范围；性能预算 U4.3 验证。
