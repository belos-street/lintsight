# O3 设计：本地 SARIF 2.1.0 合规 v0.1

> 日期：2026-12-30 · 状态：✅ 本地引擎部分实现完成（官方 schema 校验 + URI 编码 + 元数据补全）
> 依据：[o3-sarif-compliance-upload.md](../upgrade/v1.0/o3-sarif-compliance-upload.md) · 相关：[fingerprint-v2-v0.1.md](./fingerprint-v2-v0.1.md)（O4 SARIF 双指纹）
> 范围：仅引擎输出质量；真实平台上传实测（§2.3）属消费方集成参考，不纳入引擎排期与出口条件。

## 1. 目标与边界

- 让 `formatSarif` / CLI `--format sarif` 输出通过**官方 SARIF 2.1.0 JSON Schema**（而非仅结构断言）；
- 修复路径 URI 编码与规则元数据细节；
- 不实现平台上传；不引入运行时依赖（schema 与 Ajv 仅用于测试期）。

## 2. 方案选择

### 2.1 官方 schema vendor

- 来源：OASIS `sarif-spec` 仓库 `sarif-2.1/schema/sarif-schema-2.1.0.json`
  （<https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json>）；
- 落点：`packages/lintsight-formatter/test/schema/sarif-2.1.0.json`；
- 来源与完整性记录：`packages/lintsight-formatter/test/schema/README.md` 与测试辅助头部注释（抓取日期 2026-12-30、上游 `main` HEAD、SHA-256 `f1f400f3…10e`）；
- 测试期离线加载，不联网拉取。

### 2.2 校验器选型（候选 A 采用）

| 候选 | 结论 | 理由 |
| --- | --- | --- |
| A. `ajv` 系（锁定版本） | **采用** | 官方 schema 是 JSON Schema **draft-04**；采用 `ajv@8.21.0` + `ajv-draft-04@1.0.0` + `ajv-formats@3.0.1`（均精确版本，进根 `devDependencies` 与 `bun.lock`） |
| B. 手写最小校验器 | 否决 | 112KB schema 的 definitions/引用/格式约束覆盖成本高，易漏检；无法证明“官方 schema 合规” |

说明：AJV v8 原生不直接支持 draft-04（`id` 关键字 / 布尔 `exclusiveMinimum` 等），因此需要 `ajv-draft-04` 适配器；`ajv-formats` 校验 `uri` / `uri-reference` / `date-time` 格式。失败时输出 `instancePath + message`。

### 2.3 URI 编码规则

`toArtifactUri(file)`：
1. 反斜杠 → `/`；
2. 按 `/` 分段，对每段 `encodeURIComponent` 后以 `/` 连接（保留路径分隔符）；
3. 普通相对 POSIX 路径（`src/lib/db.ts`）保持不变；空格 → `%20`，`#` → `%23`，`?` → `%3F`，中文按 UTF-8 百分号编码，`%` 自身 → `%25`。

应用于：
- 主位置 `locations[].physicalLocation.artifactLocation.uri`；
- 证据链 `codeFlows` / `relatedLocations` 的 `artifactLocation.uri`；
- `PathEventLike.file?: string` 预留（O1c 跨文件事件优先使用事件自己的文件，当前缺省回落诊断文件）。

同时修复 CLI 规则目录 `helpUri` 中中文锚点为百分号编码（`#%E8%A7%84%E5%88%99%E9%9D%A2`），否则不满足 schema 的 `format: "uri"`。

### 2.4 规则元数据映射

| SARIF `driver.rules[]` 字段 | 来源 / 说明 |
| --- | --- |
| `id` / `name` | 注册表 `ruleId` + 末段名兜底 |
| `shortDescription.text` | 注册表 `description` |
| `fullDescription.text` | 注册表 `rationale ?? description`（`rationale` 可选扩展字段） |
| `defaultConfiguration.level` | 注册表 `defaultSeverity`（error/warning；oxlint-native 可传 note） |
| `helpUri` | 自有规则规则面锚点（百分号编码）；oxlint-native 缺省不写 |
| `help.text` | `SarifRuleMeta.helpText` 可选（`sarif.ts` 已支持；schema 允许省略） |
| `properties.tags` | 注册表 `tags` 可选；JS 规则与插件 `meta.tags` 一致（如 `['cwe-89', 'owasp-a03']`），引擎规则登记 `cwe-*` 标签；`registry.test.ts` 锁定防漂移 |

> 元数据联动：JS 规则 `rationale` 与插件 `meta.docs.rationale` 同步填写（`registry.test.ts` 校验），
> `fullDescription` 使用 rationale 而非重复 shortDescription。

## 3. 测试与验收

- `packages/lintsight-formatter/test/sarif.test.ts`：所有既有输出经官方 schema 校验；新增正常报告（`pathEvents`/`partialFingerprints`/`toolVersion`/`rules` 元数据）、空诊断、0 行列、空格/中文/`#`/`?` 路径 URI 编码、跨文件 `PathEvent.file`、有/无规则目录、校验失败错误信息断言；
- `packages/lintsight-cli/test/sarif-format.test.ts`：真实 CLI `--format sarif` 输出 schema 校验 + 注册表元数据（`fullDescription` / 编码后 `helpUri` / `properties.tags`）与 `ruleIndex` 一致性；
- `bun run test` 包含全部 schema 校验（离线）；
- 本项不改诊断契约（维持 O4 的 `contractVersion=3`），golden 报告无变化。

## 4. 未纳入本项（消费方参考 backlog）

- GitHub Code Scanning / GitLab 真实上传实测（需要仓库凭证，按 `docs/upgrade/v1.0/o3-sarif-compliance-upload.md` §2.3 runbook 由消费方执行）；
- 实测中发现的问题若涉及引擎输出，再回归 `sarif.ts`/schema 测试。

## 5. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-30 | 初版：schema vendor + Ajv draft-04 校验、URI 编码、规则元数据补全、跨文件事件预留；本地门禁覆盖 |
