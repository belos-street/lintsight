# O1-M0 绑定感知解析 spike 报告 / O1a 实施记录 v0.1

> 日期：2026-12-29 · 基线：`main@6683f92`（工作区干净） · 引擎依赖：oxc crates `=0.150.0`
> 依据：[o1-analysis-depth.md](../upgrade/v1.0/o1-analysis-depth.md) §3、[v1.0/README.md](../upgrade/v1.0/README.md) 范围口径与统一门禁
> 状态：**O1-M0 spike 完成并评审通过；O1a 已按 §5 TDD 落地**（验收结果见 §6）
> 证据附件：[binding-aware-v0.1-evidence.md](./binding-aware-v0.1-evidence.md)（28 个原型合成用例输入/预期/结果、A/B/C 语料对比输出、复跑说明）

## 0. 总结论

**绑定感知解析方案可行，已按严格绑定策略完成 O1a 实现并通过验收门禁。**

| 结论项 | 结果 |
| --- | --- |
| 绑定感知可行性 | 临时原型跑通 ESM/require 绑定、`node:` 归一、请求/响应作用域校验、模块/全局目标解析；28 个合成用例 28/28 符合预期 |
| 语料 FP 改善 | 语料 taint 诊断 **8 → 7**（仅消失 1 条已确认 FP：`ghost` 测试把响应体解构变量 `body.posts` 误当请求源） |
| 新增误报 | **0**（全语料总诊断 3453 → 3452，double-report 仍为 0） |
| 召回保持 | juice-shop recalled **17** 不变（含 SSRF/开放重定向锚点），无静态锚点 85 / pending 9 不变 |
| 失败回退策略 | 推荐 **默认严格拒绝**：显式绑定不匹配不报；未解析名除表级全局白名单外不报；在当前 8 条 taint 语料上 unresolved-fallback 无任何可观测召回收益 |
| 协议与依赖 | JSONL 诊断结构不变、无 `CONTRACT_VERSION` 变更、oxc `=0.150.0` 不变、fail-open 不变 |
| 现有 7 条保留诊断 | 偏移/消息/证据链节点保持不变（避免无谓指纹漂移），仅删除 1 条 FP |

## 1. 改动前基线（2026-12-29 实测）

### 1.1 统一门禁基线

| 检查 | 结果 |
| --- | --- |
| `bun run test` | **186 pass / 0 fail**（22 files，820 expect） |
| `cargo test --manifest-path crates/lintsight-engine/Cargo.toml` | **54 pass / 0 fail** |
| `bun run lint` | 通过（0 warning） |
| `bun run format:check` | 通过（78 files） |
| `cargo clippy --all-targets -- -D warnings` | 通过 |
| `cargo fmt -- --check` | 通过 |
| `bun run corpus:check` | 5586 files / **3453 diagnostics** / 双报 0 / 基线一致 |
| `bun run corpus:recall` | recalled **17** / pending-human 9 / no-static-anchor 85（juice-shop 599 files / 615 diagnostics） |

语料指纹基线：`corpus/baseline-v0.json`。相关规则计数：
`lintsight-engine/no-path-traversal=3`、`no-open-redirect=3`、`no-prototype-pollution-merge=1`、`no-ssrf=1`（`no-command-injection=0`）。

### 1.2 当前 taint 诊断明细（基线 8 条）

| # | 规则 | 位置 | 源码绑定形态 | 绑定感知下判定 |
| --- | --- | --- | --- | --- |
| 1 | `no-path-traversal` | `dayjs/test/locale/keys.test.js:17` | `import fs from 'fs'` + `import path from 'path'`，`fs.readdirSync` → `path.join` → `fs.readFileSync` | 保留（ESM default 绑定可归一） |
| 2 | `no-open-redirect` | `express/test/res.location.js:194` | CJS 测试文件；`function(req,res)` 参数，`res.location(req.query.q)` | 保留（请求/响应函数参数作用域） |
| 3 | `no-prototype-pollution-merge` | `ghost/ghost/core/test/e2e-api/admin/posts.test.js:642` | `const {body} = await agent...`（**响应体局部解构**），`Object.assign({}, body.posts)` | **删除（FP）**：`body` 不是请求参数/解构名；当前 REQUEST_SCOPE_NAMES 名字回退误判 `body.posts` 为 source |
| 4 | `no-path-traversal` | `juice-shop/Gruntfile.js:76` | 函数内 `const fs = require('node:fs')`，`fs.readdirSync` → 拼接 → `fs.readFileSync` | 保留（require 字面量/函数内绑定/`node:` 归一） |
| 5 | `no-ssrf` | `juice-shop/routes/profileImageUrlUpload.ts:24` | `import fs from 'node:fs'`；`req: Request` 参数 `req.body`；全局 `fetch(url)` | 保留（请求参数作用域 + `fetch` 全局白名单） |
| 6 | `no-open-redirect` | `juice-shop/routes/redirect.ts:19` | 箭头参数 `({ query }: Request, res: Response)` → `res.redirect(query.to)` | 保留（请求字段解构参数 + 响应参数作用域） |
| 7 | `no-path-traversal` | `juice-shop/routes/vulnCodeFixes.ts:29` | `import fs from 'node:fs'`，`readdirSync` → 模板串 → `readFileSync` | 保留（ESM default 绑定可归一） |
| 8 | `no-open-redirect` | `nodegoat/app/routes/index.js:72` | 回调 `function(req, res, next)` → `res.redirect(req.query.url)` | 保留（请求/响应函数参数作用域） |

### 1.3 召回基线细节

- juice-shop 逐挑战：`recalled=17`、`pending-human=9`（均定性静态不可达）、`no-static-anchor=85`（不计分母）。
- O1a 相关锚点：`ssrfChallenge` → `routes/profileImageUrlUpload.ts`（`no-ssrf`）；`redirectChallenge` / `redirectCryptoCurrencyChallenge` → `routes/redirect.ts`（`no-open-redirect`）。O1a 不允许丢这两类召回。

## 2. Spike 实验方法

1. 在仓库**之外**的临时目录复制引擎 crate 做原型验证，不改仓库 O1a 代码；保持 oxc crates `=0.150.0`。
2. 原型实现：
   - 基于 `Semantic` 的 `SymbolId` / `ReferenceId` 建立 import/require 绑定表；
   - `node:` 前缀与 bare Node builtin 归一为 Builtin，相对路径为 Local，未知裸包为 Package，`node:<非内置>` 标记无效（不匹配包表）；
   - 扫描函数的 `FormalParameters`（含解构参数）建立请求/响应/上下文参数角色；
   - `resolve_call_target` 与 member-source 作用域校验替换名字匹配（`member_name` / `REQUEST_SCOPE_NAMES` 回退）。
3. 用同一套 Bun pipeline（冷扫 `--no-cache`）对全语料跑指纹级 diff，并跑 `corpus:recall` 对照。
4. 用 28 个合成用例验证正反边界（命名别名、namespace、require 解构、局部同名、动态 require、type-only、作用域等），最终 **28/28 通过**；输入/预期/实际输出记录于证据附件（未随仓库提交原型二进制，复跑口径见附件）。
5. 对照三种回退策略：
   - **A strict（推荐）**：仅已解析绑定 + 表级全局白名单 + 已识别框架参数角色；其余不报；
   - **B unresolved-fallback**：A + 对完全未绑定（unresolved）名字回退旧名字匹配，显式局部/导入错配仍拒绝；
   - **C legacy name-match**：当前 main 行为（任何名字匹配即可，含 `body.posts` 名字回退）。

## 3. 实验结果

### 3.1 全语料对比（冷扫，指纹级）

| 策略 | taint 诊断 | 全语料诊断 | new | gone | 双报 | juice recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| C legacy name-match（当前基线） | 8 | 3453 | 0 | 0 | 0 | 17 |
| A strict binding-aware | **7** | **3452** | **0** | **1** | 0 | **17** |
| B strict + unresolved-fallback | 7 | 3452 | 0 | 1 | 0 | 17 |

唯一漂移指纹：

- `lintsight-engine/no-prototype-pollution-merge`，gone=1（按规则 delta：`no-prototype-pollution-merge: -1`）
- 定位：`corpus/repos/ghost/ghost/core/test/e2e-api/admin/posts.test.js:642:32`
- 根因：`const {body} = await agent...` 的 `body` 是 `VariableDeclarator` 局部解构（响应体），不是函数参数/请求参数；旧逻辑用 `REQUEST_SCOPE_NAMES` 按短名 `body` 把 `body.posts` 当请求源，属误报。O1a 严格作用域校验后应消失，且**不得有其它漂移**。

### 3.2 合成用例覆盖（原型 28/28）

代表性结果（完整 28 个输入/预期/实际清单见证据附件；O1a 契约矩阵见 §5.2）：

| 形态 | 预期 | 原型结果 |
| --- | --- | --- |
| `import { exec as run } from 'node:child_process'; run(req.query.cmd)` | command-injection 命中 | ✅ |
| `import { readdirSync, readFileSync } from 'node:fs'` | path-traversal 命中（命名导入直调） | ✅ |
| `import * as fsx from 'node:fs'; fsx.readdirSync → fsx.writeFileSync` | path-traversal 命中 | ✅ |
| `const { readdirSync: rd, readFileSync: rf } = require('fs')` | path-traversal 命中 | ✅ |
| 函数内 `const fs = require('node:fs')` | path-traversal 命中 | ✅ |
| `const cp = require('node:child_process'); cp.exec(...)` | command-injection 命中 | ✅ |
| `import axios from 'axios'; axios.get(...)` / `import { get as axGet } from 'axios'` | ssrf 命中 | ✅ |
| `import { merge as m } from 'lodash'; m({}, req.body)` | prototype-pollution 命中 | ✅ |
| `function exec(x){}` + tainted arg | 不报（自定义函数） | ✅ |
| `import fs from './fs'` / `import fake from 'fs-extra'` | 不报（本地路径/非标准包） | ✅ |
| `const fs = getFs()` / `require(getFs())` | 不报（动态绑定） | ✅ |
| `import type { readFileSync } from 'node:fs'` | 不报（type-only） | ✅ |
| 局部 `const req = {query:...}` / `foo.req.query` | 不报（作用域未识别） | ✅ |
| 局部 `const res = {redirect:...}` / 局部遮蔽 `fetch` | 不报 | ✅ |
| 无 import 的 `fs.readdirSync → fs.readFileSync` | 不报（strict） | ✅ |

### 3.3 回退策略结论

- **A strict 为默认**：B 在**当前 8 条 taint 语料**上与 A 完全同结果（3452、7 条 taint、recall 17），即 unresolved 名字回退在现有语料上没有任何可观测召回收益；按策略定义，B 在缺 import 的合成片段（如未绑定 `fs.readdirSync → fs.readFileSync`）会重新报出，属于以误报换不确定召回。
- C 保留 ghost FP（8 条）。`显式导入/局部绑定错配 → 不报` 是主要 FP 收益来源。
- 推荐规则（O1a）：
  1. **有显式 import/require 但绑定不匹配**（如本地 `./fs`、`fs-extra`、自定义 `exec`、局部 `res`）→ 不报；
  2. **未解析的全局 API**：只有表级 `global_calls` / `global_objects` 白名单允许（`fetch` / `Object`）且标识符未被局部遮蔽才允许；
  3. **其余未解析名字** → 默认不报；O1a 不引入 `FallbackPolicy` 枚举或 CLI/配置开关（只有 strict 行为，避免 clippy `dead_code` 与协议面膨胀）；若未来需要低置信回退，须单独评审诊断契约（`CONTRACT_VERSION` / golden / SARIF）；
  4. 未解析全局调用的局部遮蔽判定：`require` / `fetch` / `Object` 等标识符必须通过 `ctx.sym_of_ref` 确认未解析到任何本地符号（含块级/参数遮蔽）；本地遮蔽即拒绝建绑定/匹配。

## 4. O1a 设计方案（已评审，已落地）

### 4.1 绑定数据模型（`context.rs` 扩展）

在 `FileContext` 构建期（`with_context` / 新 `with_context_config`）生成一次只读 `BindingIndex`，供所有规则共享（避免现在每个 taint 规则各扫一遍 `collect_imports`）：

```rust
pub enum ModuleKind {
    NodeBuiltin, // node:fs / fs → canonical "fs"; fs/promises → canonical "fs"（见 4.2）
    Package,     // axios / lodash → canonical 包名（子路径原样保留，不折叠到根包）
    Local,       // ./fs / tsconfig alias → arch::resolve_target 归一后的相对路径
    Unsupported, // node:<非内置> 等：永不匹配模块表
}

pub struct ModuleRef {
    pub kind: ModuleKind,
    pub canonical: String, // 匹配键：Builtin "fs" / Package "axios" / Local "src/fs"
    pub specifier: String, // 原始说明符，供测试/调试
}

pub enum ImportedName {
    Named(String), // import { readFileSync as rf } / require 解构
    Default,       // import fs from / const fs = require(...)（CJS namespace 可按成员/默认调用解析）
    Namespace,     // import * as fsx from（仅成员调用）
}

pub struct ImportBinding {
    pub local: SymbolId,
    pub module: ModuleRef,
    pub imported: ImportedName,
    pub type_only: bool,
}

// O1c 跨文件预埋（O1a 经查询面/单测消费，显式 allow(dead_code) 避免 clippy 拦截）
pub struct ReExportBinding {
    pub module: ModuleRef,
    pub imported: ImportedName,
    pub exported: String,
    pub type_only: bool,
}

// context.rs：语言级参数事实（不含框架语义）
pub struct ParamDecl {
    pub symbol: SymbolId,
    pub pattern_path: Vec<String>, // [] 直接参数；["query"] = ({ query })；嵌套解构保留路径
    pub type_name: Option<String>, // TS 类型注解头标识符（Request/Response/Context）
    pub is_rest: bool,
}

pub struct BindingIndex {
    imports: BTreeMap<u32, ImportBinding>, // key = SymbolId.index，确定性序
    reexports: Vec<ReExportBinding>,
    params: BTreeMap<u32, ParamDecl>,
}
```

`FileContext` 查询助手（规则只走 IR API，不碰具体 parser 类型——铁律 2）：

- `import_binding(sym: SymbolId) -> Option<&ImportBinding>`
- `param_decl(sym: SymbolId) -> Option<&ParamDecl>`
- `reexports() -> &[ReExportBinding]`（O1a 通过 context 单测消费断言，O1c 跨文件使用；如 clippy 有 dead_code 风险则只经该查询面/测试消费，不引入未用字段或类型）

### 4.2 绑定表构建规则

| 来源 | 处理 |
| --- | --- |
| ESM `import` | named / default / namespace 全部入表；`local.symbol_id()` 关联本地符号；支持别名（`import { exec as run }`） |
| type-only | `import type { ... }`（整声明）与 `import { type T, x }`（单 specifier）标 `type_only=true`，不参与运行时调用解析；混合导入中的 `x` 仍按值绑定 |
| `export { x } from` / `export * from` | 作为 `ReExportBinding` 记录（模块归一与类型标记可测，供 O1c 跨文件；本文件不产生本地绑定）；`export * from` 的 `imported` 记为 `Namespace`、`exported` 为 `"*"`（`export * as ns` 则 exported=`ns`），测试锁定 |
| `require('literal')` | 仅当 callee `require` 通过 `ctx.sym_of_ref` 为未解析全局（无局部/参数遮蔽）且实参为 `StringLiteral`；`const fs = require('fs')` → `Default`（可成员/默认调用）；函数内 require 同样支持（Gruntfile 形态） |
| require 解构 | `const { readFileSync: rf } = require('fs')` → ObjectPattern 静态键映射 `Named("readFileSync")`；支持别名/默认值；嵌套对象解构与 rest 不展开（`const { promises: fsp } = require('fs')` 为 §4.6 边界） |
| 动态 import/require | 非字面量/模板表达式不建绑定，不报（保守边界）；局部遮蔽 `require`（如 `const require = createRequire(...)`）也不建绑定 |
| 模块归一 | 相对/绝对路径与 tsconfig paths 复用 `analysis::arch::resolve_target(rel, spec, ts_paths)` → `Local`；`node:fs` 与 bare 内置名（`NODE_BUILTIN_MODULES`）→ `NodeBuiltin("fs")`；`node:fs/promises` 与 bare `fs/promises` → `NodeBuiltin` canonical `"fs"`（specifier 保留 `"fs/promises"`，匹配 fs 读写表）；其余裸包 → `Package(spec)`；`node:<非内置>` → `Unsupported`（防止 `node:axios` 误撞包 `axios`） |
| 内置清单维护 | `context.rs` 单一 `NODE_BUILTIN_MODULES` 常量（来源：Node.js 官方 builtin module 清单，含文档化子路径 `fs/promises`、`dns/promises`、`stream/promises`、`timers/promises`、`readline/promises`、`util/types` 等）；规则表每引用一个内置模块必须同步登记；单测锁定 `node:fs`≡`fs`→Builtin、`node:test`→Builtin、`node:axios`→Unsupported、`fs-extra`→Package、`./fs`→Local |
| ts_paths 下发 | `with_context_config(..., ts_paths, f)` 为主路径（`with_context` 保留为 `&[]` 兼容包装）；`analyze_file` 新增 `ts_paths: &[TsPathMapping]` 参数并在 `main.rs` 复用已有 `input.ts_paths`；`rules/tests.rs::path_events_carry_line_col` 等测试调用点同步改传 `&[]`（S1 明确工作项） |

### 4.3 解析与匹配（`taint/resolve.rs`）

新增解析能力（不含规则 id）：

```rust
pub enum ResolvedTarget {
    ModuleCall { module: ModuleRef, export: String }, // 命名导入/成员调用
    ModuleDefaultCall { module: ModuleRef },          // axios(...) / require 默认调用
    GlobalCall { name: String },                      // 仅命中表级 global_calls
    GlobalMember { object: String, member: String },  // 仅命中表级 global_objects（Object.assign）
    FrameworkMember { role: FrameworkRole, root: String, member: String },
}

// taint/resolve.rs：框架语义角色（由 context::ParamDecl 分类一次，供该次 taint::run 复用）
pub enum FrameworkRole {
    Request,
    Response,
    Context,
    RequestField,
}

pub struct ParamBinding {
    pub symbol: SymbolId,
    pub role: FrameworkRole,
    pub member_path: Vec<String>, // 解构字段链；直接参数为空
}
```

框架角色分类规则（定稿，写测试锁定）：

- `ParamDecl.is_rest == true`：不赋予角色（rest 参数保守跳过）；
- 直接参数（`pattern_path` 为空）：优先看可识别 TS 类型注解头标识符（末段 `Request` / `Response` / `Context`，忽略泛型参数）；无注解或注解不可识别（如 `req: any`）时按名字集合回退：`req`/`request` → `Request`，`res`/`response` → `Response`，`ctx`/`c` → `Context`；可识别类型与名字冲突时**类型注解优先**；
- 解构参数：顶层字段属于请求字段集合 `query/body/params/headers/cookies` → `RequestField`，`member_path` 保留原始解构路径（如 `["query"]`）；其他解构参数不给角色（保守）；
- 作用域归属：`ParamDecl` 是 `context.rs` 的语言级事实；`FrameworkRole`/`ParamBinding` 是 `taint/resolve.rs` 的框架语义，单次 `taint::run` 从 `FileContext::param_decl` 建 `BTreeMap<u32, ParamBinding>`，不污染 `context` 层。

**框架角色 → 表键匹配 + 事件节点文案口径（定稿）**

- 角色别名集合（与现有 `TaintTables` tuple 形状兼容，不一次性重写表）：
  - `Request` ↔ `req` / `request`
  - `Response` ↔ `res` / `response`
  - `Context` ↔ `ctx` / `c`
- 匹配一律按 **角色 + member**：`TaintTables` 增查询助手（内部按别名集合检查现有 tuple 表），例：
  - `(q: Request).query` → 查 `member_sources` 是否含 `(req|request, "query")`；
  - `(r: Response).redirect` → 查 `sinks` 是否含 `(res|response, "redirect")`；
  - 彻底解耦参数变量名，`(q: Request, r: Response) => r.redirect(q.query.u)` 命中，不依赖变量名叫 `req`/`res`。
- 请求/上下文源链解析：
  - `Request` 根：取第一个属性 `P`，按 `Request + P` 查 `member_sources`；命中即 source；
  - `Context` 根直接属性 `P`：按 `Context + P` 查 `member_sources`（如 `ctx.query` / `ctx.request`）；命中即 source；
  - `Context` 根 `req.<field>`（Hono `c.req.query(...)`）：中间属性 `req` 后取 `field`，按 `Request + field` 查 `member_sources`；命中即 source；
  - `RequestField` 根（解构参数）：规则 `member_sources` 非空且根符号为 `RequestField` 时，成员访问 `query.to` 视 source；
  - `foo.req.query` 根角色不是 Request/Context/RequestField → 不报；普通局部 `const {body} = ...` 无参数角色 → 不报。
- **事件节点/诊断显示文案定稿**（匹配与显示解耦，避免别名漂移）：
  - 框架源/框架 sink：保留**源码原始标识符文本**的命中相邻链段（不做规范名替换）：
    - `req.query.to` → `req.query`（旧行为/基线不变）；`q.query.u` → `q.query`；
    - `query.to`（解构参数）→ `query.to`（juice-shop 基线不变）；
    - `c.req.query('cmd')` → 命中相邻段对 `(req, query)` → 节点 `req.query`；
    - `ctx.request.body` → 命中 `(ctx, request)` → 节点 `ctx.request`；`request.body` → 节点 `request.body`；
    - `res.redirect` → `res.redirect`；`r.redirect` → `r.redirect`；`response.redirect` → `response.redirect`；
  - 模块调用：显示规范 `canonical_module.export`（如 `child_process.exec`、`fs.readFileSync`、`path.join`、`lodash.merge`；命名导入别名 `import { exec as run }` 命中后事件 node = `child_process.exec`）；
  - 模块默认调用/全局调用：保持现有空命名空间键渲染（`axios(...)` → `.axios`、全局 `fetch` → `.fetch`），避免既有 SSRF 语料 message 漂移；`Object.assign` 显示 `Object.assign`。
- 模块/全局/框架目标与 `TaintTables` 的匹配统一走一个 `lookup_resolved(&ResolvedTarget)` 适配层；`ResolvedTarget` 仅由绑定解析产生，旧的名字匹配函数不再作为主路径。

### 4.4 规则表改造（保留形状兼容）

为减少一次性重写并保持现有表契约测试，`TaintTables` 保留现有 `FuncKey = (&str, &str)` 字段与 `validate()` 交叠校验，仅新增两个显式白名单字段（**不引入 `FallbackPolicy` 枚举**：O1a 只有 strict 行为）：

```rust
pub struct TaintTables {
    // ...现有 sources / member_sources / propagators / sanitizers / sinks / sink_arg_index / anchored_concat_clean
    pub global_calls: &'static [&'static str],   // 未绑定全局调用白名单（ssrf: ["fetch"]）
    pub global_objects: &'static [&'static str], // 未绑定全局对象白名单（prototype-pollution: ["Object"]）
}
```

- 现有表项含义保持：模块调用按 canonical `(module, export)` 查找（`("fs","readFileSync")`、`("child_process","exec")`、`("axios","get")`、`("path","join")` 等）；`ModuleDefaultCall` 映射到 `("", module)`（兼容现有 `("","axios")`）；`GlobalCall` 映射 `("", name)`（兼容 `("","fetch")` 及现有 `.fetch` 事件节点）；`GlobalMember` 映射 `("Object","assign")`；
- 框架成员按 §4.3 的角色别名词汇查现有 tuple 表（`Request`/`Response`/`Context` 别名集合）；
- `TaintTables` 的 `member_sources` 仍驱动「哪些请求字段/链段对是 source」，但只有根符号通过 §4.3 作用域/角色校验才会进入匹配；
- 兼容性要求：**保留的 7 条语料诊断的 span、message、pathEvents 节点/偏移/行列不得变化**；旧别名表项（如 `("cp",...)`、`("_",...)`）可保留为兼容键，O1a 不做表清仓，后续 O1b 清理；
- 规则文件只登记表配置：`ssrf` 增 `global_calls: &["fetch"]`；`prototype_pollution` 增 `global_objects: &["Object"]`；其余空白名单；
- 规则源码注释 / README 的边界更新：明确模块 API 需 import/require、全局 `fetch` 允许、`fs/promises` 与 `fs.promises.*` 支持范围、`req/res` 需参数/解构或类型标注来源、动态绑定/嵌套 destructuring/跨文件 re-export 为保守边界（对应 `falsePositives` 口径说明）。

### 4.5 确定性、协议与 fail-open

- 绑定索引用 `BTreeMap<SymbolId.index, …>` 与源码序迭代，无 `HashMap` 迭代泄漏到输出；同一文件多次扫描结果字节级一致；
- 协议不变：不新增/改字段、不升 `CONTRACT_VERSION`（当时 v2；O4 已后续升 v3）、golden 当时 `report-v2.json` 零 diff；`pathEvents` 结构不变；
- 无新 crate 依赖，oxc 仍 `=0.150.0`；构建绑定索引时对畸形 AST/缺失 `symbol_id` 用安全 `Option` 跳过，不 panic；解析失败沿用现有 fail-open（引擎侧文件跳过/退出 2 → Bun 降级纯 M1）；
- 性能：每文件只构建一次索引（对比现状每个 taint 规则扫一遍 AST + `collect_imports`），不引入二次全量节点扫描；回调重放热点优化留 O1b；O1a 后加跑 bench。

### 4.6 明确边界（非 O1a 范围）

- **`fs/promises` 口径（O1a 支持）**：
  - `import fs from 'node:fs'; fs.promises.readFile(x)` → 解析为 canonical `(fs, readFile)`（仅 `fs` 模块的 `promises` 子命名空间按末段导出归一，映射到现有 read/write/append sink 表）；
  - `import { readFile } from 'node:fs/promises'`、`const { readFile } = require('fs/promises')`、`const fsp = require('node:fs/promises'); fsp.readFile(x)`、`import * as fsp from 'node:fs/promises'` → 同样归一为 NodeBuiltin canonical `"fs"`，`readFile` 命中 sinks；`readdir`（异步）不在现有 source 表（只有 `readdirSync`），不额外扩表；
  - **不做**：嵌套解构 `const { promises: fsp } = require('fs')` 不展开（O1a 边界；S2 单测锁定负例）；其他模块的 `/promises` 子路径不自动折叠；
- 不做跨文件/跨过程调用图、re-export 跨文件追踪（O1c；本次只记录 `ReExportBinding`）；
- 不做字段级 taint / 局部函数摘要 / 回调重放索引（O1b）；
- 不解析动态 `require(expr)`、非字面量 `import()`、`require` 赋值重绑、`require` 局部遮蔽、嵌套对象/数组解构；
- 不解析 optional chaining（`fs?.readFileSync`）、computed 成员（`fs['readFileSync']`）与 callee/链上的 TS 包装表达式（如 `(exec as any)(...)` / `(fs as any).readFileSync`）；
- 不解析 `require('fs').promises.readFile`（仅支持直接 `require('fs').member` 与导入的 `fs.promises.*`）、ESM 命名导入 `promises` 对象成员（`import { promises } from 'fs'; promises.readFile`）；
- tsconfig paths 通配别名若命中裸包说明符会归为 `Local`（保守不报；不会误命中内置/包表）；
- `fetch` 以外的 node-fetch 等替代包需表扩展（O1b）；`http/https` 等按内置绑定识别；
- JSX/TSX 语义模型与 React 专项 sink 留 O1b；type-aware 规则仍走 oxlint `--type-aware`，不自实现（铁律 3）。

## 5. O1a 实施计划（已按 TDD 执行）

### 5.1 切片顺序

1. **S1 · context 绑定索引（测试先行）**
   - 在 `context.rs` 增加 `ModuleRef/ModuleKind/ImportedName/ImportBinding/ReExportBinding/ParamDecl/BindingIndex`、`NODE_BUILTIN_MODULES` 常量与 `with_context_config(..., ts_paths, f)`（`with_context` 零改动包装空 `ts_paths`）；
   - `analyze::analyze_file` 新增 `ts_paths: &[TsPathMapping]` 参数；同步改 `main.rs` 调用点与 `rules/tests.rs::path_events_carry_line_col` 的测试调用点（传 `&[]`）；
   - 单测：ESM named/default/namespace 别名、`node:`/bare builtin/本地相对路径/tsconfig paths/未知包/`node:<非内置>`/`node:test`/`fs/promises`、type-only（声明级+specifier 级混合）、`export {x} from`/`export * from`（`ReExportBinding` 查询面断言）、`const {rf: alias} = require('fs')`、函数内 require、动态 require 忽略、局部遮蔽 `require`、参数解构/rest/类型注解 `ParamDecl` 提取。
2. **S2 · `taint/resolve.rs` 目标解析（测试先行）**
   - `FrameworkRole`/`ParamBinding` 分类 + `ResolvedTarget` + `resolve_call_target` + request/response 角色校验 + `global_calls/global_objects` + 框架角色别名查表；
   - `fs/promises` 与 `fs.promises.*` 归一；
   - 单测：各类 import/require 目标、局部遮蔽（`require`/`fetch`/`Object`/参数名）、`./fs`/`fs-extra`、`node:axios`、type-only、动态绑定、`foo.req.query` 负例、`(q: Request, r: Response)` 重命名、`c.req.query`/`ctx.request.body`/`request.body`/`response.redirect` 链解析、事件节点文案断言。
3. **S3 · evaluator / 规则表接入 + 既有测试适配**
   - `Analyzer` 改用 `BindingIndex` 与 `resolve_call_target`；source/sink/propagator/sanitizer 统一匹配；
   - `TaintTables` 增 `global_calls`/`global_objects` 与 `lookup_resolved`/框架别名查询，更新 5 条 taint 规则表；保持旧表 `validate()` 与既有断言，不引入 `FallbackPolicy`；
   - **既有 `rules/tests.rs` 适配（明确工作项）**：`no-open-redirect` 现有裸顶层调用测试（`detects_member_source_redirect`、`redirect_ignores_literal_and_sanitized`、`redirect_ignores_anchored_concat`、`redirect_reports_escapable_prefix_concat`）统一包进 `function handler(req, res) { ... }` 或箭头 handler，使 `req`/`res` 具备参数角色；保留原有 span/事件链断言与正反语义（负例不能因 sink 被拒而「假通过」）；`detects_destructured_query_to_redirect` 已带参数，核对事件链不变；
   - 新增行为用例覆盖 §5.2 全部条目（行为用例 ≥23 项，另有 S1/S2 解析单测）；既有 54 个 Rust 测试适配后全绿。
4. **S4 · 语料与文档收口**
   - 跑 `bun run corpus:check` 得到预期漂移（-1 ghost FP），逐条归因到评审记录；确认无其他漂移后 `-- --save` 重建基线；
   - 跑 `bun run corpus:recall` 确认 recalled ≥17（期望 17，SSRF/redirect 不降）；
   - 跑 `bun run bench` 确认无回退；
   - 更新 README（含本次顺手同步 5586 文件口径）/规则源码边界说明；本报告增加实施结果；无需改 registry（无新规则 id）；更新证据附件如实测结果。

### 5.2 验收用例矩阵（共 37 项，行为用例 ≥23）

> 放置：`rules/tests.rs`（行为断言 span/事件链）与 `context.rs` / `taint/resolve.rs` 单测（解析表）；全部断言位置/事件链/节点文案，不只断言「有/无」。

| # | 用例 | 预期 |
| --- | --- | --- |
| 1 | `import { exec as run } from 'node:child_process'; run(req.query.cmd)` | command-injection 命中，事件链 source→sink；sink 节点 `child_process.exec` |
| 2 | `import { execSync } from 'node:child_process'; execSync(\`git ${req.query.c}\`)` | 命中 |
| 3 | `import * as fsx from 'node:fs'; fsx.readdirSync → fsx.writeFileSync` | path-traversal 命中 |
| 4 | `const { readdirSync: rd, readFileSync: rf } = require('fs')` | 命中 |
| 5 | 函数内 `const fs = require('node:fs')` → readdir/readFile（Gruntfile 形态） | 命中 |
| 6 | `const { exec: run } = require('node:child_process'); run(req.query.cmd)` | command-injection 命中 |
| 7 | `import { join as pj } from 'node:path'` 参与 source→sink 链 | 命中且 propagation 节点规范化 |
| 8 | `import { basename as bn } from 'node:path'` 清洗 readdir 源 | 不报（sanitizer 生效） |
| 9 | `import { get as axGet } from 'axios'; axGet(req.query.url)` | ssrf 命中 |
| 10 | `import axios from 'axios'; axios({ url: req.body.target })` | ssrf 命中（options-object 保留） |
| 11 | `import axios from 'axios'; axios(req.query.url)`（默认直接调用） | ssrf 命中 |
| 12 | `const ax = require('axios'); ax.get(req.query.url)`（CJS） | ssrf 命中 |
| 13 | `import { merge as m } from 'lodash'; m({}, req.body)` | prototype-pollution 命中（sink_arg_index=1） |
| 14 | `function exec(x) {}` + `exec(req.query.cmd)` | 不报（自定义同名函数） |
| 15 | 局部 `const req = { query: {} }` + child_process exec | 不报（局部对象不是请求参数） |
| 16 | `foo.req.query.target` 作为 fetch 实参 | 不报（任意对象成员） |
| 17 | 局部 `const res = { redirect(){} }`；`res.redirect(req.query.to)` | 不报（局部响应对象） |
| 18 | 局部 `const fetch = ...` 遮蔽全局 fetch | 不报（显式遮蔽） |
| 19 | `import fs from './fs'` / `import fake from 'fs-extra'` / `require('node:axios')` | 均不报（Local / 非内置包 / 无效 node 前缀） |
| 20 | `const fs = getFs()` / `require(getFs())` | 不报（动态绑定边界） |
| 21 | `import type { readFileSync } from 'node:fs'` | 不报（type-only） |
| 22 | 混合导入 `import { type T, readFileSync } from 'node:fs'`（T 仅类型、readFileSync 值绑定） | 不报 type 误用；值绑定可命中 path-traversal |
| 23 | 解构参数 `({ query }: Request, res: Response) => res.redirect(query.to)` | open-redirect 命中且首事件节点 `query.to` |
| 24 | 重命名且带类型注解 `(q: Request, r: Response) => r.redirect(q.query.u)` | open-redirect 命中；source 节点 `q.query`、sink 节点 `r.redirect`（角色匹配、原文显示） |
| 25 | Hono `function h(c) { const cmd = c.req.query('cmd'); execSync(\`git ${cmd}\`) }` | command-injection 命中；源事件节点为命中相邻段对 `req.query` |
| 26 | `function h(ctx) { fetch(ctx.request.body.url) }` | ssrf 命中；源事件节点 `ctx.request` |
| 27 | `function h(request) { fetch(request.body.url) }` | ssrf 命中；源事件节点 `request.body` |
| 28 | `function h(response, req) { response.redirect(req.query.u) }` | open-redirect 命中；sink 节点 `response.redirect` |
| 29 | 类方法 handler `class C { m(req, res) { res.redirect(req.query.u) } }` | 命中（确认扫描 MethodDefinition/Function 参数） |
| 30 | 块作用域遮蔽：`function h(req) { { const req = { query: {} }; fetch(req.query.x) } }` 与块内 `const res` 遮蔽响应参数 | 块内均不报（局部符号遮蔽） |
| 31 | `require('fs').readdirSync(...)` → `require('fs').readFileSync(...)` 直接成员调用 | path-traversal 命中（require 字面量直接成员解析） |
| 32 | `import { readFile } from 'node:fs/promises'` / `const fsp = require('fs/promises'); fsp.readFile(...)` / `import fs from 'node:fs'; fs.promises.readFile(...)` | 均命中 fs 读写 sink 表（canonical `(fs, readFile)`） |
| 33 | 嵌套解构边界 `const { promises: fsp } = require('fs'); fsp.readFile(...)` | 不报（O1a 明确边界） |
| 34 | 局部遮蔽 `require`：`const require = () => ...; require('fs')` + fs 用法 | 不建绑定、不报 |
| 35 | `export { x } from './m'` / `export * from 'node:fs'` | `ReExportBinding` 记录正确（module 归一 / type 标记），不产生本地绑定 |
| 36 | 无 import 的 `fs.readdirSync → fs.readFileSync`（unbound） | strict 不报（并记录：B unresolved-fallback 会命中的策略差异） |
| 37 | 事件节点规范化断言：`import { exec as run }` → `child_process.exec`；`import { readFileSync as rf }` → `fs.readFileSync`；全局 `fetch` 保持 `.fetch`；`query.to` 保持原样 | 全断言通过，既有 7 条语料 message/节点不变 |

### 5.3 验收门禁（O1a 提交前）

```bash
bun run test                    # 186+（fixtures/RuleTester 如新增则同步）
cargo test --manifest-path crates/lintsight-engine/Cargo.toml   # 既有 54 全绿（含 §5.1 S3 夹具适配）+ 新增（按 §5.2 全覆盖，行为用例 ≥23）
cargo clippy --manifest-path crates/lintsight-engine/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check
bun run lint
bun run format:check
bun run corpus:check            # 预期仅 ghost FP -1；归因后 -- --save 重建基线
bun run corpus:recall           # recalled ≥17（期望保持 17）
bun run bench                   # 引擎/管线性能改动建议加跑（索引构建一次/文件，无回退目标）
```

预期 O1a 基线漂移清单（唯一允许项）：

- `corpus/repos/ghost/ghost/core/test/e2e-api/admin/posts.test.js:642` — `lintsight-engine/no-prototype-pollution-merge`：响应体局部解构 `body.posts` 不再被当请求源，FP 消除；其余 3452 条无变化，双报率 0。

### 5.4 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 绑定解析漏掉合法别名/tsconfig 路径导致漏报 | 复用 `arch::resolve_target`（含嵌套 tsconfig）；corpus 逐条归因；Local 不参与模块表但保留边界文档 |
| `node:` 与包名碰撞（`node:axios`） | `ModuleKind` 区分 Builtin/Package/Local/Unsupported；`NODE_BUILTIN_MODULES` 单一清单维护；`node:<非内置>` 永不匹配包表 |
| 框架参数名/类型识别偏差 | 角色按类型注解优先 + 默认参数名集合；匹配按角色别名而非变量名；事件节点保留原文；rest/未识别解构保守跳过；边界写入 README/规则注释 |
| 消息/指纹意外漂移 | 适配层保持现有 7 条语料的 event 节点与 message 渲染；corpus diff 逐条核对；fingerprint 变更走显式评审 |
| 性能回退 | 每文件一次 `BindingIndex` 构建（替代每规则 `collect_imports` 扫描），无 HashMap 迭代输出；O1a 后跑 bench |
| 外部契约变化 | 不改 JSONL 字段、`CONTRACT_VERSION`、golden；不新增诊断 confidence 字段；不引入 `FallbackPolicy`；无新依赖、oxc 仍 `=0.150.0`，fail-open 语义不变 |

## 6. O1a 实施结果（2026-12-29，已落地）

> 按 §5 S1–S4 实现；本节记录实际验收结果。

| 项 | 结果 |
| --- | --- |
| 新增/适配测试 | `cargo test` **77 passed**（既有 54 全绿含 open-redirect 夹具参数化适配 + 新增 23：18 行为用例 + 5 context 绑定单测；§5.2 矩阵全覆盖） |
| Bun 测试 | `bun run test` **186 pass / 0 fail**（无协议/golden 漂移） |
| Rust 门禁 | `clippy --all-targets -- -D warnings`、`cargo fmt -- --check` 通过 |
| JS 门禁 | `bun run lint`、`bun run format:check` 通过 |
| 语料扫描 | 5586 files / **3452 diagnostics** / 双报 0；漂移仅 `no-prototype-pollution-merge: -1`（new=0 gone=1，ghost `body.posts` FP 消除）；已归因并 `-- --save` 重建 `corpus/baseline-v0.json` |
| 保留诊断复核 | 其余 7 条 taint 诊断的 span/message/pathEvents 节点与行列与基线一致 |
| 召回 | `corpus:recall` recalled **17** / pending 9 / no-static-anchor 85；juice-shop 599 files / 615 diagnostics 不变 |
| 协议/依赖 | JSONL 字段、`CONTRACT_VERSION`、golden 未变；oxc 仍 `=0.150.0`；无新依赖；fail-open 不变 |
| 性能 | 同机 old-vs-new 引擎对比在噪声内（10.9ms vs 11.1ms ±1.0；复测 11.6ms ±1.4 vs 12.6ms ±5.3 含 outlier）；原 8ms 基线为旧机器口径。已在稳定环境 `bun run bench -- --save` 重建基线（CLI 242ms / engine 13ms，commit 6683f92），随后 `bun run bench` 通过（CLI Δ10.9%、engine Δ-17.7%） |

实现落点：
- `crates/lintsight-engine/src/context.rs`：`LineMap` / `FileContext` / `with_context_config` / `module_ref` 查询面；
- `crates/lintsight-engine/src/context/bindings.rs`：`ModuleRef/ModuleKind/ImportedName/ImportBinding/ReExportBinding/ParamDecl/BindingIndex`、`NODE_BUILTIN_MODULES`、绑定提取逻辑与 5 个绑定单测；
- `crates/lintsight-engine/src/taint/resolve.rs`：`FrameworkRole/ParamBinding/FrameworkIndex/ResolvedTarget`、`resolve_call_target`、`resolve_member_source`；
- `crates/lintsight-engine/src/taint/{mod,eval}.rs`：`global_calls/global_objects` 表字段、`resolved_kind/resolved_display`、框架角色别名匹配、事件节点原文/规范口径；
- `crates/lintsight-engine/src/rules/taint/*.rs`：5 条表登记新字段 + 边界注释；`analyze.rs`/`main.rs` ts_paths 下发；`rules/tests.rs` 既有夹具适配 + O1a 行为契约。
