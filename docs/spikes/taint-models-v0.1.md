# O1b taint sanitizer / 框架模型依据 v0.1

> 日期：2026-12-29 · 基线：`main@dbdca34` · 依据：[o1-analysis-depth.md](../upgrade/v1.0/o1-analysis-depth.md) §4、[binding-aware-v0.1.md](./binding-aware-v0.1.md)
> 本文记录 O1b 新增 taint 能力（字段敏感、局部函数摘要、sanitizer/框架表、JSX/React sink）的模型口径与语料漂移归因。

## 1. 字段/属性敏感传播

- 状态键 = `(SymbolId, FieldPath)`，`FieldPath` 最多 3 层（超深截断到 3 层；空路径 = 整个值污染）。
- 对象字面量按静态键前缀传播字段（`{ url: tainted }` → path `["url"]`）；computed/动态属性与展开对象保守合并。
- 成员访问按字段路径前缀投影（`opts.url.nested` 命中 `["url","nested"]` / 整值污染），不相关字段（`opts.safe`）不污染。
- 解构赋值按字段投影（`const { user } = req.body` 整体源保持全量污染；`const { safe } = opts` 不命中 `url` 字段）。
- 索引访问 `files[i]` 仍按动态键保守：容器污染继承到结果（不猜测索引字段）。
- options 对象 `URL_KEYS`（`url/uri/baseURL/hostname`）以字段敏感方式保留：`axios({ url: tainted, timeout: tainted })` 仅 URL 字段触发 SSRF；`axios({ timeout: tainted })` 不报（`TaintTables.options_url_keys` 门控，0 误报回归）。

## 2. 局部函数摘要（同文件一层）

- 支持函数声明/函数表达式/箭头函数变量绑定；调用时以实参污点映射参数、执行体内节点（副作用 sink 报告在函数体内 sink 位置）、收集 return 表达式污点作为返回传播。
- 仅同文件一层：被调函数内部再次调用局部函数时不展开（保守截断）；递归/自调用在深度 1 截断，不循环。
- 局部 sanitizer 函数（返回 `path.basename(x)` 等清洗表达式）返回清洁 → 调用点不误报；局部函数 pass-through/字符串拼接包装正常传播。
- 每次调用前清理函数参数与函数体内绑定符号的旧污染，不把上次调用参数污点泄漏给下次调用；副作用回写仅合并外层已声明符号（不泄漏参数/局部变量）。

## 3. Sanitizer 模型

| sanitizer | 表项 | 适用范围 | 边界/误报说明 |
| --- | --- | --- | --- |
| `path.basename`（已有） | `("path","basename")` | path-traversal | 仅剥离目录成分；命名导入别名经 O1a 归一 |
| `parseInt` / `parseFloat` / `Number` | `("","parseInt")` / `("","parseFloat")` / `("","Number")` | path-traversal / command-injection / ssrf / open-redirect / no-html-injection / no-code-injection | 转换结果是数值，无法携带路径/命令/URL 注入载荷；仍须配合数值范围/业务校验。非字符串化 sanitizer：`String(...)` 不列 |
| 局部 sanitizer 函数 | 局部函数返回摘要 | 所有 taint 规则 | 仅同文件一层；跨文件/高阶函数不作为 sanitizer |

`parseInt` 等为全局调用，经 O1a `global_calls` 白名单允许后命中 `sanitizers` 表；不改变 strict 绑定策略。

## 4. 框架 / JSX / DOM 模型

- Express/Koa/Hono 请求源：`req/request/ctx/c` 参数角色 + `query/body/params/headers/cookies` 成员（O1a）；O1b 保持参数/解构/TS 类型角色校验，不引入任意对象名字匹配。
- 响应 sink：`res/response/ctx/c` 的 `redirect/location`（no-open-redirect）；`res.setHeader/cookie` 为 backlog（本次不启用）。
- 新增 `no-html-injection` sink 模型（O1b review 后收窄为**明确 HTML sink**）：
  - React JSX：`jsx.dangerouslySetInnerHTML`（只取 `__html` 字段）；
  - DOM：`dom.innerHTML` / `dom.outerHTML` 赋值目标；
  - `document.write` / `document.writeln`（全局对象白名单 `document`）。
  - **不包含**服务端响应 sink（`res/response.send|write|end`）：响应可为 JSON/纯文本/流，需 Content-Type/框架响应模型才能判定 HTML 注入；O1b review 实测宽表在 express tests 与 ghost `text/plain` 响应上产生 48 条 FP，已移除并留待独立规则/框架模型评审。
- JSX 语义：属性表达式容器、子表达式容器、spread 属性/子元素参与污点值传播；JSX 元素作为表达式时聚合属性/子节点污点（保守整值）。
- 新增 `no-code-injection` sink 模型：`eval` / `Function`（含 `new Function`）/ `node:vm` 的 `runInContext` / `runInNewContext` / `runInThisContext` / `compileFunction`。
- 消解关系：`no-html-injection` → `supersedes: ["lintsight/no-innerhtml-assignment"]`（同位置 engine→JS）；`no-code-injection` → `supersedes: ["lintsight-engine/no-eval"]`（同位置 engine→engine）；`suppressSuperseded` 已支持 engine→JS 与 engine→engine，`corpus-lib` 双报检测扩展覆盖 engine 同位置重复。
- 保守边界（已知近似）：`BlockState::taint_facts` 遇空 facts 不清除旧污染（`x = tainted; x = 'safe'` 仍保守视为污染，单调只增保证收敛）；局部函数重放仅同文件一层，递归/嵌套调用截断；局部函数 return 链已保留混合 sanitizer 事件。

## 5. 语料漂移归因（O1b）

O1b 在当前语料（5588 files：原 5586 + `corpus/react-sample` 2 个 TSX 样本）上诊断面相对 O1a（3452 diagnostics）净变化 **+1 → 3453 diagnostics**，双报 0：

| 规则 | 变化 | 归因 |
| --- | ---: | --- |
| `no-code-injection` | +3 | `nodegoat/app/routes/contributions.js` L24-26：OWASP NodeGoat 故意漏洞 `eval(req.body...)` 数据流真阳性 |
| `no-eval` | -3 | 同位置被 `no-code-injection` 通过 registry supersedes（engine→engine）抑制，消除重复报告；其余 no-eval 保持 |
| `no-html-injection` | +1 | `corpus/react-sample/App.tsx` 合成样本 `dangerouslySetInnerHTML={{ __html: req.query.comment }}` 真阳性；`Safe.tsx` 零命中；服务端响应 sink 已移出 O1b 模型（不引入 express/text-plain FP） |

其余规则（path-traversal / command-injection / ssrf / prototype-pollution / open-redirect）无新增/消失漂移；juice-shop recall 保持 17。
