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
  if (/prototype/.test(e) || cweNumbers.has('1321')) {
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
    /code injection|arbitrary code|dynamic code|unsafe deserialization|eval/.test(
      e
    ) ||
    cweNumbers.has('94') ||
    cweNumbers.has('95')
  ) {
    add(
      'lintsight-engine/no-code-injection',
      'lintsight-engine/no-eval',
      'lintsight/no-vm-dynamic-code',
      'lintsight/no-eval'
    )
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
