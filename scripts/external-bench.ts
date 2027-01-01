/**
 * 外部测试集运行器（与普通 PR CI 隔离，仅手动/定时工作流或本地显式运行）：
 * - secbench：按 sink 元数据从 npm 拉取受影响版本 tarball，扫描并对比 sink 位置/规则命中；
 * - ossf-cve：按 CVE prePatch/postPatch commit 拉取目标文件，对比 weakness 行号命中；
 * - bugjs：扫描 BugsJS 的 buggy/fixed 变更源码快照（解析/诊断 smoke 指标）；
 * - codeql-js / semgrep-rules：扫描其 JS/TS 测试夹具源码（解析/诊断 smoke 指标）。
 *
 * 用法：
 *   bun run external:bench -- --suite secbench,ossf-cve --limit 20
 *   bun run external:bench -- --limit 0 --out dist/external-bench/report.json
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registry } from '../packages/lintsight-diagnostic/src/registry'
import { runPipeline } from '../packages/lintsight-cli/src/pipeline'
import {
  BENCH_SCAN_EXTS,
  classifyOssfPostHit,
  countBy,
  isScannableFile,
  mapLinesThroughDiff,
  nearLine,
  normalizeRelativePath,
  parseGithubRepo,
  parseSink,
  resolveSinkFile,
  rulesForOssfWeakness,
  rulesForSecBenchClass,
  stratifiedSample
} from './external-bench-lib'
import {
  EXTERNAL_ROOT,
  parseSuiteList,
  readExternalManifest
} from './external-bench-sync'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CACHE_ROOT = path.join(EXTERNAL_ROOT, '.cache')
const BENCH_CONFIG = path.join(CACHE_ROOT, 'lintsight-bench.config.json')
const SINK_LINE_TOLERANCE = 3

interface DiagnosticLite {
  ruleId: string
  severity: string
  file: string
  line: number
  column: number
  message: string
}

interface BaseReport {
  suite: string
  commit: string
  description?: string
  elapsedMs: number
}

interface WalkFile {
  abs: string
  rel: string
}

function readOption(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1]
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1)
  }
  return undefined
}

async function ensureBenchConfig(): Promise<void> {
  await mkdir(CACHE_ROOT, { recursive: true })
  const rules: Record<string, string> = {}
  for (const entry of registry) {
    if (entry.owner !== 'lintsight-js') continue
    rules[entry.ruleId] = entry.defaultSeverity === 'warning' ? 'warn' : 'error'
  }
  await writeFile(
    BENCH_CONFIG,
    `${JSON.stringify(
      {
        rules,
        ignore: [],
        ignoreGenerated: false,
        useGitignore: false
      },
      null,
      2
    )}\n`
  )
}

async function readHead(abs: string, bytes = 256): Promise<string> {
  try {
    return await Bun.file(abs).slice(0, bytes).text()
  } catch {
    return ''
  }
}

async function listAllFiles(
  rootAbs: string,
  excludeDirs: ReadonlySet<string> = new Set(['node_modules', '.git'])
): Promise<WalkFile[]> {
  const out: WalkFile[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name)) continue
        await walk(path.join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      const abs = path.join(dir, entry.name)
      out.push({
        abs,
        rel: path.relative(rootAbs, abs).split(path.sep).join('/')
      })
    }
  }
  await walk(rootAbs)
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

async function listScannableFiles(
  rootAbs: string,
  excludeDirs: ReadonlySet<string> = new Set(['node_modules', '.git'])
): Promise<WalkFile[]> {
  const all = await listAllFiles(rootAbs, excludeDirs)
  const out: WalkFile[] = []
  for (const f of all) {
    const ext = path.extname(f.rel).toLowerCase()
    if (BENCH_SCAN_EXTS.has(ext)) {
      out.push(f)
      continue
    }
    if (ext !== '') continue
    if (isScannableFile(f.rel, await readHead(f.abs))) out.push(f)
  }
  return out
}

function toLiteDiagnostics(
  diagnostics: readonly {
    ruleId: string
    severity: string
    file: string
    span: { line: number; column: number }
    message: string
  }[]
): DiagnosticLite[] {
  return diagnostics.map((d) => ({
    ruleId: d.ruleId,
    severity: d.severity,
    file: d.file,
    line: d.span.line,
    column: d.span.column,
    message: d.message
  }))
}

async function scanFiles(files: string[]): Promise<DiagnosticLite[]> {
  if (files.length === 0) return []
  const result = await runPipeline(files, {
    cwd: ROOT,
    config: BENCH_CONFIG,
    cache: false,
    logLevel: 'error'
  })
  if (!result.report) {
    throw new Error(`scan failed: ${result.error ?? 'unknown error'}`)
  }
  return toLiteDiagnostics(result.report.diagnostics)
}

/** 以 rootAbs 为基准回映射诊断路径；无扩展名 JS 脚本复制为临时 .js 交给 pipeline */
async function scanRootFiles(
  entries: readonly WalkFile[],
  rootAbs: string
): Promise<DiagnosticLite[]> {
  const tmpDir = path.join(CACHE_ROOT, 'scan-tmp')
  const tmpMap = new Map<string, string>()
  const scanPaths: string[] = []
  for (const e of entries) {
    const ext = path.extname(e.abs).toLowerCase()
    if (BENCH_SCAN_EXTS.has(ext)) {
      scanPaths.push(e.abs)
      continue
    }
    if (ext === '' && isScannableFile(e.rel, await readHead(e.abs))) {
      await mkdir(tmpDir, { recursive: true })
      const tmpAbs = path.join(
        tmpDir,
        `${String(Bun.hash(e.abs)).replace(/[^a-zA-Z0-9_-]/g, '_')}.js`
      )
      await writeFile(tmpAbs, await Bun.file(e.abs).text())
      tmpMap.set(path.resolve(tmpAbs), e.rel)
      scanPaths.push(tmpAbs)
    }
  }
  const raw = await scanFiles(scanPaths)
  const rootResolved = path.resolve(rootAbs)
  return raw.map((d) => {
    const abs = path.isAbsolute(d.file)
      ? path.resolve(d.file)
      : path.resolve(ROOT, d.file)
    const tempRel = tmpMap.get(abs)
    return {
      ...d,
      file:
        tempRel ??
        path.relative(rootResolved, abs).split(path.sep).join('/')
    }
  })
}

function parseErrorCount(diags: readonly DiagnosticLite[]): number {
  return diags.filter(
    (d) => d.ruleId === 'internal/parse-error' || /parse-error/i.test(d.ruleId)
  ).length
}

function diagnosticsByRule(
  diags: readonly DiagnosticLite[]
): Record<string, number> {
  return countBy(diags, (d) => d.ruleId)
}

/** 用系统 curl 下载（Bun fetch 在部分环境 TLS 证书链失败；curl 兼容系统信任配置） */
async function curlBytes(url: string): Promise<Uint8Array> {
  const proc = Bun.spawn(
    ['curl', '-fsSL', '--max-time', '30', '-A', 'lintsight-external-bench', url],
    { stdout: 'pipe', stderr: 'pipe' }
  )
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  if (code !== 0) {
    throw new Error(`curl 失败（exit=${code}）: ${err.slice(0, 200)}`)
  }
  return new Uint8Array(out)
}

async function curlText(url: string): Promise<string> {
  return new TextDecoder().decode(await curlBytes(url))
}

function safeCacheName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._@+-]+/g, '_')
}

// —— SecBench.js ——

interface SecBenchCase {
  id: string
  className: string
  dirName: string
  pkg: string
  version: string
  sink: { file: string; line: number; column: number }
  rules: string[]
}

interface SecBenchStats {
  available: number
  selected: number
  scanned: number
  sinkNearHits: number
  sinkExactHits: number
  mappedRuleNearHits: number
  mappedRuleFileHits: number
  noiseOnlyHits: number
  miss: number
  sinkMissing: number
  sinkPathRemapped: number
  unavailable: number
  noFiles: number
}

function emptySecBenchStats(): SecBenchStats {
  return {
    available: 0,
    selected: 0,
    scanned: 0,
    sinkNearHits: 0,
    sinkExactHits: 0,
    mappedRuleNearHits: 0,
    mappedRuleFileHits: 0,
    noiseOnlyHits: 0,
    miss: 0,
    sinkMissing: 0,
    sinkPathRemapped: 0,
    unavailable: 0,
    noFiles: 0
  }
}

async function ensureNpmPackage(
  pkg: string,
  version: string
): Promise<string> {
  const pkgRoot = path.join(
    CACHE_ROOT,
    'secbench-pkgs',
    `${safeCacheName(pkg)}@${safeCacheName(version)}`
  )
  const extracted = path.join(pkgRoot, 'package')
  const ready = path.join(pkgRoot, '.ready')
  if (existsSync(ready) && existsSync(extracted)) return extracted
  await rm(pkgRoot, { recursive: true, force: true })
  await mkdir(pkgRoot, { recursive: true })
  let meta: { dist?: { tarball?: unknown } } | null = null
  const urls = [
    `https://registry.npmjs.org/${pkg}/${encodeURIComponent(version)}`,
    `https://registry.npmjs.org/${pkg.replace('/', '%2f')}/${encodeURIComponent(version)}`,
    `https://registry.npmmirror.com/${pkg}/${encodeURIComponent(version)}`,
    `https://registry.npmmirror.com/${pkg.replace('/', '%2f')}/${encodeURIComponent(version)}`
  ]
  let lastErr: unknown = null
  for (const url of urls) {
    try {
      meta = JSON.parse(await curlText(url)) as {
        dist?: { tarball?: unknown }
      }
      lastErr = null
      break
    } catch (e) {
      lastErr = e
    }
  }
  if (lastErr || !meta) throw lastErr ?? new Error('npm metadata 拉取失败')
  const tarball = meta.dist?.tarball
  if (typeof tarball !== 'string') throw new Error('npm metadata 缺少 dist.tarball')
  const bytes = await curlBytes(tarball)
  const tgz = path.join(pkgRoot, 'package.tgz')
  await writeFile(tgz, bytes)
  const proc = Bun.spawn(['tar', '-xzf', tgz, '-C', pkgRoot], {
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const [stderr, code] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited
  ])
  if (code !== 0) {
    throw new Error(`tar 解包失败: ${stderr.slice(0, 200)}`)
  }
  await rm(tgz, { force: true })
  const root = existsSync(extracted) ? extracted : pkgRoot
  if (!existsSync(root)) throw new Error('tarball 解包后缺少 package 根目录')
  await writeFile(ready, 'ok\n')
  return root
}

async function runSecBench(limit: number): Promise<{
  report: BaseReport & Record<string, unknown>
}> {
  const started = Date.now()
  const suiteRoot = path.join(EXTERNAL_ROOT, 'secbench')
  if (!existsSync(suiteRoot)) {
    throw new Error('缺少 benchmarks/external/secbench，请先运行 bun run external:sync')
  }
  const classes = [
    'prototype-pollution',
    'path-traversal',
    'redos',
    'command-injection',
    'code-injection'
  ]
  const cases: SecBenchCase[] = []
  let skippedMetadata = 0
  for (const cls of classes) {
    const clsDir = path.join(suiteRoot, cls)
    if (!existsSync(clsDir)) continue
    const entries = await readdir(clsDir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      let meta: {
        id?: string
        dependencies?: Record<string, unknown>
        sink?: string
      }
      try {
        meta = JSON.parse(
          await readFile(path.join(clsDir, entry.name, 'package.json'), 'utf8')
        )
      } catch {
        skippedMetadata++
        continue
      }
      const depEntries = Object.entries(meta.dependencies ?? {}).filter(
        ([, v]) => typeof v === 'string'
      )
      const [pkg, version] = depEntries[0] ?? []
      const sink = parseSink(meta.sink)
      if (!pkg || typeof version !== 'string' || !sink) {
        skippedMetadata++
        continue
      }
      cases.push({
        id: meta.id ?? '',
        className: cls,
        dirName: entry.name,
        pkg,
        version,
        sink,
        rules: rulesForSecBenchClass(cls)
      })
    }
  }
  const selected = stratifiedSample(cases, limit, (c) => c.className)
  const byClass: Record<string, SecBenchStats> = {}
  for (const c of cases) {
    byClass[c.className] ??= emptySecBenchStats()
    byClass[c.className].available++
  }
  const caseReports: Record<string, unknown>[] = []
  const pkgScanCache = new Map<string, Promise<DiagnosticLite[]>>()
  for (const c of selected) {
    byClass[c.className] ??= emptySecBenchStats()
    const stats = byClass[c.className]
    stats.selected++
    let status = 'miss'
    let diags: DiagnosticLite[] = []
    let reason: string | undefined
    let resolvedSinkFile: string | undefined
    let sinkFile: string | undefined
    try {
      const pkgRoot = await ensureNpmPackage(c.pkg, c.version)
      const allFiles = await listAllFiles(
        pkgRoot,
        new Set(['node_modules', '.git', 'coverage', '.nyc_output'])
      )
      if (allFiles.length === 0) {
        status = 'no-files'
        stats.noFiles++
      } else {
        const resolved = resolveSinkFile(
          c.sink.file,
          allFiles.map((f) => f.rel)
        )
        if (!resolved) {
          // sink 路径与发布包布局不一致（元数据问题），不计入扫描分母
          status = 'sink-file-missing'
          stats.sinkMissing++
        } else {
          sinkFile = resolved.file
          if (!resolved.exact) {
            resolvedSinkFile = resolved.file
            stats.sinkPathRemapped++
          }
          const scannable: WalkFile[] = []
          for (const f of allFiles) {
            const ext = path.extname(f.rel).toLowerCase()
            if (BENCH_SCAN_EXTS.has(ext)) {
              scannable.push(f)
            } else if (
              ext === '' &&
              isScannableFile(f.rel, await readHead(f.abs))
            ) {
              scannable.push(f)
            }
          }
          if (scannable.length === 0) {
            status = 'no-files'
            stats.noFiles++
          } else {
            stats.scanned++
            const pkgKey = `${c.pkg}@${c.version}`
            let scanPromise = pkgScanCache.get(pkgKey)
            if (!scanPromise) {
              scanPromise = scanRootFiles(scannable, pkgRoot)
              pkgScanCache.set(pkgKey, scanPromise)
            }
            diags = await scanPromise
            const sinkDiags = diags.filter((d) => d.file === sinkFile)
            const near = sinkDiags.some((d) =>
              nearLine(d.line, c.sink.line, SINK_LINE_TOLERANCE)
            )
            const exact = sinkDiags.some((d) => d.line === c.sink.line)
            const mappedNear = sinkDiags.some(
              (d) =>
                c.rules.includes(d.ruleId) &&
                nearLine(d.line, c.sink.line, SINK_LINE_TOLERANCE)
            )
            const mappedFile = sinkDiags.some((d) =>
              c.rules.includes(d.ruleId)
            )
            if (near) stats.sinkNearHits++
            if (exact) stats.sinkExactHits++
            if (mappedNear) stats.mappedRuleNearHits++
            if (mappedFile) stats.mappedRuleFileHits++
            if (mappedNear) status = 'hit-mapped'
            else if (near) {
              // 同位置只有无关 lint 噪音：不算命中
              status = 'noise-only'
              stats.noiseOnlyHits++
            } else {
              status = 'miss'
              stats.miss++
            }
          }
        }
      }
    } catch (e) {
      status = 'unavailable'
      reason = e instanceof Error ? e.message : String(e)
      stats.unavailable++
    }
    caseReports.push({
      id: c.id,
      className: c.className,
      dirName: c.dirName,
      package: c.pkg,
      version: c.version,
      sink: c.sink,
      ...(resolvedSinkFile ? { resolvedSinkFile } : {}),
      mappedRules: c.rules,
      status,
      ...(reason ? { reason } : {}),
      diagnosticCount: diags.length,
      relevant: diags
        .filter(
          (d) =>
            (sinkFile && d.file === sinkFile) ||
            c.rules.includes(d.ruleId)
        )
        .slice(0, 8)
    })
  }
  const keys: (keyof SecBenchStats)[] = [
    'available',
    'selected',
    'scanned',
    'sinkNearHits',
    'sinkExactHits',
    'mappedRuleNearHits',
    'mappedRuleFileHits',
    'noiseOnlyHits',
    'miss',
    'sinkMissing',
    'sinkPathRemapped',
    'unavailable',
    'noFiles'
  ]
  const total = emptySecBenchStats()
  for (const s of Object.values(byClass)) {
    for (const k of keys) total[k] += s[k]
  }
  return {
    report: {
      suite: 'secbench',
      commit: '',
      elapsedMs: Date.now() - started,
      skippedMetadata,
      byClass,
      totals: total,
      cases: caseReports
    }
  }
}

// —— OpenSSF CVE Benchmark ——

interface OssfCase {
  cve: string
  repo: { owner: string; name: string }
  preCommit: string
  postCommit?: string
  file: string
  line: number
  explanation: string
  cwes: string[]
  rules: string[]
  group: string
  sampleGroup: string
}

interface OssfBucket {
  selected: number
  preScanned: number
  preMappedScanned: number
  preMappedNearHits: number
  preNoiseOnlyHits: number
  preUnavailable: number
  preUnsupported: number
  postScanned: number
  postSkippedUnchanged: number
  postMappedNearHits: number
  postNoiseNearHits: number
}

function emptyOssfBucket(): OssfBucket {
  return {
    selected: 0,
    preScanned: 0,
    preMappedScanned: 0,
    preMappedNearHits: 0,
    preNoiseOnlyHits: 0,
    preUnavailable: 0,
    preUnsupported: 0,
    postScanned: 0,
    postSkippedUnchanged: 0,
    postMappedNearHits: 0,
    postNoiseNearHits: 0
  }
}

async function fetchRawFile(
  c: OssfCase,
  commit: string,
  destRoot: string
): Promise<string> {
  const dest = path.join(destRoot, c.file)
  if (existsSync(dest)) return dest
  const url = `https://raw.githubusercontent.com/${c.repo.owner}/${c.repo.name}/${commit}/${c.file
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`
  const text = await curlText(url)
  await mkdir(path.dirname(dest), { recursive: true })
  await writeFile(dest, text)
  return dest
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

async function runOssf(limit: number): Promise<{
  report: BaseReport & Record<string, unknown>
}> {
  const started = Date.now()
  const cvesDir = path.join(EXTERNAL_ROOT, 'ossf-cve', 'CVEs')
  if (!existsSync(cvesDir)) {
    throw new Error('缺少 benchmarks/external/ossf-cve，请先运行 bun run external:sync')
  }
  const files = (await readdir(cvesDir))
    .filter((f) => f.endsWith('.json'))
    .sort()
  const cases: OssfCase[] = []
  for (const fn of files) {
    let meta: {
      CVE?: string
      repository?: string
      prePatch?: {
        commit?: string
        weaknesses?: {
          location?: { file?: string; line?: number }
          explanation?: string
        }[]
      }
      postPatch?: { commit?: string }
      CWEs?: string[]
    }
    try {
      meta = JSON.parse(await readFile(path.join(cvesDir, fn), 'utf8'))
    } catch {
      continue
    }
    const repo = parseGithubRepo(meta.repository ?? '')
    const preCommit = meta.prePatch?.commit
    const cve = meta.CVE ?? fn.replace(/\.json$/, '')
    if (!repo || !preCommit) continue
    const cwes = meta.CWEs ?? []
    const weaknesses = meta.prePatch?.weaknesses ?? []
    weaknesses.forEach((w, idx) => {
      const file = w.location?.file
      const line = w.location?.line
      if (!file || typeof line !== 'number') return
      const explanation = w.explanation ?? ''
      const rules = rulesForOssfWeakness(explanation, cwes)
      cases.push({
        cve: `${cve}#${idx}`,
        repo,
        preCommit,
        ...(meta.postPatch?.commit ? { postCommit: meta.postPatch.commit } : {}),
        file: normalizeRelativePath(file),
        line,
        explanation,
        cwes,
        rules,
        group: rules[0] ?? cwes[0] ?? 'unmapped',
        sampleGroup: explanation || cwes[0] || 'unmapped'
      })
    })
  }
  const selected = stratifiedSample(cases, limit, (c) => c.sampleGroup)
  const caseReports: Record<string, unknown>[] = []
  const totals = {
    available: cases.length,
    selected: selected.length,
    mappedCases: cases.filter((c) => c.rules.length > 0).length,
    unmappedCases: cases.filter((c) => c.rules.length === 0).length,
    preScanned: 0,
    preMappedScanned: 0,
    preSinkNearHits: 0,
    preMappedNearHits: 0,
    preMappedFileHits: 0,
    preNoiseOnlyHits: 0,
    preUnmapped: 0,
    preUnavailable: 0,
    preUnsupported: 0,
    postScanned: 0,
    postSkippedUnchanged: 0,
    postSkippedUnmapped: 0,
    postUnavailable: 0,
    postMappedNearHits: 0,
    postNoiseNearHits: 0,
    postTrueFpHits: 0,
    postGuardUnrecognizedHits: 0,
    postResidualRiskHits: 0,
    postSyntaxBanExpectedHits: 0,
    postUnclassifiedHits: 0
  }
  const byGroup: Record<string, OssfBucket> = {}
  for (const c of selected) {
    byGroup[c.group] ??= emptyOssfBucket()
    const bucket = byGroup[c.group]
    bucket.selected++
    const cacheKey = safeCacheName(c.cve)
    const preRoot = path.join(CACHE_ROOT, 'ossf-src', cacheKey)
    let preDiags: DiagnosticLite[] = []
    let status = 'miss'
    let reason: string | undefined
    let preText: string | null = null
    let preUnavailable = false
    const preExt = path.extname(c.file).toLowerCase()
    if (preExt !== '' && !BENCH_SCAN_EXTS.has(preExt)) {
      status = 'unsupported'
      totals.preUnsupported++
      bucket.preUnsupported++
    } else {
      try {
        const target = await fetchRawFile(c, c.preCommit, preRoot)
        const text = await readFile(target, 'utf8')
        if (
          preExt === '' &&
          !isScannableFile(c.file, text)
        ) {
          status = 'unsupported'
          totals.preUnsupported++
          bucket.preUnsupported++
        } else {
          preText = text
          preDiags = await scanRootFiles(
            [{ abs: target, rel: c.file }],
            preRoot
          )
          totals.preScanned++
          bucket.preScanned++
          const sinkDiags = preDiags.filter((d) => d.file === c.file)
          const near = sinkDiags.some((d) =>
            nearLine(d.line, c.line, SINK_LINE_TOLERANCE)
          )
          const mappedNear = sinkDiags.some(
            (d) =>
              c.rules.includes(d.ruleId) &&
              nearLine(d.line, c.line, SINK_LINE_TOLERANCE)
          )
          const mappedFile = sinkDiags.some((d) => c.rules.includes(d.ruleId))
          if (near) totals.preSinkNearHits++
          if (mappedFile) totals.preMappedFileHits++
          if (c.rules.length === 0) {
            totals.preUnmapped++
            status = 'unmapped'
          } else {
            totals.preMappedScanned++
            bucket.preMappedScanned++
            if (mappedNear) {
              totals.preMappedNearHits++
              bucket.preMappedNearHits++
              status = 'hit-mapped'
            } else if (near) {
              totals.preNoiseOnlyHits++
              bucket.preNoiseOnlyHits++
              status = 'noise-only'
            } else {
              status = 'miss'
            }
          }
        }
      } catch (e) {
        status = 'unavailable'
        reason = e instanceof Error ? e.message : String(e)
        totals.preUnavailable++
        bucket.preUnavailable++
        preUnavailable = true
      }
    }
    let postReport: Record<string, unknown> | undefined
    if (c.postCommit) {
      if (c.rules.length === 0) {
        totals.postSkippedUnmapped++
        postReport = { scanned: false, skipped: 'unmapped' }
      } else if (preUnavailable || preText === null) {
        postReport = { scanned: false, skipped: 'pre-unavailable' }
      } else {
        const postRoot = path.join(CACHE_ROOT, 'ossf-post', cacheKey)
        try {
          const postTarget = await fetchRawFile(c, c.postCommit, postRoot)
          const postText = await readFile(postTarget, 'utf8')
          if (
            normalizeNewlines(postText) === normalizeNewlines(preText)
          ) {
            // 修复 commit 未改动目标文件：无效探针，不计入修复后命中
            totals.postSkippedUnchanged++
            bucket.postSkippedUnchanged++
            postReport = {
              scanned: false,
              skipped: 'unchanged',
              changed: false
            }
          } else {
            const postDiags = await scanRootFiles(
              [{ abs: postTarget, rel: c.file }],
              postRoot
            )
            totals.postScanned++
            bucket.postScanned++
            const lineMap = mapLinesThroughDiff(preText, postText)
            const mappedLine = lineMap.map[c.line] ?? 0
            let mappedNear = false
            let noiseNear = false
            if (mappedLine > 0) {
              const sinkDiags = postDiags.filter((d) => d.file === c.file)
              mappedNear = sinkDiags.some(
                (d) =>
                  c.rules.includes(d.ruleId) &&
                  nearLine(d.line, mappedLine, SINK_LINE_TOLERANCE)
              )
              noiseNear =
                !mappedNear &&
                sinkDiags.some((d) =>
                  nearLine(d.line, mappedLine, SINK_LINE_TOLERANCE)
                )
              if (mappedNear) {
                totals.postMappedNearHits++
                bucket.postMappedNearHits++
              }
              if (noiseNear) {
                totals.postNoiseNearHits++
                bucket.postNoiseNearHits++
              }
            }
            postReport = {
              scanned: true,
              changed: true,
              mappedLine,
              lineShift: mappedLine > 0 ? mappedLine - c.line : 0,
              mappedNearHit: mappedNear,
              noiseNearHit: noiseNear,
              diagnosticCount: postDiags.length
            }
            if (mappedNear) {
              const cls = classifyOssfPostHit(c.cve)
              postReport.classification = cls.classification
              if (cls.note) postReport.classificationNote = cls.note
              if (cls.classification === 'true-fp') totals.postTrueFpHits++
              else if (cls.classification === 'guard-unrecognized')
                totals.postGuardUnrecognizedHits++
              else if (cls.classification === 'residual-risk')
                totals.postResidualRiskHits++
              else if (cls.classification === 'syntax-ban-expected')
                totals.postSyntaxBanExpectedHits++
              else totals.postUnclassifiedHits++
            }
          }
        } catch (e) {
          totals.postUnavailable++
          postReport = {
            scanned: false,
            error: e instanceof Error ? e.message : String(e)
          }
        }
      }
    }
    caseReports.push({
      cve: c.cve,
      file: c.file,
      line: c.line,
      explanation: c.explanation,
      cwes: c.cwes,
      mappedRules: c.rules,
      status,
      ...(reason ? { reason } : {}),
      diagnosticCount: preDiags.length,
      relevant: preDiags
        .filter((d) => d.file === c.file || c.rules.includes(d.ruleId))
        .slice(0, 8),
      ...(postReport ? { post: postReport } : {})
    })
  }
  return {
    report: {
      suite: 'ossf-cve',
      commit: '',
      elapsedMs: Date.now() - started,
      totals,
      byGroup,
      cases: caseReports
    }
  }
}

// —— BugsJS ——

async function runBugjs(limit: number): Promise<{
  report: BaseReport & Record<string, unknown>
}> {
  const started = Date.now()
  const suiteRoot = path.join(EXTERNAL_ROOT, 'bugjs')
  if (!existsSync(suiteRoot)) {
    throw new Error('缺少 benchmarks/external/bugjs，请先运行 bun run external:sync')
  }
  const projectDirs = (await readdir(suiteRoot, { withFileTypes: true }))
    .filter(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith('.') &&
        e.name !== 'Projects' &&
        e.name !== 'work'
    )
    .map((e) => e.name)
    .sort()
  const bugs: { project: string; bugId: string; dir: string }[] = []
  for (const project of projectDirs) {
    const dir = path.join(suiteRoot, project)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (!e.isDirectory() || !/-\d+$/.test(e.name)) continue
      bugs.push({ project, bugId: `${project}/${e.name}`, dir: path.join(dir, e.name) })
    }
  }
  const selected = stratifiedSample(bugs, limit, (b) => b.project)
  const filesByAbs = new Map<string, WalkFile>()
  for (const bug of selected) {
    for (const f of await listScannableFiles(bug.dir)) {
      filesByAbs.set(f.abs, {
        abs: f.abs,
        rel: path.relative(suiteRoot, f.abs).split(path.sep).join('/')
      })
    }
  }
  const uniqueFiles = [...filesByAbs.values()].sort((a, b) =>
    a.rel.localeCompare(b.rel)
  )
  const relDiags = await scanRootFiles(uniqueFiles, suiteRoot)
  const byProject = countBy(relDiags, (d) => d.file.split('/')[0] ?? 'unknown')
  return {
    report: {
      suite: 'bugjs',
      commit: '',
      elapsedMs: Date.now() - started,
      availableBugs: bugs.length,
      selectedBugs: selected.length,
      filesInput: uniqueFiles.length,
      diagnostics: relDiags.length,
      parseErrors: parseErrorCount(relDiags),
      byRule: diagnosticsByRule(relDiags),
      byProject,
      bugIds: selected.map((b) => b.bugId).slice(0, 200)
    }
  }
}

// —— CodeQL / Semgrep fixture suites ——

async function runFixtureSuite(
  suite: 'codeql-js' | 'semgrep-rules'
): Promise<{ report: BaseReport & Record<string, unknown> }> {
  const started = Date.now()
  const suiteRoot = path.join(EXTERNAL_ROOT, suite)
  if (!existsSync(suiteRoot)) {
    throw new Error(`缺少 benchmarks/external/${suite}，请先运行 bun run external:sync`)
  }
  const roots =
    suite === 'codeql-js'
      ? [path.join(suiteRoot, 'javascript', 'ql', 'test')]
      : [path.join(suiteRoot, 'javascript'), path.join(suiteRoot, 'typescript')]
  const filesByAbs = new Map<string, WalkFile>()
  for (const rootAbs of roots) {
    if (!existsSync(rootAbs)) continue
    for (const f of await listScannableFiles(rootAbs)) {
      filesByAbs.set(f.abs, {
        abs: f.abs,
        rel: path.relative(suiteRoot, f.abs).split(path.sep).join('/')
      })
    }
  }
  const uniqueFiles = [...filesByAbs.values()].sort((a, b) =>
    a.rel.localeCompare(b.rel)
  )
  const relDiags = await scanRootFiles(uniqueFiles, suiteRoot)
  return {
    report: {
      suite,
      commit: '',
      elapsedMs: Date.now() - started,
      filesInput: uniqueFiles.length,
      diagnostics: relDiags.length,
      parseErrors: parseErrorCount(relDiags),
      byRule: diagnosticsByRule(relDiags)
    }
  }
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const manifest = await readExternalManifest()
  const allSuites = manifest.datasets.map((d) => d.name)
  const suiteOpt = readOption(argv, '--suite') ?? readOption(argv, '--suites')
  const suites = parseSuiteList(suiteOpt, allSuites)
  const limitRaw = readOption(argv, '--limit') ?? '20'
  const limit = Number(limitRaw)
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`--limit 期望非负整数，得到 '${limitRaw}'`)
  }
  const out = path.resolve(
    ROOT,
    readOption(argv, '--out') ?? 'dist/external-bench/report.json'
  )
  await ensureBenchConfig()
  const reports: Record<string, unknown> = {}
  for (const suite of suites) {
    const dataset = manifest.datasets.find((d) => d.name === suite)!
    if (!existsSync(path.join(EXTERNAL_ROOT, suite))) {
      throw new Error(
        `缺少 benchmarks/external/${suite}，请先运行 bun run external:sync`
      )
    }
    let result: { report: BaseReport & Record<string, unknown> }
    if (dataset.runner === 'secbench') result = await runSecBench(limit)
    else if (dataset.runner === 'ossf') result = await runOssf(limit)
    else if (dataset.runner === 'bugjs') result = await runBugjs(limit)
    else if (dataset.runner === 'codeql') result = await runFixtureSuite('codeql-js')
    else if (dataset.runner === 'semgrep') result = await runFixtureSuite('semgrep-rules')
    else throw new Error(`未知 runner: ${dataset.runner}`)
    result.report.commit = dataset.commit
    result.report.description = dataset.description
    reports[suite] = result.report
    console.log(
      `external-bench: ${suite} done (${result.report.elapsedMs}ms) → ${summarize(result.report)}`
    )
  }
  await mkdir(path.dirname(out), { recursive: true })
  await writeFile(
    out,
    `${JSON.stringify(
      {
        version: 1,
        suites: reports
      },
      null,
      2
    )}\n`
  )
  console.log(`external-bench: report → ${path.relative(ROOT, out)}`)
}

function summarize(report: BaseReport & Record<string, unknown>): string {
  if (report.suite === 'secbench') {
    const t = report.totals as {
      selected: number
      scanned: number
      sinkNearHits: number
      mappedRuleNearHits: number
      noiseOnlyHits: number
      miss: number
      sinkMissing: number
      unavailable: number
      noFiles: number
    }
    return `selected=${t.selected} scanned=${t.scanned} mappedRuleNearHits=${t.mappedRuleNearHits} noiseOnly=${t.noiseOnlyHits} miss=${t.miss} sinkMissing=${t.sinkMissing} unavailable=${t.unavailable} noFiles=${t.noFiles}`
  }
  if (report.suite === 'ossf-cve') {
    const t = report.totals as {
      selected: number
      preScanned: number
      preMappedScanned: number
      preMappedNearHits: number
      preNoiseOnlyHits: number
      preUnmapped: number
      preUnavailable: number
      preUnsupported: number
      postScanned: number
      postSkippedUnchanged: number
      postMappedNearHits: number
      postNoiseNearHits: number
      postTrueFpHits: number
      postGuardUnrecognizedHits: number
      postResidualRiskHits: number
      postSyntaxBanExpectedHits: number
      postUnclassifiedHits: number
    }
    return `selected=${t.selected} preScanned=${t.preScanned} preMappedScanned=${t.preMappedScanned} preMappedNearHits=${t.preMappedNearHits} preNoiseOnly=${t.preNoiseOnlyHits} preUnmapped=${t.preUnmapped} preUnavailable=${t.preUnavailable} preUnsupported=${t.preUnsupported} postScanned=${t.postScanned} postSkippedUnchanged=${t.postSkippedUnchanged} postMappedNearHits=${t.postMappedNearHits} postNoiseNearHits=${t.postNoiseNearHits} postClass[fp=${t.postTrueFpHits} guard=${t.postGuardUnrecognizedHits} residual=${t.postResidualRiskHits} syntax=${t.postSyntaxBanExpectedHits} unclassified=${t.postUnclassifiedHits}]`
  }
  if (report.suite === 'bugjs') {
    return `bugs=${report.selectedBugs}/${report.availableBugs} files=${report.filesInput} diagnostics=${report.diagnostics} parseErrors=${report.parseErrors}`
  }
  return `files=${report.filesInput} diagnostics=${report.diagnostics} parseErrors=${report.parseErrors}`
}

if (import.meta.main) {
  await main().catch((e) => {
    console.error(
      `external-bench FAILED — ${e instanceof Error ? e.message : String(e)}`
    )
    process.exit(2)
  })
}
