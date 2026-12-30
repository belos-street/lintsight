# O1c spike / 实现证据：跨过程/跨文件 taint v0.1

> 日期：2026-12-30 · 对应设计：[design-m4-v0.1.md](../design/design-m4-v0.1.md)
> 结论：**通过（v0 摘要不动点方案可落地）**；跨文件 TP/FP 用例、协议、确定性、语料与基准门禁均满足 O1c 验收。

## 1. 验证方法

- 真实 `lintsight-engine` 二进制集成测试（`crates/lintsight-engine/tests/interproc.rs`），解析 JSONL 输出并断言规则/文件/span/pathEvents.file；
- 全量语料回归：`bun run corpus:check`（重建 release 引擎后）核对诊断数/双报率/基线；`bun run corpus:recall` 对照 juice-shop；
- 性能：`bun run bench`（CLI + 引擎直测，release 重建）；
- 消费面：golden `report-v5.json`、SARIF 官方 schema 测试、protocol 校验测试。

## 2. 跨文件真阳性证据（集成测试通过）

| 场景 | 文件布局 | 结果 |
| --- | --- | --- |
| wrapper sink（CWE-78） | `run.ts` 导出 `run(cmd){exec(cmd)}`；`handler.ts` `run(req.query.cmd)` | 诊断在 `src/run.ts`（sink 位置）；`pathEvents` = source `req.query` (`file=src/handler.ts`) → `call run` (`src/handler.ts`) → sink `child_process.exec`（同文件省略） |
| helper 返回 source | `run.ts` `getInput(req){return req.query.cmd}`；`handler.ts` `exec(getInput(req))` | 诊断在 `src/handler.ts`；source事件 `file=src/run.ts` → `return getInput` (`file=src/run.ts`) → sink |
| passthrough | `run.ts` `passthrough(x){return x}`；`handler.ts` `exec(passthrough(req.query.cmd))` | 诊断在 `src/handler.ts`；含 `return passthrough` (`file=src/run.ts`) 跨文件边界事件 |
| 多跳 + 默认/namespace/re-export | wrapper→sink 两跳；`default export`、`import * as util`、`export { run as forward } from` | 按 (rule,file,span) 去重后 4 条跨文件 no-command-injection；调用链时序 `source → call wrapper(caller) → call sink(wrap) → sink(sink file)` |
| 跨文件 path traversal | `sink.ts` `readIt(p){readFileSync(p)}`；`handler.ts` `readdirSync` → `readIt(files[0])` | 诊断在 `src/sink.ts`；source `fs.readdirSync` (`file=src/handler.ts`) → sink `fs.readFileSync` |
| 其它 taint 规则泛化（手工冒烟） | wrapper 转发到 `fetch`/`Object.assign`/`res.redirect`/`eval`/`el.innerHTML` | 6 条规则均产出跨文件诊断（同一摘要机制，无需规则特判） |

## 3. 跨文件 FP 防护证据

| 场景 | 预期 | 结果 |
| --- | --- | --- |
| helper 实参为字面量（`run('ls -la')`） | 不报 | 通过 |
| helper 内 sanitizer（`safe(x){return parseInt(x)}` → `exec(safe(req.query))`） | 不报 | 通过 |
| 忽略实参返回清洁值（`clean(x){return 'safe'}`） | 不报 | 通过 |
| 非污点变量传给 wrapper（`String(123)`） | 不报 | 通过 |
| import 不存在的本地模块（`./does-not-exist`） | 不报（无摘要） | 通过 |
| 过程内已报告的内部 source sink | 不重复输出（跨文件摘要只收参数 marker 依赖 sink + 与过程内 key 去重） | 通过 |

## 4. 协议/确定性证据

- 跨文件事件 `PathEvent.file` 仅在事件文件 ≠ 诊断文件时输出；同文件省略（酸测试断言 last sink 事件无 `file`）；
- `CONTRACT_VERSION = "5"`；golden `report-v5.json`（默认 fixtures 扫描无跨文件诊断，诊断面零漂移，仅契约版本变化）；O3 SARIF 已有 `ev.file ?? d.file` 测试通过官方 schema；
- 同一项目两次运行引擎 stdout 逐字节一致；
- `protocol-robustness.test.ts` 对 `pathEvents[].file` 合法字符串/非法空串/非字符串做接受/降级校验。

## 5. 全量门禁快照

- `cargo test --manifest-path crates/lintsight-engine/Cargo.toml`：**112 pass**（105 单测 + 4 robustness + 3 interproc）
- `bun run test`：**239 pass / 0 fail**（28 文件）
- `bun run corpus:check`（release 含 O1c）：**5588 files / 3453 diagnostics**，双报 0，基线一致（无跨文件漂移）
- `bun run corpus:recall`：**recalled 17** 保持
- `bun run robustness:smoke`：通过（seed=24301，~244ms）
- `bun run bench`（release 重建后）：CLI 205ms（Δ-15.4%）、引擎 9.3ms（约 1.15M LOC/s，Δ-28.6%），双门禁通过
- lint / format:check / clippy -D warnings / cargo fmt --check：通过

## 6. 观察与后续

- corpus 未产生跨文件诊断：6 个语料仓库的本地模块导入调用点未形成 v0 可静态解析的 source→exported helper→sink 形态（或命中已被现有规则覆盖/依赖动态形态）；后续可针对 juice-shop 路由/服务分层补充真实跨文件对照样本；
- v0 摘要按 (module, export, rule) 做 0-CFA，多调用点共享 sink 会合并为一个诊断（按 sink 位置去重）；若后续出现跨调用点误报，可升级 1-CFA/调用点过滤；
- 高阶函数/回调跨文件、对象方法、解构参数、动态 require 是保守缺口；按 design-m4 边界保留。
