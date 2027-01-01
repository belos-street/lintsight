# O4 · 指纹稳定性（context/relative-location v2）

> 优先级：P0（O2 baseline 与平台契约前置） · 预估：3~5 人日 · 依赖：无
> 现状：`packages/lintsight-diagnostic/src/index.ts::computeFingerprint` 为
> `sha256(ruleId \0 file \0 offset:length:line:column \0 message)`；包含绝对 offset/line/message 文案。
> 状态：✅ **已实现（2026-12-30）** — 决议设计见 [docs/design/fingerprint-v2-v0.1.md](../../design/fingerprint-v2-v0.1.md)；契约 v3 + golden `report-v3.json` + SARIF 双键；O3 官方 SARIF schema 校验为下一项。

## 1. 问题

- 在诊断上方插入空行/注释 → `offset` 与 `line` 变化 → 指纹变化，baseline 失效、SARIF 去重断开；
- `message` 含规则文案和渲染参数（如变量名/函数名），文案微调或变量改名 → 指纹变化；
- 同一文件同一规则多处命中需区分（occurrence），不能仅靠 ruleId+file。

## 2. 设计目标（v2）

- **对行号漂移稳定**：上方增删行不影响指纹；
- **对局部编辑尽量稳定**：诊断所在行本身未变时保持；同文件其他区域改动不影响；
- **抗碰撞/可区分**：同文件同规则多处命中必须不同；
- **可迁移/可回退**：保留 v1 指纹字段与 SARIF 旧键至少一个版本，显式 `fingerprintVersion`。

## 3. 方案候选与评审点

**候选 A（推荐起步）：位置无关上下文指纹**
- 输入分量：
  1. `ruleId`
  2. 归一化文件路径（相对项目根、POSIX）
  3. 规则签名（优先 `messageId`；oxlint JSON 无 messageId 时用 `ruleId + 规则静态 message 模板/前缀` 或对 message 做数字/引号内容归一；引擎诊断可用 `ruleId`）
  4. 诊断行归一化文本 hash（trim + 折叠空白；只取当前行，或可选 ±1 行上下文）
  5. 同 (ruleId, file, 行文本hash) 的 occurrence 序号（按 line/col 排序，确定性）
- 输出：`sha256(ruleId\0file\0ruleSig\0lineSnippetHash\0occ)`；不包含 offset/line。
- 风险：诊断行本身被重排/格式化会变（baseline 失效但可解释）；同一行多个断言/重命名变量可能改变 snippet → occurrence 序号兜底；需在语料上做模拟编辑度量。

**候选 B：AST/声明上下文**
- 用 nearest enclosing function/class/declaration name + AST node kind 等做上下文；需要规则/引擎提供上下文（当前诊断协议不含），成本高、跨 JS/Rust 双轨一致性难；作为后续增强，不在 v2 首版。

**决议产出**：`docs/design/fingerprint-v2-v0.1.md`，含 A/B 对比、语料稳定性实验数据、键名/字段名。

## 4. 工作分解

- [x] **度量脚本/测试先行**：在 `scripts/`（或测试内）构造模拟编辑场景（在 fixtures 某诊断上方插 N 行、改无关文件、改同行空白、同文件同规则重复命中），量化 v1 vs 候选 v2 命中率；把结果写入设计文档——`scripts/fingerprint-stability.ts` + `docs/design/fingerprint-v2-v0.1.md` §4（fixtures 111/111 与全语料 3453/3453，v2 100% vs v1 0%）。
- [x] **实现 v2**：`packages/lintsight-diagnostic/src/index.ts`
  - `computeFingerprint(d)` 保持导出兼容（v1）；新增 `computeFingerprintV2(d, ctx)`（ctx 含 `lineText`/`occurrence`；由 pipeline 层按文件读取源码一次建 `LineIndex` 后经 `toLintsightDiagnostics` 批量注入，避免每条诊断重复 IO）。
  - `LintsightDiagnostic` 新增 `fingerprintV2` + `fingerprintVersion: '2'`，保留 `fingerprint` = v1 一版兼容；`CONTRACT_VERSION` 升 `3`；golden `report-v3.json`（旧 `report-v2.json` 移除）。
  - SARIF：`partialFingerprints` 同时输出 `lintsightFingerprintV1` 与 `lintsightFingerprintV2`（平台侧按新键去重）；测试锁定。
  - baseline（O2）与 future suppression 只使用 v2（现有 corpus 回归摘要保持 v1 兼容字段，不触发全量漂移）。
- [x] **缓存/兼容**：缓存条目保存完整诊断（含双指纹），`ENTRY_VERSION=3` + 缓存键 `contract@3` 盐自动击穿旧缓存。设计文档 §3.3 提供一次性 baseline 迁移说明（v1→v2 按位置/规则匹配或重建）。
- [x] **测试**：
  - 插行稳定性：fixture 诊断上方插 5 行 → v2 相同、v1 不同（单测 + pipeline 端到端）；
  - 无关文件修改：v2 相同；
  - 同行多命中：两个不同位置/文本 v2 不同（同组 occurrence）；
  - 同文件同规则重复（如 LCS 同类）occ 序号稳定；
  - `golden` 报告更新 + SARIF `partialFingerprints` 双键断言；
  - 诊断模型契约测试（contractVersion=3）。
- **验收标准**：设计文档评审通过；模拟编辑场景 v2 稳定性显著优于 v1（指标写入文档）；全量测试/golden/SARIF schema 校验通过；O2 可以直接消费 v2。

## 5. 风险

- snippet 粒度选择过细导致格式化即失效，过粗导致碰撞 → 用语料数据定阈值；保留 v1 兼容窗口。
- 规则 message 动态渲染差异（如凭证名）需在 ruleSig 中用规则静态前缀/归一化，具体实现需逐一核对 36 条规则 message 形态（可脚本枚举 corpus 诊断 message）。
- 跨文件证据链（O1c）后续若需要跨文件上下文，先留好 `contextHash` 扩展点。
