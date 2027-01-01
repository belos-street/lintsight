# O4 设计：指纹 v2（上下文稳定指纹）v0.1

> 日期：2026-12-30 · 状态：✅ 实现完成并经 Review 通过（契约 v3）
> 依据：[o4-fingerprint-stability.md](../upgrade/v1.0/o4-fingerprint-stability.md) · 相关：[design-m2-v0.1.md](./design-m2-v0.1.md)（诊断契约 v2）、[o3-sarif-compliance-upload.md](../upgrade/v1.0/o3-sarif-compliance-upload.md)（SARIF 本地校验后续）
> 度量脚本：`scripts/fingerprint-stability.ts`（确定性、离线；固定模拟编辑场景）

## 1. 问题与目标

v1 指纹 = `sha256(ruleId \0 file \0 offset:length:line:column \0 message)`：
- 诊断上方插入空行/注释 → `offset`/`line` 变 → 指纹变（baseline 失效、SARIF 去重断）；
- `message` 含规则文案与渲染参数（变量名/路径/数字）→ 文案微调或变量改名 → 指纹变；
- 同文件同规则多处命中需区分（occurrence）。

v2 目标：对行号漂移/无关编辑/message 变化稳定；同文件同规则多处可区分；保留 v1 一版兼容与显式版本字段。

## 2. 候选方案对比

| 维度 | 候选 A（采用）：位置无关上下文指纹 | 候选 B：AST/声明上下文 |
| --- | --- | --- |
| 输入可得性 | 诊断已有 ruleId/file/line/message；pipeline 读源码一次得行文本（零新 AST 依赖） | 需诊断携带 nearest function/class/declaration/AST kind，跨 JS/Rust 双轨协议改造 |
| 对插行/无关编辑 | 稳定（不含 offset/line；只取诊断行归一化文本） | 稳定 |
| 对 message 变化 | 稳定（`ruleSig = ruleId`，不含 message） | 稳定但需 AST 上下文可用 |
| 同文件同规则多处 | `occurrence` 按组内位置排序区分 | 依赖 AST 上下文，动态/匿名结构下可能弱 |
| 成本/风险 | 低；仅行文本来源需要 pipeline 读文件一次 | 高；需改诊断协议与双引擎，O1c 跨文件再考虑增强 |

**决策**：v2 首版采用候选 A；候选 B 作为 O1c/后续增强（保留 `contextHash` 扩展点）。针对「snippet 过细导致格式化即失效」的风险，采用 **trim + 折叠空白**（对缩进/尾随空白/多空格稳定，内部 token 间距变化属于边界）。

## 3. 指纹 v2 规格（定稿）

### 3.1 字段与契约

- `CONTRACT_VERSION = '3'`；`FINGERPRINT_VERSION = '2'`。
- `LintsightDiagnostic`：
  - 保留 `fingerprint`（v1，算法不变：`sha256(ruleId \0 file \0 offset:length:line:column \0 message)`）至少一个版本兼容；
  - 新增 `fingerprintV2`（v2 稳定指纹）；
  - 新增 `fingerprintVersion: '2'`（显式版本）。
- JSON 报告：`contractVersion: '3'`，golden 升级为 `packages/lintsight-cli/test/__golden__/report-v3.json`（旧 `report-v2.json` 移除）。
- SARIF `partialFingerprints` 同时输出：
  - `lintsightFingerprintV1`: 旧键兼容；
  - `lintsightFingerprintV2`: 新键，平台侧新去重锚点。
- 缓存：条目保存完整诊断（含双指纹）；`ENTRY_VERSION` 升 3；缓存键已有 `contract@3` 盐自动击穿旧条目，无需手工清缓存。

### 3.2 算法

```
lineSnippet     = normalizeLineText(sourceLine)      # \s+ → 空格 + trim
lineSnippetHash = sha256(lineSnippet)
ruleSig         = ruleId                              # oxlint JSON 无 messageId；不取 message，保证文案/变量名变化稳定
fingerprintV2   = sha256(
  ruleId \0 normalizedFile \0 ruleSig \0 lineSnippetHash \0 occurrence
)
```

- `normalizedFile`：POSIX 路径（反斜杠→`/`），来自 pipeline 归一化后的相对路径；
- `occurrence`：同 `(ruleId, file, lineSnippetHash)` 组内 1-based 序号；组内按 `(line, column, offset, message, 输入序)` 排序后赋值（确定性；行号漂移保持相对顺序）；
- 行文本来源：pipeline 为每个文件按需读取源码一次构建 `LineIndex`（`contentAbs` 原始文件；`.vue` 用原始 `.vue` 源码，虚拟块行号 1:1 对齐），避免逐诊断 IO；读失败 fail-open 为空行文本；
- 对 `ruleId` 多 message 变体：`ruleSig=ruleId` 不区分变体，靠行文本 hash + occurrence 区分；这是无 messageId 时的保守选择，风险已在 §5 记录。

### 3.3 不包含 / 兼容迁移

- v2 不含 `offset`/`line`/`message`；规则 message 文案及变量名变化不影响 v2；
- v1 字段与 SARIF `lintsightFingerprintV1` 保留一个版本；旧消费方可继续按 v1 比对；
- 一次性 baseline 迁移说明（O2）：O2 baseline 与 future suppression 只使用 `fingerprintV2`；既有 baseline 记录 v1 可用 `(ruleId,file,span)` 按位置/规则人工匹配到新 v2，或重新 `--save` 建立 v2 基线；
- 现有 `corpus/baseline-v0.json` 回归摘要仍使用 v1 `fingerprint` 字段（O1a/O1b 历史可比性），不因 O4 触发全量回归 diff；O2 新 baseline 实现直接消费 v2。
- 跨文件证据链（O1c）如需跨文件上下文，预留 `contextHash` 扩展点（未做）。

## 4. 稳定性实验（`scripts/fingerprint-stability.ts`）

命令：

```bash
bun run scripts/fingerprint-stability.ts                      # fixtures/ts + fixtures/vue
bun run scripts/fingerprint-stability.ts corpus/repos corpus/react-sample
```

模拟编辑场景定义：
1. `insert-5-lines-above`：每文件顶部插入 5 行注释（line/offset 漂移，诊断行内容不变）；
2. `indent-2-spaces`：每行加 2 空格缩进（同行空白变化）；
3. `message-text-change`：message 追加动态参数文本；
4. `diagnostic-line-edit`（灵敏度对照）：修改诊断行内容（预期 v2 变化）。

### 4.1 fixtures 语料（`fixtures/ts` + `fixtures/vue`）

- scan: 144 files / 111 diagnostics；rules=29；uniqueMessages=60；含动态字符（引号/数字/反引号）消息候选 62 条；
- v2 唯一性：**111/111**（collisions=0）。

| 场景 | 总数 | v1 稳定 | v2 稳定 |
| --- | ---: | ---: | ---: |
| insert-5-lines-above | 111 | 0 (0.0%) | **111 (100.0%)** |
| indent-2-spaces | 111 | 0 (0.0%) | **111 (100.0%)** |
| message-text-change | 111 | 0 (0.0%) | **111 (100.0%)** |
| diagnostic-line-edit | 111 | 0 (0.0%) | 0 (0.0%)（预期失效） |

### 4.2 全量语料（`corpus/repos` + `corpus/react-sample`）

- scan: 5588 files / 3453 diagnostics；rules=58；uniqueMessages=367；含动态字符消息候选 1806 条；
- v2 唯一性：**3453/3453**（collisions=0）。

| 场景 | 总数 | v1 稳定 | v2 稳定 |
| --- | ---: | ---: | ---: |
| insert-5-lines-above | 3453 | 0 (0.0%) | **3453 (100.0%)** |
| indent-2-spaces | 3453 | 0 (0.0%) | **3453 (100.0%)** |
| message-text-change | 3453 | 0 (0.0%) | **3453 (100.0%)** |
| diagnostic-line-edit | 3453 | 0 (0.0%) | 3 (0.1%，3 条 0 行/空行诊断无行文本) |

结论：在两类语料上 v2 对插行/缩进/message 变化的稳定性 **100%**，显著优于 v1（0%）；诊断行内容修改会按预期使 v2 失效（灵敏度保持）；同位置/同规则重复由 occurrence 与行文本区分，无碰撞。

## 5. 测试与验收

- 单测（`packages/lintsight-diagnostic/test/diagnostic.test.ts`）：插行漂移、message 变化、空白归一、行内容变化、LineIndex CRLF/越界、同组 occurrence 顺序无关、同文件同规则重复 occurrence 稳定性；
- 端到端（`packages/lintsight-cli/test/fingerprint-v2.test.ts`）：pipeline 插行/无关文件编辑、同位置重复 no-var、缓存二轮 dual fingerprint 等价；
- 契约/报告：`CONTRACT_VERSION='3'`、golden `report-v3.json`、SARIF `partialFingerprints` 双键；
- 验收：`bun run test` / `cargo test` / lint / format / corpus:check / bench 全绿（本设计实现后核对）；O3 官方 SARIF schema 校验在下一项 O3 中覆盖。

## 6. 风险与边界

- 诊断行本身格式化/重排/注释追加 → 行文本 hash 变化 → v2 失效（可解释；后续可评估 token 级/邻近行归一）；
- 动态行文本（整行生成代码）变化导致 v2 失效；极端同规则同文本多处由 occurrence 区分，插入/删除同组命中会改变 occurrence（预期）；
- 两处同规则同文本且 occurrence 变化（如在一行内新增同规则命中）会影响后续 occurrence 序号；
- `ruleSig=ruleId` 不区分同规则多 message 变体；如需变体区分，未来需协议提供 messageId（oxlint JSON 当前无字段）；
- 文件读取失败 fail-open 为空行文本 → 该文件 v2 退化为 `(ruleId,file,",occ)`，仍确定性但稳定性有限（记录边界）；
- `corpus/baseline-v0.json` 保持 v1 摘要兼容；O2 baseline 直接消费 v2；
- 性能/内存（后续 O6 观察）：pipeline `lineIndexCache` 单次 run 内持有有诊断文件的 `LineIndex`，大仓库可后续按需释放或共用读取缓冲；当前 bench 门禁通过；
- 排序确定性：occurrence tie-break 与 `sortDiagnostics` 均采用码点比较（`<`/`>`），不依赖 locale。

## 7. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-30 | 初版：候选 A 决策、v2 算法/字段/稳定性实验、契约 v3 落地；Review 通过，补齐码点排序与 v2 上下文必填约束 |
