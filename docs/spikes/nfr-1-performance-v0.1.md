# O6 NFR-1 性能报告 v0.1

> 日期：2026-12-31（Review 修订 2） · 基线提交：`1f61125` 之后修复工作树（bench baseline 更新为 `commit: 1f61125` 时点）
> 机器：Apple M1 Max（arm64）/ Darwin 27.2.0；Bun 1.4.2；rustc 1.98.1
> 命令：`bun run bench` / `bun run bench -- --save`

## 1. 基准场景与结果

hyperfine 参数：`--warmup 2 --runs 7`；门禁以 **median** 对比（抗单次抖动）。

| 场景 | 命令/说明 | 结果（median） |
| --- | --- | --- |
| A 冷扫 CLI（M1+M2 管线，`--no-cache`） | 100 文件 ~10,700 行生成语料 | **216.4ms**（mean 217.4 / min 211.2 / max 225.9） |
| A 引擎直测（默认全核） | `lintsight-engine --root .bench-corpus` + engine-input.json | **11.3ms** ≈ **~950k LOC/s**（NFR-1 预算 150k 的 ~6x） |
| B warm cache CLI（默认缓存，二次执行） | 预热后探针 `cache: hits=100 misses=0 bypass=false` | **81.6ms**（mean 81.5 / min 76.6 / max 86.1） |
| C 并发对比 `--concurrency 1` | 与默认/4 线程输出逐字节一致 | **23.1ms** |
| C 并发对比 `--concurrency 4` | 与默认/1 线程输出逐字节一致 | **11.4ms** |
| O1c import-heavy 引擎（35 文件 ~265 行，本地导出 helper + 多消费者） | `engine-interproc` 硬门禁 <1s | **9.3ms** |
| D 真实语料子集（门禁外，冷扫） | dayjs/src + express/lib（local corpus 存在时） | **231ms**（exit 1，仅记录不设门禁） |
| 内存峰值（engine 直测 / CLI warm） | `/usr/bin/time -l` maximum resident set size | 引擎 ~6.8MB / CLI(Bun) ~53MB |

基线 `scripts/bench-baseline.json`（v3 schema）记录 0.1ms 精度中位毫秒、`platform`（`darwin-arm64`）、`runs: 7` / `warmup: 2`、`medianMs/engineMedianMs/warmMedianMs/concurrency1MedianMs/concurrency4MedianMs/engineInterprocMedianMs`。`bun run bench` 对 CLI / warm / c1 / c4 / engine / engine-interproc 执行**相对回退门禁 max(20%, 8ms)**（8ms 绝对容差下限覆盖 spawn/系统调度波动，消除小毫秒与中速场景噪声误杀；中位数避免单次抖动）；**跨平台**（基线 `platform` 与当前不一致，如 Linux CI）跳过相对回退门禁，仅保留 <10s / <1s 硬上限；旧基线缺 `medianMs`/`platform` 向后兼容跳过。连续 3 次本地 `bun run bench` 全部通过。

## 2. 回调重放热点（O6 §2.2）

- `FileContext` 在 O1b 已预建 `span_nodes: Vec<(span.start, span.end, node_idx)>` 并按 start 排序；`nodes_in_span` 用两次 `partition_point` 二分定位 + 前缀过滤，替代全量 `semantic().nodes()` 扫描；`replay_callback_body` 已消费该索引。
- O6 补充回归：`many_callback_replays_deterministic_and_complete`（单文件 120 个 `files.map((f) => fs.readFileSync(f))` 回调）两次分析均命中 120 sink 且顺序一致；单元测试总耗时 0.05s 量级，无性能回退。
- 结论：无需重复优化；不再引入额外缓存结构。

## 3. BlockState 污染集评估（O6 §2.2）

- 当前 `FieldPath` 深度上限 3、符号规模小，语料/bench/bench-interproc 未观察到 worklist 热点；不引入 bitset/索引结构（避免过度优化与无证据复杂度）。结论：保持 BTreeMap 实现，后续真实大仓若出现数据再评估。

## 4. 引擎全量重算成本评估（O6 §2.3）

- warm 场景（M1 全缓存命中）：CLI 73ms（含 Bun 启动与引擎 spawn/全量重算），引擎直测 9ms/万行；warm 探针确认 100/100 命中。
- 结论：引擎每轮全量重算成本可接受；**不引入按文件旧缓存或全局结果缓存**（保持 R1 的降级恢复/图规则正确性/配置一致性）。后续若真实大仓 warm 扫描成为瓶颈，再评估「全量文件集指纹单一全局结果缓存」且必须保留图规则与降级语义。

## 5. 复现命令

```bash
cargo build --release --manifest-path crates/lintsight-engine/Cargo.toml
bun run bench            # 冷扫/warm/c1/c4/engine/interproc + 回归门禁
bun run bench -- --save  # 更新 scripts/bench-baseline.json
cargo test --manifest-path crates/lintsight-engine/Cargo.toml
```

## 6. 结论

O6 验收项全部达成：多场景基准、warm 命中统计、并发一致性、import-heavy 跨文件场景、真实语料子集记录、回调索引验证、BlockState/全量重算评估结论与 NFR-1 报告落盘；bench 门禁保持通过。
