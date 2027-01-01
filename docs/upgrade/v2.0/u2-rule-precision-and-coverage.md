# U2 · 规则精度与覆盖

> 优先级：P0/P1 · 预估：15~22 人日 · 依赖：U1.3 guard/sanitizer、U4.1 共享绑定解析、U3 对比评测

## 1. 目标与原则

- 目标：在不牺牲精度/性能的前提下补齐社区开源 JS/TS 安全规则的高价值缺口；让规则输出可解释、可分层、可配置。
- 原则：
  - 每条规则先 fixture（≥3 bad / ≥2 good，安全形态覆盖），再实现；不按包名/CVE 特判；
  - 不能以“召回提升”换取新的高噪音簇；新增/降低默认诊断必须走 corpus + BugsJS + 外部 benchmark 归因；
  - 规则 ID、message 与指纹口径保持稳定；message 变更视同 breaking，显式评审；
  - 低置信度规则分层为 advisory，不混入高置信精度指标。

## 2. 关键规则工作项

### U2.1 ReDoS：`no-unsafe-regex` 升级（目标 SecBench ≥25/77）

现状：15/77（file-hit 22）；遗留问题：定义行/使用行位置语义、部分动态/函数返回正则、相邻重叠量词、可空重复、重叠 alternation、装饰性安全分组。

- 位置语义与指纹（与 U4.2 RFC 联动，timebox 2 人日，不阻塞 2.0）：
  - 默认沿用 `0904267` 已落地口径：变量定义与使用分离时优先使用行（`.test/.exec/.match/.replace/.split`）；仅定义无使用时仍在定义行报告；**不默认同一问题双报定义+使用**（曾验证会令 BugsJS redos 25→50）；
  - 模块级常量/局部变量是否改为“仅定义行”由 RFC 决定；若调整必须给出 fingerprint v1（`ruleId+file+span+message`）/baseline 迁移说明并更新 baseline（位置变化会改指纹，不做静默迁移）；
  - benchmark 固定 `mappedRuleNearHits` 主口径 + `mappedRuleFileHits` **单列**；动态 `RegExp`/函数返回正则等无法唯一定位使用行时保持保守边界（仅定义/可静态关联时报告），**不为提升 near 硬凑**。
- 特征扩展（保守）：
  - 相邻/可空间隔重叠量词（如 `[0-9]*\.*[0-9]+`，rgb2hex 形态）——已有基础，补完整 parser/测试；
  - 可空重复（`(a?)*`、`(\?[printable]*)*`）、复合量词嵌套（`{n,}` 内嵌 `*`/`+`）；
  - 重叠 alternation（`(a|a)*`、单原子字符类重叠、前缀包含；避免误伤 `(ab|ac)+` 等确定性分支）；
  - 动态 `new RegExp(concat)`：仅当静态可折叠/可确定危险片段时提示，未知变量不猜；
  - 函数返回/包装的正则（如 `function regex(){return /.../}`）在多调用可静态关联时追踪；跨文件参数/工厂暂保守，记录为 benchmark file-hit 单列而非硬凑 near。
- 防误报回归：
  - 互斥前缀分隔（`(?:\.[a-z0-9_]*)*`）、有限 `{n,m}` 边界、锚定非重叠字符类、字符类内 `+/*` 不报；
  - 新增/调整特征必须跑 BugsJS 与 corpus；BugsJS `no-unsafe-regex` ≤25（超阈值逐条复核）。
- 验收：新增 fixture ≥5（`bad-6..8` 及后续动态/可空/alternation good/bad）；SecBench redos ≥20/77（阶段 1）→ ≥25/77（2.0）；BugsJS ≤25。

### U2.2 XSS / DOM / 服务端 HTML（OSSF CWE-79 相关）

现状：`no-innerhtml-assignment` 已覆盖 `innerHTML/outerHTML/document.write/writeln` 与 DOMPurify 条件/沙箱/sanitized 变量（**`outerHTML`、`document.write/writeln` 已覆盖，不重复实现**）；OSSF pre 剩余 miss 中含 CWE-079/79 的条目最多（phase1 miss 中约 60+，多标签重叠）。

- JS 语法规则升级（只补缺口）：
  - 新增 sink：jQuery `.html()/.append()/.prepend()/.after()/.before()/.replaceWith()`、`insertAdjacentHTML`；
  - sanitizer 识别配置化：仅限明确调用形态（`DOMPurify.sanitize`、`escapeHtml` 等）与静态常量/全大写模板常量；自定义 sanitizer 不凭名字盲信，走 U1.2 的 allowlist/配置；
  - 服务端模板渲染（EJS/Pug/Handlebars）与 Express 响应 sink 另设规则提案（避免宽表误报；可选）。
- Engine taint：
  - `no-html-injection` 在已有 DOM/React sink 之外，按框架表（Express/Koa 响应）渐进扩展；先做 FP 评审再默认启用；
  - 跨文件 sanitizer guard（U1.3/U1.6）覆盖真实项目 wrapper；
- 验收：按 README §3.1 去重口径，OSSF 单文件口径下净增 mappedNear **至少 4 例（其中 U2.2 规则贡献 3 + U1.1 library-entry 1）**；总 XSS 相关 miss 中识别 ≥10 个可解释目标（其余因 single-file-limit / library-entry / 后续 context 归类，不硬凑 near）；post true-fp 不增；fixture 覆盖上述 sinks 的 bad/good；corpus/BugsJS 噪音归因。

### U2.3 Path / Command 规则精度

- `no-non-literal-fs-filename`（现状已在 P0-1 收紧）：
  - 维持 19 例 path-traversal 回归，目标 ≥129/165；
  - 增加 `sendFile`/`res.download` 或 fs promise 形态前先做 FP 评估；
  - 安全判定（basename/containment/静态后缀）与 U1.3 模型同步，抽取共享 JS 绑定/路径 helper（U4.1）；
  - 不对 `path.join/resolve` 整体放行，不接受 `safe*/clean*` 命名当证明。
- `no-child-process-nonliteral`：
  - 保持 CJS/ESM 别名/解构/链式别名与 `this.child_process`；
  - `exec`/`execSync` 非字面量报告；`spawn`/`execFile` 仅 `shell: true` 报告（避免误伤无 shell 修复模式）；
  - 白名单/allowlist 配置与守卫（U1.3）谨慎识别，避免将 `exec(cmd)` 误判安全。
- 验收：SecBench path ≥129、command ≥80 不回落；OSSF path/command 按 README §3.1 去重口径分别贡献 +3/+3（其中引擎 path source/sink 补齐见 U1.1 前置）；fixture 覆盖 guard good/bad。

### U2.4 Prototype pollution 语法模式

与 U1.4 协同：
- `no-prototype-pollution-syntax`：
  - 保留 `obj['__proto__'] = ...`、`ctor['constructor']['prototype']` 等写面检测；
  - 识别深合并/深设置计算属性写入模式（`target[key] = value`、`key.split('.')` 递归、`for..in`/Object.keys merge），要求外部对象/递归入口条件；
  - 跳过静态对象字面量 `__proto__: Base.prototype`/`null`；识别 `Object.create(null)`、`Map`、`Object.defineProperty`、键黑名单/白名单守卫；
  - 报告位置对齐 sink 赋值行；
- Bug 指标：BugsJS 现有 4 条不增；新增误报逐条复核；SecBench prototype ≥25/167（语法 + engine 联合验收）。
- 验收：新增 fixtures 覆盖自定义 deep merge bad、带守卫 good、library 入口 bad；与 engine `no-prototype-pollution-merge` 同位置双报测试/消解评审；SecBench prototype ≥25/167（语法层先达，engine 叠加后按去重口径计）。

### U2.5 真实代码噪音治理与规则分层

现状残余（BugsJS / corpus）：

| 规则 | 现状参考 | 2.0 动作 |
| --- | --- | --- |
| `no-non-literal-require` | BugsJS 188 | **机制定稿（2.0）**：默认 `severity: error`/`confidence: high` **不变**，不静默改默认行为；新增规则选项 `allow`（按文件/调用模式显式白名单，schema 由阶段 0 config RFC 冻结）；新增 opt-in `advisory` 分组（preset，名称以 RFC 为准）将该规则在示例配置下标为 advisory/降低阻断级别。BugsJS 报告同时列“默认全量”与“allow + advisory 示例配置”两组数：示例配置下目标 ≤100，仅作可配置降噪验证，不替代默认诊断基线 |
| `no-non-literal-fs-filename` | 32 | 随 U2.3 复核；低置信度 advisory 明确；保持安全路径/guard 降噪 |
| `no-unsafe-regex` | 25 | 随 U2.1 回归；不新增误报 |
| `no-floating-promise` | 24 | 评估规则 confidence 与可配置忽略模式（fire-and-forget 场景）；不默认放松 |
| `no-ignored-reduce-result` / `no-closure-loop-var` | 15 / 14 | 抽样复核；补误报文档/选项 |
| `no-prototype-pollution-syntax` | 4 | 确认无新增对象字面量原型误报 |
| `no-vm-dynamic-code` | 8 | 区分模板渲染/沙箱预期用途与真实风险；文档/选项 |

`no-non-literal-require` 机制决议：**不调整默认 severity/confidence**（避免指纹/CI 语义静默变化；若未来调整走 breaking 评审 + baseline 迁移）；通过规则 `allow` 选项 + opt-in `advisory` 分组（preset）实现“可配置降噪”，BugsJS 的 ≤100 只对示例配置验证，不作为默认诊断硬 KPI，真实精度审计中合法插件加载器作为 `acceptable` 单列。

规则分层设计（不改 ruleId/message 契约）：
- 在规则 meta/registry 中明确 `confidence` 与 `defaultSeverity` 已有字段的规范用法；默认集保持当前规则启用/severity 不变，新增 opt-in `advisory` 低置信规则分组（preset；具体名称/schema 由阶段 0 config RFC 决定）；
- 高置信 error 规则用于 CI 阻断；低置信 warn/advisory 规则明确“仅复核”；允许按规则 options 配置 allow 场景；
- 默认 severity 变更需显式 breaking 评审，不随 2.0 静默翻转。

### U2.6 规则库存与生命周期

- 2.0 新增规则上限克制：
  - JS 轨道：prototype 深合并（或并入现有规则）、XSS sink 扩展、ReDoS 深化；必要时 `no-innerhtml-assignment`/`no-unsafe-regex` 内聚，不重复建规则；
  - Engine 轨道：U1.5 精选 2~3 条（`no-header-injection`、`no-sql-injection`/`no-nosql-injection`、`no-unsafe-deserialization` 优先级评审）；
  - 总自有规则 44~48 条为参考，不以数量作为验收。
- 每条规则生命周期：需求溯源（FR/CWE/外部 benchmark 证据）→ 检测层选型（none/local/taint）→ fixture 先行 → meta 完整（含 `falsePositives`/置信度）→ 语料归因 → 外部 benchmark（若映射）→ **双报测试（同位置/跨 owner；登记 supersedes 或对规则对白名单）** → registry/文档。
- 禁止：按包名/CVE 特判；用宽泛变量名放行；为提升 benchmark 单指标破坏默认语义。

## 3. 验收标准

- SecBench：prototype ≥25/167、redos ≥25/77、path/command/code 不低于基线；总 mappedNear ≥53%（≥285/536，按 README §3.1 拆解）；
- OSSF：post true-fp 保持 0、所有命中分类完整；CWE-079/78/22/730/400 相关 miss 按 U3 归因与规则提升；
- BugsJS：旧规则噪音不新增簇；`no-non-literal-require` 默认不变、allow + advisory 示例配置 ≤100；parseErrors 0；
- 真实精度审计：高置信规则 precision ≥85%，低置信/ advisory 单列；
- 全部质量门禁与外部 benchmark 对比通过；每条规则新增/变更含 fixture、meta、语料归因与文档。
