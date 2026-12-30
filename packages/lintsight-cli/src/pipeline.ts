/**
 * 分析流水线（design-m1 §4.1）：配置解析 → 收集 → Vue 虚拟块 → 缓存筛减 → oxlint → 回映射 → 统一诊断 → exit code。
 * exit code 语义（M1-DR3）：0 无 error / 1 有 error / 2 运行错误（与诊断退出码严格区分），
 * 运行错误路径禁止异常逃逸（compile 实测抓到过该 bug）。
 *
 * 内容哈希缓存（T1.16）：未变更文件整体跳过 oxlint；--fix 模式禁用缓存读写
 * （fix 需要完整诊断面才能发现可修复项，且 fix 会改写文件使缓存失真）。
 */
import path from 'node:path'
import { stat, unlink } from 'node:fs/promises'
import pkg from '../package.json'
import { runOxlint } from './oxlint-bridge'
import {
  CONTRACT_VERSION,
  createLineIndex,
  normalizeDiagnostics,
  normalizeFilePath,
  sortDiagnostics,
  suppressSuperseded,
  toLintsightDiagnostics,
  type LineIndex,
  type LintsightDiagnostic,
  type NormalizedDiagnostic,
  type PathEvent
} from '@lintsight/diagnostic'
import {
  ensureGitignore,
  isInPlaceVirtualPath,
  virtualizeVue,
  writebackFix,
  type VirtualVueFile
} from '@lintsight/vue-processor'
import {
  createIgnoreMatcher,
  generateOxlintrc,
  resolveConfigFile,
  type ArchConfig,
  type IgnoreMatcher
} from '@lintsight/config-bridge'
import { createLogger, type Logger } from '@lintsight/shared'
import {
  createCacheKey,
  initCache,
  readCacheEntry,
  sha256Content,
  writeCacheEntry,
  type CacheContext
} from './cache'
import {
  resolveTsPaths,
  runEngine,
  typeAwareEnvFingerprint
} from './engine-bridge'
import {
  loadBaseline,
  matchBaseline,
  writeBaseline,
  type BaselineFile
} from './baseline'

export const CACHE_DIR_NAME = '.lintsight-cache'
const SCAN_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue'
])
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  CACHE_DIR_NAME,
  // 常规构建产物目录（B2：默认不进扫描面）
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.vercel'
])

/** 打包产物判据（B2）：只对 JS 产物扩展名生效，探针前 64KB 内出现 ≥1500 字符长行。
 * 打包产物（Vite/webpack/rollup）本质是「极少数超长行」；阈值经语料实测校准——
 * corpus 内手写长行文件（ghost 邮件模板/setup.js 等）最长 1316，真压缩产物最短 1685，
 * 1500 落在分界带上；压缩但整体行较短的产物（如 stats.min.js 572）由文件名模式覆盖。
 * .ts/.tsx/.vue 永不参与（手写源码不存在压缩形态）；探针窗口是性能折衷（只读文件头）。
 * 读取失败一律 false（fail-open：宁可多扫，不可静默漏扫）。 */
const BUNDLE_EXTS = new Set(['.js', '.mjs', '.cjs'])
const GENERATED_PROBE_BYTES = 64 * 1024
const GENERATED_MIN_LINE = 1500

async function looksLikeGeneratedBundle(abs: string): Promise<boolean> {
  if (!BUNDLE_EXTS.has(path.extname(abs))) return false
  try {
    const head = await Bun.file(abs).slice(0, GENERATED_PROBE_BYTES).text()
    return head.split('\n').some((l) => l.length >= GENERATED_MIN_LINE)
  } catch {
    return false
  }
}

export interface LintsightReport {
  contractVersion: string
  files: number
  summary: {
    /** 报告输出诊断计数（--include-suppressed 时包含 existing） */
    error: number
    warning: number
    info: number
    /** O2：新增诊断计数（exit code 仅按 newError 计算） */
    newError: number
    newWarning: number
    /** O2：命中 baseline 的既有诊断数（默认抑制不输出） */
    baselineSuppressed: number
  }
  diagnostics: LintsightDiagnostic[]
}

export interface BaselineInfo {
  path: string
  entries: number
  suppressed: number
  updated: true
}

export interface PipelineResult {
  exitCode: 0 | 1 | 2
  report: LintsightReport | null
  error?: string
  /** M2 引擎降级标注（design-m2 M2-DR3 fail-open）：true = 本轮曾尝试引擎但失败，纯 M1 出结果（不进报告 JSON） */
  degraded?: boolean
  /** O2：--update-baseline 写入结果（不进报告 JSON） */
  baseline?: BaselineInfo
}

interface Collected {
  files: string[]
  /** 被 ignore 模式排除的候选文件数（无可扫文件时用于给出可操作提示） */
  ignored: number
}

/** 收集扫描目标（B1：ignore 在此落地——pipeline 侧过滤，模式相对扫描根或项目根匹配） */
async function collectFiles(
  inputs: string[],
  cwd: string,
  ignore: IgnoreMatcher | null
): Promise<Collected> {
  const toPosix = (p: string) => p.split(path.sep).join('/')
  // 扫描根相对路径优先（`bun run cli -- packages/foo` 时 src/gen/** 这类根相对模式才有意义），
  // 同时接受项目根相对路径（cwd 场景）；两者任一命中即忽略
  const ignored = (abs: string, rootRel?: string): boolean => {
    if (!ignore) return false
    if (rootRel !== undefined && ignore.matches(rootRel)) return true
    const relCwd = toPosix(path.relative(cwd, abs))
    return !relCwd.startsWith('..') && ignore.matches(relCwd)
  }
  let ignoredCount = 0
  const groups = await Promise.all(
    inputs.map(async (input) => {
      const abs = path.resolve(cwd, input)
      let st
      try {
        st = await stat(abs)
      } catch {
        throw new Error(`input path not found: ${input}`)
      }
      if (st.isFile()) {
        if (isInPlaceVirtualPath(abs)) return []
        if (!SCAN_EXTS.has(path.extname(abs))) return []
        if (ignored(abs)) {
          ignoredCount++
          return []
        }
        return [abs]
      }
      if (!st.isDirectory()) throw new Error(`unsupported input type: ${input}`)
      const glob = new Bun.Glob('**/*')
      const matched: string[] = []
      for (const rel of glob.scanSync({ cwd: abs, onlyFiles: true })) {
        if (rel.split('/').some((seg) => IGNORED_DIRS.has(seg))) continue
        if (isInPlaceVirtualPath(rel)) continue // 本次/历史运行的就地临时文件不重复扫描
        if (!SCAN_EXTS.has(path.extname(rel))) continue
        const fileAbs = path.resolve(abs, rel)
        if (ignored(fileAbs, rel)) {
          ignoredCount++
          continue
        }
        matched.push(fileAbs)
      }
      return matched
    })
  )
  return { files: groups.flat().sort(), ignored: ignoredCount }
}

export interface PipelineOptions {
  cwd?: string
  config?: string
  logLevel?: 'debug' | 'info' | 'warn' | 'error'
  /** --fix：oxlint safe fix 就地改写虚拟文件后，差量行回写原 .vue（T1.15）；禁用缓存 */
  fix?: boolean
  /** 内容哈希缓存（T1.16），默认开启；--no-cache 关闭 */
  cache?: boolean
  /** 引擎文件级并行线程数（--concurrency），缺省全核 */
  concurrency?: number
  /** O2：baseline 文件（相对 cwd）；匹配诊断视为 existing，不阻断 exit code */
  baseline?: string
  /** O2：扫描后把当前全部诊断原子写入 baseline 文件（exit 0；写失败 exit 2） */
  updateBaseline?: string
  /** O2：输出全部诊断并标注 baselineStatus（默认仅输出新增） */
  includeSuppressed?: boolean
}

/** 运行错误统一出口（M1-DR3）：任何未预期异常（IO/权限/虚拟化/写盘）都必须收敛为
 * exit 2，不得逃逸成未捕获异常（进程 exit 1 会与「发现 error 诊断」撞语义）。 */
export async function runPipeline(
  inputs: string[],
  opts: PipelineOptions = {}
): Promise<PipelineResult> {
  try {
    return await runPipelineInner(inputs, opts)
  } catch (e) {
    return {
      exitCode: 2,
      report: null,
      error: e instanceof Error ? e.message : String(e)
    }
  }
}

async function runPipelineInner(
  inputs: string[],
  opts: PipelineOptions
): Promise<PipelineResult> {
  const cwd = opts.cwd ?? process.cwd()
  const logger: Logger = createLogger(opts.logLevel ?? 'error')
  // 缓存条目须跨运行存活：cacheDir 只在启动时确保存在，不再整体清空（oxlintrc 每次覆盖生成）
  const cacheDir = path.resolve(cwd, CACHE_DIR_NAME)

  // 配置解析：lintsight.config.json → 生成 .oxlintrc（--config 显式传入，避免自动发现歧义）
  let oxlintrcPath: string | undefined
  let arch: ArchConfig | undefined
  let typeAware: boolean | undefined
  let ignoreMatcher: IgnoreMatcher | null = null
  let ignoreGenerated = true
  try {
    const configFile = resolveConfigFile(cwd, opts.config)
    if (configFile) {
      const generated = await generateOxlintrc(cwd, configFile, cacheDir)
      oxlintrcPath = generated.oxlintrcPath
      arch = generated.arch
      typeAware = generated.typeAware
      // B1：ignore 由 pipeline 侧匹配（oxlint 的 ignorePatterns 相对 oxlintrc 目录
      // 解析，而生成配置在 .lintsight-cache/ → 用户模式不可达，见 config-bridge 注释）
      ignoreMatcher = createIgnoreMatcher(generated.ignore)
      for (const p of ignoreMatcher.invalid) {
        logger.warn(`ignore: 模式无法解析，已跳过 → '${p}'（不支持 .. 等形态）`)
      }
      ignoreGenerated = generated.ignoreGenerated
      logger.info(`config: ${configFile} → ${oxlintrcPath}`)
    } else {
      logger.info(
        'no lintsight.config.json found, falling back to oxlint config discovery'
      )
    }
  } catch (e) {
    return { exitCode: 2, report: null, error: (e as Error).message }
  }

  // O2：baseline 在任何扫描之前加载/校验（缺失/损坏 → exit 2，不静默）
  let baselineData: BaselineFile | null = null
  if (opts.baseline !== undefined) {
    const baselinePath = path.resolve(cwd, opts.baseline)
    const loaded = await loadBaseline(baselinePath)
    if (!loaded.ok || !loaded.baseline) {
      return {
        exitCode: 2,
        report: null,
        error: `baseline 无效（${baselinePath}）:\n${loaded.errors.map((e) => `  - ${e}`).join('\n')}`
      }
    }
    baselineData = loaded.baseline
  }

  let files: string[]
  let ignoredCount = 0
  let skippedGenerated = 0
  try {
    const collected = await collectFiles(inputs, cwd, ignoreMatcher)
    files = collected.files
    ignoredCount = collected.ignored
    // B2：疑似打包/压缩产物跳过（可见 + 可关：ignoreGenerated: false）
    if (ignoreGenerated) {
      const flags = await Promise.all(
        files.map((f) => looksLikeGeneratedBundle(f))
      )
      const skipped = files.filter((_, i) => flags[i])
      skippedGenerated = skipped.length
      if (skipped.length > 0) {
        logger.warn(
          `generated: 跳过 ${skipped.length} 个疑似打包/压缩产物（长行 ≥ ${GENERATED_MIN_LINE} 字符；ignoreGenerated: false 可关闭）`
        )
        for (const f of skipped.slice(0, 10)) {
          logger.info(`generated: ${normalizeFilePath(f, cwd)}`)
        }
      }
      files = files.filter((_, i) => !flags[i])
    }
  } catch (e) {
    return { exitCode: 2, report: null, error: (e as Error).message }
  }
  if (files.length === 0) {
    // 有过滤发生时给出可操作提示；否则保持原契约文案（exit 2 契约测试锁定）
    const filtered = ignoredCount + skippedGenerated
    return {
      exitCode: 2,
      report: null,
      error:
        filtered > 0
          ? `no scannable files found（${filtered} 个候选文件被 ignore / ignoreGenerated 过滤）`
          : 'no scannable files found'
    }
  }

  // .vue → 就地临时虚拟块（同目录保 import 解析上下文；行号 1:1 对齐）；各文件互相独立，并行虚拟化
  const vueFiles = files.filter((f) => f.endsWith('.vue'))
  const passthrough = files.filter((f) => !f.endsWith('.vue'))
  const virtualized = await Promise.all(
    vueFiles.map((f) => virtualizeVue(f, cwd))
  )
  const vues = virtualized.filter((v): v is VirtualVueFile => v !== null)
  for (const v of vues) {
    for (const w of v.warnings) logger.warn(`${v.originalRel}: ${w}`)
  }
  if (vues.length > 0) await ensureGitignore(cwd)

  // 缓存筛减（T1.16）：units = 本次运行的扫描单元；storeRel = 诊断归属文件（vue 回映射后的原路径）
  const relOf = (abs: string) => normalizeFilePath(abs, cwd)
  const units = [
    ...passthrough.map((abs) => ({
      scanAbs: abs,
      contentAbs: abs,
      storeRel: relOf(abs)
    })),
    ...vues.map((v) => ({
      scanAbs: v.virtualAbs,
      contentAbs: v.originalAbs,
      storeRel: v.originalRel
    }))
  ]

  // O4 指纹 v2：按文件按需读取源码一次建 LineIndex（避免每条诊断重复 IO）；
  // 读取失败 fail-open 为空索引（指纹仍确定性可算）。
  const contentAbsByStoreRel = new Map(
    units.map((u) => [u.storeRel, u.contentAbs])
  )
  const lineIndexCache = new Map<string, Promise<LineIndex>>()
  const lineIndexFor = (storeRel: string): Promise<LineIndex> => {
    const cached = lineIndexCache.get(storeRel)
    if (cached) return cached
    const abs =
      contentAbsByStoreRel.get(storeRel) ?? path.resolve(cwd, storeRel)
    const p = Bun.file(abs)
      .text()
      .then((text) => createLineIndex(text))
      .catch(() => createLineIndex(''))
    lineIndexCache.set(storeRel, p)
    return p
  }

  // FR-304：tsconfig paths 归一化表（引擎别名兜底；fail-open）。引擎每轮全量重算，
  // 故在缓存初始化前解析一次即可（type-aware 环境指纹也复用同一批 tsconfig 发现）。
  const tsPaths = await resolveTsPaths(cwd, inputs)

  let cacheCtx: CacheContext = {
    enabled: false,
    dir: path.join(cacheDir, 'cache'),
    engine: 'disabled',
    config: '',
    plugin: ''
  }
  if ((opts.cache ?? true) && !opts.fix) {
    const typeAwareFp = typeAware
      ? await typeAwareEnvFingerprint(cwd, inputs)
      : 'off'
    cacheCtx = await initCache({
      cwd,
      oxlintrcPath,
      lintsightVersion: pkg.version,
      typeAwareFingerprint: typeAwareFp
    })
  }

  const results = new Map<string, LintsightDiagnostic[]>()
  const misses: {
    scanAbs: string
    scanRel: string
    storeRel: string
    key: string
  }[] = []
  let hits = 0
  if (cacheCtx.enabled) {
    await Promise.all(
      units.map(async (u) => {
        const hash = await sha256Content(u.contentAbs)
        if (hash !== null) {
          const key = createCacheKey(cacheCtx, hash)
          const entry = await readCacheEntry(cacheCtx, key)
          if (entry) {
            hits++
            results.set(u.storeRel, entry)
            return
          }
          misses.push({
            scanAbs: u.scanAbs,
            scanRel: relOf(u.scanAbs),
            storeRel: u.storeRel,
            key
          })
        } else {
          misses.push({
            scanAbs: u.scanAbs,
            scanRel: relOf(u.scanAbs),
            storeRel: u.storeRel,
            key: ''
          })
        }
      })
    )
  } else {
    for (const u of units) {
      misses.push({
        scanAbs: u.scanAbs,
        scanRel: relOf(u.scanAbs),
        storeRel: u.storeRel,
        key: ''
      })
    }
  }

  try {
    // 所有扫描单元（含缓存命中的文件）：Vue 虚拟路径 → 原始 .vue 的回映射表
    const unitByScanRel = new Map(units.map((u) => [relOf(u.scanAbs), u]))
    let scannedFiles = 0
    let degraded = false
    if (misses.length > 0) {
      let result
      try {
        result = await runOxlint(
          misses.map((m) => m.scanAbs),
          {
            cwd,
            config: oxlintrcPath,
            fix: opts.fix,
            typeAware
          }
        )
      } catch (e) {
        // oxlint 不可得（未安装且未设 OXLINT_BIN）等运行错误 → exit 2
        return { exitCode: 2, report: null, error: (e as Error).message }
      }
      // FR-305 降级：type-aware 启用但 tsgolint 伴生依赖缺失/不可用 →
      // 自动回落纯 M1 重试一次并提示（没结果比没 type-aware 更糟，fail-open 同纪律）
      if (!result.ok && typeAware) {
        result = await runOxlint(
          misses.map((m) => m.scanAbs),
          {
            cwd,
            config: oxlintrcPath,
            fix: opts.fix
          }
        )
        logger.warn(
          'type-aware 降级：oxlint --type-aware 不可用（oxlint-tsgolint 未安装或版本不支持），本轮为纯 M1 扫描'
        )
      }
      if (!result.ok || !result.output) {
        return {
          exitCode: 2,
          report: null,
          error: `oxlint runtime failure (exit=${result.exitCode}): ${result.stderr.slice(0, 500)}`
        }
      }
      scannedFiles = result.output.number_of_files

      // --fix：oxlint 已就地改写虚拟文件 → 差量行回写原 .vue（T1.15；仅行数不变的 safe fix）
      if (opts.fix) {
        const wbs = await Promise.all(
          vues.map(async (v) => ({
            v,
            wb: await writebackFix(v.originalAbs, v.virtualAbs)
          }))
        )
        for (const { v, wb } of wbs) {
          if (wb.changed)
            logger.info(`fix: ${v.originalRel} (${wb.lines} line(s))`)
          else if (wb.skipped)
            logger.warn(
              `fix: ${v.originalRel} skipped — fix 改变行数，M1 仅回写行数不变的 safe fix`
            )
        }
      }

      // 回映射（scanRel → storeRel）→ 按文件分组 → 读行索引生成 v1+v2 指纹
      // （缓存条目保存完整诊断含双指纹；contract@3 自动击穿旧 v2 缓存）
      const rawByStoreRel = new Map<string, NormalizedDiagnostic[]>()
      for (const d of normalizeDiagnostics(result.output, cwd)) {
        const storeRel = unitByScanRel.get(d.file)?.storeRel ?? d.file
        const list = rawByStoreRel.get(storeRel) ?? []
        list.push({ ...d, file: storeRel })
        rawByStoreRel.set(storeRel, list)
      }
      await Promise.all(
        misses.map(async (m) => {
          const raws = rawByStoreRel.get(m.storeRel)
          if (!raws || raws.length === 0) return
          const lineIndex = await lineIndexFor(m.storeRel)
          results.set(
            m.storeRel,
            toLintsightDiagnostics(raws, (d) => lineIndex.lineText(d.span.line))
          )
        })
      )

      // 缓存回写（R1）：只写 oxlint/M1 诊断（含无诊断的干净文件 → 空数组），
      // 引擎诊断不进缓存；--fix / 无缓存模式 key 为空自然跳过
      await Promise.all(
        misses.map((m) =>
          m.key
            ? writeCacheEntry(cacheCtx, m.key, results.get(m.storeRel) ?? [])
            : Promise.resolve()
        )
      )
    }

    // M2 引擎诊断每轮基于全量扫描单元重算（R1）：不缓存 → 降级恢复、全局图规则
    // 增量完整性与引擎配置/tsconfig/package.json 变更天然一致。
    const engineResult = await runEngine(
      units.map((u) => relOf(u.scanAbs)),
      {
        cwd,
        arch,
        tsPaths,
        logger,
        concurrency: opts.concurrency
      }
    )
    if (engineResult.degraded) {
      logger.warn('engine: M2 sidecar 降级（启动/协议失败），本轮为纯 M1 扫描')
    }
    degraded = engineResult.degraded

    // 合并 M1（缓存命中 + 本次扫描）与引擎诊断 → 双报消解（M2 §4.4）
    // → 确定性排序（M1-DR4）
    const merged = [...results.values()].flat()
    if (engineResult.diagnostics && engineResult.diagnostics.length > 0) {
      const engineRaw: (NormalizedDiagnostic & { pathEvents?: PathEvent[] })[] =
        []
      for (const ed of engineResult.diagnostics) {
        const storeRel = unitByScanRel.get(ed.file)?.storeRel ?? ed.file
        engineRaw.push({
          ruleId: ed.ruleId,
          severity: ed.severity,
          message: ed.message,
          file: storeRel,
          span: ed.span,
          // 契约 v2：taint 证据链透传（SARIF codeFlows/relatedLocations 消费）
          pathEvents: ed.pathEvents
        })
      }
      const engineLineIndexes = new Map<string, LineIndex>()
      const engineFiles = [...new Set(engineRaw.map((d) => d.file))]
      const engineIndexEntries = await Promise.all(
        engineFiles.map(
          async (file) => [file, await lineIndexFor(file)] as const
        )
      )
      for (const [file, index] of engineIndexEntries) {
        engineLineIndexes.set(file, index)
      }
      merged.push(
        ...toLintsightDiagnostics(
          engineRaw,
          (d) => engineLineIndexes.get(d.file)?.lineText(d.span.line) ?? ''
        )
      )
    }
    const diagnostics = sortDiagnostics(suppressSuperseded(merged))

    // O2 baseline 分类/过滤：在抑制消解 + 排序之后、summary/exit code 之前；
    // 缓存仍保存原始诊断（baseline 状态不进缓存键/条目）。
    const baselineActive =
      baselineData !== null || opts.updateBaseline !== undefined
    let reportedDiagnostics = diagnostics
    let newDiagnostics = diagnostics
    let existingDiagnostics: LintsightDiagnostic[] = []
    if (baselineActive) {
      const matched = baselineData
        ? matchBaseline(diagnostics, baselineData)
        : {
            newDiagnostics: diagnostics,
            existingDiagnostics: [] as LintsightDiagnostic[],
            existingFingerprints: new Set<string>()
          }
      const existingSet = matched.existingFingerprints
      const classified = diagnostics.map((d) => ({
        ...d,
        baselineStatus: existingSet.has(d.fingerprintV2)
          ? ('existing' as const)
          : ('new' as const)
      }))
      newDiagnostics = classified.filter((d) => d.baselineStatus === 'new')
      existingDiagnostics = classified.filter(
        (d) => d.baselineStatus === 'existing'
      )
      reportedDiagnostics = opts.includeSuppressed ? classified : newDiagnostics
    }

    const summary = {
      error: 0,
      warning: 0,
      info: 0,
      newError: 0,
      newWarning: 0,
      baselineSuppressed: existingDiagnostics.length
    }
    for (const d of reportedDiagnostics) {
      if (d.severity === 'error') summary.error++
      else if (d.severity === 'warning') summary.warning++
      else summary.info++
    }
    for (const d of newDiagnostics) {
      if (d.severity === 'error') summary.newError++
      else if (d.severity === 'warning') summary.newWarning++
    }

    let baselineInfo: BaselineInfo | undefined
    if (opts.updateBaseline !== undefined) {
      const target = path.resolve(cwd, opts.updateBaseline)
      try {
        const entries = await writeBaseline(target, diagnostics, {
          contractVersion: CONTRACT_VERSION,
          toolVersion: pkg.version
        })
        baselineInfo = {
          path: target,
          entries,
          suppressed: existingDiagnostics.length,
          updated: true
        }
      } catch (e) {
        return {
          exitCode: 2,
          report: null,
          error: `baseline 写入失败（${target}）: ${(e as Error).message}`
        }
      }
    }

    logger.info(
      `scanned ${scannedFiles} file(s) (cache: ${hits} hit / ${misses.length} miss), ${diagnostics.length} diagnostic(s)${
        baselineActive
          ? ` (new ${newDiagnostics.length}, baseline-suppressed ${existingDiagnostics.length})`
          : ''
      }`
    )

    const exitCode: 0 | 1 =
      opts.updateBaseline !== undefined
        ? 0 // 建 baseline 不阻断 CI（默认退出 0 + 提示）
        : summary.newError > 0
          ? 1
          : 0

    return {
      exitCode,
      degraded,
      ...(baselineInfo ? { baseline: baselineInfo } : {}),
      report: {
        contractVersion:
          reportedDiagnostics[0]?.contractVersion ?? CONTRACT_VERSION,
        files: units.length,
        summary,
        diagnostics: reportedDiagnostics
      }
    }
  } finally {
    // 就地临时文件清理：只删本次运行自己创建的（pid+序号隔离并发双跑，互不误删）
    await Promise.all(vues.map((v) => unlink(v.virtualAbs).catch(() => {})))
  }
}
