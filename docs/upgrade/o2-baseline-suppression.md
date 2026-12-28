# O2 · 本地基线过滤（平台同步不属引擎范围）

> 优先级：P1（按需；本地 CLI 能力） · 预估：4~7 人日（仅本地部分） · 依赖：O4（指纹 v2 口径）
> **范围说明（2026-12-29）**：本文件中的「平台对接协议 / 抑制同步 / AI 研判字段」属于平台侧消费集成，**不计入引擎工作计划**（见 `AGENTS.md` / `README.md`「范围边界」）；引擎侧只评估本地 baseline 文件过滤这一可选 CLI 能力，平台协议同步留作消费方 backlog。
> 现状：无 baseline/suppression；`lintsight-diagnostic` 已产出 fingerprint，SARIF 写 `partialFingerprints`；缓存不是抑制机制。

## 1. 目标

让已有历史诊断的大仓库可以「首次建立基线 → 后续只拦新增/变更问题」，并为平台（抑制同步 / AI 研判字段）提供稳定契约。

## 2. 设计草案（实现前评审确认）

### 2.1 baseline 文件格式（建议 `lintsight-baseline.json`）

```jsonc
{
  "version": 1,
  "contractVersion": "3",          // 与诊断契约版本对齐（O4/O5 后评审）
  "fingerprintVersion": "v2",
  "generatedAt": "2026-12-29T00:00:00Z",
  "toolVersion": "0.0.1",
  "entries": [
    {
      "fingerprint": "<sha256>",
      "ruleId": "lintsight/no-hardcoded-credentials",
      "file": "src/legacy/seed.ts",  // 仅供人读/排查；匹配只认 fingerprint
      "line": 42,                    // 仅提示，不参与匹配
      "note": "legacy"               // 可选人工备注
    }
  ]
}
```

**匹配口径**：只按 `fingerprint` 精确匹配（O4 稳定指纹 v2）；`file/line` 仅用于报告和人工审阅。fingerprint v1 的旧 baseline 以 `--migrate-baseline` 一次性转换或在 CI 中提示重建。

### 2.2 CLI 与退出码

- `lintsight <paths...> --baseline <file>`：匹配 baseline 的诊断不进入「新增」集合；
- `lintsight <paths...> --update-baseline <file>`：扫描后把当前诊断全部写为 baseline（需显式 flag，CI 中默认禁用写操作）；
- 报告行为（建议默认，需评审）：
  - JSON/text/SARIF 只输出**新增**问题（库/平台消费更干净）；
  - 提供 `--include-suppressed` 输出全部，新增字段 `baselineStatus: "new" | "existing"`；
  - summary 增加 `newError/newWarning/baselineSuppressed`（若契约字段变更，`CONTRACT_VERSION` 升 `3`）；
  - exit code 只按 **new** error 诊断计算；baseline 文件缺失/损坏 → exit 2（不静默）。
- 可选后续：inline suppression（`// lintsight-ignore-next-line <rule>`）与平台同步 API，**不放进 O2 首版**，作为 O2b 另立。

### 2.3 平台对接协议草案（`docs/design/platform-protocol-v0.1.md`）

与平台团队联合评审的输入/输出字段：
- 指纹：版本化字段 `fingerprintVersion` + `lintsightFingerprintV2`（见 O4）；baseline 匹配键；
- 抑制同步：平台下发 baseline/suppression 集合（`entries` 同构）；引擎返回 `suppressed` 统计与记录；
- AI 研判字段：诊断的 `pathEvents`（跨文件后含 `file`，见 O1c）、`confidence`、`kind/severity`、`message`；平台侧标记（false-positive/confirmed）回传协议与版本；
- 鉴权/传输方式不在引擎 CLI 内实现（平台适配层负责），引擎只保证文件协议与字段稳定。

## 3. 工作分解

- [ ] **设计评审**：确认 baseline 格式、默认输出/退出码语义、是否新增 contractVersion；产出 `docs/design/baseline-v0.1.md` 与 `docs/design/platform-protocol-v0.1.md`。
- [ ] **core 模块**：新增 `packages/lintsight-cli/src/baseline.ts`
  - `loadBaseline(path)`（JSON 校验 + 版本检查，错误信息带字段路径）
  - `matchBaseline(diagnostics, baseline)` → `{ newDiagnostics, existingDiagnostics }`（纯函数，按 fingerprint）
  - `writeBaseline(path, diagnostics, meta)`（原子写：临时文件 + rename，失败 exit 2）
  - 处理重复 fingerprint：去重并保留首次 note/line。
- [ ] **pipeline 集成**：`packages/lintsight-cli/src/pipeline.ts`
  - `PipelineOptions` 增 `baseline?: string` / `updateBaseline?: string` / `includeSuppressed?: boolean`
  - 在 `suppressSuperseded` + 排序之后、summary/exit code 之前执行匹配（缓存保留原始诊断，避免 baseline 状态进缓存键）；
  - `--update-baseline` 时跳过退出码 1（建基线不应让首次接入的 CI 红？——需评审确认，默认退出 0 + 提示）。
- [ ] **CLI**：`cli.ts` 参数解析 + usage；`--baseline`/`--update-baseline` 与 `--output` 可同时使用；错误路径 exit 2。
- [ ] **报告器**：`packages/lintsight-diagnostic` 类型扩展（`baselineStatus?`）与 formatter（text summary/JSON）；SARIF `properties.baseline` 或 `suppressions` 字段按 SARIF 规范评审（SARIF 有 `suppressions` 标准字段，优先使用）。
- [ ] **平台协议评审**：与平台团队过一遍字段清单，记录决议与开放问题；未评审前标注「草案」。
- [ ] **测试**：
  - 单测：baseline 读/写/匹配、损坏文件、重复项、`--include-suppressed`、`--update-baseline`；
  - 集成：临时项目首扫有 2 个 error → `--update-baseline`；二扫 0 退出（exit 0）；新增 1 个 error → exit 1 且仅输出新增；
  - 指纹漂移集成：依赖 O4 的「上移行号不改基线」用例；
  - golden 报告更新（若字段变更，新建 `report-v3.json` 并评审 diff）。
- **验收标准**：
  - 旧项目首扫建基线 → 二扫 exit 0、报告新增为 0；
  - 修改代码引入新真缺陷 → exit 1，只报新增；
  - baseline 缺失/非法 → exit 2 且错误可操作；
  - 平台协议评审有会议记录/决议；
  - 全量门禁绿（`bun run test` / lint / format / rust / corpus 不漂移）。

## 4. 风险与边界

- 指纹若不稳（O4 未完成）baseline 会频繁失效 → **O4 必须先于 O2 实现**。
- 抑制集合过大可能掩盖回归风险 → 报告 summary 明示抑制数，平台侧可设阈值；
- 不要把 baseline 塞进缓存条目：换 baseline 文件应即时生效，无需击穿缓存。
