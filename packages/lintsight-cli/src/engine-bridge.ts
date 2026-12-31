/**
 * M2 引擎桥接（design-m2 §4.3）：spawn lintsight-engine sidecar（JSON Lines 协议）。
 *
 * fail-open（M2-DR3）：引擎二进制缺失 = 正常形态（diagnostics=null, degraded=false）；
 * 引擎启动/解析失败 = 降级（degraded=true）——两种情况管线都继续纯 M1 扫描，绝不阻塞。
 *
 * 二进制解析链（承接 M1-DR1 风格）：
 *   1. OXLINT_ENGINE_BIN 环境变量
 *   2. cwd 下 node_modules/.bin/lintsight-engine（业务项目自带）
 *   3. monorepo 开发态 cargo 产物路径（bun run 场景；compile 后不存在自动跳过）
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseJsonc } from '@lintsight/config-bridge'
import type { ArchConfig } from '@lintsight/config-bridge'
import type { PathEvent } from '@lintsight/diagnostic'
import { registry } from '@lintsight/diagnostic/registry'
import type { Logger } from '@lintsight/shared'
import { DEFAULT_PROCESS_TIMEOUT_MS, killProcessTree } from './oxlint-bridge'
import { binaryCandidates } from './platform'

/** tsconfig paths 映射（FR-304 别名兜底）：pattern/targets 均为相对 root 的 POSIX 路径，
 * 保留 `*` 通配；`dir` = 拥有该 tsconfig 的目录（"" = 根），引擎按 importer 的
 * 最近祖先 tsconfig 选映射集（TS 语义）。已按 TS best-match 语义排序（同 dir 内
 * pattern 固定前缀长者优先）。 */
export interface TsPathMapping {
  dir: string
  pattern: string
  targets: string[]
}

/** 递归发现跳过的目录（依赖/产物/隐藏目录——别名发现不进这些树） */
const TS_DISCOVERY_SKIP = new Set([
  'node_modules',
  '.git',
  '.lintsight-cache',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt'
])

/** tsconfig.json 发现（resolveTsPaths / typeAwareEnvFingerprint 共用）：
 * 范围 = roots（扫描根，目录递归）+ cwd 根 tsconfig；发现上限 500 文件 / 深度 32。 */
function collectTsconfigFiles(cwd: string, roots: string[]): string[] {
  const files: string[] = [path.join(cwd, 'tsconfig.json')]
  const walkRoots = roots.length > 0 ? roots : []
  const walk = (dir: string, depth: number): void => {
    if (depth > 32 || files.length >= 500) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (TS_DISCOVERY_SKIP.has(e.name) || e.name.startsWith('.')) continue
        walk(full, depth + 1)
      } else if (e.name === 'tsconfig.json' && full !== files[0]) {
        files.push(full)
      }
    }
  }
  for (const r of walkRoots) {
    const abs = path.resolve(cwd, r)
    let st: import('node:fs').Stats
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(abs, 0)
    // 文件输入不递归（适用 tsconfig = cwd 根，已含）
  }
  return files
}

async function sha256Text(text: string): Promise<string> {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex')
}

/** type-aware 缓存环境指纹（R1）：typeAware 诊断来自 oxlint/tsgolint，受 tsconfig
 * 编译器选项与 tsgolint 版本影响——变化必须击穿 M1 缓存。
 * fail-open：读取失败的 tsconfig / 缺失 tsgolint 记固定占位，不抛错。 */
export async function typeAwareEnvFingerprint(
  cwd: string,
  roots: string[] = []
): Promise<string> {
  const files = collectTsconfigFiles(cwd, roots)
  const tsconfigs = await Promise.all(
    [...new Set(files)].sort().map(async (f) => {
      let content: string
      try {
        content = await Bun.file(f).text()
      } catch {
        content = 'missing'
      }
      return `${path.relative(cwd, f).split(path.sep).join('/')}:${await sha256Text(content)}`
    })
  )
  const tsgolintCandidates = [
    path.join(cwd, 'node_modules/oxlint-tsgolint/package.json'),
    fileURLToPath(
      new URL(
        '../../../node_modules/oxlint-tsgolint/package.json',
        import.meta.url
      )
    )
  ]
  const tsgolint = await Promise.all(
    tsgolintCandidates.map(async (f) => {
      try {
        return await sha256Text(await Bun.file(f).text())
      } catch {
        return 'missing'
      }
    })
  )
  return sha256Text(
    `tsconfig:${tsconfigs.join('|')}|tsgolint:${tsgolint.join('|')}`
  )
}

/** 读扫描树内全部 tsconfig.json（JSONC）→ paths + baseUrl 归一化为相对 root
 * 的映射表（FR-304① 嵌套 tsconfig / per-package paths）。
 * 发现范围 = roots（扫描根，目录递归）+ cwd 根 tsconfig——别名只对扫描文件生效，
 * 不做全仓 IO（bench 回归教训：全 cwd 递归在大仓会吃掉两位数 ms）。
 * fail-open：无 tsconfig / 全部无 paths / 解析失败 → null（引擎侧维持裸说明符
 * 跳过语义）。v0 边界：不解析 `extends`（引用链上的 paths 不继承）。 */
export async function resolveTsPaths(
  cwd: string,
  roots: string[] = []
): Promise<TsPathMapping[] | null> {
  const files = collectTsconfigFiles(cwd, roots)

  type TsConfigRaw = {
    compilerOptions?: { baseUrl?: string; paths?: Record<string, unknown> }
  } | null
  // 并行读全部 tsconfig（坏文件 → null 跳过该层，fail-open 其余层不受影响）
  const texts = await Promise.all(
    files.map(async (f) => {
      try {
        return (parseJsonc(await Bun.file(f).text()) as TsConfigRaw) ?? null
      } catch {
        return null
      }
    })
  )
  const out: (TsPathMapping & { prefixLen: number })[] = []
  for (let i = 0; i < files.length; i++) {
    const raw = texts[i]
    if (!raw) continue
    const dir = path.dirname(files[i])
    const dirRel = path.relative(cwd, dir).split(path.sep).join('/')
    const paths = raw?.compilerOptions?.paths
    if (!paths || typeof paths !== 'object') continue
    // paths targets 相对 baseUrl（TS4.1+ 缺省 = 相对各自 tsconfig 目录）
    const base =
      typeof raw?.compilerOptions?.baseUrl === 'string'
        ? path.resolve(dir, raw.compilerOptions.baseUrl)
        : dir
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets)) continue
      const norm = targets
        .filter((t): t is string => typeof t === 'string')
        .map((t) =>
          path.relative(cwd, path.resolve(base, t)).split(path.sep).join('/')
        )
      if (norm.length === 0) continue
      // TS best-match：pattern `*` 前的固定前缀越长优先级越高（dir 内排序）
      out.push({
        dir: dirRel,
        pattern,
        targets: norm,
        prefixLen: pattern.split('*')[0].length
      })
    }
  }
  if (out.length === 0) return null
  // 目录序（引擎按 dir 取最近祖先集）+ 同 dir 内 best-match 序
  out.sort((a, b) => a.dir.localeCompare(b.dir) || b.prefixLen - a.prefixLen)
  return out.map(({ dir, pattern, targets }) => ({ dir, pattern, targets }))
}

export interface EngineDiagnostic {
  ruleId: string
  severity: 'error' | 'warning'
  message: string
  file: string
  span: { offset: number; length: number; line: number; column: number }
  /** taint 规则证据链（design-m2 §4.2）；普通规则无此字段。
   * 契约 v2（M3）起随 LintsightDiagnostic.pathEvents 透传给消费面。 */
  pathEvents?: PathEvent[]
}

export interface EngineRunResult {
  /** null = 引擎不可用/失败（降级）；非 null = 协议正常（可为空数组） */
  diagnostics: EngineDiagnostic[] | null
  /** true = 引擎曾可用但本次失败（fail-open 降级） */
  degraded: boolean
  /** O8：引擎 summary.files（实际分析文件数；协议无该字段时省略） */
  scannedFiles?: number
}

/** opt-in 引擎规则（配置/包表驱动才注册，summary 缺席是正常形态）——
 * 规则面对账只盯常驻面。M3 review 发现 ②：陈旧引擎产物静默丢规则的防线。 */
const ENGINE_OPT_IN_RULES = new Set([
  'lintsight-engine/arch-boundaries',
  'lintsight-engine/no-import-cycle',
  'lintsight-engine/no-deep-import'
])

/** 期望常驻引擎规则面（注册表驱动——新增常驻规则自动进对账） */
export function expectedEngineRules(): string[] {
  return registry
    .filter(
      (e) =>
        e.owner === 'lintsight-engine' && !ENGINE_OPT_IN_RULES.has(e.ruleId)
    )
    .map((e) => e.ruleId)
}

/** summary 规则面对账：期望面中缺席的规则（陈旧二进制信号） */
export function missingEngineRules(reported: readonly string[]): string[] {
  return expectedEngineRules().filter((id) => !reported.includes(id))
}

export function resolveEngineBin(
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env
): string | null {
  if (env.OXLINT_ENGINE_BIN) return env.OXLINT_ENGINE_BIN
  const bases = [
    path.join(cwd, 'node_modules/.bin/lintsight-engine'),
    fileURLToPath(
      new URL(
        '../../../crates/lintsight-engine/target/release/lintsight-engine',
        import.meta.url
      )
    )
  ]
  const candidates = bases.flatMap((b) => binaryCandidates(b))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

/** —— O5 协议结构校验：畸形记录一律降级，不得透传给下游报告/SARIF —— */
/** 有限、非负、u32 范围内的整数（Rust Span/PathEvent 均为 u32；拒 NaN/Infinity/超大数） */
function isU32Number(v: unknown): v is number {
  return (
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff
  )
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isValidSpan(v: unknown): v is EngineDiagnostic['span'] {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const s = v as Record<string, unknown>
  return (
    isU32Number(s.offset) &&
    isU32Number(s.length) &&
    isU32Number(s.line) &&
    isU32Number(s.column)
  )
}

function isValidPathEvent(v: unknown): v is PathEvent {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const e = v as Record<string, unknown>
  return (
    (e.kind === 'source' ||
      e.kind === 'propagation' ||
      e.kind === 'sanitizer' ||
      e.kind === 'sink') &&
    typeof e.node === 'string' &&
    isU32Number(e.offset) &&
    isU32Number(e.line) &&
    isU32Number(e.column) &&
    (e.file === undefined || (typeof e.file === 'string' && e.file.length > 0))
  )
}

export type ParsedEngineRecord =
  | { kind: 'summary'; version?: string; rules: string[] }
  | { kind: 'diagnostic'; value: EngineDiagnostic }

/** 单条 JSONL 记录结构校验（导出供属性/边界测试直接覆盖；畸形返回 null） */
export function parseEngineRecord(obj: unknown): ParsedEngineRecord | null {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>
  if (rec.type === 'summary') {
    if (rec.version !== undefined && typeof rec.version !== 'string')
      return null
    if (rec.files !== undefined && !isNonNegativeSafeInt(rec.files)) return null
    if (
      !Array.isArray(rec.rules) ||
      rec.rules.some((r) => typeof r !== 'string')
    ) {
      return null
    }
    return {
      kind: 'summary',
      ...(typeof rec.version === 'string' ? { version: rec.version } : {}),
      rules: rec.rules as string[]
    }
  }
  if (rec.type === 'diagnostic') {
    if (
      typeof rec.ruleId !== 'string' ||
      rec.ruleId.length === 0 ||
      (rec.severity !== 'error' && rec.severity !== 'warning') ||
      typeof rec.message !== 'string' ||
      typeof rec.file !== 'string' ||
      rec.file.length === 0 ||
      !isValidSpan(rec.span)
    ) {
      return null
    }
    let pathEvents: PathEvent[] | undefined
    if (rec.pathEvents !== undefined) {
      if (
        !Array.isArray(rec.pathEvents) ||
        !rec.pathEvents.every(isValidPathEvent)
      ) {
        return null
      }
      pathEvents = rec.pathEvents as PathEvent[]
    }
    return {
      kind: 'diagnostic',
      value: {
        ruleId: rec.ruleId,
        severity: rec.severity,
        message: rec.message,
        file: rec.file,
        span: rec.span,
        ...(pathEvents && pathEvents.length > 0 ? { pathEvents } : {})
      }
    }
  }
  return null
}

export async function runEngine(
  files: string[],
  opts: {
    cwd?: string
    arch?: ArchConfig
    tsPaths?: TsPathMapping[] | null
    /** 规则面对账告警出口；缺省不对账（纯调用方语义） */
    logger?: Logger
    /** 子进程超时（R3）；超时 kill → 降级纯 M1 */
    timeoutMs?: number
    /** 引擎文件级并行线程数（原 --concurrency）；缺省引擎默认全核 */
    concurrency?: number
    /** 环境变量覆盖（测试注入 OXLINT_ENGINE_BIN，避免并发测试共享 process.env 串扰） */
    env?: Record<string, string | undefined>
  } = {}
): Promise<EngineRunResult> {
  const cwd = opts.cwd ?? process.cwd()
  const bin = resolveEngineBin(cwd, opts.env)
  if (!bin || files.length === 0) {
    return { diagnostics: null, degraded: false }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS
  const engineArgs = [bin, '--root', cwd]
  if (opts.concurrency !== undefined) {
    engineArgs.push('--concurrency', String(opts.concurrency))
  }

  try {
    const proc = Bun.spawn(engineArgs, {
      cwd,
      stdin: 'pipe',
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
      // arch（T2.4）/ tsPaths（FR-304 别名兜底）随 stdin 下发；缺省时引擎侧规则不注册。
      // write/end 在部分 bun-types 版本返回 Promise；吞掉 EPIPE（子进程提前退出）
      // 避免未处理拒绝逃逸（O5 协议健壮性）。
      void Promise.resolve(
        proc.stdin.write(
          JSON.stringify({
            files,
            arch: opts.arch ?? null,
            tsPaths: opts.tsPaths ?? null
          })
        )
      ).catch(() => {})
      void Promise.resolve(proc.stdin.end()).catch(() => {})
      // stderr 流必须消费（防子进程阻塞），内容不进结果。
      // stdout 以字节读取并严格 UTF-8 解码：非法 UTF-8 → 协议损坏 → 降级。
      const [stdout] = await Promise.all([
        new Response(proc.stdout)
          .arrayBuffer()
          .then((buf) =>
            new TextDecoder('utf-8', { fatal: true }).decode(
              new Uint8Array(buf)
            )
          ),
        new Response(proc.stderr).text().catch(() => '')
      ])
      const exitCode = await proc.exited
      if (timedOut || exitCode !== 0) {
        return { diagnostics: null, degraded: true }
      }

      const diagnostics: EngineDiagnostic[] = []
      let summary: { version?: string; rules: string[] } | null = null
      let summaryFiles: number | undefined
      let summarySeen = false
      for (const rawLine of stdout.split('\n')) {
        // CRLF 兼容：去掉行尾 \r（JSON.parse 也容忍，但早裁更明确）
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line.trim()) continue
        // summary 是尾记录：多 summary / summary 后仍有记录 → 协议损坏
        if (summarySeen) return { diagnostics: null, degraded: true }
        let obj: unknown
        try {
          obj = JSON.parse(line)
        } catch {
          return { diagnostics: null, degraded: true } // 协议损坏 → 降级
        }
        const parsed = parseEngineRecord(obj)
        if (!parsed) return { diagnostics: null, degraded: true }
        if (parsed.kind === 'summary') {
          summary = { version: parsed.version, rules: parsed.rules }
          if (
            typeof obj === 'object' &&
            obj !== null &&
            typeof (obj as { files?: unknown }).files === 'number'
          ) {
            summaryFiles = (obj as { files: number }).files
          }
          summarySeen = true
          continue
        }
        diagnostics.push(parsed.value)
      }
      if (!summary) return { diagnostics: null, degraded: true }
      // 规则面对账（M3 review 发现 ②）：常驻面缺席 = 陈旧引擎产物信号（静默丢规则）
      if (opts.logger) {
        const missing = missingEngineRules(summary.rules)
        if (missing.length > 0) {
          opts.logger.warn(
            `engine: 规则面缺失 ${missing.join(', ')}${
              summary.version ? `（引擎 v${summary.version}）` : ''
            }——疑似陈旧产物，请 cargo build --release 重建 lintsight-engine`
          )
        }
      }
      return {
        diagnostics,
        degraded: false,
        ...(summaryFiles !== undefined ? { scannedFiles: summaryFiles } : {})
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return { diagnostics: null, degraded: true }
  }
}
