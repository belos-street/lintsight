# O6 · 性能基准补强 + 热点优化

> 优先级：P2 · 预估：3~5 人日 · 依赖：无（`--concurrency` 已于 2026-12-29 完成）
> 现状：✅ **已完成（2026-12-31，Review 修订 2）**——NFR-1 报告见 [docs/spikes/nfr-1-performance-v0.1.md](../../spikes/nfr-1-performance-v0.1.md)；含冷扫/warm cache/并发 1·4/import-heavy engine-interproc/真实语料子集（门禁外）与基准 schema v3（0.1ms 精度 median + `platform` + runs/warmup 记录）；hyperfine `--runs 7 --warmup 2`，相对回退门禁 = max(20%, 8ms)，跨平台基线仅执行硬上限；连续 3 次 `bun run bench` 通过；回调 span→node 索引已在 O1b 提前落地（本轮补 120 回调回归）。

## 1. 目标

- 覆盖「冷扫 / 缓存命中 / 引擎并发调参」三类真实工作负载；
- 定位并消除引擎热点（尤其是 `taint/eval.rs::replay_callback_body` 的全量节点扫描）；
- 保持确定性（par_iter 保序）与内存纪律。

## 2. 工作分解

### 2.1 基准场景补齐（`scripts/bench.ts` + `scripts/bench-baseline.json`）

- [x] 场景 A（已有）：`--no-cache` 冷扫 CLI + 引擎直测；
- [x] 场景 B：**warm cache 扫描**——同一语料二次执行（默认缓存开启），记录 CLI 墙钟/命中统计（当前日志已输出 `cache: N hit / M miss`，可在 bench 子进程中捕获 stderr）；建立独立基线与回退门禁（阈值先在稳定环境实测 5 轮后冻结，不拍脑袋）；
- [x] 场景 C：`--concurrency 1` 与 `--concurrency 4` 引擎直测对比（验证参数生效且单线程/多线程结果一致）；
- [x] 场景 D（可选门禁外）：真实语料（corpus 仓库 export 的源文件子集）跑一次基准，输出记录不设硬门禁（避免外部 clone 影响 CI）。
- [x] 基线 schema v3 升级：`{ medianMs, engineMedianMs, warmMedianMs?, concurrency1MedianMs?, concurrency4MedianMs?, engineInterprocMedianMs?, platform, runs, warmup, lines, files, commit, date }`；`--save` 记录；hyperfine `--warmup 2 --runs 7` median 对比，超过 `max(20%, 8ms)` 回退 fail（跨平台基线仅硬上限）。
- [x] 输出一份 NFR-1 报告到 `docs/spikes/`（含机器/commit/命令，作为验收证据）。

### 2.2 回调重放热点优化（`taint/`）

- [x] 现状复核：`replay_callback_body` 的 span→node 索引已在 O1b 落地（`FileContext.span_nodes` + `nodes_in_span` 二分查询），本轮补 120 回调确定性回归测试。
- [x] 方案（O1b 已实现）：`FileContext.span_nodes` 按 start 排序 + `nodes_in_span` 二分查询；本轮不再重复改动。
- [x] 验证：
  - 新增 Rust 微基准/测试：含 100+ 回调的合成文件，优化前后耗时对比（手动记录到 benchmark 报告，不进 flaky CI 断言）；
  - 语义回归：现有 taint 用例全部通过、pathEvents 顺序确定；
  - repo 级 `bun run bench` 不退化。
- [x] 评估结论：当前字段路径深度 ≤3、语料与 bench 无热点证据，不引入 bitset（后续有数据再评估）。

### 2.3 引擎全量重算成本评估（R1 的后续）

- [x] 评估结论：warm 场景引擎全量重算约数 ms/万行，warm 总耗时 ~71ms（CLI 缓存命中），可接受；不引入全局结果缓存（保持图规则正确性/降级恢复约束）。
- [x] 记录评估结论到 benchmark 报告；无收益/无需求则不实现。

## 3. 验收标准

- `bun run bench` 在含新场景后全绿、基线 `--save` 更新并评审；
- bench 报告落盘（机器、commit、场景、数据）；
- warm scan 有基线记录，引擎与 CLI 回退门禁保持有效；
- 回调索引优化后 taint 用例全过、性能数据有改善证据（或无改善则记录原因）；
- 不破坏确定性测试与内存纪律（峰值 RSS 记录在报告）。

## 4. 风险

- bench 受机器噪声影响：用 hyperfine 多轮均值 + 15% 宽门禁；warm 场景阈值先用多次实测校准，避免 CI 抖动误杀；
- 优化改变 worklist 顺序可能影响 pathEvents 证据链顺序 → 必须靠现有确定性/链序测试锁定。
