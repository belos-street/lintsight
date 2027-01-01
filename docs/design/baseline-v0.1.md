# O2 设计：本地 baseline 过滤 v0.1

> 日期：2026-12-30 · 状态：✅ 本地引擎能力实现完成（平台抑制同步/协议属消费方 backlog）
> 依据：[o2-baseline-suppression.md](../upgrade/v1.0/o2-baseline-suppression.md)（仅本地部分）· 依赖：[fingerprint-v2-v0.1.md](./fingerprint-v2-v0.1.md)（O4 指纹 v2）
> 相关：[platform-protocol-v0.1.md](./platform-protocol-v0.1.md)（消费方参考草案）
> 注（O1c 后）：本文档 §1-§5 记录 O2 当时的契约 v4；**O1c 已将 `CONTRACT_VERSION` 升至 `5`（`PathEvent.file` 跨文件事件），golden 为 `report-v5.json`，缓存 `ENTRY_VERSION=5` / `contract@5`**；baseline 文件格式（v1 / fingerprintVersion `"2"`）与语义不变，跨文件 `pathEvents[].file` 证据链随诊断一并进入 baseline 匹配/报告。

## 1. 决策摘要（评审定稿）

| 问题 | 决策 |
| --- | --- |
| baseline 格式 | `lintsight-baseline.json`，`version: 1`、`fingerprintVersion: "2"`（O4 稳定指纹）；`contractVersion`/`generatedAt`/`toolVersion` 记录生成时元数据 |
| 匹配口径 | **只按诊断 `fingerprintV2` 精确匹配**；`entries[].ruleId/file/line/note` 仅供人读与排查，不参与匹配 |
| 旧 v1 指纹基线 | 拒绝并给出可操作错误（提示用 `--update-baseline` 重建 v2 基线）；首版不实现 `--migrate-baseline`（v1 baseline 未随版本发布，避免额外迁移面） |
| 默认输出 | 有 `--baseline` 时只输出**新增**诊断（JSON/text/SARIF 同口径） |
| `--include-suppressed` | 输出全部诊断；每条诊断带 `baselineStatus: "new" | "existing"`；`existing` 在 SARIF 中映射为 `suppressions`（external/accepted + justification）与 `properties.baselineStatus`，`new` 仅 `properties.baselineStatus` |
| 退出码 | 仅按 **new** error 计算：new error > 0 → 1；否则 0；运行错误（baseline 缺失/损坏/写入失败等）→ 2 |
| `--update-baseline` | 扫描后将**当前全部诊断**（抑制消解/排序后，含引擎诊断）原子写入基线；写成功 exit 0（建基线不阻断 CI），CLI stderr 输出 `baseline written: <path> (N entries)`；可与 `--baseline` 同用来做「按旧基线出报告 + 更新基线」（exit 仍为 0，报告按旧基线过滤） |
| 契约版本 | `CONTRACT_VERSION = "4"`（O2）：诊断新增可选 `baselineStatus`；报告 summary 新增 `newError/newWarning/baselineSuppressed`；golden 切换 `report-v4.json`（移除 `report-v3.json`） |
| 缓存 | baseline 不进入缓存键/条目；缓存仍只存 M1 原始诊断（不含 `baselineStatus`），每次运行在合并后实时分类 → 换 baseline 即时生效；旧缓存随 `contract@4` 盐击穿，`ENTRY_VERSION=4` |
| 平台协议 | 本仓只保证文件协议与报告字段；平台上传/抑制同步/AI 研判回传见参考草案 `platform-protocol-v0.1.md`，不在引擎排期 |

## 2. baseline 文件格式（v1）

```jsonc
{
  "version": 1,
  "contractVersion": "4",
  "fingerprintVersion": "2",
  "generatedAt": "2026-12-30T00:00:00.000Z",
  "toolVersion": "0.0.1",
  "entries": [
    {
      "fingerprint": "<sha256 fingerprintV2>",
      "ruleId": "lintsight/no-hardcoded-credentials",
      "file": "src/legacy/seed.ts",
      "line": 42,
      "note": "legacy"
    }
  ]
}
```

- 写入：按 fingerprint 码点排序、重复 fingerprint 去重（保留首次）、文件末尾换行；同目录临时文件 + `rename` 原子替换。
- 读取校验（错误信息带字段路径，如 `entries[0].fingerprint`）：
  - JSON 对象根；`version === 1`；`fingerprintVersion === "2"`；
  - `entries` 必须数组；条目必须有非空字符串 `fingerprint`；可选 `ruleId/file/note` 为字符串、`line` 为非负整数；
  - `contractVersion/generatedAt/toolVersion` 可选字符串；
  - 重复 fingerprint 保留首次 `note/line`。
- 读取发生在任何扫描之前：缺失/非法立即返回 exit 2，不静默当作空基线。

## 3. 报告契约 v4

```jsonc
{
  "contractVersion": "4",
  "files": 144,
  "summary": {
    "error": 3,              // 输出诊断中 error 数（include-suppressed 时含 existing）
    "warning": 1,
    "info": 0,
    "newError": 1,           // 新增 error 数（exit code 依据）
    "newWarning": 1,         // 新增 warning 数
    "baselineSuppressed": 2  // 命中 baseline 的既有诊断数（无论是否 include-suppressed）
  },
  "diagnostics": [
    { "baselineStatus": "new", "…": "…" },
    { "baselineStatus": "existing", "…": "…" }
  ]
}
```

- 默认无 baseline 时：`newError/error` 相等、`newWarning/warning` 相等、`baselineSuppressed=0`，诊断不带 `baselineStatus`（保持常规报告面最小）。
- 启用 `--baseline`/`--update-baseline` 后：诊断带 `baselineStatus`。
- text summary：`baselineSuppressed > 0` 时追加 `, N baseline-suppressed`。
- SARIF：`existing` 结果写标准 `suppressions: [{ kind: "external", status: "accepted", justification: "matched lintsight baseline" }]`；有 `baselineStatus` 的结果写 `properties.baselineStatus`；官方 SARIF schema 校验覆盖（O3 测试扩展）。

## 4. 实现落点

- `packages/lintsight-cli/src/baseline.ts`：`parseBaseline` / `loadBaseline` / `matchBaseline` / `writeBaseline`（纯函数 + 原子写）。
- `packages/lintsight-cli/src/pipeline.ts`：`baseline` / `updateBaseline` / `includeSuppressed` 选项；在 `suppressSuperseded` + `sortDiagnostics` 之后、summary/exit code 之前执行分类；`PipelineResult.baseline` 返回写入信息（不进 JSON 报告）。
- `packages/lintsight-cli/src/cli.ts`：`--baseline <file>` / `--update-baseline <file>` / `--include-suppressed` 参数解析与缺参 exit 2；写基线后 stderr 提示。
- `packages/lintsight-diagnostic/src/index.ts`：`CONTRACT_VERSION = "4"`、`LintsightDiagnostic.baselineStatus?`。
- `packages/lintsight-formatter/src/index.ts` + `sarif.ts`：summary v4 字段、text 抑制数、SARIF properties/suppressions。
- `packages/lintsight-cli/src/cache.ts`：`ENTRY_VERSION = 4`（baseline 状态不缓存）。

## 5. 测试与验收

- `packages/lintsight-cli/test/baseline.test.ts`：解析/校验/重复项/原子写/匹配；pipeline 首扫建基线 exit 0 → 二扫 exit 0 → 新增 error exit 1 仅输出新增 → `--include-suppressed` new/existing → 插行指纹漂移仍命中 → 缺失/损坏/旧指纹版本 exit 2 → baseline 不进缓存（换空基线缓存命中立即生效）→ CLI 情况与缺参 exit 2。
- `packages/lintsight-formatter/test/formatter.test.ts` / `sarif.test.ts`：text 抑制数、SARIF `baselineStatus`/`suppressions` 官方 schema 校验。
- `packages/lintsight-cli/test/report-snapshot.test.ts` + `__golden__/report-v4.json`：默认扫描报告仅契约 v4/summary 字段变化，诊断面零漂移。
- 全量门禁：`bun run test` / `cargo test` / lint / format / clippy / fmt / `corpus:check` / `robustness:smoke` / `bench`。

## 6. 边界

- 不实现 inline suppression（`// lintsight-ignore-next-line`）与平台同步 API（O2b/平台侧另行立项）。
- baseline 命中按精准指纹；同一规则同文件同位置/同文本重复命中由 v2 occurrence 区分（修改同组 occurrence 数量会改变后续序号，属 O4 已记录边界）。
- `--update-baseline` 写盘失败（权限/磁盘）→ exit 2，不产出半截文件（临时文件清理）。

## 7. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-30 | 初版：格式 v1/fingerprintVersion "2"、契约 v4、CLI/退出码/缓存/SARIF 决策与实现 |
| v0.1-note | 2026-12-30 | O1c 后当前契约 v5 / `report-v5.json` / `ENTRY_VERSION=5`；baseline 格式与语义不变；补跨文件引擎诊断 baseline 端到端测试 |
