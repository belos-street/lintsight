# lintsight v2.0 · phase 1 冻结基线摘要

> 冻结日期：2027-01-02 · 基线 commit：`0904267f1bedaa42c0444749c41b468a4abea948`（v1.0.0 tag `ef24bab` 之后的 benchmark 归因修复；该 commit 本身不是 v1.0.0 tag）
> 机器可读权威版本：[`phase1-summary.json`](phase1-summary.json)（本文件为人类可读摘要；指标以 JSON 为准）
> 本目录仅保存指标/元数据/复现命令，不含第三方源码正文；原始报告位于 gitignore 的 `dist/external-bench/`。

## 1. 复现方式

```bash
bun run external:sync
bun run external:bench -- --limit 0 --out dist/external-bench/report-phase1.json
```

- 数据集：`benchmarks/external.json` 锁定 commit（SecBench `5d362353`、OSSF-CVE `91c59fd5`、BugsJS `d1c60cbb`、CodeQL `6ac21f7c`、Semgrep `58d30412`）
- 原始报告：`dist/external-bench/report-phase1.json`（version 1，1,261,056 bytes）
- SHA-256：`485195a10995f0f851e65c23f0819d46ac197270ed668d9693c8778ee5892f3a`
- 复现说明：`dist/` 不入库；重跑结果先与上方 hash/指标对比，再与 `phase1-summary.json` 做逐 suite/class/rule diff；不要覆盖历史基线。

## 2. 外部 benchmark 基线

### 2.1 SecBench（`mappedRuleNearHits` 250/536 = 46.6%）

| 类别 | available | scanned | mappedNear | fileHits | noiseOnly | miss | sinkMissing | unavailable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| prototype-pollution | 184 | 167 | 0 | 5 | 15 | 152 | 17 | 0 |
| path-traversal | 167 | 165 | 129 | 132 | 5 | 31 | 1 | 1 |
| redos | 87 | 77 | 15 | 22 | 10 | 52 | 10 | 0 |
| command-injection | 101 | 96 | 80 | 82 | 2 | 14 | 0 | 5 |
| code-injection | 33 | 31 | 26 | 26 | 3 | 2 | 2 | 0 |
| **合计** | **572** | **536** | **250** | **267** | **35** | **251** | **30** | **6** |

备注：`sinkNearHits=285`（参考项）、`sinkExactHits=266`、`sinkPathRemapped=52`；`noise-only` 不计命中。

### 2.2 OSSF-CVE（preMappedNear 47/197 = 23.9%）

| 指标 | 值 |
| --- | ---: |
| available / mappedCases / unmappedCases | 233 / 201 / 32 |
| preScanned / preMappedScanned | 229 / 197 |
| preMappedNearHits / preMappedFileHits | 47 / 66 |
| preNoiseOnlyHits / preUnavailable / preUnsupported | 18 / 3 / 1 |
| postScanned / postMappedNearHits | 178 / 14 |
| postSkippedUnchanged / postSkippedUnmapped | 19 / 32 |

post 分流（14 条）：true-fp **0** / guard-unrecognized 6 / residual-risk 3 / syntax-ban-expected 5 / unclassified 0。

miss CWE 统计（`miss` 共 132 条；三处口径与 `README.md` §3.1、`phase1-summary.json` 一致）：

| 归类（primary bucket） | primary（单 case 去重） | any-label（多标签，可重叠） |
| --- | ---: | ---: |
| CWE-079 XSS/HTML | 65 | 65（CWE-079） |
| CWE-730/400 ReDoS/resource | 24 | 46（CWE-400 46 / CWE-730 17，重叠） |
| CWE-022/23 path | 19 | 19（CWE-022 19 / CWE-023 12，重叠） |
| CWE-078 command | 5 | 27 |
| 其他 CWE | 19 | 见 JSON 完整标签统计 |
| **合计** | **132** | **335 标签次（不可相加）** |

- **primary**（`missByPrimaryCwe`）：每个 miss case 只归一个桶，优先级 `CWE-079 > CWE-730/400 > CWE-022/23 > CWE-078 > 其余取最小 CWE 编号`，合计 = 132。其他 CWE 明细：CWE-020 3、CWE-089 3、CWE-601 3、CWE-918 3、CWE-094 2、CWE-338 2、CWE-074 1、CWE-327 1、CWE-502 1。
- **any-label**（`missByCweAnyLabel`）：按 case 的 `cwes` 列表逐标签计数，同 case 可计入多个 CWE，数值不可相加（总标签次 335，共 22 个标签；完整明细见 JSON）。

### 2.3 其他 suite

| suite | 规模 | 结果 |
| --- | --- | --- |
| `bugjs` | 443 bugs / 2084 文件 | 3058 诊断 / parseErrors 0；自有规则残余：`no-non-literal-require` 188、`no-non-literal-fs-filename` 32、`no-unsafe-regex` 25、`no-floating-promise` 24、`no-ignored-reduce-result` 15、`no-closure-loop-var` 14、`no-vm-dynamic-code` 8、`no-prototype-pollution-syntax` 4、engine `no-path-traversal` 2 |
| `codeql-js` | 2285 文件 | 8758 诊断 / parseErrors 169（夹具自身非法语法/重复声明为主） |
| `semgrep-rules` | 219 文件 | 952 诊断 / parseErrors 66（夹具自身非法语法） |

完整 `byRule`/`byClass`/`byGroup` 明细见 [`phase1-summary.json`](phase1-summary.json)。

## 3. 工程/语料质量基线

- 语料：9132 文件 / 4178 诊断；双报率 0；juice-shop recall 17。
- 测试：Bun 280 pass / 0 fail；Rust 116 tests。
- 口径：外部 benchmark 指标用于趋势与守卫，不替代真实精度审计；OSSF 召回分母为 mapped scanned 197，single-file-limit/unmapped/unavailable/unsupported 不混入分母。
