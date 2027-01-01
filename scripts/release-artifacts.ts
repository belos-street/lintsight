/**
 * O8 发布产物构建/校验脚本（跨平台）：
 * - 构建 Rust release 引擎 + Bun compile 单文件 CLI；
 * - 重命名/复制到 dist/release/lintsight-<os>-<arch>[.exe] 与 lintsight-engine-<os>-<arch>[.exe]；
 * - 逐一执行 --version 验证可运行（非零退出/无版本输出即失败）。
 *
 * 用法：bun run scripts/release-artifacts.ts [--no-build] [--out <dir>] [--expect-version <v1.0.0|1.0.0>]
 */
import { chmod, copyFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

export function releasePlatformName(
  platform: NodeJS.Platform = process.platform
): string {
  return platform === 'win32' ? 'windows' : platform
}

export function releaseAssetName(
  kind: 'cli' | 'engine',
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const base = kind === 'cli' ? 'lintsight' : 'lintsight-engine'
  const ext = platform === 'win32' ? '.exe' : ''
  return `${base}-${releasePlatformName(platform)}-${arch}${ext}`
}

/** tag（v1.0.0）或裸版本（1.0.0）→ 期望版本号；非法抛错 */
export function normalizeReleaseVersion(raw: string): string {
  const version = raw.startsWith('v') ? raw.slice(1) : raw
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`invalid release version/tag: '${raw}'`)
  }
  return version
}

async function runCommand(cmd: string[]): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' })
  const code = await proc.exited
  if (code !== 0) {
    throw new Error(`command failed (${code}): ${cmd.join(' ')}`)
  }
}

function firstExisting(candidates: string[]): string | null {
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const noBuild = argv.includes('--no-build')
  const outIndex = argv.indexOf('--out')
  const outDir = path.resolve(
    ROOT,
    outIndex >= 0 && argv[outIndex + 1] ? argv[outIndex + 1] : 'dist/release'
  )
  const expectIndex = argv.indexOf('--expect-version')
  const expectVersion =
    expectIndex >= 0
      ? normalizeReleaseVersion(argv[expectIndex + 1] ?? '')
      : null
  if (!noBuild) {
    await runCommand([
      'cargo',
      'build',
      '--release',
      '--manifest-path',
      'crates/lintsight-engine/Cargo.toml'
    ])
    await runCommand([
      'bun',
      'build',
      '--compile',
      'packages/lintsight-cli/src/cli.ts',
      '--outfile',
      'dist/lintsight'
    ])
  }
  const win = process.platform === 'win32'
  const engineSource = firstExisting([
    path.join(
      ROOT,
      'crates/lintsight-engine/target/release',
      win ? 'lintsight-engine.exe' : 'lintsight-engine'
    ),
    path.join(ROOT, 'crates/lintsight-engine/target/release/lintsight-engine')
  ])
  const cliSource = firstExisting([
    path.join(ROOT, 'dist', win ? 'lintsight.exe' : 'lintsight'),
    path.join(ROOT, 'dist/lintsight')
  ])
  if (!engineSource) throw new Error('engine binary not found (run without --no-build)')
  if (!cliSource) throw new Error('cli binary not found (run without --no-build)')

  await mkdir(outDir, { recursive: true })
  const outputs: { kind: 'cli' | 'engine'; src: string; dest: string }[] = [
    {
      kind: 'cli',
      src: cliSource,
      dest: path.join(outDir, releaseAssetName('cli'))
    },
    {
      kind: 'engine',
      src: engineSource,
      dest: path.join(outDir, releaseAssetName('engine'))
    }
  ]
  for (const item of outputs) {
    await copyFile(item.src, item.dest)
    if (!win) await chmod(item.dest, 0o755)
    const proc = Bun.spawn([item.dest, '--version'], {
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe'
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited
    ])
    const prefix = item.kind === 'cli' ? 'lintsight v' : 'lintsight-engine '
    const stdoutTrim = stdout.trim()
    const actualVersion = stdoutTrim.startsWith(prefix)
      ? stdoutTrim.slice(prefix.length)
      : ''
    const versionMismatch =
      expectVersion !== null && actualVersion !== expectVersion
    if (
      code !== 0 ||
      !stdoutTrim.startsWith(prefix) ||
      actualVersion.length === 0 ||
      versionMismatch
    ) {
      throw new Error(
        `artifact verify failed: ${item.dest} (exit=${code}, stdout=${stdoutTrim}, stderr=${stderr.trim()}${
          expectVersion ? `, expected=${expectVersion}` : ''
        })`
      )
    }
    console.log(
      `release artifact: ${path.relative(ROOT, item.dest)} — ${stdoutTrim}`
    )
  }
}

if (import.meta.main) {
  await main().catch((e) => {
    console.error(`release-artifacts: FAILED — ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  })
}
