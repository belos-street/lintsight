# O5 · 鲁棒性测试（属性/畸形输入/边界语料）

> 优先级：P2（可与阶段 1 并行） · 预估：3~5 人日 · 依赖：无
> 现状：`bun run test` 179+ 用例与 `cargo test` 54 用例覆盖主路径；`bridge-robustness.test.ts` 已覆盖超时/协议坏形态；尚无系统化 fuzzy/属性测试。

## 1. 目标

对「解析器边界 + 协议边界 + 引擎异常输入」建立确定性、可重复、低成本的回归防线，优先拦住 panic/hang/静默吞错而不是追求覆盖率数字。

## 2. 工作分解

### 2.1 JSONC 解析属性测试（config-bridge）

- [ ] 新增 `packages/lintsight-config-bridge/test/jsonc.property.test.ts`（固定种子伪随机生成器，无外部依赖）：
  - 生成随机合法 JSON 对象/数组/字符串（含引号、反斜杠、中文、emoji），随机插入空白、`//` 与 `/* */` 注释、尾随逗号；断言 `parseJsonc` 结果与原始对象深相等；
  - 生成非法截断/未闭合字符串/未闭合注释，断言抛出 Error 而非挂起/越界；
  - 断言 `stripJsonComments`/`stripTrailingCommas` 对字符串内 `//`、`/*`、`,`、转义引号不误伤。
  - 固定种子列表 + 可配置迭代次数（CI 默认 200 组，保持 <1s）。

### 2.2 引擎 JSONL 协议健壮性（cli/engine-bridge）

- [ ] 将 `parseEngineRecord` 做成可测导出（或测试直接经 `runEngine` 假脚本），新增随机/边界记录集：
  - 缺字段、类型错（span 字符串、pathEvents 非数组/kind 非法）、超大数字/NaN/Infinity、多 summary、空行、CRLF、超长行、非法 UTF-8 输出；
  - 断言：永不抛出未捕获异常；返回 `{ diagnostics: null, degraded: true }`；超时路径在限定时间内返回；stdout/stderr 大输出不阻塞（读流压力小样本）。
- [ ] oxlint bridge：非 JSON/截断 JSON/超大 stderr 输出 → `output=null`，pipeline exit 2 契约保持。

### 2.3 Rust 引擎边界输入（crates/lintsight-engine）

- [ ] 单测/回归语料：
  - 空文件、仅注释、超长单行、深层嵌套表达式/对象/三元表达式（例如深度 200+ 不 panic/不栈溢出；如遇递归上限需显式限制）；
  - 非法 TS/JS 语法、非 UTF-8 文件（读入失败跳过且不 panic）、无权限文件；
  - 异常路径参数（`--root` 不存在、stdin 空/截断 JSON、`--concurrency` 非法）→ exit 2 + stderr 可读（已有部分，补齐）；
  - 超大 `files` 数组/重复路径：结果确定、不崩溃。
- [ ] 为 `taint.rs` worklist 的 `max_iters` 保护增加触发/边界测试（构造环/大步数验证不会挂起）；`replay_callback_body` 递归深度限制测试。
- [ ] 用确定性生成器产出 `fixtures/robustness/` 小样本（或测试内代码生成，避免污染 fixtures 布局契约）；增加 `scripts/robustness-smoke.ts` 可在本地/C I 跑固定种子全链路 smoke。

### 2.4 回归纪律

- [ ] 每个修复的边界 bug 必须落一条最小回归测试（写入对应测试文件，不新建一次性脚本）。
- [ ] 测试耗时门禁：新属性测试总时长 < 2s（CI 不拖慢）；失败输出可最小化定位。
- **验收标准**：上述测试全部落地并通过；`bun run test` / `bun run test:rust` 全绿；随机种子固定保证可复现；无外部依赖（除已锁定的工具链）。

## 3. 风险

- 属性测试不稳定/flaky → 固定种子 + 确定性生成；CI 迭代次数可控。
- 深度嵌套 file 可能触发 oxc/浏览器侧真实栈溢出 → 发现时作为 bug 修复或显式深度上限并文档化，不要简单 catch 吞掉。
- 不要因为 fuzz 降低 `bun run test` 速度：重样本放单独脚本/手工触发，CI 只跑固定小规模。
