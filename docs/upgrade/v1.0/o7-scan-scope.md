# O7 · 扫描面治理（`.gitignore` / 外部路径 / 去重）

> 优先级：P2 · 预估：3~5 人日 · 依赖：无
> 现状：✅ **已完成（2026-12-31）**——设计/决策见 [docs/design/scan-scope-v0.1.md](../../design/scan-scope-v0.1.md)；`.gitignore` 默认启用（目录剪枝/嵌套/取反/优先级/父级祖先链与显式根豁免）、config `useGitignore`/CLI `--no-gitignore`、外部路径相对扫描根、多外部根碰撞消歧、多输入去重、symlink 安全；语料漂移（4 诊断文件 + 6 零诊断文件）已完整归因并重建基线。

## 1. 目标

- 支持项目原生 `.gitignore` 语义（含 negation/锚定/目录规则），降低接入配置成本；
- 统一外部目录/多根输入/重叠路径的路径归一化与去重；
- 保持现有 B1/B2 行为与 corpus 基线不意外漂移。

## 2. 工作分解

### 2.1 `.gitignore` 支持（核心）

- [x] **语义设计先评审**（写 `docs/design/scan-scope-v0.1.md`）：
  - 支持根 `.gitignore` + 扫描树内嵌套 `.gitignore`（相对其所在目录匹配）；
  - 语法子集：空行/`#` 注释、`!` 取反、尾 `/` 仅目录、前导 `/` 锚定、`*`/`?`/`**` glob、`\` 转义；最后匹配规则胜出；
  - 明确默认行为：默认读 `.gitignore`，`--no-gitignore`（或 config `useGitignore: false`）可关；与 `lintsight.config.json.ignore` 的优先级：默认内置忽略 < .gitignore < 用户 `ignore`（或评审定义，写文档与测试）；
  - 不跟随 ignored 目录（性能：忽略 `node_modules` 整棵树而不是逐文件过滤）；嵌套 .gitignore 只在进入目录时读一次。
- [x] **实现**：新增 `packages/lintsight-config-bridge/src/gitignore.ts`（或 `packages/lintsight-cli/src/ignore-file.ts`；保持零新依赖优先，若外部包需走依赖评审）：
  - `loadGitignoreRules(rootDir)` / `createGitignoreMatcher(rootDir)` 纯函数可单测；
  - `pipeline.ts::collectFiles` 接入：目录遍历时跳过 ignored 目录（性能优先），文件按匹配器过滤；处理 `Bun.Glob` 扫描目录时无法剪枝的限制（如 Bun.Glob 支持 ignore 选项可验证；否则先扫描后过滤并评估大仓库性能）；
  - 单文件输入（显式路径）是否受 `.gitignore` 影响：设计评审定义（建议显式文件不受 ignore 影响，与现有 `ignored` 检查行为对齐需核对现有测试）；写清并测试。
- [x] **配置面**：`LintsightConfig` 增加 `useGitignore?: boolean`（默认 true，schema 校验友好错误），config-bridge 透传；README 说明。

### 2.2 外部路径与重复输入归一化

- [x] `normalizeFilePath`（`packages/lintsight-diagnostic/src/index.ts`）当前对 root 外路径返回原值（可能绝对路径）。设计统一口径：
  - 项目根内 → 相对 cwd POSIX；
  - 项目根外（显式外部扫描目标）→ 相对扫描根 POSIX（或记录 `input root` 标识）；确定契约并更新 README/测试；
  - 统一反斜杠 → `/`、去 `./`；保留 `..` 仅在必要；确保 `pipeline` 的 `unitByScanRel`/`missMap`/引擎 `strip_prefix(root)` 三处路径口径一致（含 Windows 盘符）。
- [x] `collectFiles` 对多输入/重叠目录去重（`Set` 规范绝对路径），避免同一文件重复扫描/重复诊断；确定性排序保持。
- [x] 符号链接边界：显式测试 symlink 文件/目录、循环 symlink 不导致无限遍历（如 `Bun.Glob` 行为不明确，需在遍历前用 `lstat`/`realpath` 做已访问集合）。

### 2.3 测试与语料

- [x] 新增 `packages/lintsight-cli/test/ignore-file.test.ts`：根/嵌套 `.gitignore`、negation、目录规则、锚定、转义、`useGitignore: false`、与 config `ignore` 叠加、显式文件输入、symlink/重复输入；
- [x] `ignore.test.ts` 既有 B1/B2 用例全绿（回归护栏）；
- [x] `bun run corpus:check` 检查是否意外漂移（新增 ignore 可能改变 corpus 诊断数 → 逐条归因后评审重建基线；若默认开启 `.gitignore` 风险大，可先 feature flag 默认 false，试点后再翻默认并记录决议）。
- **验收标准**：新增测试全绿；大仓库扫描不被 .gitignore 遍历拖慢（bench 对比）；外部路径诊断 `file` 字段稳定可复现；README/配置示例更新；corpus 漂移全部有归因。

## 3. 风险

- `.gitignore` 语义细节多（转义、`**`、嵌套目录相对路径）→ 以 git 官方文档语义为准，测试覆盖经典用例；避免引入行为不一致的半成品 matcher，必要时采用成熟解析包并走依赖评审。
- 改变默认扫描面会影响老用户与 corpus 基线 → 首次上线用显式 config/flag 灰度，再评审是否默认开启。
- 性能回退 → 目录级剪枝优先，bench 验证。
