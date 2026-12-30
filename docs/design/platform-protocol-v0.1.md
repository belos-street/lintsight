# 平台对接协议（草案）v0.1

> 状态：📝 参考草案（平台侧消费/同步由平台适配层负责，不属于引擎 CLI 交付与默认排期）
> 日期：2026-12-30 · 相关：[baseline-v0.1.md](./baseline-v0.1.md)、[fingerprint-v2-v0.1.md](./fingerprint-v2-v0.1.md)、[sarif-compliance-v0.1.md](./sarif-compliance-v0.1.md)

## 1. 范围

引擎只保证本地文件协议与 JSON/SARIF 字段稳定；账号、权限、存储、上传、同步 API、Web 控制台等由平台侧实现。本草案供平台团队评审/拉齐字段用，引擎不实现网络传输。

## 2. 基线/抑制集合（输入）

平台下发/存储的 baseline 与本地 `lintsight-baseline.json` 同构（`version: 1`，`fingerprintVersion: "2"`，`entries[].fingerprint` = 诊断 `fingerprintV2`）：

```jsonc
{
  "version": 1,
  "contractVersion": "5",
  "fingerprintVersion": "2",
  "entries": [{ "fingerprint": "<sha256>", "ruleId": "...", "file": "...", "line": 42, "note": "..." }]
}
```

- 匹配只认 `fingerprint`；`ruleId/file/line/note` 为展示/人工修备注；
- 指纹口径变更（v1→v2 已完成 O4）须由平台按 `fingerprintVersion` 迁移/重建；引擎保留诊断 `fingerprint`（v1）与 `fingerprintV2` 双字段，SARIF `partialFingerprints` 双键。

## 3. 报告输出字段（输入平台）

- JSON 报告 `contractVersion: "5"`，summary 含 `error/warning/info/newError/newWarning/baselineSuppressed`；
- 诊断：`ruleId/severity/message/file/span/fingerprint/fingerprintV2/fingerprintVersion/owner/pathEvents?/baselineStatus?`；
- O1c 起 `pathEvents[]` 可含可选 `file`（相对 root POSIX 路径；跨文件事件），SARIF `codeFlows`/`relatedLocations` 按事件文件输出；
- SARIF `results[].partialFingerprints`：`lintsightFingerprintV1` + `lintsightFingerprintV2`；`existing` 结果带 `suppressions`（external/accepted）与 `properties.baselineStatus`。

## 4. 平台回传（建议、不在引擎实现）

- 平台侧标注（false-positive/confirmed/人工备注）可按 `fingerprintV2` 关联；
- 如需引擎消费平台抑制集：由消费方导出上述 baseline 文件后以 `lintsight --baseline <file>` 使用，无需引擎网络 API。

## 5. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-30 | 初版参考草案：baseline/报告字段/回传建议（平台评审另行进行）；O1c 后当前契约 v5（PathEvent.file） |
