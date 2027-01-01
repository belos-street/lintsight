/** 外部测试集 runner 纯函数（可单测）：采样、路径/规则映射与 sink 解析 */

export function stratifiedSample<T>(
  items: readonly T[],
  limit: number,
  groupOf: (item: T) => string
): T[] {
  const sorted = [...items].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b))
  )
  if (limit <= 0 || sorted.length <= limit) return sorted
  const groups = new Map<string, T[]>()
  for (const item of sorted) {
    const key = groupOf(item)
    const list = groups.get(key) ?? []
    list.push(item)
    groups.set(key, list)
  }
  const keys = [...groups.keys()].sort()
  const out: T[] = []
  let idx = 0
  while (out.length < limit) {
    let progressed = false
    for (const key of keys) {
      const list = groups.get(key)!
      if (idx < list.length) {
        out.push(list[idx])
        progressed = true
        if (out.length >= limit) break
      }
    }
    if (!progressed) break
    idx++
  }
  return out
}

export function parseSink(
  raw: unknown
): { file: string; line: number; column: number } | null {
  if (typeof raw !== 'string') return null
  const m = /^\s*(.+?):(\d+)(?::(\d+))?\s*$/.exec(raw)
  if (!m) return null
  return {
    file: normalizeRelativePath(m[1]),
    line: Number(m[2]),
    column: Number(m[3] ?? 1)
  }
}

export function normalizeRelativePath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
}

export const BENCH_SCAN_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue'
])

/** 扫描面判据：常规 JS/TS 扩展名，或无扩展名但 shebang 指向 JS 运行时（Node bin 脚本） */
export function isScannableFile(
  relPath: string,
  head?: string
): boolean {
  const lower = relPath.toLowerCase()
  const base = lower.split('/').pop() ?? lower
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot) : ''
  if (BENCH_SCAN_EXTS.has(ext)) return true
  if (ext !== '') return false
  if (!head) return false
  const first = head.split(/\r?\n/, 1)[0] ?? ''
  return /^#!.*\b(?:node|nodejs|bun|deno)\b/.test(first)
}

export interface SinkResolution {
  file: string
  exact: boolean
  ambiguous: boolean
}

/** npm 发布包布局可能与元数据 sink 路径不一致：精确 → 路径后缀 → 唯一/最短 basename 回退 */
export function resolveSinkFile(
  sinkFile: string,
  files: readonly string[]
): SinkResolution | null {
  const target = normalizeRelativePath(sinkFile)
  const normalized = files.map((f) => normalizeRelativePath(f))
  const exactIdx = normalized.indexOf(target)
  if (exactIdx >= 0) {
    return { file: files[exactIdx], exact: true, ambiguous: false }
  }
  const pick = (matches: number[]): SinkResolution => {
    const nonAux = matches.filter(
      (i) =>
        !/^(?:test|tests|example|examples|coverage|benchmark|benchmarks|node_modules)\//.test(
          normalizeRelativePath(files[i])
        )
    )
    const pool = nonAux.length > 0 ? nonAux : matches
    const sorted = [...pool].sort((a, b) => {
      const fa = files[a]
      const fb = files[b]
      return fa.length - fb.length || fa.localeCompare(fb)
    })
    return {
      file: files[sorted[0]],
      exact: false,
      ambiguous: pool.length > 1
    }
  }
  const suffixMatches: number[] = []
  const base = target.split('/').pop() ?? target
  const baseMatches: number[] = []
  for (let i = 0; i < normalized.length; i++) {
    const f = normalized[i]
    if (f.endsWith(`/${target}`)) suffixMatches.push(i)
    if ((f.split('/').pop() ?? f) === base) baseMatches.push(i)
  }
  if (suffixMatches.length > 0) return pick(suffixMatches)
  if (baseMatches.length > 0) return pick(baseMatches)
  return null
}

export interface LineMapResult {
  changed: boolean
  /** map[preLine 1-based] = postLine 1-based；0 = 该行在新版本被删除 */
  map: number[]
}

/**
 * 行级 diff 映射（OSSF postPatch 探针）：共同前后缀 O(n)，中间变化区用 LCS
 * 映射未变行；修改行映射到新版本对应替换区，删除行映射为 0。
 */
export function mapLinesThroughDiff(
  preText: string,
  postText: string
): LineMapResult {
  const a = preText.split('\n')
  const b = postText.split('\n')
  const map = new Array<number>(a.length + 1).fill(0)
  if (preText === postText) {
    for (let i = 1; i <= a.length; i++) map[i] = i
    return { changed: false, map }
  }
  let prefix = 0
  while (
    prefix < a.length &&
    prefix < b.length &&
    a[prefix] === b[prefix]
  ) {
    map[prefix + 1] = prefix + 1
    prefix++
  }
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    map[a.length - suffix] = b.length - suffix
    suffix++
  }
  const aStart = prefix
  const aEnd = a.length - suffix // exclusive
  const bStart = prefix
  const bEnd = b.length - suffix // exclusive
  const A = a.slice(aStart, aEnd)
  const B = b.slice(bStart, bEnd)
  const n = A.length
  const m = B.length
  if (n === 0) return { changed: true, map }
  if (m === 0) {
    // 中间整段删除：映射保持 0，供探针跳过
    return { changed: true, map }
  }
  const MAX_CELLS = 4_000_000
  if (n * m > MAX_CELLS) {
    // 超大差异兜底：按同偏移映射到新文件行范围
    for (let i = 0; i < n; i++) {
      const postLine = aStart + i + 1
      map[aStart + i + 1] = postLine <= b.length ? postLine : 0
    }
    return { changed: true, map }
  }
  const stride = m + 1
  const dp = new Uint32Array((n + 1) * (m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const cur = i * stride + j
      if (A[i] === B[j]) dp[cur] = dp[(i + 1) * stride + j + 1] + 1
      else
        dp[cur] = Math.max(
          dp[(i + 1) * stride + j],
          dp[i * stride + j + 1]
        )
    }
  }
  const matches: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      matches.push([i, j])
      i++
      j++
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      i++
    } else {
      j++
    }
  }
  matches.push([n, m]) // 哨兵
  let prevI = -1
  let prevJ = -1
  for (const [mi, mj] of matches) {
    for (let ai = prevI + 1; ai < mi; ai++) {
      const avail = mj - prevJ - 1
      if (avail <= 0) {
        map[aStart + ai + 1] = 0
        continue
      }
      const off = ai - (prevI + 1)
      const bj = prevJ + 1 + Math.min(off, avail - 1)
      map[aStart + ai + 1] = bStart + bj + 1
    }
    if (mi < n) {
      map[aStart + mi + 1] = bStart + mj + 1
    }
    prevI = mi
    prevJ = mj
  }
  return { changed: true, map }
}

const SECBENCH_RULES: Record<string, string[]> = {
  'prototype-pollution': [
    'lintsight-engine/no-prototype-pollution-merge',
    'lintsight/no-prototype-pollution-syntax'
  ],
  'path-traversal': [
    'lintsight-engine/no-path-traversal',
    'lintsight/no-non-literal-fs-filename'
  ],
  'command-injection': [
    'lintsight-engine/no-command-injection',
    'lintsight/no-child-process-nonliteral'
  ],
  'code-injection': [
    'lintsight-engine/no-code-injection',
    'lintsight-engine/no-eval',
    'lintsight/no-vm-dynamic-code',
    'lintsight/no-eval'
  ],
  redos: ['lintsight/no-unsafe-regex']
}

export function rulesForSecBenchClass(className: string): string[] {
  return SECBENCH_RULES[className] ?? []
}

/** OpenSSF CVE weakness 文本/CWE → lintsight 规则（用于定位；无映射时仍记录位置命中） */
export function rulesForOssfWeakness(
  explanation: string,
  cwes: readonly string[] = []
): string[] {
  const e = explanation.toLowerCase()
  const out = new Set<string>()
  const add = (...rules: string[]) => rules.forEach((r) => out.add(r))
  const cweNumbers = new Set(
    cwes
      .map((c) => /cwe-?0*(\d+)/i.exec(c)?.[1])
      .filter((n): n is string => Boolean(n))
  )
  if (
    /path|directory|zip slip|file write|file read/.test(e) ||
    cweNumbers.has('22') ||
    cweNumbers.has('23')
  ) {
    add(
      'lintsight-engine/no-path-traversal',
      'lintsight/no-non-literal-fs-filename'
    )
  }
  if (
    /prototype|remote property injection/.test(e) ||
    cweNumbers.has('1321') ||
    cweNumbers.has('250') ||
    cweNumbers.has('400')
  ) {
    add(
      'lintsight-engine/no-prototype-pollution-merge',
      'lintsight/no-prototype-pollution-syntax'
    )
  }
  if (
    /shell command|command injection|uncontrolled command/.test(e) ||
    cweNumbers.has('78')
  ) {
    add(
      'lintsight-engine/no-command-injection',
      'lintsight/no-child-process-nonliteral'
    )
  }
  if (
    /regular expression|redos|polynomial|inefficient regular/.test(e) ||
    cweNumbers.has('1333')
  ) {
    add('lintsight/no-unsafe-regex')
  }
  if (
    /code injection|arbitrary code|dynamic code|unsafe deserialization|remote code execution|deserializ|eval/.test(
      e
    ) ||
    cweNumbers.has('94') ||
    cweNumbers.has('95') ||
    cweNumbers.has('502')
  ) {
    add(
      'lintsight-engine/no-code-injection',
      'lintsight-engine/no-eval',
      'lintsight/no-vm-dynamic-code',
      'lintsight/no-eval'
    )
  }
  if (
    /insecure random|math\.random|biased random/.test(e) ||
    cweNumbers.has('338')
  ) {
    add('lintsight/no-math-random-secret')
  }
  if (
    /cross-site scripting|xss|html|dom text|jquery plugin/.test(e) ||
    cweNumbers.has('79')
  ) {
    add(
      'lintsight-engine/no-html-injection',
      'lintsight/no-innerhtml-assignment'
    )
  }
  if (
    /database query|sql/.test(e) ||
    cweNumbers.has('89')
  ) {
    add('lintsight/no-sql-concat')
  }
  if (/ssrf|server-side request/.test(e) || cweNumbers.has('918')) {
    add('lintsight-engine/no-ssrf')
  }
  if (/open redirect|url scheme/.test(e) || cweNumbers.has('601')) {
    add('lintsight-engine/no-open-redirect')
  }
  if (/credential|hardcoded|secret/.test(e) || cweNumbers.has('798')) {
    add('lintsight/no-hardcoded-credentials')
  }
  return [...out]
}

export function nearLine(
  diagLine: number,
  targetLine: number,
  tolerance = 3
): boolean {
  return Math.abs(diagLine - targetLine) <= tolerance
}

export function parseGithubRepo(
  repoUrl: string
): { owner: string; name: string } | null {
  const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
    repoUrl.trim()
  )
  if (!m) return null
  return { owner: m[1], name: m[2] }
}

export function countBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const item of items) {
    const k = keyOf(item)
    out[k] = (out[k] ?? 0) + 1
  }
  return Object.fromEntries(
    Object.entries(out).sort(([a], [b]) => a.localeCompare(b))
  )
}

export type OssfPostClassification =
  | 'true-fp'
  | 'guard-unrecognized'
  | 'residual-risk'
  | 'syntax-ban-expected'
  | 'unclassified'

export interface OssfPostClassificationResult {
  classification: OssfPostClassification
  note?: string
}

/**
 * OSSF postPatch 命中人工分流标注（P0-3）：
 * - syntax-ban-expected：no-eval 等语法禁止规则在动态代码仍存在时的预期命中，单列不与 sanitizer-aware 误报混算；
 * - residual-risk：修复后仍保留可被利用形态，不应降噪；
 * - guard-unrecognized：已有显式校验/消毒但 JS 语法启发式未识别（跨文件 helper / 数值/转义 sanitizer）；
 * - true-fp：确认规则误报，应修规则；
 * - unclassified：新命中需人工补标注。
 */
export const OSSF_POST_CLASSIFICATIONS: Record<
  string,
  { classification: OssfPostClassification; note: string }
> = {
  'CVE-2017-1001004#0': {
    classification: 'syntax-ban-expected',
    note: '运行时仍使用 new Function 构造器；no-eval 语法禁止口径'
  },
  'CVE-2017-16029#0': {
    classification: 'residual-risk',
    note: 'postPatch 仅单次 replace 去除 ../，未做基目录 containment'
  },
  'CVE-2017-16034#0': {
    classification: 'guard-unrecognized',
    note: 'pid 经 parseInt 数值化后拼接 exec（数值 sanitizer 未建模）'
  },
  'CVE-2017-16226#0': {
    classification: 'syntax-ban-expected',
    note: '表达式求值库仍用 Function 构造器；no-eval 语法禁止口径'
  },
  'CVE-2017-5954#0': {
    classification: 'syntax-ban-expected',
    note: '默认分支走 sanitize，但 new Function 语法仍在'
  },
  'CVE-2018-16479#0': {
    classification: 'residual-risk',
    note: '仅循环剥离 /../，无基目录 containment 校验'
  },
  'CVE-2018-16485#0': {
    classification: 'guard-unrecognized',
    note: 'utils.allowPath 跨文件 helper 在单文件扫描中不可见'
  },
  'CVE-2018-3713#0': {
    classification: 'guard-unrecognized',
    note: 'getFileNameFromUrl 跨文件 helper 在单文件扫描中不可见'
  },
  'CVE-2018-3733#0': {
    classification: 'residual-risk',
    note: 'cleanUrl 循环去除 .. 不是显式 containment，路径拼接触发'
  },
  'CVE-2018-7651#0': {
    classification: 'residual-risk',
    note: '修复后正则仍含嵌套量词 (\\?[...]*)*'
  },
  'CVE-2019-10061#0': {
    classification: 'guard-unrecognized',
    note: 'flag/opencv 为常量/env 拼接，静态值未跟踪'
  },
  'CVE-2019-10777#0': {
    classification: 'guard-unrecognized',
    note: 'FunctionName 经 regex 白名单校验，zip 参数来自内部列表'
  },
  'CVE-2019-5413#0': {
    classification: 'syntax-ban-expected',
    note: '模板格式化仍使用 new Function；no-eval 语法禁止口径'
  },
  'CVE-2020-4059#0': {
    classification: 'guard-unrecognized',
    note: 'escapeQuotes 转义引号后拼接 git 命令（转义 sanitizer 未识别）'
  },
  'CVE-2021-23344#0': {
    classification: 'syntax-ban-expected',
    note: '新增 /eval/ 检查仍保留 new Function 动态构造'
  }
}

export function classifyOssfPostHit(cve: string): OssfPostClassificationResult {
  const entry = OSSF_POST_CLASSIFICATIONS[cve]
  if (entry) return { classification: entry.classification, note: entry.note }
  return {
    classification: 'unclassified',
    note: '未人工分流的新 postPatch 命中，需补充标注或规则修复'
  }
}
