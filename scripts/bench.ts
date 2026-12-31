/**
 * T1.17/T2.6 性能基准：万行语料冷扫 <10s / 引擎 <1s 硬上限 +
 * median 对比 max(20%, 8ms) 相对回退门禁（仅同平台基线；M1/M2 验收 / NFR）。
 *
 * 用法：
 *   bun run bench          # 生成语料 → hyperfine 冷扫（CLI + 引擎直测）→ 与基线对比
 *   bun run bench -- --save  # 把本轮结果存为基线（scripts/bench-baseline.json，提交 git）
 *
 * 语义：--no-cache 冷扫（缓存命中会让时间塌缩，测的是扫描内核）；
 * 语料确定性生成（100 文件 × ~100 行 ≈ 1 万行），含固定坏味道让规则面真实工作。
 * T2.6 起：M2 引擎直测纳入门禁（NFR-1 预算 15 万 LOC/s → 万行 ≈67ms）。
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CORPUS_DIR = path.join(ROOT, '.bench-corpus')
const INTERPROC_DIR = path.join(ROOT, '.bench-interproc')
const BASELINE_PATH = path.join(ROOT, 'scripts', 'bench-baseline.json')
const BENCH_JSON = path.join(ROOT, '.lintsight-cache', 'bench.json')
const ENGINE_BIN = path.join(
  ROOT,
  'crates/lintsight-engine/target/release/lintsight-engine'
)

const FILES = 100
const FUNCS_PER_FILE = 5 // 每函数 ~21 行 → ~105 行/文件 ≈ 万行总量
const CURRENT_PLATFORM = `${process.platform}-${process.arch}`
const HYPERFINE_WARMUP = 2
const HYPERFINE_RUNS = 7
/** 回归门槛 = max(20%, 8ms)：以中位数对比，绝对容差下限覆盖 spawn/系统调度波动 */
const REGRESSION_RATIO = 0.2
const REGRESSION_FLOOR_MS = 8
const roundMs = (v: number): number => Number(v.toFixed(1))

function genFile(fileIdx: number): string {
  let out = `// bench corpus file ${fileIdx}（确定性生成，勿手改）\n`
  for (let f = 0; f < FUNCS_PER_FILE; f++) {
    const i = `${fileIdx}_${f}`
    out += `export function fn_${i}(a: number, b: number): number {
  let x = a + b
  if (x > 10) {
    for (let j = 0; j < x; j++) {
      if (j % 2 === 0) { x += j } else { x -= 1 }
    }
  } else {
    while (x < 100) { x = x * 2 + 1 }
  }
  try {
    switch (x % 3) {
      case 0: x = x + 1; break
      case 1: x = x - 1; break
      default: x = x * 2
    }
  } catch {
  }
  const tpl = \`fn_${i}: \${x}\`
  console.log(tpl)
  return x
}
`
  }
  return out
}

async function ensureCorpus(): Promise<number> {
  await mkdir(CORPUS_DIR, { recursive: true })
  let lines = 0
  const writes = Array.from({ length: FILES }, (_, i) => {
    const content = genFile(i)
    lines += content.split('\n').length
    return writeFile(path.join(CORPUS_DIR, `bench_${i}.ts`), content)
  })
  await Promise.all(writes)
  return lines
}

/** O1c import-heavy 基准语料：本地 helper 导出 + 多消费者调用（摘要/跨文件路径），
 * 与主 bench 语料隔离避免影响 CLI 冷扫基线。 */
const INTERPROC_HELPERS = 5
const INTERPROC_CONSUMERS = 30
async function ensureInterprocCorpus(): Promise<{ files: string[]; lines: number }> {
  await mkdir(path.join(INTERPROC_DIR, 'helpers'), { recursive: true })
  await mkdir(path.join(INTERPROC_DIR, 'consumers'), { recursive: true })
  const files: string[] = []
  let lines = 0
  const writes: Promise<void>[] = []
  for (let h = 0; h < INTERPROC_HELPERS; h++) {
    const rel = `helpers/h${h}.ts`
    const content = `import { exec } from 'node:child_process'
export function wrap${h}(cmd: string) { exec(cmd) }
export function id${h}(x: string) { return x }
export function safe${h}(x: string) { return parseInt(x) }
`
    files.push(rel)
    lines += content.split('\n').length
    writes.push(writeFile(path.join(INTERPROC_DIR, rel), content))
  }
  for (let c = 0; c < INTERPROC_CONSUMERS; c++) {
    const rel = `consumers/c${c}.ts`
    const h = c % INTERPROC_HELPERS
    const content = `import { wrap${h}, id${h}, safe${h} } from '../helpers/h${h}'
export function handler${c}(req: any) {
  wrap${h}(req.query.cmd)
  wrap${h}(id${h}(req.query.x))
  wrap${h}(safe${h}(req.query.y))
  wrap${h}('safe')
}
`
    files.push(rel)
    lines += content.split('\n').length
    writes.push(writeFile(path.join(INTERPROC_DIR, rel), content))
  }
  await Promise.all(writes)
  await writeFile(
    path.join(INTERPROC_DIR, 'engine-input.json'),
    JSON.stringify({ files })
  )
  return { files, lines }
}

interface Baseline {
  /** 各场景 hyperfine 运行中位耗时（ms；抗单次抖动，比 mean 更稳） */
  medianMs: number
  /** M2 引擎直测（T2.6 起）；旧基线无此字段 → 跳过引擎回退检查 */
  engineMedianMs?: number
  /** O6 warm cache 扫描（默认缓存开启；独立基线/回退门禁） */
  warmMedianMs?: number
  /** O6 并发参数对比（--concurrency 1 / 4） */
  concurrency1MedianMs?: number
  concurrency4MedianMs?: number
  /** O1c import-heavy 引擎场景（可选；旧基线无此字段 → 跳过回退检查） */
  engineInterprocMedianMs?: number
  /** 采集平台（`${process.platform}-${process.arch}`；跨平台运行仅硬上限，不做相对回退门禁） */
  platform?: string
  runs: number
  warmup: number
  lines: number
  files: number
  commit: string
  date: string
}

async function captureCli(args: string[]): Promise<{
  stdout: string
  stderr: string
  code: number
}> {
  const proc = Bun.spawn(['bun', 'run', ...args], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { stdout, stderr, code }
}

async function engineRawOutput(
  input: string,
  extraArgs: string[] = []
): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(
    [ENGINE_BIN, '--root', '.bench-corpus', ...extraArgs],
    {
      cwd: ROOT,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe'
    }
  )
  void proc.stdin.write(input)
  void proc.stdin.end()
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { stdout, stderr, code }
}

function checkRegression(
  name: string,
  value: number,
  baselineValue: number | undefined,
  baseline: Baseline
): void {
  if (baselineValue === undefined) return
  const delta = (value - baselineValue) / baselineValue
  const pct = (delta * 100).toFixed(1)
  const absDelta = value - baselineValue
  const threshold = Math.max(
    baselineValue * REGRESSION_RATIO,
    REGRESSION_FLOOR_MS
  )
  console.log(
    `${name} baseline=${baselineValue}ms  now=${roundMs(value)}ms  Δ=${pct}% (${absDelta >= 0 ? '+' : ''}${absDelta.toFixed(1)}ms, 阈值 ${threshold.toFixed(1)}ms)`
  )
  if (absDelta > threshold) {
    console.error(
      `bench: FAIL — ${name} 性能回退 ${pct}% / +${absDelta.toFixed(1)}ms > max(20%, ${REGRESSION_FLOOR_MS}ms) 门禁（baseline commit ${baseline.commit}）`
    )
    process.exit(1)
  }
  console.log(`bench: ${name} 回退门禁通过`)
}

/** hyperfine 单次测量（hyperfine 失败直接抛错终止）；stdinFile 走 shell 重定向
 *（本机 hyperfine 版本不支持 --stdin 参数） */
async function measure(
  label: string,
  cmd: string,
  opts: { stdinFile?: string } = {}
): Promise<number> {
  const full = opts.stdinFile ? `${cmd} < ${opts.stdinFile}` : cmd
  const args = [
    'hyperfine',
    '--warmup',
    String(HYPERFINE_WARMUP),
    '--runs',
    String(HYPERFINE_RUNS),
    '--ignore-failure',
    '--export-json',
    BENCH_JSON,
    '--style',
    'basic',
    full
  ]
  const proc = Bun.spawn(args, {
    cwd: ROOT,
    stdout: 'inherit',
    stderr: 'inherit'
  })
  if ((await proc.exited) !== 0) {
    throw new Error('bench: hyperfine 运行失败（brew install hyperfine）')
  }
  const hf = JSON.parse(await readFile(BENCH_JSON, 'utf8')) as {
    results: {
      mean: number
      median: number
      stddev: number
      min: number
      max: number
    }[]
  }
  const r = hf.results[0]
  console.log(
    `${label}: median=${(r.median * 1000).toFixed(1)}ms  mean=${(r.mean * 1000).toFixed(1)}ms  min=${(r.min * 1000).toFixed(1)}ms  max=${(r.max * 1000).toFixed(1)}ms  ±${(r.stddev * 1000).toFixed(1)}ms`
  )
  return r.median * 1000
}

async function main() {
  const save = process.argv.includes('--save')
  const lines = await ensureCorpus()
  console.log(
    `bench corpus: ${FILES} files, ~${lines} lines → cold scan (--no-cache)`
  )

  // —— CLI 全管线（M1 面）——
  const meanMs = await measure(
    'cli',
    'bun run packages/lintsight-cli/src/cli.ts --format json --no-cache .bench-corpus >/dev/null'
  )

  // 硬门禁：万行库 <10s（M1 验收口径）
  if (meanMs >= 10_000) {
    console.error(`bench: FAIL — ${meanMs.toFixed(0)}ms ≥ 10000ms（万行库 <10s）`)
    process.exit(1)
  }
  console.log('bench: 万行库 <10s 达标')

  // —— O6 warm cache 扫描（同一语料二次执行，默认缓存开启）——
  // 预热一次写入缓存，再探针一次确认命中统计，最后 hyperfine 测 warm 墙钟
  const warmPrime = await captureCli([
    'packages/lintsight-cli/src/cli.ts',
    '--format',
    'json',
    '.bench-corpus'
  ])
  if (warmPrime.code !== 0 && warmPrime.code !== 1) {
    console.error(`bench: warm 预热失败 exit=${warmPrime.code}`)
    process.exit(1)
  }
  const warmProbe = await captureCli([
    'packages/lintsight-cli/src/cli.ts',
    '--format',
    'json',
    '--log-level',
    'info',
    '.bench-corpus'
  ])
  const warmCacheLine = warmProbe.stderr
    .split('\n')
    .find((l) => l.includes('cache: hits='))
  if (!warmCacheLine || !warmCacheLine.includes(`hits=${FILES} misses=0`)) {
    console.error(
      `bench: FAIL — warm cache 探针未全部命中（${warmCacheLine ?? '无 cache 行'}）`
    )
    process.exit(1)
  }
  const warmMeanMs = await measure(
    'cli-warm',
    'bun run packages/lintsight-cli/src/cli.ts --format json .bench-corpus >/dev/null'
  )
  console.log(
    `bench: warm cache ${warmCacheLine.trim()}，warm median=${Math.round(warmMeanMs)}ms`
  )
  if (warmMeanMs >= 10_000) {
    console.error(`bench: FAIL — warm ${warmMeanMs.toFixed(0)}ms ≥ 10000ms`)
    process.exit(1)
  }

  // —— M2 引擎直测（T2.6）：NFR-1 预算 15 万 LOC/s → 万行 ≈67ms + spawn 开销 ——
  let engineMeanMs: number | null = null
  let engineInterprocMeanMs: number | null = null
  let concurrency1Ms: number | null = null
  let concurrency4Ms: number | null = null
  if (await Bun.file(ENGINE_BIN).exists()) {
    await writeFile(
      path.join(CORPUS_DIR, 'engine-input.json'),
      JSON.stringify({
        files: Array.from({ length: FILES }, (_, i) => `bench_${i}.ts`)
      })
    )
    engineMeanMs = await measure(
      'engine',
      `${ENGINE_BIN} --root .bench-corpus`,
      { stdinFile: '.bench-corpus/engine-input.json' }
    )
    // 硬门禁：引擎直测 <1s（NFR-1 预算 67ms 的 15 倍裕度，拦截量级回退）
    if (engineMeanMs !== null && engineMeanMs >= 1_000) {
      console.error(
        `bench: FAIL — engine ${engineMeanMs.toFixed(0)}ms ≥ 1000ms（NFR-1 万行预算 67ms）`
      )
      process.exit(1)
    }
    const locPerS = Math.round((lines / engineMeanMs!) * 1000)
    console.log(
      `bench: engine ${locPerS.toLocaleString()} LOC/s（NFR-1 预算 150,000）`
    )
    console.log('bench: 引擎直测 <1s 达标')

    // —— O6 并发参数对比（--concurrency 1 vs 4；结果必须逐字节一致） ——
    const inputText = await readFile(
      path.join(CORPUS_DIR, 'engine-input.json'),
      'utf8'
    )
    const [baseOut, c1Out, c4Out] = await Promise.all([
      engineRawOutput(inputText),
      engineRawOutput(inputText, ['--concurrency', '1']),
      engineRawOutput(inputText, ['--concurrency', '4'])
    ])
    if (
      baseOut.code !== 0 ||
      c1Out.code !== 0 ||
      c4Out.code !== 0 ||
      baseOut.stdout !== c1Out.stdout ||
      baseOut.stdout !== c4Out.stdout
    ) {
      console.error('bench: FAIL — --concurrency 1/4 输出不一致或运行失败')
      process.exit(1)
    }
    concurrency1Ms = await measure(
      'engine-c1',
      `${ENGINE_BIN} --root .bench-corpus --concurrency 1`,
      { stdinFile: '.bench-corpus/engine-input.json' }
    )
    concurrency4Ms = await measure(
      'engine-c4',
      `${ENGINE_BIN} --root .bench-corpus --concurrency 4`,
      { stdinFile: '.bench-corpus/engine-input.json' }
    )
    if (concurrency1Ms >= 1_000 || concurrency4Ms >= 1_000) {
      console.error(
        `bench: FAIL — concurrency 场景超 1s（c1=${concurrency1Ms.toFixed(0)}ms c4=${concurrency4Ms.toFixed(0)}ms）`
      )
      process.exit(1)
    }
    console.log('bench: --concurrency 1/4 输出逐字节一致 ✓')

    // —— O1c import-heavy 场景（本地导出 helper + 多消费者；摘要不动点/跨文件分析） ——
    const interproc = await ensureInterprocCorpus()
    console.log(
      `bench interproc corpus: ${interproc.files.length} files, ~${interproc.lines} lines (import-heavy)`
    )
    engineInterprocMeanMs = await measure(
      'engine-interproc',
      `${ENGINE_BIN} --root .bench-interproc`,
      { stdinFile: `.bench-interproc/engine-input.json` }
    )
    if (engineInterprocMeanMs >= 1_000) {
      console.error(
        `bench: FAIL — engine-interproc ${engineInterprocMeanMs.toFixed(0)}ms ≥ 1000ms（import-heavy 场景预算）`
      )
      process.exit(1)
    }
    console.log(
      `bench: engine-interproc ${Math.round(engineInterprocMeanMs)}ms <1s 达标`
    )
  } else {
    console.log(
      'bench: 引擎二进制缺失（cargo build --release），跳过 M2 引擎门禁'
    )
  }

  // —— O6 场景 D（可选门禁外）：真实语料子集一次冷扫记录，不设门禁 ——
  const realSubset = [
    'corpus/repos/dayjs/src',
    'corpus/repos/zod/src',
    'corpus/repos/express/lib'
  ].filter((p) => existsSync(path.join(ROOT, p)))
  if (realSubset.length > 0) {
    const start = performance.now()
    const proc = Bun.spawn(
      [
        'bun',
        'run',
        'packages/lintsight-cli/src/cli.ts',
        '--format',
        'json',
        '--no-cache',
        ...realSubset
      ],
      { cwd: ROOT, stdout: 'ignore', stderr: 'ignore' }
    )
    const realCode = await proc.exited
    const realMs = Math.round(performance.now() - start)
    console.log(
      `bench: real-corpus subset (${realSubset.join(', ')}) ${realMs}ms (exit=${realCode}, 门禁外记录)`
    )
  } else {
    console.log('bench: real-corpus 子集不存在（跳过场景 D，可先 corpus:sync）')
  }

  let commit = 'unknown'
  try {
    const p = Bun.spawn(['git', 'rev-parse', '--short', 'HEAD'], { cwd: ROOT })
    commit = (await new Response(p.stdout).text()).trim() || 'unknown'
    await p.exited
  } catch (e) {
    // 非 git 环境容忍（commit 仅用于基线溯源标注）
    console.log(`bench: commit 解析跳过（${String(e)}）`)
  }

  if (save) {
    const baseline: Baseline = {
      medianMs: roundMs(meanMs),
      ...(engineMeanMs !== null
        ? { engineMedianMs: roundMs(engineMeanMs) }
        : {}),
      warmMedianMs: roundMs(warmMeanMs),
      ...(concurrency1Ms !== null
        ? { concurrency1MedianMs: roundMs(concurrency1Ms) }
        : {}),
      ...(concurrency4Ms !== null
        ? { concurrency4MedianMs: roundMs(concurrency4Ms) }
        : {}),
      ...(engineInterprocMeanMs !== null
        ? { engineInterprocMedianMs: roundMs(engineInterprocMeanMs) }
        : {}),
      platform: CURRENT_PLATFORM,
      runs: HYPERFINE_RUNS,
      warmup: HYPERFINE_WARMUP,
      lines,
      files: FILES,
      commit,
      date: new Date().toISOString().slice(0, 10)
    }
    await writeFile(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`)
    console.log('bench: baseline saved → scripts/bench-baseline.json')
    return
  }

  let baseline: Baseline | null = null
  try {
    baseline = JSON.parse(await readFile(BASELINE_PATH, 'utf8')) as Baseline
  } catch {
    console.log('bench: 无基线（bun run bench -- --save 建立）；本轮仅校准 <10s 门禁')
    return
  }

  if (baseline.platform && baseline.platform !== CURRENT_PLATFORM) {
    console.log(
      `bench: 基线平台 ${baseline.platform} ≠ 当前 ${CURRENT_PLATFORM}（commit ${baseline.commit}），跳过相对回退门禁（硬上限已通过）`
    )
    return
  }
  if (baseline.medianMs === undefined) {
    console.log(
      'bench: 旧基线缺少 medianMs 字段（请 bun run bench -- --save 重建），跳过相对回退门禁（硬上限已通过）'
    )
    return
  }

  // 相对回退门禁（中位数对比；门槛 max(20%, 8ms)）
  checkRegression('cli', meanMs, baseline.medianMs, baseline)
  checkRegression('cli-warm', warmMeanMs, baseline.warmMedianMs, baseline)
  if (concurrency1Ms !== null) {
    checkRegression(
      'engine-c1',
      concurrency1Ms,
      baseline.concurrency1MedianMs,
      baseline
    )
  }
  if (concurrency4Ms !== null) {
    checkRegression(
      'engine-c4',
      concurrency4Ms,
      baseline.concurrency4MedianMs,
      baseline
    )
  }
  if (engineMeanMs !== null) {
    checkRegression('engine', engineMeanMs, baseline.engineMedianMs, baseline)
  }
  if (engineInterprocMeanMs !== null) {
    checkRegression(
      'engine-interproc',
      engineInterprocMeanMs,
      baseline.engineInterprocMedianMs,
      baseline
    )
  }
}

await main()
