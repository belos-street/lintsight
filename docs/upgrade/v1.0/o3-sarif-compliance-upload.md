# O3 · SARIF 合规（本地校验）与消费方上传参考

> 优先级：P1（本地部分） · 预估：2~4 人日（本地） · 依赖：无
> **范围说明（2026-12-29）**：SARIF 输出质量（schema 校验、URI、元数据）属于引擎本身职责；**真实平台上传实测属于消费方集成示例，不作为引擎任务或出口条件**（见 `AGENTS.md` / `README.md`「范围边界」）。上传步骤保留作参考 runbook。
> 现状：`packages/lintsight-formatter/src/sarif.ts` 已输出 SARIF 2.1.0 结构；**本地引擎部分已完成（2026-12-30）**——官方 schema 校验、URI 编码、规则元数据补全，见 [docs/design/sarif-compliance-v0.1.md](../../design/sarif-compliance-v0.1.md)；§2.3 真实平台上传实测仍为消费方参考 backlog（非引擎交付/出口条件）。

## 1. 目标

- 产出 **schema 级合规**的 SARIF（不只是结构断言）；
- 修复路径 URI / 规则元数据细节；
- 用 GitHub Code Scanning / GitLab SAST 消费面完成一次**真实上传实测**并记录证据。

## 2. 工作分解

### 2.1 本地官方 schema 校验（优先，可先完成）

- [x] 获取并 vendor 官方 SARIF 2.1.0 JSON Schema 到 `packages/lintsight-formatter/test/schema/sarif-2.1.0.json`（离线测试加载；来源 URL/上游 HEAD/SHA-256 记录在 `test/schema/README.md` 与 `test/sarif-schema.ts` 头部注释）。
- [x] 校验器选型：采用 **A**——根 `devDependencies` 精确锁定 `ajv@8.21.0` + `ajv-draft-04@1.0.0`（schema 为 draft-04）+ `ajv-formats@3.0.1`，`bun.lock` 已提交；测试加载 schema 对输出做 `validate`；否决手写最小校验器（易漏、无法证明官方合规）。
- [x] 覆盖用例（`packages/lintsight-formatter/test/sarif.test.ts` + CLI e2e `packages/lintsight-cli/test/sarif-format.test.ts`）：
  - 当前正常 report（含 `pathEvents` → `codeFlows`/`relatedLocations`、`partialFingerprints`、`toolVersion`、`rules` 元数据）；
  - 空诊断报告；
  - 0 行列坐标（region 夹取 ≥1）；
  - 带空格/中文/`#`/`?` 的 `file` 路径（配合下述 URI 编码）；
  - 无规则目录 / 有规则目录两种 `rules[]`；
  - 真实 CLI `--format sarif` 输出通过官方 schema + 元数据断言。
- [x] CI 门禁：`bun run test` 即包含 schema 校验；测试失败输出 Ajv `instancePath` + `message`。

### 2.2 URI 与元数据补全

- [x] `sarif.ts` 的 `artifactLocation.uri` 统一为合法 URI reference：
  - 反斜杠转 `/`；
  - `toArtifactUri` 逐路径段 `encodeURIComponent`（保留 `/` 分隔符），处理空格、`#`、`?`、`%`、中文；
  - 输出相对 POSIX 路径不变（`src/lib/db.ts`），仅在需要转义时变化；测试锁定。
- [x] 规则元数据（`cli.ts` 构建 `SarifRuleMeta` + `sarif.ts` 输出）：
  - `shortDescription` 已有；补 `fullDescription`（`text`，注册表 `rationale ?? description`）；
  - `helpUri` 已有（修复中文锚点百分号编码 `#%E8%A7%84%E5%88%99%E9%9D%A2`，满足 `format: uri`）；`help.text` 可选（`SarifRuleMeta.helpText`，schema 允许省略）；
  - `defaultConfiguration.level` 已有；`properties.tags`（注册表 `tags`，JS 规则与插件 `meta.tags` 一致、引擎规则 `cwe-*`；`registry.test.ts` 一致性校验）已实现；JS 规则 `rationale` 与插件 `meta.docs.rationale` 同步，`fullDescription` 不再只是重复 shortDescription；
  - `driver.rules[].id` 与 `results[].ruleIndex/ruleId` 一致性已有测试（CLI e2e 补断言）。
- [x] `partialFingerprints` 与 O4 联动：保留 `lintsightFingerprintV1` 兼容键，同时写 `lintsightFingerprintV2`（O4 已定稿并在 SARIF 测试锁定，见 [fingerprint-v2-v0.1.md](../../design/fingerprint-v2-v0.1.md)）；O3 本地官方 schema 校验已完成。
- [x] `codeFlows`/`relatedLocations` 校验：`PathEventLike.file?: string` 预留（O1c 跨文件事件时 `artifactLocation.uri` 使用事件自己的文件并编码；当前同文件回落诊断文件），测试锁定。

### 2.3 真实平台上传实测（外部依赖，⏳ 需仓库/凭证；按范围边界属消费方参考 backlog，不作为引擎交付/出口条件）

- [ ] GitHub Code Scanning：
  - 建一个测试仓库（或授权本仓 Actions），用 `bun run build:binary` 产出 `dist/lintsight`；
  - 复用 README 的 `upload-sarif@v3` workflow，`if: always()`；跑 push/PR；
  - 验收证据：Code Scanning 页面出现对应 alert、路径/行号/规则描述/relatedLocations 正常；无上传警告（`ref`/`sha`/`commit` 匹配、SARIF 校验通过）；
  - 记录结果到 `docs/spikes/sarif-upload-github-2026-xx.md`（含 workflow commit、截图/日志摘要）。
- [ ] GitLab SAST 消费面：
  - 按 README 归档 `lintsight.sarif` 为 artifact；验证 GitLab 侧可作为通用漏洞报告/制品读取（原生 SAST 非 SARIF，按现状走制品；若需要原生 schema 则另立项，不在本项范围）；
  - 记录结论。
- [ ] 将实测中发现的所有字段问题反哺 `sarif.ts`/schema 测试并更新 README。
- **验收标准**：官方 schema 校验通过；本地用例覆盖 URI 编码等边界；至少一个平台完成真实上传且无 schema/接收错误；实测报告落盘。

## 3. 风险

- Schema 文件体积大（~200KB）进仓库可接受；若团队不希望 vendor，改成 `docs/upgrade` 里记录的 pin 版本下载脚本 + CI 缓存，但需确保离线可重复。
- GitHub Code Scanning 对私有仓库权限/Advanced Security 有要求；外部阻塞时先完成本地部分并保留 runbook。
- 不要把平台私有字段写进 SARIF 标准字段之外——遵循 `properties`/`suppressions` 规范扩展，schema 校验兜底。
