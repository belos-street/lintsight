# lintsight v1.0.0

> 发布日期：2027-01-01 · 首个正式发布（GA）

lintsight 是面向企业级大规模 JS/TS（含 JSX/TSX/Vue SFC）代码库的静态分析引擎（SAST），采用双引擎架构：

- **M1（oxlint 基座 + Bun 编排）**：语法/正确性规则、自有 JS Plugin 规则、Vue SFC 虚拟块、内容哈希缓存；
- **M2（Rust sidecar 深度引擎）**：CFG/字段敏感 taint、跨过程/跨文件摘要分析、架构/依赖图规则，带回溯证据链。

## 下载与快速开始

Release 附件（按 `<os>-<arch>` 命名，Windows 为 `.exe`）：

- `lintsight-<os>-<arch>`：CLI 单文件（`bun build --compile`）；
- `lintsight-engine-<os>-<arch>`：Rust 深度引擎；
- `SHA256SUMS`：全部附件 SHA-256 校验和。

```bash
# 校验产物
./lintsight-<os>-<arch> --version          # lintsight v1.0.0
./lintsight-engine-<os>-<arch> --version   # lintsight-engine 1.0.0

# 扫描（JSON 默认 / text / SARIF 2.1.0）
./lintsight-<os>-<arch> src --format sarif --output lintsight.sarif
```

**运行依赖说明**：

- CLI 单文件不自带 oxlint：业务项目需安装伴生依赖 `oxlint@1.83.0`（`node_modules/.bin/oxlint`），或通过 `OXLINT_BIN` 显式指定；找不到时运行错误 exit 2。
- 深度引擎可选：通过 `OXLINT_ENGINE_BIN` 指定，或放入项目 `node_modules/.bin/lintsight-engine`（Windows 支持 `.exe`/`.cmd`）；缺失/启动失败自动 fail-open 降级为纯 M1 扫描（`degraded=false` + `engineScanned=0`）。
- 输出契约 v5（JSON）/ SARIF 2.1.0；退出码 `0` 无 error / `1` 存在 error / `2` 运行错误。

## 核心特性

- **统一报告与稳定指纹**：JSON / text / SARIF 2.1.0；双指纹（`fingerprint` v1 兼容 + `fingerprintV2` 上下文稳定）；SARIF 双键 `lintsightFingerprintV1`/`V2` 并映射 baseline `suppressions`。
- **污点与证据链**：过程内字段敏感 taint、同文件局部函数摘要、JSX/DOM sink；跨过程/跨文件静态 import/require 摘要不动点（0-CFA），跨文件 `pathEvents` 事件带 `file`。
- **本地 baseline**：`--update-baseline` / `--baseline` / `--include-suppressed`，只阻断新增 error；baseline 不进入缓存。
- **扫描面治理**：默认读取 `.gitignore`（根/祖先链/嵌套/取反/目录剪枝），显式文件输入优先，多外部根路径消歧，symlink 安全，多输入去重；可用 `useGitignore: false` / `--no-gitignore` 关闭。
- **性能与缓存**：oxlint M1 诊断内容哈希缓存（路径/配置/插件/type-aware 环境进入键），引擎每轮全量重算保证图规则/降级恢复正确性；万行冷扫 <10s 硬门禁；`--concurrency` 引擎并行。
- **可观测性**：`--stats-json` / `LINTSIGHT_STATS=1` / `log-level info` 缓存命中统计。
- **ESLint 迁移**：`lintsight migrate --from eslint` 静态解析 flat config / `.eslintrc.json`（不执行配置 JS），支持 options 字面量转换、`files`→`overrides`、本地 extends/import preset 展开、`--mapping-report`。
- **Vue SFC 与 type-aware 编排**：`<script setup>` 虚拟块 1:1 行号回映射；`typeAware: true` 透传 `oxlint --type-aware`（伴生依赖缺失自动降级）。
- **多平台交付**：GitHub Actions 三平台（Linux/macOS/Windows）CI + tag 自动构建并发布 Release 附件。

## 质量与基线

- 测试：Bun 264 项（33 文件）全绿；Rust 引擎 115 项（单测 + 协议健壮性 + 跨文件）全绿；
- 语料基线：6 个真实仓库 + React/JSX 样本，共 **5578 文件 / 3222 诊断**，双报率 0，juice-shop 召回对照 17 项；
- 本地回退门禁：hyperfine `--warmup 2 --runs 7` median 对比，阈值 `max(20%, 8ms)`（同平台），并保留 <10s / <1s 硬上限；
- 鲁棒性：JSONC/协议/畸形输入/超长行/非 UTF-8/symlink/路径边界回归覆盖。

## 兼容性契约

以下面视为 v1.x 稳定契约，破坏性变更将进入下一个 major：

- JSON 报告契约（`contractVersion: "5"`）与 SARIF 2.1.0 输出结构；
- CLI 参数、退出码语义、配置 schema（`lintsight.config.json`）；
- baseline 文件 v1（`fingerprintVersion: "2"`）与双指纹口径；
- 规则 ID 命名空间 `lintsight/*` / `lintsight-engine/*` 与 `messages` 指纹口径（文案变更视同 breaking）。

## 已知边界

- type-aware taint 规则不自研，统一走 oxlint `--type-aware`（tsgolint）规则集；
- 跨文件摘要为 0-CFA，仅静态本地 import/require 的顶层函数；动态 import、对象方法、高阶/回调跨文件、解构参数等为保守边界；
- `migrate` 不执行配置 JS；外部包 preset / 动态 spread 记录 warning 跳过；YAML / 旧 `.eslintrc.js` 扩展暂未支持；
- `.gitignore` 支持常用语法子集（不读 `core.excludesFile` / `.git/info/exclude` / git index 追踪状态），但不跟随目录 symlink；
- macOS 二进制未签名/公证，首次运行可能触发 Gatekeeper 提示；
- 引擎诊断每轮全量重算（当前量级可接受），不提供引擎级结果缓存；
- 语料/bench 回退门禁为开发期回归护栏，跨平台仅强制硬上限；具体数值受机器负载影响。
