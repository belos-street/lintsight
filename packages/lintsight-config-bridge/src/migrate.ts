/**
 * lintsight migrate v0（FR-502 最小版，O8）：eslint.config.* / .eslintrc.json（静态文本）
 * → 规则等价映射报告 + 初版 lintsight.config.json。
 *
 * v0 边界（明确不做 / 不承诺）：
 * - 静态解析，不执行配置 JS（安全 + 不依赖用户项目 node_modules）；
 * - 只迁移 rules 顶层/嵌套对象字面量，无法求值的展开 `...preset.rules` 记 warning；
 * - 映射表为 v0 内置清单（常见 ESLint core / @typescript-eslint 规则 + 已知插件前缀），
 *   未命中项标 🔄/➖ 供人工确认，不臆造等价关系；
 * - 选项对象不自动转 JSON：带 options 的规则标 🔄 并只保留源规则信息（初版配置不写入）；
 * - 不做 files/ignores 作用域拆分（多条 config 对象中同名规则取最后出现值，并告警）。
 */
import type { LintsightConfig } from './index'

export type MigrateStatus = '✅ 直接映射' | '🔄 需手写' | '➖ 无对应'

export interface EslintRuleMapping {
  /** 源 ESLint 规则名 */
  source: string
  /** 目标 lintsight/oxlint 规则名；➖ 无对应时为 null */
  target: string | null
  severity: 'error' | 'warn' | 'off'
  status: MigrateStatus
  note: string
}

export interface EslintMigrationResult {
  mappings: EslintRuleMapping[]
  config: LintsightConfig
  warnings: string[]
}

interface ParsedRule {
  severity: 'error' | 'warn' | 'off'
  hasOptions: boolean
}

/** v0 内置映射表：常见 ESLint core 规则（oxlint 内置 core 规则集） */
const CORE_RULES = new Set([
  'no-unused-vars',
  'no-undef',
  'no-debugger',
  'eqeqeq',
  'no-var',
  'prefer-const',
  'no-console',
  'curly',
  'no-empty',
  'no-unreachable',
  'no-dupe-keys',
  'no-dupe-args',
  'no-dupe-class-members',
  'no-dupe-else-if',
  'no-redeclare',
  'no-shadow',
  'no-use-before-define',
  'no-constant-condition',
  'no-control-regex',
  'no-useless-escape',
  'no-prototype-builtins',
  'no-fallthrough',
  'no-self-assign',
  'no-self-compare',
  'no-unsafe-finally',
  'no-unused-private-class-members',
  'no-loss-of-precision',
  'require-await',
  'no-throw-literal',
  'getter-return',
  'valid-typeof',
  'use-isnan',
  'no-compare-neg-zero',
  'no-cond-assign',
  'no-const-assign',
  'no-extra-boolean-cast',
  'no-func-assign',
  'no-import-assign',
  'no-invalid-regexp',
  'no-obj-calls',
  'no-sparse-arrays',
  'no-unsafe-negation',
  'no-unexpected-multiline',
  'no-void',
  'no-with',
  'no-async-promise-executor',
  'no-await-in-loop',
  'no-bitwise',
  'no-caller',
  'no-case-declarations',
  'no-class-assign',
  'no-delete-var',
  'no-else-return',
  'no-empty-function',
  'no-empty-pattern',
  'no-eval',
  'no-extend-native',
  'no-extra-bind',
  'no-extra-label',
  'no-global-assign',
  'no-implicit-coercion',
  'no-implied-eval',
  'no-inner-declarations',
  'no-invalid-this',
  'no-label-var',
  'no-labels',
  'no-lone-blocks',
  'no-loop-func',
  'no-multi-assign',
  'no-new',
  'no-new-func',
  'no-new-wrappers',
  'no-octal',
  'no-octal-escape',
  'no-param-reassign',
  'no-proto',
  'no-regex-spaces',
  'no-sequences',
  'no-shadow-restricted-names',
  'no-undef-init',
  'no-unneeded-ternary',
  'no-unused-expressions',
  'no-unused-labels',
  'no-useless-call',
  'no-useless-catch',
  'no-useless-computed-key',
  'no-useless-concat',
  'no-useless-constructor',
  'no-useless-rename',
  'no-useless-return',
  'object-shorthand',
  'prefer-arrow-callback',
  'prefer-destructuring',
  'prefer-promise-reject-errors',
  'prefer-rest-params',
  'prefer-spread',
  'prefer-template',
  'semi',
  'symbol-description',
  'yoda'
])

/** v0 内置映射表：常见 @typescript-eslint 规则（oxlint `typescript/*` 插件） */
const TS_RULES = new Set([
  'no-unused-vars',
  'no-explicit-any',
  'no-non-null-assertion',
  'consistent-type-imports',
  'consistent-type-definitions',
  'no-empty-interface',
  'ban-ts-comment',
  'no-misused-promises',
  'no-floating-promises',
  'await-thenable',
  'no-unsafe-argument',
  'no-unsafe-assignment',
  'no-unsafe-call',
  'no-unsafe-member-access',
  'no-unsafe-return',
  'require-await',
  'no-require-imports',
  'no-namespace',
  'prefer-as-const',
  'no-inferrable-types',
  'triple-slash-reference',
  'no-this-alias',
  'no-var-requires',
  'prefer-for-of'
])

/** 已知 oxlint 插件前缀（非 typescript）：映射同名，但是否已 port/选项兼容需人工确认 */
const KNOWN_PLUGIN_PREFIXES = new Set([
  'react',
  'react-hooks',
  'import',
  'jsx-a11y',
  'promise',
  'node',
  'unicorn',
  'jest',
  'vitest',
  'nextjs',
  'vue',
  'jsdoc',
  'oxc'
])

// —— 轻量静态 JS/JSON 扫描（不执行用户配置） ——

function skipComment(text: string, i: number): number {
  if (text[i] === '/' && text[i + 1] === '/') {
    const nl = text.indexOf('\n', i + 2)
    return nl < 0 ? text.length : nl
  }
  if (text[i] === '/' && text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2)
    return end < 0 ? text.length : end + 2
  }
  return i
}

function skipTrivia(text: string, i: number): number {
  while (i < text.length) {
    if (/\s/.test(text[i] ?? '')) {
      i++
      continue
    }
    if (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const next = skipComment(text, i)
      if (next === i) break
      i = next
      continue
    }
    break
  }
  return i
}

function skipQuoted(text: string, i: number): number {
  const quote = text[i]
  i++
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === quote) return i + 1
    i++
  }
  return text.length
}

function skipBraced(text: string, openIndex: number): number {
  const open = text[openIndex]
  const close = open === '{' ? '}' : open === '[' ? ']' : ')'
  let depth = 0
  let i = openIndex
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      i = skipQuoted(text, i)
      continue
    }
    if (ch === '`') {
      i = skipTemplate(text, i)
      continue
    }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipComment(text, i)
      continue
    }
    if (ch === '/' && isRegexStart(text, i)) {
      i = skipRegex(text, i)
      continue
    }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return text.length
}

function skipTemplate(text: string, i: number): number {
  i++ // 跳过反引号
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '`') return i + 1
    if (text[i] === '$' && text[i + 1] === '{') {
      i = skipBraced(text, i + 1)
      continue
    }
    i++
  }
  return text.length
}

function isRegexStart(text: string, i: number): boolean {
  let j = i - 1
  while (j >= 0 && /\s/.test(text[j] ?? '')) j--
  if (j < 0) return true
  return '([{,:;=!?&|+-*%^~<>'.includes(text[j] ?? '')
}

function skipRegex(text: string, i: number): number {
  i++
  let inClass = false
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      i++
      while (i < text.length && /[a-z]/i.test(text[i] ?? '')) i++
      return i
    } else if (ch === '\n') return i
    i++
  }
  return i
}

function readStringLiteral(
  text: string,
  i: number
): { value: string; next: number } | null {
  const quote = text[i]
  if (quote !== "'" && quote !== '"') return null
  let value = ''
  let j = i + 1
  while (j < text.length) {
    const ch = text[j]
    if (ch === '\\') {
      const next = text[j + 1] ?? ''
      const map: Record<string, string> = {
        n: '\n',
        r: '\r',
        t: '\t',
        '\\': '\\',
        "'": "'",
        '"': '"'
      }
      value += map[next] ?? next
      j += 2
      continue
    }
    if (ch === quote) return { value, next: j + 1 }
    value += ch
    j++
  }
  return { value, next: text.length }
}

/** 在顶层（括号/字符串外）按分隔符切段 */
function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = []
  let start = 0
  let i = 0
  let depth = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      i = skipQuoted(text, i)
      continue
    }
    if (ch === '`') {
      i = skipTemplate(text, i)
      continue
    }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipComment(text, i)
      continue
    }
    if (ch === '/' && isRegexStart(text, i)) {
      i = skipRegex(text, i)
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}')
      depth = Math.max(0, depth - 1)
    if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
    i++
  }
  parts.push(text.slice(start))
  return parts
}

function parseSeverityText(
  raw: string
): { severity: 'error' | 'warn' | 'off'; hasOptions: boolean } | null {
  const s = raw.trim()
  if (!s) return null
  if (s.startsWith('[')) {
    const close = s.lastIndexOf(']')
    if (close < 0) return null
    const parts = splitTopLevel(s.slice(1, close), ',')
    if (parts.length === 0) return null
    const first = parseSeverityText(parts[0] ?? '')
    if (!first) return null
    return { severity: first.severity, hasOptions: parts.length > 1 }
  }
  if (s.startsWith("'") || s.startsWith('"')) {
    const lit = readStringLiteral(s, 0)
    if (!lit) return null
    const v = lit.value.toLowerCase()
    if (v === 'error') return { severity: 'error', hasOptions: false }
    if (v === 'warn' || v === 'warning')
      return { severity: 'warn', hasOptions: false }
    if (v === 'off') return { severity: 'off', hasOptions: false }
    return null
  }
  if (s === '2') return { severity: 'error', hasOptions: false }
  if (s === '1') return { severity: 'warn', hasOptions: false }
  if (s === '0') return { severity: 'off', hasOptions: false }
  return null
}

function parseRuleKey(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (s.startsWith("'") || s.startsWith('"')) {
    const lit = readStringLiteral(s, 0)
    if (!lit) return null
    const rest = s.slice(lit.next).trim()
    return rest.length === 0 ? lit.value : null
  }
  return /^[A-Za-z_$][\w$]*$/.test(s) ? s : null
}

function parseRulesInner(
  inner: string,
  rules: Map<string, ParsedRule>,
  warnings: string[]
): void {
  for (const part of splitTopLevel(inner, ',')) {
    const entry = part.slice(skipTrivia(part, 0)).trim()
    if (!entry) continue
    if (entry.startsWith('...')) {
      warnings.push(`跳过展开表达式：${entry.slice(0, 60)}（无法静态求值）`)
      continue
    }
    const colon = entry.indexOf(':')
    if (colon < 0) {
      warnings.push(`无法解析 rules 条目：${entry.slice(0, 60)}`)
      continue
    }
    const key = parseRuleKey(entry.slice(0, colon))
    if (!key) {
      warnings.push(`无法解析规则名：${entry.slice(0, colon).trim()}`)
      continue
    }
    const parsed = parseSeverityText(entry.slice(colon + 1))
    if (!parsed) {
      warnings.push(`规则 '${key}' 的 severity 不是静态字面量，已跳过`)
      continue
    }
    if (rules.has(key)) {
      warnings.push(
        `规则 '${key}' 多次出现，取最后出现值（v0 不拆 files 作用域）`
      )
    }
    rules.set(key, parsed)
  }
}

/** 扫描配置文本中的所有 `rules: { ... }`（含嵌套 config 对象；JSON 形态同样适用） */
function extractRules(text: string): {
  rules: Map<string, ParsedRule>
  warnings: string[]
} {
  const rules = new Map<string, ParsedRule>()
  const warnings: string[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = skipComment(text, i)
      continue
    }
    if (ch === "'" || ch === '"') {
      const lit = readStringLiteral(text, i)
      if (!lit) {
        i++
        continue
      }
      if (lit.value === 'rules') {
        const colon = skipTrivia(text, lit.next)
        if (text[colon] === ':') {
          const brace = skipTrivia(text, colon + 1)
          if (text[brace] === '{') {
            const end = skipBraced(text, brace)
            parseRulesInner(text.slice(brace + 1, end - 1), rules, warnings)
            i = end
            continue
          }
        }
      }
      i = lit.next
      continue
    }
    if (ch === '`') {
      i = skipTemplate(text, i)
      continue
    }
    if (/[A-Za-z_$]/.test(ch ?? '')) {
      let end = i + 1
      while (end < text.length && /[\w$]/.test(text[end] ?? '')) end++
      if (text.slice(i, end) === 'rules') {
        const colon = skipTrivia(text, end)
        if (text[colon] === ':') {
          const brace = skipTrivia(text, colon + 1)
          if (text[brace] === '{') {
            const blockEnd = skipBraced(text, brace)
            parseRulesInner(
              text.slice(brace + 1, blockEnd - 1),
              rules,
              warnings
            )
            i = blockEnd
            continue
          }
        }
      }
      i = end
      continue
    }
    i++
  }
  return { rules, warnings }
}

function mapRule(source: string, parsed: ParsedRule): EslintRuleMapping {
  const base = {
    source,
    severity: parsed.severity
  }
  if (source.startsWith('lintsight/')) {
    return {
      ...base,
      target: source,
      status: '✅ 直接映射',
      note: '自有规则，无需迁移'
    }
  }
  if (source.startsWith('@typescript-eslint/')) {
    const short = source.slice('@typescript-eslint/'.length)
    const target = `typescript/${short}`
    if (parsed.hasOptions) {
      return {
        ...base,
        target,
        status: '🔄 需手写',
        note: '已映射到 typescript/*，但 options 参数需人工迁移'
      }
    }
    if (TS_RULES.has(short)) {
      return {
        ...base,
        target,
        status: '✅ 直接映射',
        note: '映射到 oxlint typescript 插件同名规则（v0 映射表）'
      }
    }
    return {
      ...base,
      target,
      status: '🔄 需手写',
      note: '请确认 oxlint typescript 插件已实现该规则'
    }
  }
  const slash = source.indexOf('/')
  const coreName = source.startsWith('eslint/')
    ? source.slice('eslint/'.length)
    : slash < 0
      ? source
      : null
  if (coreName !== null) {
    if (!CORE_RULES.has(coreName)) {
      return {
        ...base,
        target: coreName,
        status: '🔄 需手写',
        note: '未在 v0 核心规则映射表，请确认 oxlint 是否支持该规则'
      }
    }
    if (parsed.hasOptions) {
      return {
        ...base,
        target: coreName,
        status: '🔄 需手写',
        note: '规则已映射，但 options 参数需人工迁移'
      }
    }
    return {
      ...base,
      target: coreName,
      status: '✅ 直接映射',
      note: 'oxlint 内置 core 规则（v0 映射表）'
    }
  }
  const prefix = source.slice(0, slash)
  if (KNOWN_PLUGIN_PREFIXES.has(prefix)) {
    return {
      ...base,
      target: source,
      status: '🔄 需手写',
      note: `映射到同名 oxlint 插件 ${prefix}/*，需确认规则已 port 且 options 兼容`
    }
  }
  return {
    ...base,
    target: null,
    status: '➖ 无对应',
    note: 'v0 无对应规则（自定义插件需改写为 lintsight 规则/JS Plugin 或禁用）'
  }
}

/** ESLint 配置文本 → 映射报告 + 初版 lintsight 配置（只写入 ✅ 直接映射项） */
export function migrateFromEslintConfig(text: string): EslintMigrationResult {
  const { rules, warnings } = extractRules(text)
  const mappings: EslintRuleMapping[] = []
  const rulesOut: Record<string, 'error' | 'warn' | 'off'> = {}
  for (const [source, parsed] of rules) {
    const row = mapRule(source, parsed)
    mappings.push(row)
    if (row.status === '✅ 直接映射' && row.target) {
      rulesOut[row.target] = parsed.severity
    }
  }
  return {
    mappings,
    config: { rules: rulesOut },
    warnings
  }
}

export function formatMigrationReport(
  result: EslintMigrationResult,
  sourceLabel?: string
): string {
  const counts: Record<string, number> = {
    '✅ 直接映射': 0,
    '🔄 需手写': 0,
    '➖ 无对应': 0
  }
  for (const m of result.mappings) counts[m.status]++
  const lines: string[] = []
  lines.push('ESLint → lintsight 迁移报告 (migrate v0)')
  if (sourceLabel) lines.push(`source: ${sourceLabel}`)
  lines.push(
    `规则映射：${result.mappings.length} 条（✅ ${counts['✅ 直接映射']} / 🔄 ${counts['🔄 需手写']} / ➖ ${counts['➖ 无对应']}）`
  )
  if (result.mappings.length > 0) {
    lines.push('')
    lines.push('| 源规则 | 目标规则 | 状态 | 说明 |')
    lines.push('| --- | --- | --- | --- |')
    for (const m of result.mappings) {
      lines.push(
        `| ${m.source} | ${m.target ?? '-'} | ${m.status} | ${m.note} |`
      )
    }
  }
  if (result.warnings.length > 0) {
    lines.push('')
    lines.push('警告：')
    for (const w of result.warnings) lines.push(`- ${w}`)
  }
  lines.push('')
  lines.push(
    `初版配置规则数：${Object.keys(result.config.rules ?? {}).length}（仅写入 ✅ 直接映射项）`
  )
  return lines.join('\n')
}
