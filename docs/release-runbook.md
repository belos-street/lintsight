# 发布产物 Runbook（O8）

> 适用：`lintsight` CLI 单文件（Bun compile）与 `lintsight-engine` Rust release 二进制分发。
> 自动化：`.github/workflows/release.yml`（tag `v*` 或 workflow_dispatch）在 ubuntu/macos/windows runner 上构建并上传 artifacts；`.github/workflows/ci.yml` 负责三平台测试 + Linux bench/corpus 门禁。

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
```

脚本逐个执行产物 `--version` 并断言输出前缀（`lintsight v` / `lintsight-engine `）且 exit 0；任一失败终止。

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

## 发布流程

1. 合并 `main`，确认三平台 CI 绿；
2. 打 tag（如 `git tag v0.1.0 && git push origin v0.1.0`）触发 release workflow，或本地按平台执行 `bun run release:artifacts`；
3. 下载各 runner artifacts（ubuntu/macos/windows），在对应平台执行 `--version` 与一次 fixture 扫描验收；
4. 按 `lintsight-<os>-<arch>` / `lintsight-engine-<os>-<arch>` 命名上传 release 附件，并同步 README 二进制分发说明。

## 已知边界

- 跨平台交叉编译不在本仓脚本内：release workflow 使用各平台 native runner 构建；本地脚本只构建当前平台。
- Windows CI 中依赖 POSIX shell 的假引擎/超时测试会跳过（用 `describe.skipIf(process.platform === 'win32')` 标记）；Windows 路径/候选解析/纯函数测试保留运行。
- macOS 未签名二进制可能触发 Gatekeeper 提示，分发时按组织签名/公证流程处理（引擎功能不依赖签名）。
