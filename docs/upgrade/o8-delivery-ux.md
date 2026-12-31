# O8 · 交付体验（缓存观测 / Windows CI / migrate v1 / 发布产物）

> 优先级：P2 · 预估：2~4 人日 · 依赖：无（v0 已完成）
> 现状：✅ **已完成（2026-12-31，Review 修订）**——缓存可观测（`cache: hits= misses= bypass=` / `--stats-json` 在报告输出后落盘 / `LINTSIGHT_STATS=1` / `degraded` 语义文档化）、三平台 CI（先构建 release 引擎再 `bun run test`；真实引擎测试 `skipIf(!engineBin)`；测试环境变量依赖注入不共享 `process.env`；`.gitattributes` 统一 LF；`virtualizeVue`/测试路径 Windows 兼容）、发布产物脚本/runbook（`scripts/release-artifacts.ts`、`docs/release-runbook.md`、`.github/workflows/release.yml`）、`migrate` v1（options 静态转换含尾随逗号/Unicode 转义/files·ignores→overrides/本地 extends·import preset spread 合并保留作用域/`--mapping-report`）。仅可选 `--from eslintrc` YAML/旧 JS 扩展留后续。

## 1. 已完成（2026-12-29，记录避免重复排期）

- [x] **`lintsight migrate --from eslint` v0**（FR-502 最小版）：
  - 静态解析 `eslint.config.{js,mjs,cjs,ts,mts,cts}` / `.eslintrc.json`，不执行用户配置 JS；
  - 规则等价报告（✅ 直接映射 / 🔄 需手写 / ➖ 无对应），仅 ✅ 写入初版 `lintsight.config.json`；
  - `--output` 写初版配置、`--json` 机器可读输出；无配置/非法参数/写盘失败 exit 2；
  - v0 显式边界：带 options 规则标 🔄、`...spread` 告警、不拆 `files` 作用域、未知插件 ➖；
  - 测试：`packages/lintsight-config-bridge/test/migrate.test.ts`、`packages/lintsight-cli/test/migrate.test.ts`。
- [x] **引擎 `--concurrency`**：`--concurrency <n>` / `--concurrency=<n>`（正整数，缺省全核），Bun pipeline/CLI 透传，Rust 解析单测 + 透传测试。

## 2. 剩余工作

### 2.1 缓存命中可观测（约 0.5 人日）

- [x] 统一可观测输出：
  - `pipeline.ts` 日志行规范化为机器可解析格式，例如 `cache: hits=<n> misses=<n> bypass=<bool>`（保持现有 `scanned ... (cache: X hit / Y miss)` 兼容可保留字段）；
  - 可选 `--stats-json <file>` 或环境变量 `LINTSIGHT_STATS=1` 输出统计（字段：`files`, `cacheHits`, `cacheMisses`, `engineScanned`, `degraded`；放 stderr 或单独文件，避免污染 stdout 报告 JSON/SARIF）；
  - 测试：用临时项目捕获 stderr/统计文件断言命中/未命中数；`--no-cache` 时缓存 bypass 语义；不改变报告契约（除非评审将 stats 纳入 contract 新版本）。
- [x] README 增补排障建议（缓存位置 `.lintsight-cache/`、清缓存方式、为何引擎每轮全量重算）。

### 2.2 Windows CI 与真机回归（约 1~2 人日 + CI 时长）

- [x] 新增 `.github/workflows/ci.yml`（或仓库既有 CI 入口）矩阵 `ubuntu-latest / macos-latest / windows-latest`：
  - 安装 Bun / Rust；`bun install --frozen-lockfile`；`cargo test`；`bun run lint:rust`；`cargo fmt --check`；
  - `bun run test`、`bun run lint`、`bun run format:check`（Windows 上 `bun test ./packages ./scripts` 注意路径与 shell 引用）；
  - bench/corpus 仅在 ubuntu 跑（他人平台不作性能门禁）。
- [x] Windows 专项：
  - 验证 `fileURLToPath` 修复覆盖 `resolveEngineBin`、`resolveOxlintBin`、`RuleTester`（可加 Windows-only 测试或 CI 运行既有的 path 断言）；
  - `.bin/lintsight-engine.exe` / `.cmd` 解析：`resolveEngineBin` 候选路径在 Windows 下尝试 `node_modules/.bin/lintsight-engine.cmd` 或 `.exe`（按实际安装形态）；`OXLINT_BIN` 显式路径同样验证；
  - 路径分隔符/盘符在 `normalizeFilePath`、Vue 虚拟文件、ignore 匹配中的行为（配合 O7 的路径归一化）。
- [x] 发布产物命名/脚本校验（`.github` release workflow 或 `docs` runbook）：`lintsight-<os>-<arch>` / `lintsight-engine-<os>-<arch>` 下载后可执行、`--version` 正常。
- **验收标准**：Windows CI 绿灯并至少一次真机 `bun run cli -- <fixture>` 成功；Windows 路径测试覆盖；release runbook 更新。

### 2.3 `migrate` v1（完整版，按需排期，约 3~5 人日）

- [x] 选项转换：将 ESLint options 对象字面量安全转 JSON（静态解析字面量）；对无法转换项给出逐条原因；
- [x] `files`/`ignores` 作用域 → lintsight `overrides` 映射；
- [x] `extends` / flat config preset 展开（静态可解析的本地文件/JSON；不执行任意 JS）；
- [x] 映射表扩充：持续校准 CORE_RULES/TS_RULES，提供 `--mapping-report` 输出未映射清单；
- [ ] 可选 `--from eslintrc` 的 YAML / 旧 `.eslintrc.js` 扩展（JSON `.eslintrc.json` 已默认支持）；按计划不纳入本次小项，后续按需评审。
- **验收标准**：fixtures 快照 + 5 个真实风格 ESLint 配置样本；生成的配置通过 `validateConfig`；文档覆盖边界。

## 3. 风险

- Windows CI 成本与偶发超时 → 测试可并行拆分，性能门禁不放 Windows；
- `--stats-json` 若被平台当契约消费 → 字段需版本化，避免随意改名；
- migrate v1 的 JavaScript 配置静态解析能力有限 → 明确不执行用户代码的安全边界，复杂配置走人工手写。
