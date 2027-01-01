/**
 * oxlint 进程桥接（design-m1 §4.1）：spawn oxlint -f json 并解析。
 * 归一化 / 指纹等诊断职责在 @lintsight/diagnostic；本模块只负责进程编排。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OxlintJsonOutput } from '@lintsight/diagnostic'
import { binaryCandidates } from './platform'

/** 子进程默认超时（R3）：防卡死阻塞 CI；调用方可传 timeoutMs 覆盖 */
export const DEFAULT_PROCESS_TIMEOUT_MS = 120_000

/** 超时强杀进程树（R3）：spawn 用 detached 建独立进程组，POSIX 下 kill(-pid)
 * 才能连同孙进程（如 shell 脚本里的 sleep）一起清理，避免管道被孙进程续命。 */
export function killProcessTree(proc: {
  pid: number
  kill: (signal?: NodeJS.Signals | number) => void
}): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, 'SIGKILL')
      return
    } catch (e) {
      // 进程组不存在（进程已退出）→ 回落直接 kill
      void e
    }
  }
  try {
    proc.kill('SIGKILL')
  } catch (e) {
    // 进程可能已退出
    void e
  }
}

/**
 * oxlint 可执行文件解析链（M1-DR1，compile 实测定案）：
 * 1. OXLINT_BIN 环境变量 —— 平台 worker / CI 镜像显式指定
 * 2. cwd 下的 node_modules/.bin/oxlint —— 业务项目自带（compile 单文件分发的伴生依赖）
 * 3. monorepo 开发态路径（bun run 场景，import.meta 相对定位；compile 后 $bunfs 内不存在自动跳过）
 */
export function resolveOxlintBin(
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env
): string {
  if (env.OXLINT_BIN) return env.OXLINT_BIN
  const bases = [
    path.join(cwd, 'node_modules/.bin/oxlint'),
    fileURLToPath(new URL('../../../node_modules/.bin/oxlint', import.meta.url))
  ]
  const candidates = bases.flatMap((b) => binaryCandidates(b))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error(
    'oxlint not found: install oxlint (npm/bun) or set OXLINT_BIN'
  )
}

export interface OxlintRunResult {
  /** 是否所有分块均正常退出（0=无诊断，1=有诊断，其他=运行错误） */
  ok: boolean
  exitCode: number
  stderr: string
  output: OxlintJsonOutput | null
}

/** O5 结构校验：JSON 可解析但形状不对（diagnostics 非数组 / number_of_files 非法）
 * 视为协议损坏 → output=null（pipeline exit 2）。 */
function isOxlintJsonOutput(v: unknown): v is OxlintJsonOutput {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return (
    Array.isArray(o.diagnostics) &&
    typeof o.number_of_files === 'number' &&
    Number.isInteger(o.number_of_files) &&
    o.number_of_files >= 0
  )
}

export interface OxlintRunOptions {
  config?: string
  cwd?: string
  fix?: boolean
  typeAware?: boolean
  /** 子进程超时（R3），默认 DEFAULT_PROCESS_TIMEOUT_MS */
  timeoutMs?: number
  /** 环境变量覆盖（测试注入 OXLINT_BIN，避免并发测试共享 process.env 串扰） */
  env?: Record<string, string | undefined>
}

/** 参数长度预算：Windows cmdline ≈32K 字符，POSIX ARG_MAX ≈1MB+；
 * 大仓库（>5000 文件）一次传全部路径会 E2BIG，按预算分块 spawn 后合并输出。 */
const ARGV_BUDGET = process.platform === 'win32' ? 24_000 : 256_000

/** 按字符预算把路径切分为多批（保持原顺序；单条超预算路径独占一批） */
export function chunkPathsForArgv(
  paths: string[],
  maxChars: number = ARGV_BUDGET
): string[][] {
  if (paths.length === 0) return [[]]
  const chunks: string[][] = []
  let cur: string[] = []
  let size = 0
  for (const p of paths) {
    const cost = p.length + 1
    if (cur.length > 0 && size + cost > maxChars) {
      chunks.push(cur)
      cur = []
      size = 0
    }
    cur.push(p)
    size += cost
  }
  if (cur.length > 0) chunks.push(cur)
  return chunks
}

export async function runOxlint(
  paths: string[],
  opts: OxlintRunOptions = {}
): Promise<OxlintRunResult> {
  const chunks = chunkPathsForArgv(paths)
  if (chunks.length <= 1) return runOxlintOnce(paths, opts)
  let combined: OxlintRunResult = {
    ok: true,
    exitCode: 0,
    stderr: '',
    output: { diagnostics: [], number_of_files: 0 }
  }
  for (const chunk of chunks) {
    // 分块按序执行：fix 模式会就地改写文件，避免并发写冲突
    // oxlint-disable-next-line no-await-in-loop
    const part = await runOxlintOnce(chunk, opts)
    combined.stderr += part.stderr
    if (!part.ok) {
      return {
        ok: false,
        exitCode: part.exitCode,
        stderr: combined.stderr,
        output: null
      }
    }
    if (!part.output) {
      return {
        ok: true,
        exitCode: part.exitCode,
        stderr: combined.stderr,
        output: null
      }
    }
    combined.exitCode = combined.exitCode === 1 || part.exitCode === 1 ? 1 : 0
    combined.output!.diagnostics.push(...part.output.diagnostics)
    combined.output!.number_of_files += part.output.number_of_files
  }
  return combined
}

async function runOxlintOnce(
  paths: string[],
  opts: OxlintRunOptions
): Promise<OxlintRunResult> {
  const cwd = opts.cwd ?? process.cwd()
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS
  const args = ['-f', 'json']
  // --fix：safe fix 就地改写文件；JSON 只报未修复项（oxlint 1.83.0 实测，T1.15）
  if (opts.fix) args.push('--fix')
  // --type-aware（FR-305，spike ③ 定案）：tsgolint 伴生依赖由 oxlint 自行定位，
  // 缺失时进程报错——降级重试由 pipeline 编排（保持本模块单次 spawn 职责）
  if (opts.typeAware) args.push('--type-aware')
  if (opts.config) args.push('--config', opts.config)
  args.push(...paths)

  const proc = Bun.spawn([resolveOxlintBin(cwd, opts.env), ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killProcessTree(proc)
  }, timeoutMs)
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text()
    ])
    const exitCode = await proc.exited
    if (timedOut) {
      return {
        ok: false,
        exitCode,
        stderr: `oxlint timed out after ${timeoutMs}ms\n${stderr}`,
        output: null
      }
    }

    let output: OxlintJsonOutput | null = null
    if (stdout.trim().startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(stdout)
        output = isOxlintJsonOutput(parsed) ? parsed : null
      } catch {
        output = null
      }
    }

    return { ok: exitCode === 0 || exitCode === 1, exitCode, stderr, output }
  } finally {
    clearTimeout(timer)
  }
}
