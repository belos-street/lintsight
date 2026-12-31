/**
 * `lintsight migrate` CLI 适配层（FR-502 v0 / O8）：
 * eslint.config.*（或 .eslintrc.json）→ 映射报告 + 初版 lintsight.config.json。
 * 退出码：0 成功；2 参数/读取/写盘错误（与扫描 exit code 语义一致）。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  formatMappingReport,
  formatMigrationReport,
  migrateFromEslintConfig
} from '@lintsight/config-bridge'

export const MIGRATE_USAGE = `lintsight migrate --from eslint [--config <eslint.config.js>] [--output <lintsight.config.json>] [--json] [--mapping-report]`

export interface MigrateIO {
  out: (message: string) => void
  err: (message: string) => void
}

export interface RunMigrateOptions {
  cwd?: string
  io?: MigrateIO
}

const DEFAULT_ESLINT_CONFIGS = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  '.eslintrc.json'
]

function readOption(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  if (i < 0 || i === argv.length - 1) return undefined
  const value = argv[i + 1]
  return value?.startsWith('--') ? undefined : value
}

/** 解析并执行 migrate 子命令（可注入 cwd/IO，便于单测） */
export async function runMigrateCommand(
  argv: string[],
  opts: RunMigrateOptions = {}
): Promise<0 | 2> {
  const cwd = opts.cwd ?? process.cwd()
  const io: MigrateIO = opts.io ?? {
    out: (s) => console.log(s),
    err: (s) => console.error(s)
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(MIGRATE_USAGE)
    return 0
  }
  const from = readOption(argv, '--from')
  if (from !== 'eslint') {
    io.err(`lintsight migrate: 仅支持 --from eslint\n${MIGRATE_USAGE}`)
    return 2
  }

  let configAbs: string | undefined
  const explicitConfig = readOption(argv, '--config')
  if (explicitConfig) {
    const candidate = path.resolve(cwd, explicitConfig)
    if (!existsSync(candidate)) {
      io.err(`lintsight migrate: 配置文件不存在：${candidate}`)
      return 2
    }
    configAbs = candidate
  } else {
    const found = DEFAULT_ESLINT_CONFIGS.find((f) =>
      existsSync(path.join(cwd, f))
    )
    if (!found) {
      io.err(
        `lintsight migrate: 未找到 eslint 配置（尝试过 ${DEFAULT_ESLINT_CONFIGS.join(' / ')}）；请用 --config 指定`
      )
      return 2
    }
    configAbs = path.join(cwd, found)
  }

  let text: string
  try {
    text = await Bun.file(configAbs).text()
  } catch (e) {
    io.err(
      `lintsight migrate: 读取配置失败：${configAbs}：${e instanceof Error ? e.message : String(e)}`
    )
    return 2
  }

  const result = migrateFromEslintConfig(text, { cwd, filePath: configAbs })
  const mappingReport = argv.includes('--mapping-report')
  const output = readOption(argv, '--output')
  if (output) {
    const outAbs = path.resolve(cwd, output)
    try {
      await Bun.write(outAbs, `${JSON.stringify(result.config, null, 2)}\n`)
    } catch (e) {
      io.err(
        `lintsight migrate: 写入初版配置失败：${outAbs}：${e instanceof Error ? e.message : String(e)}`
      )
      return 2
    }
  }

  if (argv.includes('--json')) {
    const payload = mappingReport
      ? {
          ...result,
          unmapped: result.mappings.filter((m) => m.status !== '✅ 直接映射')
        }
      : result
    io.out(JSON.stringify(payload, null, 2))
  } else {
    io.out(formatMigrationReport(result, configAbs))
    if (mappingReport) io.out(`\n${formatMappingReport(result)}`)
    if (output) {
      io.out(`初版配置已写入：${path.resolve(cwd, output)}`)
    }
  }
  return 0
}
