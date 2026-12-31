import pkg from '../package.json'
import path from 'node:path'
import { runPipeline } from './pipeline'
import {
  formatters,
  type FormatName,
  type SarifRuleMeta
} from '@lintsight/formatter'
import { registry } from '@lintsight/diagnostic/registry'
import { createLogger, type LogLevel } from '@lintsight/shared'
import { runMigrateCommand } from './migrate'

const args = process.argv.slice(2)

const usage = `lintsight v${pkg.version} — usage: lintsight <paths...> [--config <lintsight.config.json>] [--format json|text|sarif] [--output <file>] [--log-level debug|info|warn|error] [--concurrency <n>] [--fix] [--no-cache] [--no-gitignore] [--baseline <file>] [--update-baseline <file>] [--include-suppressed] [--stats-json <file>]
       lintsight migrate --from eslint [--config <eslint.config.js>] [--output <lintsight.config.json>] [--json] [--mapping-report]`

function readOption(name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

if (args.includes('--version') || args.includes('-v')) {
  console.log(`lintsight v${pkg.version}`)
  process.exit(0)
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(usage)
  process.exit(0)
}
if (args[0] === 'migrate') {
  process.exit(await runMigrateCommand(args.slice(1)))
}

const format = readOption('--format') ?? 'json'
if (!(format in formatters)) {
  console.error(`lintsight: --format 期望 json|text|sarif，得到 '${format}'`)
  process.exit(2)
}
const logLevel = readOption('--log-level') ?? 'error'
if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
  console.error(
    `lintsight: --log-level 期望 debug|info|warn|error，得到 '${logLevel}'`
  )
  process.exit(2)
}

const optionNames = [
  '--format',
  '--log-level',
  '--config',
  '--output',
  '--concurrency',
  '--baseline',
  '--update-baseline',
  '--stats-json'
]
const paths = args.filter(
  (a, i) => !a.startsWith('-') && !optionNames.includes(args[i - 1]) // 前一个是选项名 → 当前是选项值
)

let concurrency: number | undefined
if (args.includes('--concurrency')) {
  const raw = readOption('--concurrency')
  const n = raw === undefined ? NaN : Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    console.error(`lintsight: --concurrency 期望正整数，得到 '${raw ?? ''}'`)
    process.exit(2)
  }
  concurrency = n
}

function readRequiredPathOption(name: string): string | undefined {
  if (!args.includes(name)) return undefined
  const raw = readOption(name)
  if (raw === undefined || raw.startsWith('--')) {
    console.error(`lintsight: ${name} 缺少路径参数`)
    process.exit(2)
  }
  return raw
}

const baseline = readRequiredPathOption('--baseline')
const updateBaseline = readRequiredPathOption('--update-baseline')
const statsJson = readRequiredPathOption('--stats-json')

if (paths.length === 0) {
  console.error(usage)
  process.exit(2)
}

const logger = createLogger(logLevel as LogLevel)
const result = await runPipeline(paths, {
  config: readOption('--config'),
  logLevel: logLevel as LogLevel,
  fix: args.includes('--fix'),
  cache: !args.includes('--no-cache'),
  concurrency,
  baseline,
  updateBaseline,
  includeSuppressed: args.includes('--include-suppressed'),
  useGitignore: args.includes('--no-gitignore') ? false : undefined
})
if (result.error) logger.error(result.error)
if (result.baseline?.updated) {
  console.error(
    `[lintsight] baseline written: ${result.baseline.path} (${result.baseline.entries} entries)`
  )
}
if (result.report) {
  // SARIF 规则目录：注册表 → SarifRuleMeta（helpUri 仅自有规则给规则面锚点；
  // 锚点中文必须百分号编码，否则违反 SARIF helpUri 的 uri format）
  const ruleCatalog: SarifRuleMeta[] = registry.map((e) => ({
    id: e.ruleId,
    name: e.ruleId.split('/').pop()!,
    shortDescription: e.description,
    fullDescription: e.rationale ?? e.description,
    defaultLevel: e.defaultSeverity === 'error' ? 'error' : 'warning',
    ...(e.tags?.length ? { tags: e.tags } : {}),
    ...(e.ruleId.startsWith('lintsight')
      ? {
          helpUri:
            'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2'
        }
      : {})
  }))
  const formatted = formatters[format as FormatName](result.report, {
    toolVersion: pkg.version,
    rules: ruleCatalog
  })
  const output = readOption('--output')
  if (output) {
    // 报告落盘（平台对接 / IDE 浏览）；写盘失败属运行错误 → exit 2（不逃逸成 exit 1）
    try {
      await Bun.write(path.resolve(output), formatted)
      logger.info(`report written: ${path.resolve(output)}`)
    } catch (e) {
      logger.error(
        `report write failed: ${path.resolve(output)}: ${e instanceof Error ? e.message : String(e)}`
      )
      process.exit(2)
    }
  }
  console.log(formatted)
}
// O8 stats 在报告（含 --output）成功输出后落盘，避免报告写盘失败仍留下统计文件
if (result.stats) {
  if (statsJson) {
    try {
      await Bun.write(
        path.resolve(statsJson),
        `${JSON.stringify(result.stats, null, 2)}\n`
      )
    } catch (e) {
      logger.error(
        `stats write failed: ${path.resolve(statsJson)}: ${e instanceof Error ? e.message : String(e)}`
      )
      process.exit(2)
    }
  }
  if (process.env.LINTSIGHT_STATS === '1' && !statsJson) {
    console.error(`[lintsight:stats] ${JSON.stringify(result.stats)}`)
  }
}
process.exit(result.exitCode)
