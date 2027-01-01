# lintsight

面向企业级大规模 JS/TS 代码库的静态分析引擎（SAST）。

双引擎架构：**M1** 以 [oxlint](https://github.com/oxc-project/oxc) 为基座（解析 / 调度 / 并行 / 规则宿主全部复用，Bun 封装编排），自有规则走 oxlint JS Plugins；**M2** 为 Rust 深度分析引擎（sidecar），基于 oxc crates 提供污点分析（taint）、CFG 数据流与架构治理规则，并携带完整的路径证据链。

![lintsight 双引擎架构](docs/assets/architecture.svg)

## 特性

- **双引擎，一份报告**：oxlint 内置规则面（865+）+ 自有规则 38 条（JS 轨道 27 + 引擎轨道 11），合并层按指纹去重、按 `supersedes` 消解同位置双报。
- **污点分析带证据链**：引擎 taint 规则输出 `source → propagation → [sanitizer] → sink` 的 pathEvents 证据链，供消费方（平台/人工）研判与复核。
- **误报治理是工程纪律**：每条规则强制 `falsePositives` 自证；10 个真实仓库（zod / dayjs / express / juice-shop / nodegoat / ghost / jotai / pinia / vant / nest）+ React/JSX 样本 2 文件（当前语料基线 9132 文件 / 4178 诊断）作为语料库基线，诊断面漂移即评审信号；外部安全/规则测试集（SecBench.js / OpenSSF CVE / BugsJS / CodeQL / Semgrep）独立于 PR CI 按需运行；OWASP juice-shop 官方挑战清单逐挑战召回对照制度化。
- **fail-open**：引擎二进制缺失或崩溃 → 自动降级纯 M1 扫描，绝不阻塞业务流水线。
- **配置发现**：优先 `lintsight.config.json`；缺失时回退到项目根 `.oxlintrc.json` / `oxlint.json`（自有规则不启用；需要完整规则面请迁移动配置或添加 `lintsight.config.json`）。
- **Vue 模板降噪**：`.vue` 虚拟块仍只分析 script，但会识别 `<template>` 中引用的标识符/短横线组件标签，不再误报模板使用的导入/变量为 `no-unused-vars`，并豁免脚本仅含注释的 `no-empty-file`。
- **确定性输出**：诊断按 (file, offset, ruleId) 排序；契约 v5（O1c）提供双指纹：`fingerprint`（v1 兼容：span+message）与 **`fingerprintV2`**（上下文稳定：ruleId + file + 行文本归一化 hash + occurrence，对插行/无关编辑/message 变化稳定；SARIF 输出 `lintsightFingerprintV1`/`V2` 双键）；跨文件 taint `pathEvents[]` 事件带可选 `file`（省略=诊断同文件）。
- **SARIF 2.1.0 合规**：输出通过官方 SARIF JSON Schema（draft-04）离线测试门禁；路径/`helpUri` 百分号编码；规则目录含 `shortDescription`/`fullDescription`/`defaultConfiguration`/`helpUri`/CWE `properties.tags`。
- **本地 baseline 过滤（O2）**：`--update-baseline <file>` 建立 v2 指纹基线（exit 0 + 提示），`--baseline <file>` 只报新增/变更问题（旧问题不阻断 exit code）；`--include-suppressed` 输出全部并标注 `baselineStatus`（SARIF 映射 `suppressions`）；baseline 不进缓存，换基线即时生效。
- **内容哈希缓存**：oxlint（M1）诊断按文件缓存（含无诊断文件）；引擎诊断每轮基于全量扫描单元重算——降级恢复、全局图规则增量完整性、tsconfig/package.json 变更天然一致。配置/插件/type-aware 环境（tsconfig + tsgolint 版本）指纹变化自动失效；`--fix` 模式自动绕过。
- **Vue SFC 支持**：虚拟块就地虚拟化（保 import 解析上下文），诊断位置 1:1 回映射；`--fix` 行数不变的 safe fix 差量回写。
- **type-aware 编排**：`typeAware: true` 追加 oxlint `--type-aware`（tsgolint），伴生依赖缺失自动降级并提示。
- **性能**：深度引擎实测 1.46M LOC/s（NFR-1 预算 150k LOC/s 的 9 倍余量），万行冷扫 <10s 硬门禁 + 基线回退拦截。

## 范围边界

**lintsight 只做静态分析引擎本身与报告输出，不做服务平台功能。**

- **范围内**：JS/TS/JSX/TSX/Vue SFC 静态分析（oxlint 语法规则 + 自有规则 + Rust 引擎 taint/数据流/架构规则）、统一诊断模型、JSON / text / SARIF 2.1.0 报告输出、CLI 配置与 exit code 契约。TSX/JSX 基础扫描/解析、Vue `lang="tsx|jsx"` 虚拟块、JSX 污点语义与 `no-html-injection` React/DOM sink 已支持；`config-bridge` 支持 `plugins` 透传启用 oxlint `react`/`jsx-a11y` 等内置插件。
- **明确不做（非目标）**：SARIF 平台上传/托管、平台 API/长驻服务/worker、基线抑制同步平台、AI 研判平台、Web 控制台、LSP/IDE 插件、账号/权限/存储等平台侧能力。
- **对外契约**：消费方拿到 JSON 或 SARIF 报告即可自行接入平台；README 中的 GitHub Actions / GitLab YAML 仅是消费示例，不是引擎交付物。
- **规划口径**：当前活跃升级路线见 [docs/upgrade/v2.0/README.md](docs/upgrade/v2.0/README.md)（`U1~U4`）；`docs/upgrade/v1.0/` 归档中涉及平台上传、平台协议同步等条目仅作历史参考 backlog，不默认进入引擎排期；引擎侧优先投入分析能力、规则质量、报告契约与性能/鲁棒性。

## 快速开始

前提：[Bun](https://bun.sh) ≥ 1.2；M2 引擎需 Rust 工具链（可选，缺失自动降级）。

```bash
git clone <repo-url> && cd sast-engine
bun install

# 可选：构建 M2 深度引擎（不构建则纯 M1 扫描）
cargo build --release --manifest-path crates/lintsight-engine/Cargo.toml

# 扫描
bun run cli -- packages/ plugins/
```

单文件编译产物（59MB，自包含）：

```bash
bun run build:binary && ./dist/lintsight <paths...>
```

### 扫描结果

```console
$ bun run cli -- examples/
lintsight: 4 file(s) scanned, 1 diagnostic(s)

$ echo $?
1
```

json 报告（`--format json` 默认输出）节选：

```json
{
  "contractVersion": "5",
  "ruleId": "lintsight-engine/no-path-traversal",
  "severity": "error",
  "message": "Untrusted filename from fs.readdirSync reaches fs.readFileSync without sanitization; …",
  "file": "routes/files.ts",
  "span": { "offset": 512, "length": 24, "line": 18, "column": 5 },
  "fingerprint": "9c1f…",
  "fingerprintV2": "b7d2…",
  "fingerprintVersion": "2",
  "owner": "lintsight-engine",
  "pathEvents": [
    { "kind": "source", "node": "fs.readdirSync", "offset": 231, "line": 8, "column": 16 },
    { "kind": "propagation", "node": "path.join", "offset": 470, "line": 16, "column": 20 },
    { "kind": "sink", "node": "fs.readFileSync", "offset": 512, "line": 18, "column": 5 }
  ]
}
```

退出码语义（由封装层统一，不透传 oxlint 的歧义码）：

| 退出码 | 含义                              |
| --- | ------------------------------- |
| 0   | 无 error 级诊断（启用 `--baseline` 时仅按新增 error 计算；`--update-baseline` 成功恒 0） |
| 1   | 有 error 级诊断                     |
| 2   | 运行错误（配置/基线非法或缺失 / oxlint 不可得 / 无可扫文件 / 基线写入失败） |

## 配置

项目根放 `lintsight.config.json`（JSONC，支持注释）：

```jsonc
{
  // 规则键逐条列举，值为级别或 [级别, 选项对象]
  "rules": {
    "lintsight/no-empty-catch": "error",
    "lintsight/no-hardcoded-credentials": ["error", { "testFiles": "report" }],
    "lintsight/no-insecure-cookie": "warn"
  },
  // Vue SFC 处理器
  "overrides": [{ "files": ["**/*.vue"], "processor": "@lintsight/vue" }],
  // 忽略路径（glob，相对扫描根或项目根；目录名亦可，如 "coverage"）
  // 项目特有的提交产物（如 docs/assets）由此排除——带内容哈希的构建目录很常见
  "ignore": ["docs/assets/**", "src/generated/**"],
  // 疑似打包/压缩产物默认跳过（长行形态启发式）；false = 连产物一起扫
  "ignoreGenerated": true,
  // O7：读取扫描树内 .gitignore（默认 true；false 或 CLI --no-gitignore 可关闭）
  "useGitignore": true,
  // M2 架构规则（opt-in 能力见下）
  "arch": {
    "zones": [
      { "name": "core", "match": ["src/core/**"], "allow": [] },
      { "name": "ui", "match": ["src/ui/**"], "allow": ["src/core/**"] }
    ],
    // 循环依赖检测（词法 import 图 + SCC）
    "importCycles": true,
    // package.json exports 公共 API 面约束（深导入报告）
    "enforceExports": true
  },
  // type-aware 编排（tsgolint 缺失自动降级）
  "typeAware": false,
  // O1b：启用 oxlint 内置插件（透传 .oxlintrc.plugins；注意覆盖默认插件集，需列出全部所需插件）
  // "plugins": ["eslint", "typescript", "unicorn", "oxc", "react", "jsx-a11y"]
}
```

要点：

- **扫描面治理**（信噪比的前提）：
  - `ignore`：glob 相对**扫描根或项目根**匹配；无通配结尾的模式按目录名语义处理（`coverage` 亦排除 `coverage/**`）。模式不进 oxlint 配置——oxlint 的 `ignorePatterns` 严格相对其配置文件目录解析，而 lintsight 生成的配置在 `.lintsight-cache/` 下一层，故由 pipeline 侧统一过滤（含扫描外部目录的形态）。
  - `.gitignore`（默认启用）：读取扫描根及祖先链（git 仓库根 / cwd 到扫描根父目录）与嵌套 `.gitignore`（`baseDir` 相对匹配根）；支持 `#` 注释/`!` 取反/尾 `/` 仅目录/前导 `/` 锚定/`*`/`?`/`**`/`\` 转义；最后匹配胜出；忽略目录时直接剪枝不再进入。优先级：内置忽略 < `.gitignore` < config `ignore`；显式文件输入不受 ignore 影响，显式扫描根被祖先 `.gitignore` 整目录忽略时仍扫描该根；目录遍历不跟随 symlink。多外部扫描根按根标签前缀消歧（单外部根保持相对扫描根）。可用 `useGitignore: false` 或 `--no-gitignore` 关闭。详见 `docs/design/scan-scope-v0.1.md`。
  - 默认忽略：`node_modules` / `.git` / `.lintsight-cache` / `dist` / `build` / `out` / `coverage` / `.next` / `.nuxt` / `.output` / `.svelte-kit` / `.turbo` / `.parcel-cache` / `.vercel` 目录名，以及 `*.min.js` / `*.bundle.js` / `*.chunk.js` 等产物文件名。
  - 外部扫描根：诊断 `file` 相对扫描根 POSIX（项目根内相对 cwd）；多输入/重叠目录按绝对路径去重。
  - `ignoreGenerated`（默认 true）：`.js/.mjs/.cjs` 文件若前 64KB 出现 ≥1500 字符长行（打包/压缩产物形态）则跳过，跳过清单以 warn 日志列出，置 false 可关闭。阈值经真实语料校准（手写长行文件最长 1316，真压缩产物最短 1685），`.ts/.tsx/.vue` 永不参与。
  - 被过滤后的候选文件数为 0 时以 exit 2 报错并在文案中给出过滤计数，不会静默空扫。
- `zones` 文件按 `match` 首匹配归 zone，同 zone 互引恒允许；跨 zone 目标必须命中 `allow` glob。裸说明符走 tsconfig paths 别名兜底（支持嵌套 tsconfig / per-package paths，最近祖先语义）。
- `importCycles` / `enforceExports` 默认关闭（契约稳定性优先，试点后自定开启）。
- 测试文件口径：安全规则默认豁免 `*.test.*` / `*.spec.*` / `__tests__|test|tests`，`testFiles: "report"` 可恢复。

## 规则面

### JS 轨道（`lintsight/<name>`，27 条）

**正确性（11）**

| 规则                         | 说明                                   |
| -------------------------- | ------------------------------------ |
| no-empty-catch             | catch 块不得为空（支持注释占位豁免选项）              |
| no-empty-promise-catch     | `.catch(() => {})` 空处理               |
| no-swallowed-promise-error | 捕获的 error 未引用且无任何处理动作（恢复/日志/注释豁免） |
| no-floating-promise        | promise 未 await / 未显式标注              |
| no-async-array-method      | 异步函数传入 `forEach`/`map` 等同步数组方法       |
| no-async-constructor-call  | 构造函数内调用未等待的 async 方法                 |
| no-closure-loop-var        | 闭包捕获循环变量（var / 块外 let）               |
| no-array-map-side-effect   | `map` 回调内有副作用（应 `forEach`）           |
| no-ignored-reduce-result   | `reduce` 返回值被忽略                      |
| no-json-structured-clone   | 用 `JSON.parse(JSON.stringify())` 深拷贝 |
| no-sync-io-in-async        | async 函数内的同步 IO                      |

**安全（16）**

| 规则                            | 说明                                               |
| ----------------------------- | ------------------------------------------------ |
| no-hardcoded-credentials      | 硬编码凭证（key/value 启发式 + 熵）                         |
| no-sensitive-storage          | 敏感数据落 localStorage / cookie 等                    |
| no-sql-concat                 | SQL 语句字符串拼接                                      |
| no-child-process-nonliteral   | 子进程命令非字面量（CJS 别名；shell:true 的 spawn/execFile；taint 版接管见引擎轨道） |
| no-non-literal-fs-filename    | fs 文件名非字面量（含 createReadStream 等；安全路径变量/私有 helper 参数豁免） |
| no-non-literal-require        | 动态 require/import 装载任意模块                         |
| no-prototype-pollution-syntax | 计算键/成员写入 `__proto__`/`constructor.prototype`（静态原型继承豁免） |
| no-innerhtml-assignment       | innerHTML 赋值                                     |
| no-unsafe-trust-bypass        | Angular `bypassSecurityTrust*` 绑定非字面量（绕过 XSS 防护） |
| no-unsafe-regex               | 嵌套量词/重叠分支（ReDoS 面；互斥前缀分组豁免）                  |
| no-math-random-secret         | `Math.random` 用于凭证/令牌                            |
| no-weak-hash                  | MD5/SHA1 弱哈希                                     |
| no-insecure-cookie            | cookie 未设 HttpOnly/Secure                        |
| no-cors-wildcard              | CORS `Access-Control-Allow-Origin: *`            |
| no-vm-dynamic-code            | `vm.runInNewContext` 等动态代码执行                     |
| no-serve-index                | `serveIndex` 开启目录浏览（文件名/元数据暴露，CWE-548）           |

### 引擎轨道（`lintsight-engine/<name>`，11 条）

| 规则                           | 检测层    | 说明                                  |
| ---------------------------- | ------ | ----------------------------------- |
| no-eval                      | syntax | `eval()` / `Function()` / `new Function()` 动态代码执行（CWE-95） |
| no-path-traversal            | taint  | 外部可控文件名未消毒抵达 fs 读写（CWE-22）          |
| no-command-injection         | taint  | 外部可控输入抵达 shell 执行（CWE-78）           |
| no-ssrf                      | taint  | 外部可控 URL 抵达服务端出站请求（CWE-918）         |
| no-prototype-pollution-merge | taint  | 可控对象流入合并/深写目标（CWE-1321）             |
| no-open-redirect             | taint  | 外部可控 URL 未精确校验即重定向（CWE-601）         |
| no-html-injection            | taint  | 外部可控输入抵达 DOM/React HTML sink（CWE-79；服务端响应 sink 待独立框架模型） |
| no-code-injection            | taint  | 外部可控输入抵达 eval/Function/vm 动态代码执行（CWE-94/95） |
| arch-boundaries              | local  | zone 依赖方向约束（配置驱动）                   |
| no-import-cycle              | graph  | 循环依赖（Tarjan SCC；type-only 边不计）      |
| no-deep-import               | graph  | 绕过 package.json exports 公共 API 的深导入 |

taint 规则的 source/propagator/sanitizer/sink 全部注册表驱动（`TaintTables`），登记期两两交叠校验；补表前按 semgrep / CodeQL 上游语料校准形态（见 rule-authoring skill）。

O1a 起 source/sink 定位采用**绑定感知（strict）**：模块 API 需解析到 import/require 绑定（ESM named/default/namespace 别名、CJS 字面量 `require` 与解构、`node:` 归一、`fs/promises` 与 `fs.promises.*`）；全局 API 仅表级白名单（`fetch`、`Object.assign`）；请求/响应成员（`req.query`、`res.redirect` 等）需根符号为函数参数/解构参数或可识别 TS 类型标注（`Request`/`Response`/`Context`）。保守边界（不报）：动态 `require`、局部遮蔽、嵌套解构、`require('fs').promises.*`、ESM 命名 `promises` 成员、optional chaining/computed 成员、callee/链 TS 包装表达式、跨文件传播；tsconfig 通配别名可能把裸包归为 `Local`（详见 `docs/spikes/binding-aware-v0.1.md`）。

O1b 起过程内 taint 升级：字段/属性敏感 `(SymbolId, FieldPath)`（深度 3；options `URL_KEYS` 语义保留；动态索引保守）、同文件一层局部函数摘要（参数→返回/副作用，递归截断）、`parseInt`/`parseFloat`/`Number` 数值 sanitizer、JSX 属性/子表达式语义与 React `dangerouslySetInnerHTML` / DOM `innerHTML` / `document.write` sink（服务端响应 sink 经 FP 评审后未纳入 O1b）；合并层支持 engine→JS 与 engine→engine `supersedes` 消解（`no-html-injection` 抑制同位置 `no-innerhtml-assignment`，`no-code-injection` 抑制同位置 `no-eval`）；回调重放使用 span→node 索引；详情与模型依据见 `docs/spikes/taint-models-v0.1.md`，type-aware 结论见 `docs/spikes/type-aware-taint-v0.1.md`。

O1c 起跨文件/跨过程 taint：本地静态 import/require 的顶层导出函数按规则做摘要不动点（参数 marker → 返回/sink 效果，0-CFA，最多 6 轮），调用方分析实例化摘要并按 sink 所在文件回填诊断；支持 wrapper sink、helper 返回 source、passthrough、多跳、default/namespace/named re-export；跨文件证据链事件带 `PathEvent.file`（契约 v5）；动态 import、对象方法、高阶/回调跨文件、解构参数为保守边界。详见 `docs/design/design-m4-v0.1.md` 与 `docs/spikes/interproc-taint-v0.1.md`。

## CLI 参考

```
lintsight <paths...> [--config <lintsight.config.json>] [--format json|text|sarif]
          [--output <file>] [--log-level debug|info|warn|error] [--concurrency <n>]
          [--fix] [--no-cache] [--no-gitignore] [--baseline <file>] [--update-baseline <file>]
          [--include-suppressed] [--stats-json <file>]

lintsight migrate --from eslint [--config <eslint.config.js>]
          [--output <lintsight.config.json>] [--json] [--mapping-report]
```

| 参数              | 说明                                                                                |
| --------------- | --------------------------------------------------------------------------------- |
| `--format`      | `json`（默认）/ `text` / `sarif`（SARIF 2.1.0：GitHub Code Scanning 可直接上传；GitLab 作制品沉淀） |
| `--output`      | 报告写入文件（不污染 stdout）；`migrate` 下为初版 lintsight.config.json 输出路径                      |
| `--fix`         | oxlint safe fix 就地改写；Vue 虚拟块行数不变时差量回写；自动绕过缓存                                      |
| `--no-cache`    | 关闭内容哈希缓存（冷扫）                                                                      |
| `--no-gitignore` | 关闭 `.gitignore` 读取（等价 config `useGitignore: false`）                                       |
| `--config`      | 显式指定 lintsight.config.json；`migrate` 下指定 eslint 配置文件                              |
| `--concurrency` | 引擎文件级并行线程数（正整数，缺省全核）；非法值 exit 2                                                   |
| `--baseline`    | 读取 baseline 文件（v1 / fingerprintVersion "2"），只输出新增问题；缺失/损坏/旧指纹版本 exit 2                       |
| `--update-baseline` | 扫描后把当前全部诊断原子写入 baseline 文件（exit 0 + stderr 提示；写失败 exit 2）                          |
| `--include-suppressed` | 配合 baseline 输出全部诊断，带 `baselineStatus: "new" \| "existing"`；existing 映射 SARIF `suppressions` |
| `--stats-json`  | O8：把缓存/扫描统计 JSON 写入文件（不污染 stdout 报告；写盘失败 exit 2） |
| `--mapping-report` | `migrate` 下输出未映射/需手写清单（配合 `--json` 追加 `unmapped` 字段） |

环境变量：`OXLINT_BIN` 显式指定 oxlint 可执行文件；`OXLINT_ENGINE_BIN` 显式指定深度引擎二进制（CI 镜像 / 平台分发场景）；`LINTSIGHT_STATS=1` 向 stderr 输出 `[lintsight:stats] {...}` 统计行（`--stats-json` 未指定时）。

### 缓存与排障（O8）

- 缓存目录：`<cwd>/.lintsight-cache/`（`cache/` 为内容哈希诊断条目、`oxlintrc.json` 为本次生成配置、`bench.json` 为 bench 临时输出）；清缓存：`rm -rf .lintsight-cache`（或仅删 `cache/`）。
- 缓存只缓存 oxlint（M1）诊断；Rust 引擎诊断每轮基于全量扫描单元重算（降级恢复/全局图规则/tsconfig/package.json 变更天然一致），因此 warm 扫描仍会跑引擎（万行约数 ms）。
- `--log-level info` 输出可解析行 `cache: hits=<n> misses=<n> bypass=<bool>`；`--stats-json <file>` 在报告输出成功后写统计 JSON `{ files, cacheHits, cacheMisses, cacheBypassed, engineScanned, degraded, ignored, skippedGenerated, baselineSuppressed }`；`LINTSIGHT_STATS=1` 打印到 stderr（避免污染 stdout JSON/SARIF）。`--no-cache` / `--fix` 时 `cacheBypassed=true`。
- `degraded` 语义：仅表示「引擎二进制存在但本轮 spawn/协议失败」的降级（fail-open）；引擎未安装/未找到二进制时为 `false` 且 `engineScanned=0`（纯 M1 正常形态）。
- 缓存键包含：lintsight 版本、oxlint 版本、契约版本、type-aware 环境指纹、配置/生成配置/插件内容、文件内容哈希；改配置或升级版本自动失效。

### 迁移 ESLint 配置（migrate v1）

```bash
bun run cli -- migrate --from eslint --output lintsight.config.json [--json] [--mapping-report]
```

- 静态解析 `eslint.config.*` / `.eslintrc.json`（不执行配置 JS，不依赖用户项目依赖）；自动发现失败可用 `--config` 指定。支持 `export default [...]` / `module.exports` / `defineConfig(...)` / JSONC。
- 规则等价映射报告（`✅ 直接映射` / `🔄 需手写` / `➖ 无对应`）；仅把 `✅` 项写入初版配置。
- v1 能力：rule options 对象字面量静态转 JSON（函数/正则/非对象/多参数标 🔄 并给出原因，不写入）；`files` 作用域映射为 `overrides`；`ignores`/`ignorePatterns` 映射为 `config.ignore`；本地 `extends`（相对路径文件/JSON）与本地 `import`/`require` 默认导出 preset 静态展开（外部包/动态 spread 记 warning 跳过）。
- `--mapping-report` 输出未映射/需手写清单；`--json` 输出 `{ mappings, config, warnings }`（配合 `--mapping-report` 追加 `unmapped`）。

## CI 集成与分发

### GitHub Actions（SARIF 上传 Code Scanning）

```yaml
- name: Install oxlint
  run: bun add -d oxlint@1.83.0   # 解析链伴生供给（版本精确锁定，铁律 5）
- name: Download lintsight
  run: curl -fsSL -o lintsight <release-url>/lintsight-linux-x64 && chmod +x lintsight
- name: Scan
  run: ./lintsight src --format sarif --output lintsight.sarif
  # exit 1（有 error 级诊断）即门禁失败；报告仍已落盘
- name: Upload SARIF
  if: always()                    # 扫描失败也上传，便于失败诊断面回看
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: lintsight.sarif
```

### GitLab CI（SARIF 作制品沉淀）

GitLab 原生 SAST schema 非 SARIF，故不走 `artifacts:reports:sast`，按制品归档：

```yaml
lintsight:
  script:
    - bun add -d oxlint@1.83.0
    - ./lintsight src --format sarif --output lintsight.sarif
  artifacts:
    when: always                  # job 失败仍归档报告
    paths: [lintsight.sarif]
```

### 二进制分发

- 构建：`bun run build:binary` → `dist/lintsight`（`bun build --compile` 单文件，约 59MB；dist/ 不入库）；或 `bun run release:artifacts` 生成并校验 `dist/release/` 下的发布产物（详见 `docs/release-runbook.md`）。
- Release 附件命名约定：`lintsight-<os>-<arch>`（CLI）/ `lintsight-engine-<os>-<arch>`（Rust 引擎）；Windows 追加 `.exe`；tag `v*` 推送时 `.github/workflows/release.yml` 自动三平台构建并发布 GitHub Release（含 `SHA256SUMS` 与 `docs/release-notes-v<version>.md`）；构建/校验/下载验收流程见 runbook，三平台测试见 `.github/workflows/ci.yml`。
- oxlint 解析链：`OXLINT_BIN` → `cwd/node_modules/.bin/oxlint(.exe/.cmd on Windows)` → 开发态路径；业务项目用 `bun add -d oxlint@1.83.0` 伴生供给最稳。
- `OXLINT_ENGINE_BIN` 指定深度引擎二进制；解析链含 Windows `.exe/.cmd` 候选；缺失时 fail-open 降级为纯 M1 扫描（引擎诊断面为空，不阻塞）。
- 引擎支持 `lintsight-engine --version`（发布校验用）。

## 语料库与质量门禁

```bash
bun run corpus:sync     # 同步 10 个锁定 tag 的真实仓库（zod/dayjs/express/juice-shop/nodegoat/ghost/jotai/pinia/vant/nest）
bun run corpus:check    # 冷扫 + 双报率 0 门禁 + 指纹级基线 diff（漂移 = 评审信号）
bun run corpus:recall   # juice-shop 官方 111 挑战逐挑战召回对照
bun run external:sync   # 拉取外部安全/规则测试集（定时/手动 CI 隔离；见 benchmarks/README.md）
bun run external:bench -- --suite secbench,ossf-cve --limit 20  # 外部测试集指标报告
bun run bench           # hyperfine 万行基准：<10s 硬门禁 + 引擎/端到端 max(20%, 8ms) 回退门禁
```

- 基线漂移必须逐条评审后显式重建（`corpus:check -- --save`），与 version-policy 同款纪律。
- juice-shop 召回对照：recalled 17 / pending-human 9（静态不可达，退出目标）/ 无静态锚点 85，静态可对照面召回率 65%，见 `docs/spikes/juice-shop-recall-v0.3.md`。
- 规则行为变更视同破坏性变更：v1 指纹与诊断消息契约包含 message 文案（v2 指纹不含 message），文案改动仍走显式评审。

## 开发

```bash
bun install
bun run test          # 全部 Bun 测试（自动构建规则集产物；当前 240 用例）
bun run lint          # dev-lint（0 警告基线）
bun run format        # oxfmt
bun run test:rust     # Rust 引擎测试（当前 109 用例）
bun run lint:rust     # cargo clippy --all-targets -- -D warnings
cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check
bun run robustness:smoke  # O5 固定种子全链路健壮性 smoke
```

写规则前必读 `.agents/skills/rule-authoring`（用例先行 → meta 完备 → 语料库门禁 → 注册表登记）；动 oxlint 配置 / spike / 升级前必读 `.agents/skills/oxc-toolchain`。

### 目录结构

```
├─ packages/                  # Bun workspaces（@lintsight/*）
│  ├─ lintsight-cli           # CLI + pipeline 编排 + oxlint/engine 桥接 + 缓存
│  ├─ lintsight-config-bridge # lintsight.config.json → .oxlintrc 翻译 + schema 校验
│  ├─ lintsight-diagnostic    # 统一诊断模型 / 指纹 / 规则注册表 / 双报消解
│  ├─ lintsight-formatter     # json / text / SARIF
│  ├─ lintsight-rule-sdk      # defineRule / definePlugin 契约 + RuleTester
│  ├─ lintsight-vue-processor # SFC 虚拟块 + 位置回映射
│  ├─ lintsight-shared        # logger
│  └─ rules-core              # 自有 JS 规则源码（每规则一文件）
├─ plugins/lintsight-rules/   # 规则集聚合产物（自包含单文件，构建生成）
├─ crates/lintsight-engine/   # M2 Rust 深度引擎（sidecar，oxc crates 直连）
│  └─ src/
│     ├─ main.rs              #   CLI 参数 + 全流程编排（--concurrency 等）
│     ├─ protocol.rs          #   JSON Lines 协议 DTO / emit / fatal
│     ├─ analyze.rs           #   单文件分析驱动 + 诊断整形
│     ├─ context.rs           #   FileContext / LineMap（IR 消费面）
│     ├─ taint/               #   taint 能力：mod / state / resolve / eval
│     ├─ rules/               #   规则接入：mod（trait/registry）+ 单规则一文件 + tests
│     └─ analysis/            #   通用分析：arch / graph / pkgexports
├─ fixtures/                  # 规则用例契约（断言依赖行列布局，勿格式化）
├─ corpus/                    # 语料库基线与清单（仓库体 gitignore，corpus:sync 拉取）
├─ docs/                      # 需求 / 设计 / spike / upgrade / review / archive（版本化）
└─ .agents/skills/            # 工程技能（rule-authoring / oxc-toolchain / belos-street）
```

### 文档索引

| 文档                                                                               | 内容                                                                |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [docs/requirements/requirements-v0.2.md](docs/requirements/requirements-v0.2.md) | 总体技术设计（选型/架构/里程碑/风险）                                              |
| [docs/design/design-m1-v0.1.md](docs/design/design-m1-v0.1.md)                   | M1 实现设计（M1-DR1\~7）                                                |
| [docs/design/design-m2-v0.1.md](docs/design/design-m2-v0.1.md)                   | M2 实现设计（sidecar 协议/taint 模型/M2-DR1\~5）                            |
| [docs/design/p0-rules-proposal-v0.1.md](docs/design/p0-rules-proposal-v0.1.md)   | P0 规则清单提案（CWE/OWASP 映射）                                           |
| [docs/spikes/](docs/spikes/)                                                     | 可行性验证与实测报告（竖切 / oxc crate / tsgolint / taint PoC / juice-shop 召回） |
| [docs/review-remediation-v0.1.md](docs/review-remediation-v0.1.md)               | 多维度 Review 修复与优化清单（R1\~R6 已落地 + 后续路线）                             |
| [benchmarks/README.md](benchmarks/README.md)                                     | 外部安全/规则测试集（SecBench.js / OpenSSF CVE / BugsJS / CodeQL / Semgrep；与 PR CI 隔离） |
| [docs/upgrade/v2.0/README.md](docs/upgrade/v2.0/README.md)                       | v2.0 升级路线（当前活跃规划：U1~U4，轻量工程级 JS/TS SAST）                    |
| [docs/upgrade/v1.0/README.md](docs/upgrade/v1.0/README.md)                       | v1.0 升级路线归档（O1~O8 已完成/历史记录）                                       |
| [docs/archive/todo.md](docs/archive/todo.md)                                     | 历史执行 Todo（M1\~M3，已归档）                                             |

## 状态与路线图

- **M1（oxlint 基座 + Bun 封装）**：已完成——7 个执行切片 + 3 个真实项目试用（127 文件 / 43 诊断 / 误报标注反哺 2 条规则行为）。
- **M2（Rust 深度引擎）**：已完成——sidecar 协议、CFG taint 引擎、7 条 taint 规则 + `no-eval` + 3 条治理规则（共 11 条引擎规则）、双报消解、SARIF、rayon 并行（当前基准 1.46M LOC/s）；M2.7 精度批次（测试文件豁免 -89% 凭证噪音、taint 边界补齐、消解对扩充、架构能力 3 项）收官；O1a 绑定感知 + O1b 字段/局部函数/JSX 增强已落地。
- **M3（最小收口）**：已完成——SARIF 消费面补强（codeFlows / relatedLocations / partialFingerprints）、GitLab/GitHub CI 集成样例与二进制分发说明、juice-shop 召回率 17/26（静态可对照面 65%）；2026-12-28 Review 修复（缓存正确性、错误路径 exit 2、子进程超时、协议校验、跨平台路径、clippy/文档门禁，见 [review-remediation-v0.1.md](docs/review-remediation-v0.1.md)）。
- **后续增强（2026-12-29）**：引擎 `--concurrency` 参数、`lintsight migrate --from eslint` v0、Rust 引擎按 `rules/` / `taint/` / `analysis/` 模块化拆分；当前活跃升级路线见 [docs/upgrade/v2.0/README.md](docs/upgrade/v2.0/README.md)，历史 O1\~O8 归档见 [docs/upgrade/v1.0/README.md](docs/upgrade/v1.0/README.md)。
- **O2（已完成，2026-12-30）**：本地 baseline 过滤（`lintsight --baseline` / `--update-baseline` / `--include-suppressed`；当前契约 v5 + `report-v5.json`；平台抑制同步仍为消费方 backlog）。
- **O1c/M4（已完成，2026-12-30）**：跨过程/跨文件 taint（摘要不动点 + 0-CFA + `PathEvent.file` 跨文件证据链；契约 v5）。
- **O6/O7/O8（已完成，2026-12-31）**：O6 性能基准补强（warm cache / 并发 1·4 / import-heavy / 真实语料子集 + NFR-1 报告）；O7 扫描面治理（`.gitignore` 默认启用/嵌套/剪枝 + 外部路径归一 + 去重 + symlink 安全）；O8 交付体验（缓存统计 `--stats-json`/`LINTSIGHT_STATS=1`、三平台 CI 与 Windows 兼容、发布产物脚本/runbook、`migrate` v1 options/overrides/本地 preset）。
- **远期占位（不排期）**：type-aware taint 增强、上下文敏感 taint（1-CFA/k-limited）、跨文件回调/高阶函数建模、LSP/IDE 集成 alpha、高级 fixer 策略、平台化闭环、平台基线同步协议。

## License

[MIT](LICENSE) © 2026 belos-street
