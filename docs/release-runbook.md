# 发布产物 Runbook（O8）

> 适用：`lintsight` CLI 单文件（Bun compile）与 `lintsight-engine` Rust release 二进制分发。
> 自动化：`.github/workflows/release.yml` 在 tag `v*` 时于 ubuntu/macos/windows runner 构建/校验产物，并创建 GitHub Release 上传附件与 `SHA256SUMS`；`workflow_dispatch` 仅构建并保留 Actions artifacts（不发布 Release）；`.github/workflows/ci.yml` 负责三平台测试 + Linux bench/corpus 门禁。

## 产物命名约定

`scripts/release-artifacts.ts`（`bun run release:artifacts`）按宿主平台/架构命名：

| 产物 | 命名（POSIX） | 命名（Windows） |
| --- | --- | --- |
| CLI 单文件 | `lintsight-<os>-<arch>` | `lintsight-<os>-<arch>.exe` |
| 深度引擎 | `lintsight-engine-<os>-<arch>` | `lintsight-engine-<os>-<arch>.exe` |

- `<os>`：`linux` / `darwin` / `windows`（`process.platform === 'win32'` 映射为 `windows`）；
- `<arch>`：`process.arch`（`x64` / `arm64`）；
- 输出目录：`dist/release/`（默认，`--out <dir>` 可覆盖）。

## 本地构建与校验

```bash
bun install --frozen-lockfile
bun run release:artifacts        # cargo release 构建 + bun build --compile + 复制/命名 + --version 校验
# 或使用已有构建产物：
bun run release:artifacts -- --no-build
# 发布前强制校验版本（tag v1.0.0 对应产物 --version 必须为 1.0.0）：
bun run release:artifacts -- --expect-version v1.0.0
```

脚本逐个执行产物 `--version` 并断言输出前缀（`lintsight v` / `lintsight-engine `）、exit 0，且指定 `--expect-version` 时版本必须精确匹配；任一失败终止。

## 下载后验收（消费方）

```bash
./lintsight-<os>-<arch> --version         # 输出 lintsight v<version>
./lintsight-engine-<os>-<arch> --version  # 输出 lintsight-engine <version>
# CLI 与引擎配套使用：
./lintsight-<os>-<arch> src --format sarif --output lintsight.sarif
```

- 解析链：`OXLINT_BIN` → 项目 `node_modules/.bin/oxlint(.exe/.cmd)` → 开发态路径；业务项目需伴生安装 `oxlint@1.83.0`（见 README 二进制分发）。
- 引擎：`OXLINT_ENGINE_BIN` 可显式指定；或放到项目 `node_modules/.bin/lintsight-engine`（Windows 支持 `.exe`/`.cmd`）或同目录由消费方配置；缺失/崩溃自动 fail-open 纯 M1。
- Windows 产物为 `.exe`；本仓 `resolveEngineBin`/`resolveOxlintBin` 在 `win32` 上按 `.exe` → `.cmd` → 原路径探测。

## 发布流程（自动发布）

1. **同步版本号**：把 `packages/*/package.json`、`packages/lintsight-rule-sdk/src/index.ts`（`SDK_VERSION`）、`crates/lintsight-engine/Cargo.toml` / `Cargo.lock`、`bun.lock` 更新到目标版本（当前 `1.0.0`），提交并合并 `main`；
2. 确认 `main` 三平台 CI 绿（`bun run test` / lint / format / cargo fmt/clippy/test / Linux bench/corpus）；
3. 准备发布说明 `docs/release-notes-v<version>.md`（如 `docs/release-notes-v1.0.0.md`）；release workflow 在 tag 发布时自动使用该文件作为 Release notes，缺失则回退 `--generate-notes`；
4. 打 annotated tag 并推送：
   ```bash
   git tag -a v1.0.0 -m "lintsight v1.0.0"
   git push origin v1.0.0
   ```
5. `release.yml` 三平台并行构建：`release:artifacts --expect-version v1.0.0` 校验产物 `--version` 与 tag 一致 → 上传 artifacts → `release` job（ubuntu）聚合附件、生成 `SHA256SUMS`、创建 GitHub Release 并上传全部附件（重复运行幂等覆盖）；
6. 在 GitHub Releases 页面验收：附件齐全（6 个二进制 + `SHA256SUMS`）、Release notes 正确、`--version` 输出 `lintsight v1.0.0` / `lintsight-engine 1.0.0`。

手动/本地回退：本地按平台执行 `bun run release:artifacts -- --expect-version v1.0.0`，用 `gh release create <tag> dist/release/*` 上传。

## 已知边界

- 跨平台交叉编译不在本仓脚本内：release workflow 使用各平台 native runner 构建；本地脚本只构建当前平台。
- Windows CI 中依赖 POSIX shell 的假引擎/超时测试会跳过（用 `describe.skipIf(process.platform === 'win32')` 标记）；Windows 路径/候选解析/纯函数测试保留运行。
- macOS 未签名二进制可能触发 Gatekeeper 提示，分发时按组织签名/公证流程处理（引擎功能不依赖签名）。
