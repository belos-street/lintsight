# lintsight v1.0.0 外部 Benchmark 全量测试报告（历史输入）

> **历史输入（v1.0 修复前基线，非活跃计划/验收基线）**：本报告记录 commit `a44d959` 的修复前测试结果（`external-bench-report.json` 旧基线），已被 v2.0 当前基线 `0904267` / [`../baselines/phase1-summary.json`](../baselines/phase1-summary.json) 取代；仅作历史审计背景。

> 运行日期：2027-01-01 · 仓库 commit：`a44d959`（feat(bench): 接入外部安全测试集并隔离定时 CI）
> 环境：macOS arm64（Darwin 27.2.1）· Bun 1.4.2 · lintsight-engine 1.0.0（release 二进制 2027-01-01 14:56）
> 归档说明：本报告为 v1.0.0 修复前基线快照（commit `a44d959`）；原始机器报告已移至本地忽略目录 `dist/external-bench/legacy/external-bench-report.json`（不入库，可按下方命令重跑）。
> 命令：`bun run external:sync` → `bun run external:bench -- --limit 0 --out external-bench-report.json`
> 原始机器报告：旧基线 JSON（本地归档 `dist/external-bench/legacy/external-bench-report.json`，5 个 suite 全量 `limit=0`）
> 说明：为避免串行下载耗尽时间，正式运行前按 runner 相同逻辑并发预取了 npm / GitHub raw 缓存；最终指标由标准 `external-bench` runner 全量产出，未改代码。

## 0. 结论摘要（先回答“是引擎问题还是漏扫误报”）

**不是引擎运行故障，主因是规则覆盖/建模边界造成的漏扫（外加 benchmark 口径与元数据问题），同时存在几类可复现的规则误报聚集。**

- **引擎运行层正常**：5 个 suite 无 crash / 超时 / 协议校验错误 / JS plugin 错误（`internal/oxlint-plugin-error = 0`）；Rust taint 规则在 codeql/semgrep 的 Express/临界夹具里正常产出诊断（如 `no-ssrf` 45、`no-open-redirect` 18、`no-code-injection` 13）。
- **SecBench 真实映射命中 149/564 = 26.4%**（仅 `mappedRuleNearHits` 口径）；`sinkNearHits=199` 中有 **50 条 `hit-location` 是无关 lint 噪音**（39 条内置 eslint/oxc，11 条其他自有规则），不能当作漏洞命中。
- **大量“漏扫”其实不可判定 / 是数据问题**：
  - SecBench **81/572（14.2%）** 的 `sink` 路径在 npm tarball 中不存在（元数据路径与发布包布局不一致，例如 `validator.js` 实际在 `lib/optimizer/validator.js`）；
  - **31** 个元数据被跳过（28 个 `sink` 为空/含多余后缀，3 个 `package.json` 不可解析）；
  - **6** 个 npm 版本 404、**2** 个包只有无扩展名 bin 脚本（扫描器只收 `.js/.ts/.vue` 等扩展名）；
  - OSSF **37/233** 个 weakness 无规则映射、**6** 个文件扩展名不支持（无扩展名 bin / `.yaml`）、**3** 个 raw 404。
- **真正的漏扫集中在规则/建模覆盖缺口**：
  - SecBench 去除元数据缺失与同文件位置偏移后，仍有 **266** 例目标文件中无任何映射规则信号（原型污染 140、路径穿越 37、ReDoS 24、命令注入 57、代码注入 8）；
  - 引擎 taint 规则在 SecBench 近邻命中几乎为 **0**（仅 `lintsight-engine/no-eval` 这个语法检测贡献 15 例），根因是 SecBench/OSSF 被测对象是库函数（任意参数入口），而 taint 规则源表绑定 `req.body/query/...` 且 OSSF 只拉单文件、无法跨文件；
  - 具体规则缺口：`no-non-literal-fs-filename` 不识别 CJS 导出且不覆盖 `createReadStream`（25 例）、`no-child-process-nonliteral` 漏 CJS 别名绑定（`cp.exec`）/`spawn`、`new Function` 无规则覆盖、`no-unsafe-regex` 特征过窄。
- **误报有明确证据，但集中在启发式规则**：
  - OSSF postPatch 探针 13 条 `postMappedNearHit` 中：**7 条是修复后代码上的确认误报**（5 条目标文件 pre==post 属探针无效、1 条需人工复核）；
  - BugsJS 真实项目扫描中：`no-hardcoded-credentials` **220 条全部落在 Pencilblue 的 `de-DE.js`/`en-US.js` 等 locale 翻译文件**（路径豁免未匹配语言文件名）；`no-prototype-pollution-syntax` **30 条全是 Express `__proto__: http.ServerResponse.prototype` 对象字面量原型设置**；`no-insecure-cookie` **16 条是 Express `this.cookie(...)` 内部调用**；`no-swallowed-promise-error` **493 条**语义过宽（`catch(e){ return fallback }` 也报）。
- **发现 1 个确定的引擎处理器 bug**：Vue 单引号 `lang='ts'`/`lang='tsx'` 未被识别（正则只接受双引号），导致合法的 TS Vue SFC 被当 `.js` 解析产生 parse-error（CodeQL 夹具中 2 例实证）。

---

## 1. 运行总览

| suite | 样本量 | 状态/规模 | 核心指标 | 耗时 |
| --- | ---: | --- | --- | ---: |
| `secbench` | 572（603 目录，跳过 31 元数据） | scanned 564 / unavailable 6 / no-files 2 | `mappedRuleNearHits=149`（26.4%）；`sinkNearHits=199`（含 50 hit-location 噪音） | 315.7s |
| `ossf-cve` | 233 weakness（223 CVE 文件） | preScanned 224 / unsupported 6 / unavailable 3 | `preMappedNearHits=23`（10.3%）；`preSinkNearHits=44`；`postNearHits=34`，`postMappedNearHits=13` | 65.6s |
| `bugjs` | 443 bugs / 2084 文件 | 无安全 ground truth，仅 smoke | 3873 诊断（自有规则 1154），parseErrors=0 | 2.6s |
| `codeql-js` | 2285 夹具文件 | 正反例/语法夹具 smoke | 8770 诊断（自有 680），parseErrors=171（112 文件，161 唯一 span） | 0.9s |
| `semgrep-rules` | 219 夹具文件 | 规则测试夹具 smoke | 939 诊断（自有 122），parseErrors=66（26 文件，58 唯一 span） | 0.2s |

---

## 2. SecBench.js 详细结果

### 2.1 分类命中率（`mappedRuleNearHits` 为唯一有效召回口径）

| 类别 | available | scanned | mappedNear | 命中率(占 scanned) | hit-location | miss | unavailable | no-files |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| prototype-pollution | 184 | 184 | 0 | 0.0% | 13 | 171 | 0 | 0 |
| path-traversal | 167 | 164 | 109 | 66.5% | 7 | 48 | 1 | 2 |
| redos | 87 | 87 | 3 | 3.4% | 7 | 77 | 0 | 0 |
| command-injection | 101 | 96 | 17 | 17.7% | 21 | 58 | 5 | 0 |
| code-injection | 33 | 33 | 20 | 60.6% | 2 | 11 | 0 | 0 |
| **合计** | **572** | **564** | **149** | **26.4%** | **50** | **365** | **6** | **2** |

映射命中来源：`no-non-literal-fs-filename` 109（全部 path-traversal）、`no-child-process-nonliteral` 17（全部 command-injection）、`no-vm-dynamic-code` / `no-eval` 等 20（code-injection，其中 `lintsight-engine/no-eval` 15）、`no-unsafe-regex` 3（redos）。
**引擎 taint 系列规则在 SecBench 近邻命中 = 0**（`no-prototype-pollution-merge` / `no-path-traversal` / `no-command-injection` / `no-code-injection` / `no-html-injection` / `no-ssrf` / `no-open-redirect`），仅 `lintsight-engine/no-eval`（语法检测）命中 15 例。

### 2.2 `hit-location` 噪音核验（不能计入召回）

- `hit-location=50`：只要求在 sink ±3 行有**任意诊断**。
- 其中 39 例是内置 lint（`eslint/no-unused-vars` 31 次、`eslint/no-unused-expressions` 19 次、`eslint/no-useless-escape` 8 次、`eslint/no-eval` 2 次等，单例可多诊断）。
- 剩余 11 例为其他自有规则（如 `no-cors-wildcard`、`no-empty-catch`、`no-floating-promise`、`no-swallowed-promise-error`、`no-ignored-reduce-result`），与所在漏洞类别无对应关系（例如 ReDoS 包报 `no-closure-loop-var`）。
- 结论：`sinkNearHits=199` 比 `mappedRuleNearHits=149` 多出的 50 条全部不应算漏洞检出；后续门禁/趋势若用 `sinkNearHits` 会奖励噪音。

### 2.3 miss 归因拆分（365 例）

| 类别 | miss | sink 文件在包内缺失（元数据问题） | 同文件有映射规则但不在 ±3 行 | 无映射信号（真实规则覆盖缺口） |
| --- | ---: | ---: | ---: | ---: |
| prototype-pollution | 171 | 26 | 5 | 140 |
| path-traversal | 48 | 3 | 8 | 37 |
| redos | 77 | 48 | 5 | 24 |
| command-injection | 58 | 1 | 0 | 57 |
| code-injection | 11 | 3 | 0 | 8 |
| **合计** | **365** | **81** | **18** | **266** |

> 另有 3 例 `hit-location` 也存在映射规则命中于同文件其他行；按 `byClass` 的 `mappedRuleFileHits - mappedRuleNearHits = 21` 计，**共 21 例**是规则已命中目标文件、但不在标注 sink ±3 行（规则定义位置 vs 使用位置/行号漂移）。

可复现的例子：
- **元数据路径缺失**：`clean-css_4.1.10` 标注 sink `validator.js:418`，npm 包实际文件是 `lib/optimizer/validator.js`；`content-type-parser_1.0.1` 标注 `content-type-parser.js`，实际是 `lib/content-type-parser.js`。同包 `cost` 还包含 `coverage/lcov-report/prettify.js` 等无关文件被扫描，产生无关规则命中。
- **path-traversal 的 `no-non-literal-fs-filename` 漏报**：`@vivaxy-here_3.1.0` 的
  `module.exports = (file) => { return (done) => { return fs.readFile(file, done) } }`
  被规则的“未导出私有函数参数豁免”误豁免——`isExported` 只识别 ESM `export`，不识别 CJS `module.exports`/`exports.*`；`api-proxy_0.0.2` 的 `function writeFile(request,response,filepath){ FS.readFile(filepath, ...) }` 也是同类原因（CJS helper 参数被误当私有函数参数豁免）。另 25 例使用 `fs.createReadStream`/`createWriteStream`/`sendFile`，而规则 `FS_FUNCS` 与引擎 path-traversal sink 表都没有 `createReadStream`。
- **command-injection 的 `no-child-process-nonliteral` 漏报**：57 例中绝大多数是 `exec/execSync` 非字面量，但规则只认 ESM default/import 或名称含 `child_process` 的对象，漏掉 `const cp = require('child_process'); cp.exec(...)`、`var exec = require('child_process').exec; exec(...)`、`this.child_process.exec(...)`，以及 `spawn`/`execFile`。
- **code-injection 漏报**：`js-yaml`、`marsdb`、`static-eval` 等使用 `new Function(...)` / `Function(...)`；目前 `no-vm-dynamic-code` 只覆盖 vm，`no-eval` 只覆盖 `eval()`，`no-code-injection` taint 只认 `req.*` 且库函数参数不是 source。
- **prototype-pollution 漏报**：123/144 可读 miss 的 sink 行是计算属性写入 `obj[key] = value`（如 `just-safe-set`、`putil-merge`），语法规则只抓字面量 `__proto__`/`constructor.prototype`，引擎 merge 表只认 `Object.assign`/lodash 且需 `req.*` 源。
- **ReDoS 漏报**：48 例 sink 路径缺失；其余多为 `regexp.test(x)` 使用位置/动态 `new RegExp`/重叠 alternation（`no-unsafe-regex` 只匹配嵌套量词字面量，且只报定义行）。

### 2.4 数据/运行异常（非引擎）

- `skippedMetadata=31`：28 个 `sink` 字段为空或含后缀（如 `utils.js:6624:11, <anonymous`），3 个 `package.json` 不可解析（`aurelia-path_1.1.0`、`path-traversal/config`、`redos/squalcal`）。
- `unavailable=6`：npm metadata 全部 404（`gity_1.0.5`、`srverqq_1.0.0`、`corenlp-js-prefab_1.0.1`、`corenlp-js-interface_1.0.3`、`effect_1.0.4`、`jison_0.4.17`）。
- `no-files=2`：`public_0.1.2`、`http-live-simulator_1.0.0` 的 sink 是 `bin/public` / `bin/http-live`（无扩展名脚本）；runner 的 `SCAN_EXTS` 只收 `.js/.ts/.jsx/.tsx/.mjs/.cjs/.vue`。

---

## 3. OpenSSF CVE Benchmark 详细结果

### 3.1 汇总

| 阶段 | 结果 |
| --- | --- |
| 样本 | 233 weakness（来自 223 个 CVE JSON） |
| pre 可扫描 | 224（unsupported 6：`bin/http-live`、`bin/public`×3、`.yaml`；unavailable 3：raw 404） |
| pre `mappedNearHits` | **23 / 224 = 10.3%** |
| pre `sinkNearHits` | 44 / 224 = 19.6% |
| 状态分布 | hit-mapped 23 / hit-location 21 / miss 180 / unsupported 6 / unavailable 3 |
| `hit-location=21` | 绝大多数为无关 lint：`eslint/no-useless-escape`×12、`eslint/no-unused-vars`×10、`no-unused-expressions`×3；仅 5 例邻近有自有规则且均为 `no-swallowed-promise-error`/`no-ignored-reduce-result`/`no-empty-catch` 等非目标漏洞规则 |
| 映射缺口 | 37/233 无 `mappedRules`（CWE-116 9、CWE-770 4、CWE-730 4、CWE-312 3、CWE-338 2、CWE-200 2、CWE-668 2、CWE-352 2 等） |
| post 探针 | postScanned 224；`postNearHits=34`；`postMappedNearHits=13` |

- pre 命中分布（hit-mapped）：CWE-079 7、CWE-022 7、CWE-078 5、CWE-730 2、CWE-094 2。
- 仍以语法启发式规则为主（`no-innerhtml-assignment`、`no-non-literal-fs-filename`、`no-child-process-nonliteral`、`no-unsafe-regex`、`no-vm-dynamic-code`）；引擎 taint 系列规则近邻命中 0（仅 `lintsight-engine/no-eval` 语法检测 1 条；`no-open-redirect` 在 `CVE-2020-15156` 文件内命中 2 条但相距 weakness 行 117–120 行，未计入近邻）。
- OSSF 只拉取目标单文件、不拉仓库其余文件：跨文件 helper/消毒器（如 `angular-http-server` 修复后的 `get-file-path-from-url`）不可见，且库函数参数入口不是 `req.*`，因此 taint 在该基准上系统性失声，属于基准口径与模型错位，不能直接解读为规则质量差。

### 3.2 postPatch 误报探针核验（13 条 `postMappedNearHit`）

| 分类 | 数量 | CVE 示例 | 说明 |
| --- | ---: | --- | --- |
| 目标文件 pre == post（探针无效） | 5 | CVE-2019-10090、CVE-2019-10778、CVE-2019-13127、CVE-2020-15092、CVE-2020-7763 | 修复 commit 未修改该文件/该行，命中与前 patch 同文件同代码，不构成“修复后误报”证据 |
| 确认修复后启发式误报 | 7 | CVE-2017-0931、CVE-2017-16029、CVE-2018-19048、CVE-2018-3712、CVE-2018-3713、CVE-2018-3733、CVE-2018-3738 | `no-non-literal-fs-filename` 不识别 `path.join/resolve`、安全文件名变量（4 例）；`no-innerhtml-assignment` 不识别文档沙箱/DOMPurify（2 例）；`no-unsafe-regex` 把安全的、互斥前缀分组 `(?:\....)*` 判成嵌套量词（1 例） |
| 需人工复核 | 1 | CVE-2018-7651 | 修复后正则变成 `(\?[\x21-\x7E]*)*`，仍命中嵌套量词特征；可能是上游修复不彻底或启发式误报，静态无法断言 |

- `postNearHits=34` 中另外 21 条不是映射规则（多为 `no-swallowed-promise-error`、eslint `no-unused-*`、`no-empty-catch` 等无关 lint），不能作为漏洞误报。
- 结论：OSSF post 口径当前不是严格 FP 度量，先修正为“仅映射规则命中 + pre/post diff 行映射 + 排除未改动文件”。

---

## 4. BugsJS：真实代码上的规则噪音（无安全 ground truth，仅 smoke）

- 443 bugs / 2084 文件 / 3873 诊断 / **parseErrors=0**；自有规则诊断 1154 条（29.8%）；注意每个 bug 含 `buggy/` 与 `fixed/` 两份快照，同类诊断会成对出现。
- 可复现的误报/高噪音聚集：
  - **`no-hardcoded-credentials` 220 条**：全部在 `Pencilblue/Pencilblue-3` 的 `de-DE.js`、`en-US.js` 等 11 个 locale 文件；命中 `PASSWORD: 'Passwort'`、`FORGOT_PASSWORD: 'Passwort ändern'` 等 UI 文案。规则的路径豁免只匹配路径段 `locales?/i18n/lang/translations?`，没覆盖同级语言代码文件名。**这是明确规则误报群**。
  - **`no-prototype-pollution-syntax` 30 条**：全部命中 Express 的 `__proto__: http.ServerResponse.prototype` 对象字面量原型设定（11 个 bug 目录 × buggy/fixed）。这是正常继承写法，不是污染 `Object.prototype`。
  - **`no-insecure-cookie` 16 条**：命中 Express `res.clearCookie` 内部 `this.cookie(name, '', options)`；规则未限定 callee 对象（任意 `foo.cookie(...)` 都报），且 options 由外部传入/可缺省。
  - **`no-swallowed-promise-error` 493 条**（73 个 bug 目录）：实现仅检查 catch 参数是否被引用/`throw`，`catch (err) { return fallback }`、`catch (e) { /* ignore to parse fallback */ }` 也报，与文档“未引用且无任何处理动作”不一致，语义过宽。
  - **`no-non-literal-require` 188 条**：大量是 ESLint 插件动态加载器（`require(pluginPath)`）这类合法动态 require，规则设计上无 allow/豁免，真实代码噪音高。
  - `no-non-literal-fs-filename` 64 条（低置信度 warning，设计上允许复核）；`no-unsafe-regex` 53 条、`no-floating-promise` 24 条等。
- 真实漏扫反例：整个 BugsJS 中引擎 `no-path-traversal` 仅 2 条（Shields `readdirSync → readFileSync`），说明该规则只在极窄 source 模型下生效。

---

## 5. CodeQL-js 与 Semgrep-rules（解析兼容 / smoke）

### 5.1 CodeQL-js（2285 文件 / 8770 诊断 / 171 parse-error）

- 171 条 parse-error 落在 **112 个文件 / 161 个唯一 span**（有少量同 span 重复条数）；`internal/oxlint-plugin-error=0`，无引擎崩溃。
- 主要来源是 CodeQL 夹具本身的故意非法/非 JS 片段：
  - `Identifier X has already been declared` 62 条（CodeQL scope/重复声明夹具，如 `CryptoLibraries/tst.js` 多处重复 `const crypto`）；
  - `Invalid regular expression: Unknown modifiers` 24 条 + 其他正则非法（`regexplib/*.js` 收集的 PCRE/非 JS 正则，如 `(?ni:...)`、命名组语法差异）；
  - `Unexpected token` / `Expected ...`（Flow、experimental decorators、comprehension、legacy 语法测试夹具）；
  - `Cannot use import statement outside a module` 11 条（夹具在 `.js` 里写 ESM import，作为脚本/无 package type 解析失败）。
- **确定引擎缺陷**：4 个 `.vue` parse-error 中有 2 个是合法 TypeScript SFC：
  - `library-tests/TypeScript/EmbeddedInScript/test.vue`（`<script lang='ts'>`）
  - `test_tsx.vue`（`<script lang='tsx'>`）
  - 原因：`packages/lintsight-vue-processor/src/index.ts` 的正则 `/lang="?(tsx|jsx|ts|js)"?/` 不支持单引号（也未处理引号前后空白），lang 回落为 `js`，把 TS 语法当 JS 解析，报 `Expected ';' but found ':'`。
  - 另 2 个 Vue 夹具是在无 `lang` 的 `<script>` 里写 TS 注解（夹具本身非合法 Vue JS，不算引擎问题）；`jsx.tsx` 是故意语法错误 `const value = ;`。
- 自有规则诊断 680 条集中在 CodeQL 安全正例夹具（如 `no-innerhtml-assignment` 168、`no-floating-promise` 117、`engine/no-ssrf` 45、`engine/no-eval` 45、`engine/no-open-redirect` 18、`engine/no-code-injection` 13），证明 taint/语法引擎在带框架源的夹具里工作正常；夹具不是精度评测集，不能据此计算误报率。

### 5.2 Semgrep-rules（219 文件 / 939 诊断 / 66 parse-error）

- 66 条 parse-error 落在 **26 个文件 / 58 个唯一 span**；原因是 Semgrep 测试片段天然不可整文件解析：顶层重复 `const/let` 41 条、非 async 函数内 `await` 24 条、1 条语法错误。属于夹具形态，不是引擎问题。
- 自有规则 122 条；与夹具注释的对照（仅参考，非严格 ground truth）：
  - 61 条自有规则诊断落在 `// ruleid` 注释下一行（正面夹具重叠，说明部分安全语义与 Semgrep 规则同向）；
  - 24 条落在 `// ok` 注释下一行，需按语义甄别。典型两类：
    - `lintsight-engine/no-open-redirect` 对 `config_value.foo + req.query.url` 的 5 条保守命中（前缀非常量表达式 → 不满足“字面量前缀锚定”清洗；`https://reddit.com/${req.query.url}` 这类字面量前缀已被正确豁免）；
    - `lintsight-engine/no-eval` 对字面量 `eval('alert')` 的命中：Semgrep 的 `ok` 只表示“无污点”，而我们的 `no-eval` 是“禁止 eval”的语法规则，口径不同，不算我们规则误报。
  - 结论：Semgrep `ok` 注释不能直接当本引擎 FP 标签，后续要做映射需按规则语义对齐。

---

## 6. 问题定性与优先级修复建议

### A. 引擎/处理器确定性缺陷（建议直接修）

1. **Vue `lang` 属性解析 bug**（`packages/lintsight-vue-processor/src/index.ts`）
   - 支持 `lang='ts'` / `lang='tsx'` 以及属性空格，补单测夹具；影响：合法 Vue TS SFC 被当 JS，产生 parse-error 并漏掉脚本诊断。
2. **`no-non-literal-fs-filename` 的 CJS 导出判定与覆盖**
   - `isExported` 只认 ESM `ExportNamedDeclaration`/`ExportDefaultDeclaration`，CJS `module.exports = function` / `exports.foo = function` 被误判为私有 helper，参数豁免导致大量漏报；需识别 CJS 导出，并补 `createReadStream`/`createWriteStream` 等 fs API。
3. **`no-child-process-nonliteral` 绑定解析**
   - 只识别 ESM 默认导入和 `require('child_process')` 解构；漏 `const cp = require('child_process'); cp.exec(...)`、`var exec = require('child_process').exec`、`this.child_process.exec`，且不覆盖 `spawn`/`execFile`。建议复用引擎绑定解析思路或扩展 CJS 别名跟踪。
4. **代码注入补 `new Function` / `Function(...)` 的默认规则面覆盖**
   - 引擎 `no-code-injection` taint 表已包含 `Function` sink（且 `eval.rs` 处理 `NewExpression`），但依赖 `req.*` 源；`no-vm-dynamic-code` 注释称 `new Function` 由 `no-new-func` 覆盖，但默认/benchmark 配置未启用该 restriction 内置规则，导致库代码中的 `new Function(...)`/`Function(...)` 漏报（SecBench code-injection 中 5 例）。
5. **规则误报簇修复**
   - `no-hardcoded-credentials`：locale 豁免增加语言代码文件名（如 `^[a-z]{2}(-[A-Za-z]{2})?\.(js|ts|json)$`）或调用方项目级排除，消除 Pencilblue 220 条误报；
   - `no-prototype-pollution-syntax`：跳过对象字面量 `__proto__: <静态表达式/已知原型>`（或至少不要报 `http.ServerResponse.prototype` 这种固定继承），保留动态计算写入与 `obj.__proto__ =` 赋值；
   - `no-insecure-cookie`：只在对象为 `res`/`response`/`ctx` 等响应对象时触发，避免 `this.cookie(...)` 等内部调用误报；
   - `no-swallowed-promise-error`：与文档口径对齐，catch 内存在 `return`/恢复分支/明确忽略注释时降噪或降级；
   - `no-innerhtml-assignment` / `no-unsafe-regex`：识别 `DOMPurify.sanitize` 条件分支与互斥前缀分组（`(?:\....)*`），降低修复后误报。

### B. 规则/建模覆盖缺口（漏扫，按收益优先）

1. **SecBench/OSSF 这类“库函数入口”基准与当前 taint 源模型不匹配**：引擎 taint 只从 `req.*/ctx.*` 起污，库函数参数不是 source；如果目标是把 CVE 库漏洞检出率拉高，需要新增“库 API 入口模式”（如导出函数参数作为 source 的可选模式，或基于 sink 的语法规则），否则 taint 规则在外部 CVE 基准上天然接近 0。
2. **路径穿越**：补 HTTP 源（当前 taint 表 source 只有 `fs.readdirSync`，连 `req.query/body` 都不是 source），补 `createReadStream`/`sendFile`/`res.download` 等 sink。
3. **ReDoS**：从窄正则特征升级（重叠 alternation、动态 `new RegExp` 拼接、使用行定位），同时注意不要误伤 `(?:\....)*` 安全分组。
4. **命令注入**：覆盖面扩展到 `spawn`/`execFile`/CJS 别名/`shell:true` 场景；对库函数参数入口考虑语法启发式（不依赖 req 源）。
5. **原型污染**：补自定义深合并函数中计算属性写入路径（`obj[key] = value` + 递归 merge）的检测；当前 `Object.assign`/lodash 表太窄。

### C. Benchmark 框架口径问题（修完才能做趋势/门禁）

1. **不要把 `hit-location` 当命中**：`sinkNearHits`/`postNearHits` 统计了任意诊断（含 eslint lint），应改为“仅映射安全规则”或只展示 `mappedRuleNearHits`；否则指标被 `no-unused-vars` 等噪音污染（SecBench 50 条、OSSF 21 条）。
2. **sink 路径解析与存在性校验**：81/572 SecBench 的 sink 文件在 npm tarball 中不存在（源码路径 vs 发布路径），应优先按 basename 在包内解析/标记 `sink-file-missing`，不要把数据问题计成 miss；同时不要扫描包内 `coverage/` 等构建产物（会产生大量无关诊断）。
3. **扫描面无扩展名脚本**：`SCAN_EXTS` 排除 `bin/public` 这类 Node 可执行脚本，造成 SecBench 2 例、OSSF 6 例 no-files/unsupported；应支持无扩展名文件（或按 shebang 判断 JS）。
4. **补全规则映射**：OSSF 37 例无 `mappedRules`（CWE-116/770/730/312/338/200/668/352 等），且 `rulesForOssfWeakness` 的关键词匹配会漏掉解释文本不含关键词的 CWE；不要把这些计入漏扫分母。
5. **postPatch 探针修正**：先对比 pre/post 文件内容与行号映射（diff），跳过未改动文件；`postNearHits` 只统计映射规则且做 post 行号映射，否则 5/13 是无效探针、21 条是无关 lint。
6. **OSSF 只拉单文件**：对跨文件 helper/sanitizer 的 CVE 固定误判；至少在报告中标记“单文件上下文限制”，或按 CVE 拉取相关目录/小仓库。

---

## 7. 复现方式

```bash
bun run external:sync
bun run external:bench -- --limit 0 --out external-bench-report.json
# 本报告的数据来源：旧基线 JSON（本地归档 dist/external-bench/legacy/external-bench-report.json）；派生统计脚本思路见本报告各节
```

当前工作区只新增根目录报告产物（未修改仓库代码）：
- 旧基线 `external-bench-report.json`：runner 原始全量结果（1.1MB，5 suites + 逐 case 明细；本地归档于 `dist/external-bench/legacy/external-bench-report.json`）
- 本报告（归档为 `docs/upgrade/v2.0/inputs/external-benchmark-report-v1.0.md`）
