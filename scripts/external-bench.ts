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
  countBy,
  nearLine,
  normalizeRelativePath,
  parseGithubRepo,
  parseSink,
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
const SCAN_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue'
])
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

async function listScanFiles(rootAbs: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        await walk(path.join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (!SCAN_EXTS.has(path.extname(entry.name))) continue
      out.push(path.join(dir, entry.name))
    }
  }
  await walk(rootAbs)
  return out.sort()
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

function rebaseDiagnostics(
  diagnostics: readonly DiagnosticLite[],
  rootAbs: string
): DiagnosticLite[] {
  return diagnostics.map((d) => {
    const abs = path.isAbsolute(d.file) ? d.file : path.resolve(ROOT, d.file)
    return {
      ...d,
      file: path.relative(rootAbs, abs).split(path.sep).join('/')
    }
  })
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
  const byClass: Record<
    string,
    {
      available: number
      selected: number
      scanned: number
      sinkNearHits: number
      sinkExactHits: number
      mappedRuleNearHits: number
      mappedRuleFileHits: number
      unavailable: number
      noFiles: number
    }
  > = {}
  for (const c of cases) {
    byClass[c.className] ??= {
      available: 0,
      selected: 0,
      scanned: 0,
      sinkNearHits: 0,
      sinkExactHits: 0,
      mappedRuleNearHits: 0,
      mappedRuleFileHits: 0,
      unavailable: 0,
      noFiles: 0
    }
    byClass[c.className].available++
  }
  const caseReports: Record<string, unknown>[] = []
  for (const c of selected) {
    byClass[c.className].selected++
    let status = 'miss'
    let diags: DiagnosticLite[] = []
    let reason: string | undefined
    try {
      const pkgRoot = await ensureNpmPackage(c.pkg, c.version)
      const files = await listScanFiles(pkgRoot)
      if (files.length === 0) {
        status = 'no-files'
        byClass[c.className].noFiles++
      } else {
        const raw = await scanFiles(files)
        diags = rebaseDiagnostics(raw, pkgRoot)
        byClass[c.className].scanned++
        const sinkFile = c.sink.file
        const sinkDiags = diags.filter((d) => d.file === sinkFile)
        const sinkNear = sinkDiags.some((d) =>
          nearLine(d.line, c.sink.line, SINK_LINE_TOLERANCE)
        )
        const sinkExact = sinkDiags.some((d) => d.line === c.sink.line)
        const mappedNear = sinkDiags.some(
          (d) =>
            c.rules.includes(d.ruleId) &&
            nearLine(d.line, c.sink.line, SINK_LINE_TOLERANCE)
        )
        const mappedFile = sinkDiags.some((d) => c.rules.includes(d.ruleId))
        if (sinkNear) byClass[c.className].sinkNearHits++
        if (sinkExact) byClass[c.className].sinkExactHits++
        if (mappedNear) byClass[c.className].mappedRuleNearHits++
        if (mappedFile) byClass[c.className].mappedRuleFileHits++
        if (mappedNear || sinkNear) status = mappedNear ? 'hit-mapped' : 'hit-location'
      }
    } catch (e) {
      status = 'unavailable'
      reason = e instanceof Error ? e.message : String(e)
      byClass[c.className].unavailable++
    }
    caseReports.push({
      id: c.id,
      className: c.className,
      dirName: c.dirName,
      package: c.pkg,
      version: c.version,
      sink: c.sink,
      mappedRules: c.rules,
      status,
      ...(reason ? { reason } : {}),
      diagnosticCount: diags.length,
      relevant: diags
        .filter((d) => d.file === c.sink.file || c.rules.includes(d.ruleId))
        .slice(0, 8)
    })
  }
  const total = Object.values(byClass).reduce(
    (acc, s) => ({
      available: acc.available + s.available,
      selected: acc.selected + s.selected,
      scanned: acc.scanned + s.scanned,
      sinkNearHits: acc.sinkNearHits + s.sinkNearHits,
      sinkExactHits: acc.sinkExactHits + s.sinkExactHits,
      mappedRuleNearHits: acc.mappedRuleNearHits + s.mappedRuleNearHits,
      mappedRuleFileHits: acc.mappedRuleFileHits + s.mappedRuleFileHits,
      unavailable: acc.unavailable + s.unavailable,
      noFiles: acc.noFiles + s.noFiles
    }),
    {
      available: 0,
      selected: 0,
      scanned: 0,
      sinkNearHits: 0,
      sinkExactHits: 0,
      mappedRuleNearHits: 0,
      mappedRuleFileHits: 0,
      unavailable: 0,
      noFiles: 0
    }
  )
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
    preScanned: 0,
    preSinkNearHits: 0,
    preMappedNearHits: 0,
    preMappedFileHits: 0,
    preUnavailable: 0,
    preUnsupported: 0,
    postScanned: 0,
    postNearHits: 0,
    postMappedNearHits: 0
  }
  const byGroup: Record<
    string,
    {
      selected: number
      preScanned: number
      preSinkNearHits: number
      preMappedNearHits: number
      preUnavailable: number
      postScanned: number
      postNearHits: number
    }
  > = {}
  for (const c of selected) {
    byGroup[c.group] ??= {
      selected: 0,
      preScanned: 0,
      preSinkNearHits: 0,
      preMappedNearHits: 0,
      preUnavailable: 0,
      postScanned: 0,
      postNearHits: 0
    }
    const bucket = byGroup[c.group]
    bucket.selected++
    const cacheKey = safeCacheName(c.cve)
    const preRoot = path.join(CACHE_ROOT, 'ossf-src', cacheKey)
    let preDiags: DiagnosticLite[] = []
    let status = 'miss'
    let reason: string | undefined
    const ext = path.extname(c.file).toLowerCase()
    if (!SCAN_EXTS.has(ext)) {
      status = 'unsupported'
      totals.preUnsupported++
    } else {
      try {
        await fetchRawFile(c, c.preCommit, preRoot)
        const target = path.join(preRoot, c.file)
        const raw = await scanFiles([target])
        preDiags = rebaseDiagnostics(raw, preRoot)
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
        if (near) {
          totals.preSinkNearHits++
          bucket.preSinkNearHits++
        }
        if (mappedNear) {
          totals.preMappedNearHits++
          bucket.preMappedNearHits++
        }
        if (mappedFile) totals.preMappedFileHits++
        if (mappedNear || near) status = mappedNear ? 'hit-mapped' : 'hit-location'
      } catch (e) {
        status = 'unavailable'
        reason = e instanceof Error ? e.message : String(e)
        totals.preUnavailable++
        bucket.preUnavailable++
      }
    }
    let postReport: Record<string, unknown> | undefined
    if (c.postCommit) {
      const postRoot = path.join(CACHE_ROOT, 'ossf-post', cacheKey)
      try {
        await fetchRawFile(c, c.postCommit, postRoot)
        const target = path.join(postRoot, c.file)
        const raw = await scanFiles([target])
        const postDiags = rebaseDiagnostics(raw, postRoot)
        totals.postScanned++
        bucket.postScanned++
        const sinkDiags = postDiags.filter((d) => d.file === c.file)
        const near = sinkDiags.some((d) =>
          nearLine(d.line, c.line, SINK_LINE_TOLERANCE)
        )
        const mappedNear = sinkDiags.some(
          (d) =>
            c.rules.includes(d.ruleId) &&
            nearLine(d.line, c.line, SINK_LINE_TOLERANCE)
        )
        if (near) {
          totals.postNearHits++
          bucket.postNearHits++
        }
        if (mappedNear) totals.postMappedNearHits++
        postReport = {
          scanned: true,
          nearHit: near,
          mappedNearHit: mappedNear,
          diagnosticCount: postDiags.length
        }
      } catch (e) {
        postReport = {
          scanned: false,
          error: e instanceof Error ? e.message : String(e)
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
  const files: string[] = []
  for (const bug of selected) {
    files.push(...(await listScanFiles(bug.dir)))
  }
  const uniqueFiles = [...new Set(files)].sort()
  const diags = await scanFiles(uniqueFiles)
  const relDiags = rebaseDiagnostics(diags, suiteRoot)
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
  const files: string[] = []
  for (const rootAbs of roots) {
    if (existsSync(rootAbs)) files.push(...(await listScanFiles(rootAbs)))
  }
  const uniqueFiles = [...new Set(files)].sort()
  const diags = await scanFiles(uniqueFiles)
  const relDiags = rebaseDiagnostics(diags, suiteRoot)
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
      unavailable: number
    }
    return `selected=${t.selected} scanned=${t.scanned} sinkNearHits=${t.sinkNearHits} mappedRuleNearHits=${t.mappedRuleNearHits} unavailable=${t.unavailable}`
  }
  if (report.suite === 'ossf-cve') {
    const t = report.totals as {
      selected: number
      preScanned: number
      preSinkNearHits: number
      preMappedNearHits: number
      preUnavailable: number
      postScanned: number
      postNearHits: number
    }
    return `selected=${t.selected} preScanned=${t.preScanned} preSinkNearHits=${t.preSinkNearHits} preMappedNearHits=${t.preMappedNearHits} preUnavailable=${t.preUnavailable} postScanned=${t.postScanned} postNearHits=${t.postNearHits}`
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
