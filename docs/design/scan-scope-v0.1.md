# O7 设计：扫描面治理 v0.1

> 日期：2026-12-31 · 状态：✅ 实现完成
> 依据：[o7-scan-scope.md](../upgrade/o7-scan-scope.md) · 相关：[o8-delivery-ux.md](../upgrade/o8-delivery-ux.md)（Windows/CI 路径兼容）

## 1. 决策摘要

| 问题 | 决策 |
| --- | --- |
| `.gitignore` 默认行为 | 默认读取扫描树内 `.gitignore`（`useGitignore` 默认 `true`）；config 可设 `useGitignore: false`，CLI 可用 `--no-gitignore` 关闭 |
| 规则语义 | 支持空行/`#` 注释（`\#` 转义）、`!` 取反（`\!` 转义）、尾 `/` 仅目录、前导 `/` 锚定、`*`/`?`/`**`、`\` 转义、最后匹配胜出；父目录被忽略后子树不再深入（负向规则不穿透被忽略父目录） |
| 嵌套 `.gitignore` | 目录遍历时增量加载：根 `.gitignore` 先入栈，进入子目录读取其 `.gitignore`（`baseDir` 为相对扫描根 POSIX 路径），规则只作用于所在目录子树；不可读/未闭合等容错跳过 |
| 优先级 | 内置 `IGNORED_DIRS`（node_modules/.git/.lintsight-cache/构建产物目录等）固定跳过 → `.gitignore` → `lintsight.config.json` 的 `ignore`（config ignore 最终优先，不可被 `.gitignore` 取反绕过）→ B2 打包产物启发式（`ignoreGenerated`）不变 |
| 显式文件输入 | 显式文件路径不受 `.gitignore` 与 config `ignore` 影响（显式意图优先；目录扫描仍受过滤） |
| 隐藏文件 | 保持原 `Bun.Glob` 默认 `dot=false` 语义：目录遍历跳过 `.` 开头的隐藏文件/目录（`.gitignore` 本身显式读取） |
| symlink | 目录遍历不跟随 symlink 文件/目录（防循环/越界）；显式 symlink 文件输入仍经 `stat` 处理；Windows 无权限创建 symlink 的测试跳过 |
| 多输入/去重 | 所有输入最终按绝对路径 `Set` 去重后码点排序；重叠目录不会重复诊断 |
| 外部路径显示 | 项目根（cwd）内 → 相对 cwd POSIX；项目根外（显式外部扫描目标）→ 相对输入扫描根 POSIX（显式文件输入相对其父目录，即 basename）；路径统一 `\`→`/`、去 `./`；Windows 盘符路径大小写不敏感比较 |
| 路径键分离 | pipeline 区分 `storeRel`（诊断显示/缓存路径）与 `rawKey`（oxlint/引擎交互路径）：cwd 内为相对路径，外部为绝对 POSIX 路径；引擎返回的文件/pathEvents.file 经 `unitByScanRel` 映射回 `storeRel`，避免 cwd 根错位 |
| 性能 | 自定义异步递归遍历 + 目录级 ignore 剪枝（替代 `Bun.Glob('**/*')` 平扫 + 后过滤），避免被忽略目录整棵遍历；bench 回归门禁 |

## 2. `.gitignore` 匹配实现

`packages/lintsight-config-bridge/src/gitignore.ts`：
- `parseGitignore(text, baseDir)`：纯函数生成 `GitignoreRule[]`（`negated/dirOnly/anchored/regex`）；
- `matchesGitignore(rules, relPath, isDir)`：先检查祖先目录（被忽略目录的子树直接 true），再对末路径按规则顺序求最后匹配；无斜杠规则匹配 basename，含 `/` 或前导 `/` 规则相对 `baseDir` 锚定；
- `loadGitignoreRules(rootDir)` / `createGitignoreMatcher(rootDir)`：独立加载（递归发现根/嵌套 `.gitignore`，跳过常见依赖目录与 ignored 子树），供单测/外部调用；
- Pipeline 的 `collectFiles` 直接按目录 `readdir` 增量加载 `.gitignore` 并剪枝（避免启动时递归整仓读取）；pipeline 侧只看 `.gitignore` + config `ignore` 结果计数。

## 3. 路径归一与外部根

- `@lintsight/diagnostic::normalizeFilePath`：统一 `\`→`/`、去前导 `./`；根内相对 cwd；根外返回规范化路径；Windows 盘符路径按盘符大小写不敏感比较；`unitByScanRel` 兼容剥前导 `/` 形态。
- Pipeline `displayRelativePath(abs, cwd, roots)`：cwd 内 → 相对 cwd；cwd 外 → 最长匹配输入根相对路径；外部显式文件 → basename；无匹配兜底绝对 POSIX。
- Rust 引擎读取输入路径改用 `Path::is_absolute()`（兼容 Windows 盘符绝对路径），pipeline 对引擎 `pathEvents[].file` 同样做 `rawKey → storeRel` 映射。

## 4. 测试与验收

- `packages/lintsight-config-bridge/test/gitignore.test.ts`：注释/取反/目录/锚定/通配/转义/最后匹配/父目录不穿透/嵌套 baseDir/CRLF；
- `packages/lintsight-cli/test/ignore-file.test.ts`：默认根/嵌套 `.gitignore` 与目录剪枝、取反、config ignore 优先、`useGitignore:false`、config `useGitignore:false`、显式文件不受 ignore、多输入去重、外部扫描根 file 归一、循环 symlink 安全；
- 既有 `ignore.test.ts` B1/B2 全绿；
- 语料漂移说明：默认开启 `.gitignore` 后 `juice-shop` 根 `.gitignore` 的 `frontend/src/**/*.js` 规则排除了 4 个 tracked 第三方资源 JS（`frontend/src/assets/private/{three,MaskPass,RenderPass,ShaderPass}.js`，合计 231 诊断），其余语料无漂移；已按评审重建 `corpus/baseline-v0.json`（5578 files / 3222 diagnostics），`corpus:recall` 不下降；
- `bun run bench` 不退化（自动遍历 + 剪枝，用例与基线见 O6 报告）。

## 5. 边界

- `.gitignore` 语义按常用子集实现（不处理 `core.excludesFile`/`.git/info/exclude`/全局 gitignore、不查询 git index 追踪状态——tracked 且匹配 ignore 的文件也会被过滤，与 ripgrep 等工具一致）；
- 不跟随目录 symlink；需要扫描 symlink 目标时显式传入目标路径；
- 外部多根目录各自 `.gitignore` 独立作用域（按各自扫描根）；不执行 git 跟踪/未跟踪判断。

## 6. 修订记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-31 | 初版：默认 `.gitignore` + 目录剪枝、优先级、显式文件、symlink/去重/外部路径归一与语料归因 |
