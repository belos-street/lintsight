/**
 * O5 固定种子全链路健壮性 smoke（本地/CI 可重复）：
 * 生成临时项目（JSONC 配置 + 注释/空白/尾逗号、空文件、超长单行、深嵌套、
 * 非法语法、非 UTF-8、特殊字符文件名、随机固定种子文件、ignore），
 * 通过真实 CLI 两次 --no-cache 扫描，断言不崩、exit code 契约与报告确定性。
 *
 * 用法：bun run scripts/robustness-smoke.ts [--seed <n>]
 */
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CLI_PATH = path.join(ROOT, 'packages/lintsight-cli/src/cli.ts')
const DEFAULT_SEED = 0x5eed

function parseSeed(): number {
  const i = process.argv.indexOf('--seed')
  const raw = i >= 0 ? process.argv[i + 1] : process.env.ROBUSTNESS_SEED
  if (!raw) return DEFAULT_SEED
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--seed expects a non-negative integer, got '${raw}'`)
  }
  return n >>> 0
}

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function generateProject(dir: string, seed: number): Promise<void> {
  const src = path.join(dir, 'src')
  await mkdir(path.join(src, 'ignored'), { recursive: true })

  // 插件解析：monorepo 形态插件目录（复制小产物，兼容 Windows 无 symlink 权限）
  await cp(path.join(ROOT, 'plugins'), path.join(dir, 'plugins'), {
    recursive: true
  })

  // JSONC 配置：注释 + 尾逗号 + 自定义/内置规则 + ignore
  await writeFile(
    path.join(dir, 'lintsight.config.json'),
    `{
  // O5 robustness smoke config（JSONC）
  "rules": {
    "no-var": "error",
    "lintsight/no-empty-catch": "error",
  },
  "ignore": ["src/ignored/**",],
}
`
  )

  const r = rng(seed)
  const randomLines: string[] = [
    `// deterministic seed=${seed}`
  ]
  for (let i = 0; i < 24; i++) {
    const n = Math.floor(r() * 1000)
    if (i % 3 === 0) randomLines.push(`var v${i} = ${n}`)
    else if (i % 3 === 1)
      randomLines.push(`export const c${i} = '值-${n}-//not-comment'`)
    else randomLines.push(`/* block ${i} */ let l${i} = ${n}`)
  }

  const depth = 120
  const deep = [
    `export const p = ${'('.repeat(depth)}1${')'.repeat(depth)}`,
    `export const a = ${'['.repeat(depth)}1${']'.repeat(depth)}`,
    `export const t = ${'true ? 1 : ('.repeat(depth)}2${')'.repeat(depth)}`
  ].join('\n')

  const files: Record<string, string> = {
    'src/empty.ts': '',
    'src/comments.ts': '// only comment\n/* block comment */\n',
    'src/long-line.ts': `export const long = '${'a'.repeat(50_000)}'\n`,
    'src/deep.ts': `${deep}\n`,
    'src/broken.ts': 'function {{{ const = ; @@@\nexport default (\n',
    'src/unicode 空格#x.ts':
      'export function f() {\n  try {} catch {}\n}\n',
    'src/random-seed.ts': `${randomLines.join('\n')}\n`,
    'src/ignored/skip.ts': 'var ignoredVar = 1\n'
  }
  await Promise.all(
    Object.entries(files).map(([rel, content]) =>
      writeFile(path.join(dir, rel), content)
    )
  )
  // 非 UTF-8 文件：M1 oxlint 与 M2 引擎都应跳过/不崩溃（O5 回归）
  await writeFile(
    path.join(dir, 'src/nonutf8.ts'),
    new Uint8Array([0xff, 0xfe, 0x00, 0x7b])
  )
}

async function runCli(dir: string): Promise<{
  code: number
  stdout: string
  stderr: string
}> {
  const proc = Bun.spawn(
    ['bun', 'run', CLI_PATH, 'src', '--no-cache', '--format', 'json'],
    { cwd: dir, stdout: 'pipe', stderr: 'pipe' }
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { code, stdout, stderr }
}

async function main(): Promise<void> {
  const seed = parseSeed()
  const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-robustness-smoke-'))
  const started = Date.now()
  try {
    await generateProject(dir, seed)
    const r1 = await runCli(dir)
    const r2 = await runCli(dir)

    if (r1.code !== 1 || r2.code !== 1) {
      throw new Error(
        `expected exit 1 (findings), got ${r1.code}/${r2.code}\nstderr1=${r1.stderr}\nstderr2=${r2.stderr}`
      )
    }
    if (r1.stderr.includes('降级') || r2.stderr.includes('降级')) {
      throw new Error(`unexpected degraded warning:\n${r1.stderr}\n${r2.stderr}`)
    }
    let report: {
      contractVersion: string
      files: number
      diagnostics: { ruleId: string; file: string }[]
    }
    try {
      report = JSON.parse(r1.stdout)
    } catch (e) {
      throw new Error(
        `CLI stdout is not JSON: ${(e as Error).message}\n${r1.stdout.slice(0, 500)}`
      )
    }
    const report2 = JSON.parse(r2.stdout)
    if (JSON.stringify(report) !== JSON.stringify(report2)) {
      throw new Error('two --no-cache runs produced different reports')
    }
    if (report.contractVersion !== '5') {
      throw new Error(`unexpected contractVersion: ${report.contractVersion}`)
    }
    if (!report.diagnostics.some((d) => d.ruleId === 'eslint/no-var')) {
      throw new Error('missing eslint/no-var diagnostic from generated files')
    }
    if (
      !report.diagnostics.some(
        (d) => d.ruleId === 'lintsight/no-empty-catch'
      )
    ) {
      throw new Error('missing lintsight/no-empty-catch (plugin load failed?)')
    }
    if (report.diagnostics.some((d) => d.file.startsWith('src/ignored/'))) {
      throw new Error('ignore pattern src/ignored/** was not applied')
    }
    if (report.diagnostics.some((d) => d.file.length === 0)) {
      throw new Error('diagnostic with empty file path leaked')
    }

    console.log(
      `robustness-smoke: ok (seed=${seed}, files=${report.files}, diagnostics=${report.diagnostics.length}, ${Date.now() - started}ms)`
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await main().catch((e) => {
    console.error(
      `robustness-smoke: FAILED — ${e instanceof Error ? e.message : String(e)}`
    )
    process.exit(1)
  })
}
