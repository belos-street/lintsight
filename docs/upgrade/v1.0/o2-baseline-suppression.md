# O2 · 本地基线过滤（平台同步不属引擎范围）

> 优先级：P1（按需；本地 CLI 能力） · 预估：4~7 人日（仅本地部分） · 依赖：O4（指纹 v2 口径）
> **范围说明（2026-12-29）**：本文件中的「平台对接协议 / 抑制同步 / AI 研判字段」属于平台侧消费集成，**不计入引擎工作计划**（见 `AGENTS.md` / `README.md`「范围边界」）；引擎侧只评估本地 baseline 文件过滤这一可选 CLI 能力，平台协议同步留作消费方 backlog。
> 现状：✅ **本地引擎部分已完成（2026-12-30）**——设计决议见 [docs/design/baseline-v0.1.md](../../design/baseline-v0.1.md)，参考协议草案见 [docs/design/platform-protocol-v0.1.md](../../design/platform-protocol-v0.1.md)；O2 实现时为契约 v4 / `report-v4.json`，**O1c 后当前契约 v5 / `report-v5.json` / `ENTRY_VERSION=5`（baseline 格式与语义不变）**；平台抑制同步/协议评审仍属消费方 backlog。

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

**匹配口径**：只按 `fingerprint` 精确匹配（O4 稳定指纹 v2）；`file/line` 仅用于报告和人工审阅。fingerprint v1 的旧 baseline 以 `--migrate-baseline` 一次性转换或在 CI 中提示重建（实现决议：本仓不实现 `--migrate-baseline`，加载 v1 指纹基线直接报错并提示 `--update-baseline` 重建）。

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

- [x] **设计评审**：确认 baseline 格式 v1/`fingerprintVersion: "2"`、只按 `fingerprintV2` 匹配、默认只输出新增、`--include-suppressed` 输出全部并标注 `baselineStatus`、`--update-baseline` exit 0 + 提示、契约升 `4`；产出 `docs/design/baseline-v0.1.md` 与参考草案 `docs/design/platform-protocol-v0.1.md`（平台协议评审标注草案，留消费方另行评审）。
- [x] **core 模块**：`packages/lintsight-cli/src/baseline.ts`
  - `parseBaseline` / `loadBaseline(path)`（JSON 校验 + 版本/旧指纹提示，错误信息带字段路径）；
  - `matchBaseline(diagnostics, baseline)` → `{ newDiagnostics, existingDiagnostics, existingFingerprints }`（纯函数，仅按 `fingerprintV2`）；
  - `writeBaseline(path, diagnostics, meta)`（按指纹排序、去重、原子写临时文件+rename，返回 entries 数；失败由 pipeline 收敛 exit 2）；
  - 重复 fingerprint 去重保留首次 note/line。
- [x] **pipeline 集成**：`packages/lintsight-cli/src/pipeline.ts`
  - `PipelineOptions` 增 `baseline?: string` / `updateBaseline?: string` / `includeSuppressed?: boolean`；baseline 在扫描前加载校验（缺失/损坏 exit 2）；
  - 在 `suppressSuperseded` + 排序之后、summary/exit code 之前分类；缓存保留原始诊断，baseline 状态不进缓存键/条目（`ENTRY_VERSION=4` + `contract@4` 盐）；
  - `--update-baseline` 写全部诊断后 exit 0 + CLI stderr 提示；exit code 只按 new error。
- [x] **CLI**：`cli.ts` 参数解析 + usage；`--baseline`/`--update-baseline` 缺参 exit 2；与 `--output` 可同时使用。
- [x] **报告器**：`CONTRACT_VERSION='4'`；`LintsightDiagnostic.baselineStatus?`；summary 新增 `newError/newWarning/baselineSuppressed`；text 有抑制时追加 `N baseline-suppressed`；SARIF `properties.baselineStatus` + existing 用标准 `suppressions`（external/accepted）并通过官方 schema 校验。
- [ ] **平台协议评审**：`platform-protocol-v0.1.md` 作为参考草案（引擎范围外，消费方评审后另行推进）。
- [x] **测试**：
  - 单测：`baseline.test.ts` 覆盖读/写/匹配、损坏/缺失/旧指纹版本、重复项、`--include-suppressed`、`--update-baseline`、缓存独立性、CLI 参数/提示；
  - 集成：临时项目建基线 exit 0 → 二扫 exit 0 → 新增 error exit 1 且仅输出新增；
  - 指纹漂移集成：诊断上方插 5 行仍命中 v2 基线 exit 0；
  - golden 报告更新：契约 v4 新建 `report-v4.json`（移除 v3，diff 仅契约/summary 字段）。
- **验收标准（引擎本地部分已达成）**：
  - 旧项目首扫建基线 → 二扫 exit 0、报告新增为 0；
  - 修改代码引入新真缺陷 → exit 1，只报新增；
  - baseline 缺失/非法 → exit 2 且错误可操作；
  - 平台协议评审为消费方 backlog（草案已留档）；
  - 全量门禁绿（`bun run test` / lint / format / rust / corpus 不漂移）。

## 4. 风险与边界

- 指纹若不稳（O4 未完成）baseline 会频繁失效 → **O4 必须先于 O2 实现**。
- 抑制集合过大可能掩盖回归风险 → 报告 summary 明示抑制数，平台侧可设阈值；
- 不要把 baseline 塞进缓存条目：换 baseline 文件应即时生效，无需击穿缓存。
