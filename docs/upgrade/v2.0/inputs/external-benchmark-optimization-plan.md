# lintsight 外部 Benchmark 后续误报/漏报优化计划

> **历史输入（归档，非活跃计划）**：本文件基于 `2d4be73` 基线整理，已被 [`../README.md`](../README.md) 的 v2.0 U1~U4 路线取代；以下正文保留原始分析与拆分，**不要当作当前基线或未完成清单**。
>
> **现状更新（`0904267`，2027-01-02）**：
> - 原 P0-1 path-traversal 回归审计已完成：19/19 旧命中恢复，SecBench path-traversal **129/165**（见当前基线）；
> - 原 P0-3 已完成：OSSF post 人工分流落地（当前 post 14：true-fp 0 / guard-unrecognized 6 / residual-risk 3 / syntax-ban-expected 5 / unclassified 0，随基线更新动态维护）；
> - 原 P1-1 部分完成：`no-unsafe-regex` 使用行/成员追踪/内部重叠检测落地，SecBench redos **15/77**；位置/relatedLocations 策略进 U4.2 RFC；
> - 当前基线为 `0904267`（`baselines/phase1-summary.json`），原 `2d4be73`/`report-final.json`/根目录旧报告路径均为历史；后续以 `docs/upgrade/v2.0/README.md` 与 U1~U4 为准。
>
> 原历史正文（保留仅作回溯）：


> 日期：2027-01-02 · 基线 commit：`2d4be73`（fix(rules): 按外部 benchmark 归因收敛误报并补齐覆盖）
> 依据：`dist/external-bench/report-final.json`（修复后全量 `limit=0`）对比旧基线 `dist/external-bench/legacy/external-bench-report.json`（修复前基线，本地归档；原始分析见 `external-benchmark-report-v1.0.md`）
> 目标：下一阶段按“先修回归/口径，再补高价值召回，最后补引擎通用能力”的顺序继续收敛误报与漏报。

---

## 1. 当前基线（2d4be73）

| suite | 修复后结果 | 说明 |
| --- | --- | --- |
| `secbench` | scanned **536** / mappedNear **216（40.3%）**；noise-only 38、sinkMissing 30、unavailable 6 | 修复前 149/564（26.4%）；`sinkPathRemapped=52` |
| `ossf-cve` | preMapped **40/197（20.3%）**；unmapped 32、unavailable 3、unsupported 1；postMapped **12/178（6.7%）**、postNoise 19、跳过未改动 19 | 修复前 23/224（10.3%）、post 13 |
| `bugjs` | 3058 诊断，parseErrors **0** | 修复前 3873；`no-hardcoded-credentials` 0、`no-insecure-cookie` 0、`no-swallowed-promise-error` 0、`no-prototype-pollution-syntax` 4 |
| `codeql-js` | 8784 诊断 / parseErrors **169** | 修复前 8770 / 171（Vue 2 例 TS SFC parse-error 已消失） |
| `semgrep-rules` | 954 诊断 / parseErrors **66** | 与修复前持平（夹具自身非法语法） |

### SecBench 分类基线

| 类别 | available | scanned | mappedNear | miss | noise-only | sinkMissing | unavailable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| prototype-pollution | 184 | 167 | **0** | 152 | 15 | 17 | 0 |
| path-traversal | 167 | 165 | **101**（修复前 109） | 57 | 7 | 1 | 1 |
| redos | 87 | 77 | **9** | 57 | 11 | 10 | 0 |
| command-injection | 101 | 96 | **80** | 14 | 2 | 0 | 5 |
| code-injection | 33 | 31 | **26** | 2 | 3 | 2 | 0 |
| **合计** | **572** | **536** | **216** | **282** | **38** | **30** | **6** |

> `mappedRuleFileHits=238` 与 `mappedRuleNearHits=216` 相差 22 例：规则已在目标文件命中但不在 sink ±3 行（redos 12、prototype 5、path 3、command 2），属于报告位置/标注位置对齐问题，见 §2.4。

---

## 2. 残余问题与优化项（按优先级）

### P0-1 path-traversal 命中回落审计（109 → 101，19 例旧命中丢失）

**事实**
- 修复后 path-traversal 命中 101，较修复前 109 下降；扫描量 164→165、sinkMissing 3→1，非数据原因 miss 从 45 增至 56。
- 对比修复前后 case，**19 个 path-traversal 旧命中变为 miss**（另 `redos|rgb2hex_0.1.0` 1 例旧命中丢失）：
  - `canvas-designer_1.2.1`、`easy-node-server_1.2.1`、`getstats_1.0.6`、`httpea_3.0.4`、`isv-http_0.0.9`、`pico-static-server_2.3.4`、`bitty_0.1.0`、`cyber-js_1.0.6`、`datachannel-client_1.0.2`、`rtcmulticonnection-client_1.0.5`、`goserv_1.0.0`、`uekw1511server_1.0.1`、`fbr-client_1.0.3`、`m-server_1.4.0`、`crud-file-server_0.7.0`、`rollup-plugin-serve_0.4.2`、`rollup-plugin-serve-favicon_0.4.2`、`rollup-plugin-dev-server_0.4.3`、`fast-http_0.1.3`。
- 这些 case 的 sink 均仍是 `fs.readFile/readFileSync(filename/realPath/requestPath/filePath/relativePath/... )`，例如：
  - `canvas-designer`：`fs.readFile(filename, 'binary', ...)`
  - `rollup-plugin-serve`：`filePath = path.resolve(filePath, 'index.html'); fs.readFile(filePath, ...)`
  - `crud-file-server`：`fs.readFile(relativePath, ...)`
  - `pico-static-server`：`requestPath = path.join(requestPath, options.defaultFile); fs.readFileSync(requestPath)`
- 高概率根因：`no-non-literal-fs-filename.js` 新增的 `path.join` / `path.resolve` / `replace` / `cleanUrl` / `safe*` 命名与基址变量拼接的“安全来源收敛”过宽，把这些仍可能被 `../` 逃逸的路径当成安全值抑制。

**优化动作**
1. 逐个人工复核上述 19 例（对照 sink 上游是否真的有 containment 校验），把“真安全”与“仅名字像安全”分开。
2. 收紧安全判定原则：
   - **可视为净化**：`path.basename(x)`；显式 containment 校验（`path.resolve`/`path.relative` 后判断 `..`/`startsWith(base + sep)` 并拒绝/截断）；纯静态字面量拼接。
   - **不可单独视为净化**：`path.join(base, user)`、`path.resolve(base, user)`、`replace('..','')` 单次替换、变量名 `safe*` / `cleanUrl` / `safeUrl`（命名启发只能降噪，不能证明安全）。
3. 补 fixtures（先写用例）：
   - bad：`fs.readFile(path.join(BASE, req.query.file))`、`fs.readFile(path.resolve(BASE, userInput))`、`fs.readFile(filename)`（CJS 导出函数参数）；
   - good：`fs.readFile(path.join(BASE, path.basename(req.query.file)))`、带 `startsWith(base + path.sep)` 校验后的路径、纯字面量。
4. 复跑 `bun run corpus:check` 与 SecBench，目标：**path-traversal mappedNear 至少恢复到 109 且不增加 BugsJS/语料误报**。

**涉及文件**：`packages/rules-core/src/rules/no-non-literal-fs-filename.js`、`fixtures/ts/no-non-literal-fs-filename.*`、`packages/lintsight-cli/test/false-positive-regressions.test.ts` / `security-rules.test.ts`。

---

### P0-2 SecBench prototype-pollution 仍为 0/167（最大单类缺口）

**事实**
- available 184：scanned 167 中 **mappedNear 0**、miss 152、noise-only 15；另有 sinkMissing 17。
- 152 个 miss 的主体形态仍是自定义深合并/深设置里的**计算属性写入**：`obj[key] = value`、`obj[lastProp] = value`、`target[key] = srcVal`、`key.split('.')` 逐层赋值；少量使用 `Object.assign`/lodash/`extend` 等库参数入口，但不含 `req.*` source。
- 现有 `no-prototype-pollution-syntax` 只覆盖字面量 `__proto__`/`constructor.prototype`，`no-prototype-pollution-merge` taint 需要 `req.*` 源且 sink 表只认固定库方法；SecBench 库函数参数不是 source，导致整类失声。
- 5 例 `mappedRuleFileHits` 为规则命中于目标文件其他行，未落在 sink ±3 行。

**优化动作**
1. **语法/模式规则层（可先落地）**：
   - 新增/扩展深合并模式识别：函数内 `key.split('.')` 或 `for key of keys` + 计算属性写入（递归/循环赋值链）；
   - 触发条件要求存在外部对象参数或递归 merge 入口（降低普通 `obj[key]` 误报），并对 `__proto__`/`constructor`/`prototype` 守卫缺失作为加分/条件；
   - 报告位置对齐到 sink 赋值行，修复 5 例 file-hit-not-near。
2. **引擎 taint 层（中线）**：
   - 新增“库入口模式”可选能力：将导出函数/CommonJS 导出函数的参数作为 source（用于 SecBench/OSSF 这类库级 CVE 评测，默认关闭，配置项开启）；
   - 扩展 prototype-pollution merge sink：除 `Object.assign`/lodash 外，支持同文件/跨文件被识别为 merge helper 的函数；
   - 同时评估对现有 juice-shop/express/ghost 语料误报影响，先做显式配置开关，避免默认放大误报。
3. 补 fixtures：自定义 deep merge（bad）、带 `__proto__`/`constructor` 污染检测或 `Object.defineProperty` 安全写入（good）、导出函数参数入口（library 模式 bad）。

**验收**：SecBench `prototype-pollution` mappedNear 从 0 起步，第一阶段目标 **≥15%（≥25/167）**；BugsJS/语料不新增误报簇，`bun run test` 与 `corpus:check` 全绿。

**涉及文件**：`packages/rules-core/src/rules/no-prototype-pollution-syntax.js`（或新增规则并登记 registry）、`crates/lintsight-engine/src/rules/taint/prototype_pollution.rs`、`crates/lintsight-engine/src/taint/*`、`crates/lintsight-engine/src/rules/tests.rs`。

---

### P0-3 OSSF postPatch 剩余 12 条命中先人工分流

当前 `postMappedNearHits=12`（占 postScanned 178 的 6.7%，19 条为无关噪音）；这些不全是误报，必须先按语义标注，再决定规则豁免：

| CVE | 文件/行 | 当前命中规则 | 分流建议 |
| --- | --- | --- | --- |
| CVE-2017-1001004#0 | `typed-function.js:1118` | `lintsight-engine/no-eval@1118` | 动态 `Function()` 语法禁止；核查是否静态/受控模板，区分 syntax-ban 与 sanitizer FP |
| CVE-2017-16226#0 | `index.js:118` | `lintsight-engine/no-eval@151` | 同上，查看修复是否引入校验 guard |
| CVE-2017-5954#0 | `lib/deserialize.js:28` | `lintsight-engine/no-eval@34` | 反序列化修复后是否仍动态执行；可能 residual-risk |
| CVE-2019-5413#0 | `index.js:391` | `lintsight-engine/no-eval@391` | 同上 |
| CVE-2021-23344#0 | `utils.js:6625` | `lintsight-engine/no-eval@6628` | 同上 |
| CVE-2017-16034#0 | `lib/stats.js:103` | `no-child-process-nonliteral@106` | 修复后 exec/spawn 是否已参数化/白名单；区分 guard-unrecognized |
| CVE-2019-10061#0 | `utils/find-opencv.js:15` | `no-child-process-nonliteral@15` | 同上 |
| CVE-2019-10777#0 | `lib/main.js:187` | `no-child-process-nonliteral@192` | 同上 |
| CVE-2020-4059#0 | `lib/git.js:49` | `no-child-process-nonliteral@59` | 同上 |
| CVE-2017-16084#0 | `server.js:88` | `no-non-literal-fs-filename@95` | 修复是否加入路径 containment；若已校验属 guard-unrecognized / true-fp |
| CVE-2018-7651#0 | `index.js:12` | `no-unsafe-regex@12` | 修复后正则仍为 `(\?[\x21-\x7E]*)*` 嵌套量词，人工确认是否 residual-risk |
| CVE-2018-16479#0 | `bin/http-live:94` | 无扩展名脚本 path-traversal 命中 | 核查 `bin/http-live` 修复后是否仍缺 containment |

**动作**
1. 在 benchmark 报告（或临时标注清单）中给每条 post 命中打标：`true-fp` / `guard-unrecognized` / `residual-risk` / `syntax-ban-expected`。
2. 只为 `true-fp` / 可泛化 `guard-unrecognized` 加规则豁免；不要为 `residual-risk`（修复后仍有风险的代码）降噪。
3. 修正指标口径：`postMappedNearHits` 之外增加分类计数；`engine/no-eval` 这类语法禁止规则单独统计，不与 sanitizer-aware 规则混算误报率。
4. 补 fixtures 覆盖：DOMPurify/路径 containment/命令白名单校验后的安全形态（good），以及真实未校验的 residual 形态（bad）。

**涉及文件**：`scripts/external-bench.ts` / `external-bench-lib.ts`、对应规则 fixture 与测试。

---

### P1-1 ReDoS：9/77 命中、file-level 21 与 near 9 差 12 例

**事实**
- scanned 77：mappedNear 9、miss 57、noise-only 11、sinkMissing 10；`mappedRuleFileHits=21`。
- 12 例规则已在目标文件命中但不在 sink ±3 行：典型是正则**定义行**（规则报在字面量处）与 benchmark 标注的**使用行**（`.test()/.exec()`）不一致。
- 修复后新增 1 例回归：`redos|rgb2hex_0.1.0`（模式 `/(.*?)rgb(a)*\(...\)/`）从命中变 miss，需审计新特征解析是否漏掉该嵌套/可空重复形态。
- OSSF 剩余 miss 中 CWE-730 16、CWE-400 6 与此同源。

**优化动作**
1. 对齐报告位置：`no-unsafe-regex` 在能静态关联到 `.test/.exec/.match/.replace` 调用时，优先生成/附带使用行位置（或输出 `relatedLocations`），减少 file-hit 与 near 的差异；benchmark 侧对“同规则同文件命中但不在 ±3 行”单列趋势，不算完全 miss。
2. 召回扩展（保持确定性特征）：
   - 重叠 alternation（如 `(a|a)*`、`(\w|\s)+`）；
   - 可空重复（`(a?)*`、`(\?[printable]*)*`）；
   - 动态 `new RegExp(concat)` 字符串拼接分析（至少识别带量词/分组字符的拼接模板）；
   - 复合量词嵌套（`{n,}` 内嵌 `*`/`+`）。
3. 误报收敛回归：
   - 互斥前缀分组（`(?:\.[a-zA-Z0-9_]*)*`）、有限 `{n,m}` 边界、锚定+互不重叠字符类不报；
   - 对 `rgb2hex` 这类旧命中做用例审计，确保新解析不因保守排除而漏掉真实嵌套量词。
4. 指标目标：SecBench ReDoS mappedNear **≥25%（≥20/77）**（若按文件级口径则 ≥40%），BugsJS `no-unsafe-regex` 不超过当前 25 条基线（新增需人工复核）。

**涉及文件**：`packages/rules-core/src/rules/no-unsafe-regex.js`、`fixtures/ts/no-unsafe-regex.*`、`scripts/external-bench.ts`（位置口径）。

---

### P1-2 OSSF pre 召回 40/197（20.3%）的主要 miss 结构

剩余 139 个 miss 的 CWE 分布：

| CWE | miss 数 | 主要成因/下一步 |
| --- | ---: | --- |
| CWE-079 / CWE-79 | 33 + 7 | XSS/DOM sink 覆盖不足（jQuery `.html`、`insertAdjacentHTML`、动态拼接）、自定义 sanitizer 未识别；CWE-79 部分 mapping 为空/不完整 |
| CWE-078 | 27 | 命令注入剩余：exec/spawn 校验 guard、跨文件封装、库入口参数不可见 |
| CWE-022 | 26 | path-traversal 剩余：containment guard 识别、跨文件 `get-file-path-from-url` 类 helper、库入口 |
| CWE-730 / CWE-400 | 16 + 6 | 与 ReDoS 规则同一问题（动态 RegExp、使用位置、重叠 alternation） |
| CWE-020 / 601 / 918 / 094 等 | 各 3 左右 | 少量补充映射/规则面：open redirect 前缀非常量、ssrf 库封装、动态代码 |

**动作**
1. **先做 benchmark 上下文能力**：`runOssf` 增加可选“按 commit 拉取目标目录/直接相邻依赖文件”模式（默认或参数开启），让跨文件 sanitizer/helper 可见；同时在报告中把“仅单文件不可见”的 miss 标记为 `single-file-limit`，不直接压规则质量。
2. **规则面按 ROI**：
   - XSS：补 `insertAdjacentHTML`/`outerHTML`/jQuery `.html()/.append()` sink 表与 DOMPurify/自定义 sanitizer 命名识别（注意不要把所有 `sanitize*` 都当安全，需参数/调用形态约束）；
   - path：在 P0-1 收紧 `no-non-literal-fs-filename` 后，把“显式 containment 校验”模式抽成可复用 guard 识别（`path.relative` + `..` 判断、`startsWith(base)`），用于同时降 FP 与补 FP 后的漏报；
   - command：补校验 guard（allowlist 数组、`execFile` 参数数组、`spawn` 无 shell），库入口模式（同 P0-2 可选 source）；
   - ReDoS 复用 P1-1。
3. **处理 unmapped 32 例**：扩 `rulesForOssfWeakness` 的 CWE/关键词映射（CWE-116/770/730/312/338/200/668/352 等），确实无对应规则的在报告中归类 `out-of-scope`，不再混入召回分母。
4. 目标：preMappedNear 从 **40/197（20.3%）→ ≥30%**，同时 post `true-fp` 不上升。

**涉及文件**：`scripts/external-bench.ts`、`scripts/external-bench-lib.ts`（映射+上下文拉取）、各规则文件与 fixtures。

---

### P1-3 BugsJS / 真实代码残余噪音治理

修复后自有规则诊断 3058 条，主要残余：

| 规则 | 条数 | 处置建议 |
| --- | ---: | --- |
| `lintsight/no-non-literal-require` | 188 | ESLint 插件加载器等合法动态 require 为主；评估降 confidence/severity 或提供 allow 配置，不改变安全检测默认语义时先文档化 |
| `lintsight/no-non-literal-fs-filename` | 32 | 结合 P0-1 审计后复看；区分真实风险与已做校验/纯内部分发路径 |
| `lintsight/no-unsafe-regex` | 25 | 结合 P1-1 误报回归；逐条抽样，确认互斥分组/有限量词是否仍有误报 |
| `lintsight/no-floating-promise` | 24 | 多为库内 fire-and-forget 模式；评估置信度与误报样例 |
| `lintsight/no-ignored-reduce-result` | 15 | 抽样复核是否真有丢弃聚合结果 |
| `lintsight/no-closure-loop-var` | 14 | 抽样复核（Mongoose 真实闭包风险 vs 误报） |
| `lintsight/no-prototype-pollution-syntax` | 4 | 已从 30 收敛；剩余确认是否仍是对象字面量原型写法 |
| `lintsight/no-vm-dynamic-code` | 8 | 库内模板渲染类，评估预期用途 vs 安全风险 |

> BugsJS 每 bug 含 buggy/fixed 两份快照，统计是成对诊断；不要直接把总数当独立样本误报率。建议后续在报告层按“唯一文件/行”去重展示。

---

### P2 引擎通用能力与口径建设

1. **共享 JS 绑定解析器**：把 `child_process` / `fs` / `require` 别名解析从单个规则中抽成公共工具，避免 `no-child-process-nonliteral`、`no-non-literal-fs-filename` 各自维护一套不完整的 alias/解构/`this.*` 逻辑。
2. **引擎 taint 配置化**：
   - source 表可配置/可扩展（当前 `req.*` 写死；path-traversal 甚至只有 `fs.readdirSync`）；
   - 新增可选 `libraryEntry` 模式（导出函数参数为 source），用于 SecBench/OSSF 这类库级 CVE 基准，默认关闭避免误报；
   - sanitizer/guard 表细化（路径 containment、命令 allowlist、DOM sanitizer、ReDoS 安全分组）；
   - 跨文件上下文拉取与摘要复用（OSSF 场景）。
3. **报告位置语义**：规则在“定义位置”还是“使用位置”报告需要统一口径；引擎/JS 规则都补 `relatedLocations` 或按 sink 使用行优先，减少 benchmark near/file 差异。
4. **误报/漏报基准治理**：
   - post 探针：输出 `postMappedNearHits` 的同时输出人工标注分类（`true-fp` / `guard-unrecognized` / `residual-risk` / `syntax-ban-expected`）；
   - OSSF 增加 `single-file-limit` / `out-of-scope` 计数；SecBench 保留 `sink-file-missing`、`noise-only`、`sinkPathRemapped` 分列；
   - CI/本地提供对比模式（给定两个 report JSON 输出 per-suite/per-rule 差异与丢失 case 列表，防止类似 109→101 的隐蔽回归）。

---

## 3. 验收指标与回归门禁

| 指标 | 当前基线（2d4be73） | 下一阶段目标 | 护栏 |
| --- | --- | --- | --- |
| SecBench `mappedRuleNearHits` / scanned | 216/536（40.3%） | 保持 ≥216；P0-1 后 path-traversal ≥109 | noise-only 不计入召回；sinkMissing 不增加 |
| SecBench prototype-pollution | 0/167 | P0-2 第一阶段 ≥25/167（≈15%） | 不新增 BugsJS/语料误报簇 |
| SecBench redos | 9/77 | P1-1 后 ≥20/77（≈26%） | BugsJS `no-unsafe-regex` ≤25 或逐条复核 |
| SecBench path-traversal | 101/165 | 恢复 ≥109（修复 19 例回归后） | `path.join/resolve` 不得整体视为净化 |
| OSSF preMappedNear / preMappedScanned | 40/197（20.3%） | P1-2 后 ≥30% | 不把 single-file/unmapped 计入召回分母 |
| OSSF post `true-fp` | 12 条待分流 | 完成分流；true-fp 逐条清零 | 不为 residual-risk 降噪 |
| BugsJS 诊断 | 3058 / parseErrors 0 | 误报簇保持清零；新增超过阈值需评审 | 诊断漂移评审 |
| CodeQL-js parseErrors | 169 | 不高于夹具基线；Vue TS SFC 0 | 新增 parse-error 需分类（引擎/夹具） |
| Semgrep parseErrors | 66 | 不高于夹具基线（均夹具非法语法） | 同上 |
| 质量门禁 | `bun run test` 279 pass / lint / rust / corpus 4191 双报率 0 | 全绿且无基线漂移未评审 | `corpus:check` 基线 diff 即评审信号 |

### 每个改动的最低验证流程

```bash
bun run test
bun run lint
cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check
bun run lint:rust && bun run test:rust
bun run corpus:check
bun run external:bench -- --limit 0 --out dist/external-bench/report-next.json
# 对比 report-final.json：mappedRuleNearHits、per-class 命中、丢失旧命中 case、BugsJS 诊断漂移
```

---

## 4. 建议排期（按投入产出）

| 阶段 | 任务 | 交付物 |
| --- | --- | --- |
| **第 1 阶段（先做）** | 审计并修复 path-traversal 19 例回归；收紧 `path.join/resolve/safe*` 安全判定；补 fixtures | path mappedNear 恢复 ≥109；回归 fixture 入账 |
| **第 1 阶段** | OSSF post 12 条人工分流 + 指标分类；ReDoS 12 例 file-hit 位置对齐 + `rgb2hex` 回归审计 | post 分类口径；ReDoS 位置与回归用例 |
| **第 2 阶段** | prototype-pollution 深合并语法模式 + 引擎 library-entry 可选 source 实验；ReDoS 特征扩展 | 原型污染 ≥15% 召回；ReDoS ≥25% |
| **第 2 阶段** | OSSF 上下文拉取选项 + 32 例 unmapped 映射/排除 + XSS/guard 规则扩展 | OSSF pre ≥30%，unmapped 分类清晰 |
| **第 3 阶段** | 共享 JS 绑定解析器；taint source/sanitizer 配置化；BugsJS 残余噪音规则治理与 report 对比工具 | 通用能力 + 门禁脚本 + 噪音基线 |

---

## 附录 A：P0-1 丢失的 19 个 path-traversal 旧命中

`canvas-designer_1.2.1` · `easy-node-server_1.2.1` · `getstats_1.0.6` · `httpea_3.0.4` · `isv-http_0.0.9` · `pico-static-server_2.3.4` · `bitty_0.1.0` · `cyber-js_1.0.6` · `datachannel-client_1.0.2` · `rtcmulticonnection-client_1.0.5` · `goserv_1.0.0` · `uekw1511server_1.0.1` · `fbr-client_1.0.3` · `m-server_1.4.0` · `crud-file-server_0.7.0` · `rollup-plugin-serve_0.4.2` · `rollup-plugin-serve-favicon_0.4.2` · `rollup-plugin-dev-server_0.4.3` · `fast-http_0.1.3`
（另：`redos|rgb2hex_0.1.0` 旧命中丢失，P1-1 一并审计。）

## 附录 B：OSSF post 12 条映射命中清单

- 动态代码：CVE-2017-1001004#0、CVE-2017-16226#0、CVE-2017-5954#0、CVE-2019-5413#0、CVE-2021-23344#0（均 `lintsight-engine/no-eval`）
- 命令执行：CVE-2017-16034#0、CVE-2019-10061#0、CVE-2019-10777#0、CVE-2020-4059#0（`lintsight/no-child-process-nonliteral`）
- 路径穿越：CVE-2017-16084#0（`lintsight/no-non-literal-fs-filename`）、CVE-2018-16479#0（`bin/http-live` 无扩展名脚本）
- ReDoS：CVE-2018-7651#0（`lintsight/no-unsafe-regex`）

> 说明：本文件为后续优化工作计划归档（已纳入 [docs/upgrade/v2.0/README.md](../README.md) 路线），不修改现有规则实现；当前基线数据来自 `dist/external-bench/report-final.json`，旧基线来自本地归档 `dist/external-bench/legacy/external-bench-report.json`。
