# 外部安全 / 规则测试集

> 与 PR 常驻回归语料（`corpus/corpus.json` → `bun run corpus:check`）**隔离**：
> 数据本体不提交（`benchmarks/external/` 已 gitignore），只在定时/手动触发的
> `.github/workflows/external-bench.yml` 或本地显式命令中拉取/运行。

## 清单与版本锁定

`benchmarks/external.json` 固定每个数据集的上游 `commit`：

| suite | 上游 | 覆盖场景 | 运行指标 |
| --- | --- | --- | --- |
| `secbench` | [SecBench.js](https://github.com/cristianstaicu/SecBench.js) | 600 个 npm 服务端 JS 漏洞（原型污染/路径穿越/ReDoS/命令注入/代码注入），带 `sink` 文件:行:列与依赖版本 | 从 npm 拉取受影响版本源码；sink 路径按后缀/basename 回退解析，按映射规则 ±3 行命中统计；缺失 sink 文件单列 |
| `ossf-cve` | [OpenSSF CVE Benchmark](https://github.com/ossf-cve-benchmark/ossf-cve-benchmark) | 223 个真实 JS/TS CVE，带 prePatch/postPatch commit、weakness 文件/行号、CWE | 拉取 prePatch 目标文件扫描，按映射规则 ±3 行/规则映射统计；postPatch 做行级 diff 映射后探测修复后误报，未改动文件跳过 |
| `bugjs` | [BugsJS](https://github.com/nus-apr/bugjs-dataset) | 10 个 Node 项目 453 个功能 bug 的 buggy/fixed 变更源码快照与元数据（不拉 `Projects/*.zip` 指标包） | 扫描选定 bug 的变更文件：诊断数/解析错误/按项目分布（无安全 ground truth） |
| `codeql-js` | [GitHub CodeQL](https://github.com/github/codeql)（sparse `javascript/ql/test`） | JS/TS 查询测试正反例与 sanitizer/flow 边界 | 全量夹具文件扫描：诊断数/解析错误/规则分布（解析兼容与 smoke） |
| `semgrep-rules` | [Semgrep rules](https://github.com/semgrep/semgrep-rules)（sparse `javascript` + `typescript`） | JS/TS 规则测试夹具（`ruleid`/`ok` 注释形态） | 全量夹具文件扫描：诊断数/解析错误/规则分布 |

## 本地拉取与运行

```bash
# 1) 按 manifest 固定 commit 拉取（幂等；commit 不一致时 --refresh 重拉）
bun run external:sync
bun run external:sync -- --suite secbench,ossf-cve
bun run external:sync -- --suite bugjs --refresh

# 2) 运行（默认 limit=20；limit=0 = 全量漏洞/缺陷用例）
bun run external:bench -- --suite secbench,ossf-cve --limit 20
bun run external:bench -- --suite codeql-js,semgrep-rules
# 报告默认写入 dist/external-bench/report.json
bun run external:bench -- --suite secbench --limit 0 --out dist/external-bench/secbench.json
```

数据缓存位置（均不入库）：

- `benchmarks/external/<suite>/`：按 commit 拉取的数据集（`shallow` 或 `sparse`）。
- `benchmarks/external/.cache/secbench-pkgs/`：从 npm registry 拉取的 SecBench 受影响版本 tarball 解包缓存。
- `benchmarks/external/.cache/ossf-src/`、`ossf-post/`：从 GitHub raw 按 CVE commit 拉取的目标文件缓存。

## CI 隔离与触发条件

- **不进入** `.github/workflows/ci.yml`：PR/主分支常规 CI 只跑单测、bench、`corpus:check/recall`，不下载外部数据。
- 独立工作流 `.github/workflows/external-bench.yml`：
  - `schedule`：每周 UTC 周日 18:00 自动跑全部 suite（默认 `limit=20`）；
  - `workflow_dispatch`：手动指定 `suites` 和 `limit` 按需跑；
  - 报告作为 artifact `external-bench-report` 上传，不修改 `corpus/baseline-v0.json`。

## 指标口径与边界

- `secbench` / `ossf-cve` 是**文件级/源码包级** proxy 指标（不运行 exploit，不做构建/依赖补全）；**主指标只看映射规则近邻命中**，不把任意 lint 诊断当命中：
  - `mappedRuleNearHits` / `preMappedNearHits`：映射到该类/CWE 规则且落在目标行 ±3 行内。OSSF `preMappedScanned` 为有规则映射且 pre 扫描成功的分母（`unmapped` / `unsupported` / `unavailable` 单独计数，不进分母）；
  - `noiseOnlyHits` / `preNoiseOnlyHits`：目标附近只有非映射规则诊断（eslint/无关自有规则），状态 `noise-only`，不算命中；
  - `sinkNearHits` / `preSinkNearHits`：目标附近任意诊断（仅参考；含噪音，主判定不用）；
  - `sinkMissing`：SecBench sink 路径在 npm 发布包中不存在（元数据与发布布局不一致），状态 `sink-file-missing`，不进扫描分母；`sinkPathRemapped`：经后缀/basename 唯一匹配回退解析成功的例数；
  - `postMappedNearHits`：postPatch 经行级 diff 行号映射后，映射规则仍落在目标行 ±3 行内的例数（修复后误报代理）；`postNoiseNearHits` 为非映射规则近邻（单独统计）；`postSkippedUnchanged` 为修复 commit 未改动目标文件而跳过的无效探针；
  - post 命中人工分流（`external-bench-lib.ts: OSSF_POST_CLASSIFICATIONS`，逐 case 写入 `post.classification/classificationNote`）：`postTrueFpHits` / `postGuardUnrecognizedHits` / `postResidualRiskHits` / `postSyntaxBanExpectedHits` / `postUnclassifiedHits`；`engine/no-eval` 等语法禁止规则单列 `syntax-ban-expected`，不与 sanitizer-aware 误报混算；`residual-risk` 不降噪；
  - 无扩展名但 shebang 指向 Node/Bun/Deno 的脚本纳入扫描（SecBench/OSSF 的 bin 脚本）；`coverage/` 等包内构建产物目录跳过。
  - 结果用于趋势和回归，不设为 PR 阻断门禁；阈值稳定后再考虑纳入外部定时门禁。
- `bugjs` / `codeql-js` / `semgrep-rules` 当前是真实源码/夹具 smoke 扫描（诊断、解析错误、规则分布），还没做逐规则 ground-truth 标注映射。
- 数据仅按上游仓库/许可用于本地评测；`benchmarks/external/` 不入库。
