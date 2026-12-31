/**
 * lintsight migrate v1（FR-502 / O8）：eslint.config.* / .eslintrc.json（静态文本）
 * → 规则等价映射报告 + 初版 lintsight.config.json。
 *
 * 能力与边界：
 * - 静态解析，不执行配置 JS（安全 + 不依赖用户项目 node_modules）；
 * - 对象字面量/JSONC：rule options 对象字面量静态转 JSON（无法静态转换标 🔄 + 原因）；
 * - `files` 作用域 → overrides；`ignores`/`ignorePatterns` → config.ignore；
 * - 本地 `extends` 与本地 import/require 默认导出 preset 静态展开（对象 spread 合并保留作用域）；
 * - 映射表内置常见 ESLint core / @typescript-eslint 规则 + 已知插件前缀，未命中项标 🔄/➖；
 * - 不执行/静态求值任意 JS 表达式；外部包 preset、动态 spread 记 warning 跳过。
 */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { parseJsonc } from './jsonc'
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

export interface MigrateOptions {
  cwd?: string
  filePath?: string
  readFile?: (absPath: string) => string | null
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

/** 解析 `\` 起的 JS 转义（字符串/模板共用）：支持常见转义、\xHH、\uHHHH/\u{...}、续行与 legacy octal */
function readEscapeSequence(
  text: string,
  i: number
): { value: string; next: number } | null {
  if (text[i] !== '\\') return null
  if (i + 1 >= text.length) return null
  const ch = text[i + 1]
  if (ch === '\r') {
    return { value: '', next: text[i + 2] === '\n' ? i + 3 : i + 2 }
  }
  if (ch === '\n') return { value: '', next: i + 2 }
  const simple: Record<string, string> = {
    n: '\n',
    r: '\r',
    t: '\t',
    b: '\b',
    f: '\f',
    v: '\v',
    '0': '\0',
    '\\': '\\',
    "'": "'",
    '"': '"',
    '`': '`'
  }
  if (Object.prototype.hasOwnProperty.call(simple, ch)) {
    if (ch === '0' && /[0-9]/.test(text[i + 2] ?? '')) {
      return readOctalEscape(text, i + 1)
    }
    return { value: simple[ch], next: i + 2 }
  }
  if (ch === 'x') {
    const hex = text.slice(i + 2, i + 4)
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null
    return {
      value: String.fromCharCode(parseInt(hex, 16)),
      next: i + 4
    }
  }
  if (ch === 'u') {
    if (text[i + 2] === '{') {
      const close = text.indexOf('}', i + 3)
      if (close < 0) return null
      const hex = text.slice(i + 3, close)
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null
      const cp = parseInt(hex, 16)
      if (cp > 0x10ffff) return null
      return { value: String.fromCodePoint(cp), next: close + 1 }
    }
    const hex = text.slice(i + 2, i + 6)
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
    return {
      value: String.fromCharCode(parseInt(hex, 16)),
      next: i + 6
    }
  }
  if (/[1-7]/.test(ch)) return readOctalEscape(text, i + 1)
  // JS 非严格字符串身份转义：\a → a
  return { value: ch, next: i + 2 }
}

function readOctalEscape(
  text: string,
  start: number
): { value: string; next: number } | null {
  let j = start
  let digits = ''
  while (j < text.length && digits.length < 3 && /[0-7]/.test(text[j] ?? '')) {
    digits += text[j]
    j++
  }
  const code = parseInt(digits, 8)
  if (code > 0xff) return null
  return { value: String.fromCharCode(code), next: j }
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
      const esc = readEscapeSequence(text, j)
      if (!esc) return null
      value += esc.value
      j = esc.next
      continue
    }
    if (ch === quote) return { value, next: j + 1 }
    if (ch === '\n' || ch === '\r') return null
    value += ch
    j++
  }
  return null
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

interface ParsedRule {
  severity: 'error' | 'warn' | 'off'
  hasOptions: boolean
  options?: unknown
  optionsError?: string
}

interface ConfigEntry {
  files?: string[]
  ignores?: string[]
  rules: Map<string, ParsedRule>
  label?: string
}

interface ImportInfo {
  specifier: string
  abs: string | null
}

interface ParseContext {
  cwd: string
  filePath: string
  readFile: (absPath: string) => string | null
  warnings: string[]
  importCache: Map<string, ConfigEntry[]>
  stack: Set<string>
  imports: Map<string, ImportInfo>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseSeverityAtom(raw: string): 'error' | 'warn' | 'off' | null {
  const start = skipTrivia(raw, 0)
  const s = raw.slice(start)
  if (!s) return null
  if (s.startsWith("'") || s.startsWith('"')) {
    const lit = readStringLiteral(raw, start)
    if (!lit || skipTrivia(raw, lit.next) !== raw.length) return null
    const v = lit.value.toLowerCase()
    if (v === 'error') return 'error'
    if (v === 'warn' || v === 'warning') return 'warn'
    if (v === 'off') return 'off'
    return null
  }
  const m = /^(2|1|0)(?=\s|$|\/\/|\/\*)/.exec(s)
  if (!m) return null
  const end = start + m[1].length
  if (skipTrivia(raw, end) !== raw.length) return null
  return m[1] === '2' ? 'error' : m[1] === '1' ? 'warn' : 'off'
}

type LiteralResult = { ok: true; value: unknown } | { ok: false; error: string }

function literalError(reason: string): LiteralResult {
  return { ok: false, error: reason }
}

function parseTemplateLiteral(raw: string, start: number): LiteralResult {
  let i = start + 1
  let value = ''
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '\\') {
      const esc = readEscapeSequence(raw, i)
      if (!esc) return literalError('模板字符串转义非法')
      value += esc.value
      i = esc.next
      continue
    }
    if (ch === '$' && raw[i + 1] === '{') {
      return literalError('模板字符串插值不可静态转换')
    }
    if (ch === '`') {
      if (skipTrivia(raw, i + 1) !== raw.length) {
        return literalError('字面量后存在多余内容')
      }
      return { ok: true, value }
    }
    value += ch
    i++
  }
  return literalError('未闭合模板字符串')
}

function indexOfTopLevelColon(text: string): number {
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
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ':' && depth === 0) return i
    i++
  }
  return -1
}

function parseLiteralExpression(raw: string): LiteralResult {
  const start = skipTrivia(raw, 0)
  if (start >= raw.length) return literalError('空字面量')
  const ch = raw[start]
  if (ch === "'" || ch === '"') {
    const lit = readStringLiteral(raw, start)
    if (!lit) return literalError('非法字符串字面量')
    if (skipTrivia(raw, lit.next) !== raw.length) {
      return literalError('字面量后存在多余内容')
    }
    return { ok: true, value: lit.value }
  }
  if (ch === '`') return parseTemplateLiteral(raw, start)
  if (ch === '{' || ch === '[') {
    const end = skipBraced(raw, start)
    const close = ch === '{' ? '}' : ']'
    if (end <= start + 1 || raw[end - 1] !== close) {
      return literalError('括号未闭合')
    }
    if (skipTrivia(raw, end) !== raw.length) {
      return literalError('字面量后存在多余内容')
    }
    const inner = raw.slice(start + 1, end - 1)
    const parts = splitTopLevel(inner, ',')
    if (ch === '[') {
      const arr: unknown[] = []
      for (const part of parts) {
        if (!part.slice(skipTrivia(part, 0)).trim()) continue
        const r = parseLiteralExpression(part)
        if (!r.ok) return r
        arr.push(r.value)
      }
      return { ok: true, value: arr }
    }
    const obj: Record<string, unknown> = {}
    for (const part of parts) {
      const entryStart = skipTrivia(part, 0)
      const entry = part.slice(entryStart)
      if (!entry.trim()) continue
      if (entry.startsWith('...')) {
        return literalError('对象展开不可静态转换')
      }
      const colon = indexOfTopLevelColon(entry)
      if (colon < 0) return literalError('对象条目缺少冒号')
      const keyRaw = entry.slice(0, colon).trim()
      let key: string | null = null
      if (keyRaw.startsWith("'") || keyRaw.startsWith('"')) {
        const lit = readStringLiteral(keyRaw, 0)
        key = lit ? lit.value : null
      } else if (/^[A-Za-z_$][\w$]*$/.test(keyRaw)) {
        key = keyRaw
      }
      if (key === null) return literalError('对象键不是静态字面量')
      const val = parseLiteralExpression(entry.slice(colon + 1))
      if (!val.ok) return val
      obj[key] = val.value
    }
    return { ok: true, value: obj }
  }
  const rest = raw.slice(start)
  const boolMatch = /^(true|false|null)(?=\s|$|\/\/|\/\*)/.exec(rest)
  if (boolMatch) {
    const end = start + boolMatch[1].length
    if (skipTrivia(raw, end) !== raw.length) {
      return literalError('字面量后存在多余内容')
    }
    return {
      ok: true,
      value:
        boolMatch[1] === 'true' ? true : boolMatch[1] === 'false' ? false : null
    }
  }
  const numMatch = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s|$|\/\/|\/\*)/.exec(
    rest
  )
  if (numMatch) {
    const end = start + numMatch[0].length
    if (skipTrivia(raw, end) !== raw.length) {
      return literalError('字面量后存在多余内容')
    }
    return { ok: true, value: Number(numMatch[0]) }
  }
  if (rest.startsWith('/')) {
    return literalError('正则字面量不可静态转换为 JSON options')
  }
  return literalError(`非静态字面量（${rest.slice(0, 32).trim()}）`)
}

function parseRuleValue(raw: string): ParsedRule | null {
  const s = raw.slice(skipTrivia(raw, 0))
  if (!s) return null
  if (s.startsWith('[')) {
    const end = skipBraced(s, 0)
    if (end <= 1 || s[end - 1] !== ']') return null
    if (skipTrivia(s, end) !== s.length) return null
    const parts = splitTopLevel(s.slice(1, end - 1), ',').filter(
      (p) => p.slice(skipTrivia(p, 0)).trim().length > 0
    )
    const severity = parseSeverityAtom(parts[0] ?? '')
    if (!severity) return null
    if (parts.length === 1) return { severity, hasOptions: false }
    if (parts.length > 2) {
      return {
        severity,
        hasOptions: true,
        optionsError: 'options 仅支持单个对象字面量'
      }
    }
    const optRaw = parts[1] ?? ''
    if (!optRaw.slice(skipTrivia(optRaw, 0)).trim()) {
      return { severity, hasOptions: false }
    }
    const lit = parseLiteralExpression(optRaw)
    if (!lit.ok) {
      return { severity, hasOptions: true, optionsError: lit.error }
    }
    if (!isPlainObject(lit.value)) {
      return {
        severity,
        hasOptions: true,
        optionsError: 'options 需为对象字面量'
      }
    }
    return { severity, hasOptions: true, options: lit.value }
  }
  const severity = parseSeverityAtom(s)
  return severity ? { severity, hasOptions: false } : null
}

function parseRuleKey(raw: string): string | null {
  const start = skipTrivia(raw, 0)
  const s = raw.slice(start).trim()
  if (!s) return null
  if (s.startsWith("'") || s.startsWith('"')) {
    const lit = readStringLiteral(s, 0)
    if (!lit) return null
    return s.slice(skipTrivia(s, lit.next)).trim().length === 0
      ? lit.value
      : null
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
    const colon = indexOfTopLevelColon(entry)
    if (colon < 0) {
      warnings.push(`无法解析 rules 条目：${entry.slice(0, 60)}`)
      continue
    }
    const key = parseRuleKey(entry.slice(0, colon))
    if (!key) {
      warnings.push(`无法解析规则名：${entry.slice(0, colon).trim()}`)
      continue
    }
    const parsed = parseRuleValue(entry.slice(colon + 1))
    if (!parsed) {
      warnings.push(`规则 '${key}' 的 severity 不是静态字面量，已跳过`)
      continue
    }
    if (rules.has(key)) {
      warnings.push(`规则 '${key}' 在同一 rules 对象多次出现，取最后出现值`)
    }
    rules.set(key, parsed)
  }
}

type ObjectItem =
  | { kind: 'field'; key: string; raw: string }
  | { kind: 'spread'; expr: string }

function parseObjectItems(
  objText: string,
  warnings: string[]
): { items: ObjectItem[]; end: number } {
  const start = skipTrivia(objText, 0)
  if (objText[start] !== '{') return { items: [], end: start }
  const end = skipBraced(objText, start)
  const items: ObjectItem[] = []
  if (end <= start + 1 || objText[end - 1] !== '}') {
    warnings.push('配置对象未闭合，已跳过')
    return { items, end }
  }
  const inner = objText.slice(start + 1, end - 1)
  for (const part of splitTopLevel(inner, ',')) {
    const entry = part.slice(skipTrivia(part, 0)).trim()
    if (!entry) continue
    if (entry.startsWith('...')) {
      items.push({ kind: 'spread', expr: entry.slice(3).trim() })
      continue
    }
    const colon = indexOfTopLevelColon(entry)
    if (colon < 0) {
      warnings.push(`无法解析配置字段：${entry.slice(0, 60)}`)
      continue
    }
    const key = parseRuleKey(entry.slice(0, colon))
    if (!key) {
      warnings.push(`无法解析配置字段名：${entry.slice(0, colon).trim()}`)
      continue
    }
    items.push({ kind: 'field', key, raw: entry.slice(colon + 1) })
  }
  return { items, end }
}

function parseImports(text: string, filePath: string): Map<string, ImportInfo> {
  const imports = new Map<string, ImportInfo>()
  const add = (name: string, spec: string) => {
    let abs: string | null = null
    if (spec.startsWith('.') || path.isAbsolute(spec)) {
      abs = path.resolve(path.dirname(filePath), spec)
    } else if (/^[A-Za-z]:[\\/]/.test(spec)) {
      abs = spec
    }
    imports.set(name, { specifier: spec, abs })
  }
  const defaultRe = /\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2/g
  for (const m of text.matchAll(defaultRe)) add(m[1], m[3])
  const requireRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)/g
  for (const m of text.matchAll(requireRe)) add(m[1], m[3])
  return imports
}

function readLocalFile(abs: string, ctx: ParseContext): string | null {
  try {
    return ctx.readFile(abs)
  } catch {
    return null
  }
}

function resolveCandidateFiles(baseAbs: string): string[] {
  const out = [baseAbs]
  const ext = path.extname(baseAbs)
  if (!ext) {
    out.push(
      `${baseAbs}.json`,
      `${baseAbs}.js`,
      `${baseAbs}.mjs`,
      `${baseAbs}.cjs`
    )
  } else if (ext === '.js') {
    // TS 工程里常见 .js 说明符指向同名 .ts/.json
    const stem = baseAbs.slice(0, -ext.length)
    out.push(`${stem}.ts`, `${stem}.json`)
  }
  return out
}

function stringArrayLiteral(raw: string): string[] | null {
  const r = parseLiteralExpression(raw)
  if (!r.ok) return null
  if (typeof r.value === 'string') return [r.value]
  if (
    Array.isArray(r.value) &&
    r.value.every((v): v is string => typeof v === 'string')
  ) {
    return r.value as string[]
  }
  return null
}

function jsonRuleToParsed(v: unknown): ParsedRule | null {
  if (typeof v === 'string') {
    const sev = v.toLowerCase()
    if (
      sev === 'error' ||
      sev === 'warn' ||
      sev === 'warning' ||
      sev === 'off'
    ) {
      return {
        severity: sev === 'error' ? 'error' : sev === 'off' ? 'off' : 'warn',
        hasOptions: false
      }
    }
    return null
  }
  if (typeof v === 'number') {
    if (v === 2) return { severity: 'error', hasOptions: false }
    if (v === 1) return { severity: 'warn', hasOptions: false }
    if (v === 0) return { severity: 'off', hasOptions: false }
    return null
  }
  if (Array.isArray(v) && v.length >= 1) {
    const sev = jsonRuleToParsed(v[0])
    if (!sev) return null
    if (v.length === 1) return { severity: sev.severity, hasOptions: false }
    if (v.length > 2) {
      return {
        severity: sev.severity,
        hasOptions: true,
        optionsError: 'options 仅支持单个对象字面量'
      }
    }
    if (!isPlainObject(v[1])) {
      return {
        severity: sev.severity,
        hasOptions: true,
        optionsError: 'options 需为对象字面量'
      }
    }
    return {
      severity: sev.severity,
      hasOptions: true,
      options: v[1]
    }
  }
  return null
}

function parseJsonConfigValue(
  value: unknown,
  ctx: ParseContext,
  fnLabel: string
): ConfigEntry[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) =>
      parseJsonConfigValue(item, ctx, `${fnLabel}[${i}]`)
    )
  }
  if (!isPlainObject(value)) {
    ctx.warnings.push(`${fnLabel}: 配置项不是对象，已跳过`)
    return []
  }
  const entries: ConfigEntry[] = []
  if (value.extends !== undefined) {
    const specs =
      typeof value.extends === 'string'
        ? [value.extends]
        : Array.isArray(value.extends)
          ? value.extends.filter((x): x is string => typeof x === 'string')
          : []
    if (specs.length === 0 && value.extends !== undefined) {
      ctx.warnings.push(`${fnLabel}.extends: 仅支持本地路径字符串/字符串数组`)
    }
    for (const spec of specs) {
      const loaded = loadLocalConfigEntries(spec, ctx)
      if (!loaded) {
        ctx.warnings.push(
          `${fnLabel}.extends: 无法静态解析本地预设 '${spec}'，已跳过`
        )
        continue
      }
      entries.push(...loaded)
    }
  }
  const rules = new Map<string, ParsedRule>()
  if (isPlainObject(value.rules)) {
    for (const [k, v] of Object.entries(value.rules)) {
      const parsed = jsonRuleToParsed(v)
      if (!parsed) {
        ctx.warnings.push(
          `规则 '${k}' 的 severity/options 不是合法静态形态，已跳过`
        )
        continue
      }
      rules.set(k, parsed)
    }
  }
  const ignores: string[] = []
  const readStrArr = (raw: unknown): string[] => {
    if (typeof raw === 'string') return [raw]
    if (Array.isArray(raw))
      return raw.filter((x): x is string => typeof x === 'string')
    return []
  }
  ignores.push(...readStrArr(value.ignores))
  ignores.push(...readStrArr(value.ignorePatterns))
  const files = value.files !== undefined ? readStrArr(value.files) : undefined
  if (files !== undefined || rules.size > 0 || ignores.length > 0) {
    entries.push({
      ...(files !== undefined
        ? { files: files.length ? files : undefined }
        : {}),
      ...(ignores.length ? { ignores } : {}),
      rules,
      label: fnLabel
    })
  }
  if (Array.isArray(value.overrides)) {
    for (const ov of value.overrides) {
      if (!isPlainObject(ov)) continue
      const ovFiles = readStrArr(ov.files)
      const ovRules = new Map<string, ParsedRule>()
      if (isPlainObject(ov.rules)) {
        for (const [k, v] of Object.entries(ov.rules)) {
          const parsed = jsonRuleToParsed(v)
          if (parsed) ovRules.set(k, parsed)
          else ctx.warnings.push(`override 规则 '${k}' 无法静态解析，已跳过`)
        }
      }
      if (ovRules.size > 0) {
        entries.push({
          ...(ovFiles.length ? { files: ovFiles } : {}),
          rules: ovRules,
          label: `${fnLabel}.overrides`
        })
      }
    }
  }
  return entries
}

function loadLocalConfigEntries(
  spec: string,
  ctx: ParseContext
): ConfigEntry[] | null {
  const candidates: string[] = []
  const rawAbs =
    path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)
      ? spec
      : path.resolve(path.dirname(ctx.filePath), spec)
  candidates.push(...resolveCandidateFiles(rawAbs))
  for (const abs of candidates) {
    const text = readLocalFile(abs, ctx)
    if (text === null) continue
    const cached = ctx.importCache.get(abs)
    if (cached) return cached
    if (ctx.stack.has(abs)) {
      ctx.warnings.push(`本地配置循环引用 '${spec}'，已跳过`)
      return null
    }
    ctx.stack.add(abs)
    const entries = parseConfigFileText(text, abs, ctx)
    ctx.stack.delete(abs)
    ctx.importCache.set(abs, entries)
    return entries
  }
  return null
}

function resolveImportedEntries(
  ident: string,
  ctx: ParseContext,
  warnings: string[]
): ConfigEntry[] | null {
  const info = ctx.imports.get(ident)
  if (!info) return null
  if (!info.abs) {
    warnings.push(
      `跳过外部预设 '${ident}'（来源 '${info.specifier}'；仅本地文件/JSON 可静态展开）`
    )
    return null
  }
  const entries = loadLocalConfigEntries(info.abs, ctx)
  if (!entries) {
    warnings.push(`无法读取本地预设 '${info.specifier}'（${ident}），已跳过`)
  }
  return entries
}

function parseConfigObject(
  expr: string,
  ctx: ParseContext,
  label: string
): ConfigEntry[] {
  const { items, end } = parseObjectItems(expr, ctx.warnings)
  if (end <= 0) return []
  const entries: ConfigEntry[] = []
  // extends：本地文件/JSON 静态展开（先于当前对象规则；重复键取最后出现值）
  let extendsRaw: string | null = null
  for (const item of items) {
    if (item.kind === 'field' && item.key === 'extends') extendsRaw = item.raw
  }
  if (extendsRaw !== null) {
    const spec = parseLiteralExpression(extendsRaw)
    if (spec.ok) {
      const specs =
        typeof spec.value === 'string'
          ? [spec.value]
          : Array.isArray(spec.value) &&
              spec.value.every((x): x is string => typeof x === 'string')
            ? (spec.value as string[])
            : []
      if (specs.length === 0 && spec.value !== undefined) {
        ctx.warnings.push(`${label}.extends: 仅支持本地路径字符串/字符串数组`)
      }
      for (const s of specs) {
        if (
          !(
            s.startsWith('.') ||
            path.isAbsolute(s) ||
            /^[A-Za-z]:[\\/]/.test(s)
          )
        ) {
          ctx.warnings.push(`${label}.extends: 非本地预设 '${s}' 跳过`)
          continue
        }
        const loaded = loadLocalConfigEntries(s, ctx)
        if (loaded) entries.push(...loaded)
        else
          ctx.warnings.push(`${label}.extends: 无法解析本地预设 '${s}'，已跳过`)
      }
    } else {
      ctx.warnings.push(`${label}.extends: ${spec.error}，已跳过`)
    }
  }
  let files: string[] | undefined
  const ignores: string[] = []
  const rules = new Map<string, ParsedRule>()
  const addIgnores = (list: readonly string[]) => {
    for (const p of list) {
      if (!ignores.includes(p)) ignores.push(p)
    }
  }
  // 按对象条目源码顺序处理：spread 字段展开进当前对象（rules 合并，后者覆盖），
  // 显式 files/ignores/rules 保留作用域；不把 spread 拆成脱离当前 files 的独立 entry。
  for (const item of items) {
    if (item.kind === 'spread') {
      if (!/^[A-Za-z_$][\w$]*$/.test(item.expr)) {
        ctx.warnings.push(
          `${label}: 跳过无法静态展开的对象展开 ...${item.expr.slice(0, 40)}`
        )
        continue
      }
      const imported = resolveImportedEntries(item.expr, ctx, ctx.warnings)
      if (!imported) {
        ctx.warnings.push(`${label}: 无法展开对象展开 ...${item.expr}`)
        continue
      }
      for (const inherited of imported) {
        if (inherited.files && inherited.files.length > 0) {
          files = [...inherited.files]
        }
        if (inherited.ignores) addIgnores(inherited.ignores)
        for (const [key, rule] of inherited.rules) rules.set(key, rule)
      }
      continue
    }
    if (item.key === 'extends') continue
    if (item.key === 'files') {
      const arr = stringArrayLiteral(item.raw)
      if (arr) files = arr
      else
        ctx.warnings.push(`${label}.files: 需为字符串/字符串数组字面量，已跳过`)
      continue
    }
    if (item.key === 'ignores') {
      const arr = stringArrayLiteral(item.raw)
      if (arr) addIgnores(arr)
      else
        ctx.warnings.push(
          `${label}.ignores: 需为字符串/字符串数组字面量，已跳过`
        )
      continue
    }
    if (item.key === 'rules') {
      const raw = item.raw
      const start = skipTrivia(raw, 0)
      if (raw[start] === '{') {
        const endBrace = skipBraced(raw, start)
        if (
          endBrace > start + 1 &&
          raw[endBrace - 1] === '}' &&
          skipTrivia(raw, endBrace) === raw.length
        ) {
          const localRules = new Map<string, ParsedRule>()
          parseRulesInner(
            raw.slice(start + 1, endBrace - 1),
            localRules,
            ctx.warnings
          )
          for (const [key, rule] of localRules) rules.set(key, rule)
        } else {
          ctx.warnings.push(`${label}.rules: 对象未闭合或含多余内容，已跳过`)
        }
      } else {
        ctx.warnings.push(`${label}.rules: 非对象字面量，已跳过`)
      }
      continue
    }
  }
  if (rules.size > 0 || ignores.length > 0 || files !== undefined) {
    entries.push({
      ...(files !== undefined ? { files } : {}),
      ...(ignores.length ? { ignores } : {}),
      rules,
      label
    })
  }
  return entries
}

function parseConfigExpression(
  expr: string,
  ctx: ParseContext,
  label: string
): ConfigEntry[] {
  const start = skipTrivia(expr, 0)
  const s = expr.slice(start).trim()
  if (!s) return []
  if (s.startsWith('defineConfig(')) {
    const open = expr.indexOf('(', start)
    const end = skipBraced(expr, open)
    if (end > open && expr[end - 1] === ')') {
      return parseConfigExpression(
        expr.slice(open + 1, end - 1),
        ctx,
        `${label}(defineConfig)`
      )
    }
  }
  if (s.startsWith('[')) {
    const end = skipBraced(expr, start)
    if (end <= start + 1 || expr[end - 1] !== ']') {
      ctx.warnings.push(`${label}: 数组未闭合，已跳过`)
      return []
    }
    const entries: ConfigEntry[] = []
    const inner = expr.slice(start + 1, end - 1)
    const parts = splitTopLevel(inner, ',')
    parts.forEach((part, i) => {
      const item = part.slice(skipTrivia(part, 0)).trim()
      if (!item) return
      if (item.startsWith('...')) {
        const spread = item.slice(3).trim()
        if (/^[A-Za-z_$][\w$]*$/.test(spread)) {
          const imported = resolveImportedEntries(spread, ctx, ctx.warnings)
          if (imported) entries.push(...imported)
          else ctx.warnings.push(`${label}[${i}]: 无法展开预设 ...${spread}`)
        } else {
          ctx.warnings.push(
            `${label}[${i}]: 无法展开预设 ...${spread.slice(0, 40)}`
          )
        }
        return
      }
      entries.push(...parseConfigExpression(item, ctx, `${label}[${i}]`))
    })
    return entries
  }
  if (s.startsWith('{')) {
    return parseConfigObject(expr.slice(start), ctx, label)
  }
  // 标识符/成员预设（仅本地静态 import 支持；外部包/成员链警告跳过）
  const identMatch = /^([A-Za-z_$][\w$]*)(?:\.[\w$]+)*$/.exec(s)
  if (identMatch) {
    if (s.includes('.')) {
      ctx.warnings.push(
        `跳过预设表达式 '${s.slice(0, 60)}'（仅支持本地静态文件/JSON 默认导出）`
      )
      return []
    }
    const imported = resolveImportedEntries(identMatch[1], ctx, ctx.warnings)
    if (imported) return imported
    ctx.warnings.push(`跳过无法解析的预设 '${identMatch[1]}'`)
    return []
  }
  if (/^[A-Za-z_$][\w$]*\.[\w$.]+$/.test(s)) {
    ctx.warnings.push(
      `跳过预设表达式 '${s.slice(0, 60)}'（仅支持本地静态文件/JSON 默认导出）`
    )
    return []
  }
  ctx.warnings.push(`跳过无法静态解析的配置项 '${s.slice(0, 60)}'`)
  return []
}

function extractRootExpression(text: string): string | null {
  const m = /(?:export\s+default|module\.exports\s*=)\s*/.exec(text)
  if (!m) return null
  const start = skipTrivia(text, m.index + m[0].length)
  const ch = text[start]
  let end: number
  if (ch === '[' || ch === '{' || ch === '(') {
    end = skipBraced(text, start)
  } else {
    // identifier / call（defineConfig([...])）
    let i = start
    while (i < text.length && /[\w$]/.test(text[i] ?? '')) i++
    const afterTrivia = skipTrivia(text, i)
    if (text[afterTrivia] === '(') {
      end = skipBraced(text, afterTrivia)
    } else {
      end = i
      while (end < text.length && text[end] !== '\n' && text[end] !== ';') end++
    }
  }
  return text.slice(start, end).trim()
}

function parseConfigFileText(
  text: string,
  filePath: string,
  parentCtx?: ParseContext
): ConfigEntry[] {
  const base: ParseContext = parentCtx ?? {
    cwd: path.dirname(filePath),
    filePath,
    readFile: (abs) => {
      try {
        return readFileSync(abs, 'utf8')
      } catch {
        return null
      }
    },
    warnings: [],
    importCache: new Map(),
    stack: new Set(),
    imports: new Map()
  }
  const ctx: ParseContext = {
    ...base,
    filePath,
    imports: parseImports(text, filePath)
  }
  const warnings = ctx.warnings
  // JSON / JSONC 配置（.eslintrc.json 等，或 JSON 预设文件）
  const trimmed = text.slice(skipTrivia(text, 0)).trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const value = parseJsonc(trimmed)
      return parseJsonConfigValue(value, ctx, path.basename(filePath))
    } catch (e) {
      // 非 JSON（例如 JS 文件从对象字面量语句开始），回退 JS 解析
      void e
    }
  }
  const expr = extractRootExpression(text)
  if (!expr) {
    warnings.push(
      `${path.basename(filePath)}: 未找到 export default / module.exports，已跳过`
    )
    return []
  }
  return parseConfigExpression(expr, ctx, path.basename(filePath))
}

function buildSetting(parsed: ParsedRule): unknown {
  if (parsed.hasOptions && parsed.options !== undefined) {
    return [parsed.severity, parsed.options]
  }
  return parsed.severity
}

function mapRule(source: string, parsed: ParsedRule): EslintRuleMapping {
  const base = {
    source,
    severity: parsed.severity
  }
  const converted = (target: string, targetNote: string): EslintRuleMapping => {
    if (!parsed.hasOptions) {
      return { ...base, target, status: '✅ 直接映射', note: targetNote }
    }
    if (parsed.optionsError) {
      return {
        ...base,
        target,
        status: '🔄 需手写',
        note: `${targetNote}；options 无法静态转换：${parsed.optionsError}`
      }
    }
    return {
      ...base,
      target,
      status: '✅ 直接映射',
      note: `${targetNote}（options 已静态转换）`,
      convertedOptions: parsed.options
    }
  }
  if (source.startsWith('lintsight/')) {
    const row = converted(source, '自有规则，无需迁移')
    if (!parsed.hasOptions) {
      return { ...row, note: '自有规则，无需迁移' }
    }
    return row
  }
  if (source.startsWith('@typescript-eslint/')) {
    const short = source.slice('@typescript-eslint/'.length)
    const target = `typescript/${short}`
    if (TS_RULES.has(short)) {
      return converted(target, '映射到 oxlint typescript 插件同名规则')
    }
    return {
      ...base,
      target,
      status: '🔄 需手写',
      note: parsed.hasOptions
        ? `请确认 oxlint typescript 插件实现及 options：${parsed.optionsError ?? '需人工确认'}`
        : '请确认 oxlint typescript 插件已实现该规则'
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
        note: '未在核心规则映射表，请确认 oxlint 是否支持该规则'
      }
    }
    return converted(coreName, 'oxlint 内置 core 规则')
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
    note: '无对应规则（自定义插件需改写为 lintsight 规则/JS Plugin 或禁用）'
  }
}

/** ESLint 配置文本 → 映射报告 + lintsight v1 配置（含 options 静态转换/files overrides/本地 preset） */
export function migrateFromEslintConfig(
  text: string,
  opts: MigrateOptions = {}
): EslintMigrationResult {
  const cwd = opts.cwd ?? process.cwd()
  const filePath = opts.filePath ?? path.join(cwd, 'eslint.config.js')
  const readFile =
    opts.readFile ??
    ((abs: string) => {
      try {
        return readFileSync(abs, 'utf8')
      } catch {
        return null
      }
    })
  const ctx: ParseContext = {
    cwd,
    filePath,
    readFile,
    warnings: [],
    importCache: new Map(),
    stack: new Set(),
    imports: new Map()
  }
  ctx.stack.add(filePath)
  const entries = parseConfigFileText(text, filePath, ctx)
  ctx.stack.delete(filePath)

  const mappings: EslintRuleMapping[] = []
  const globalRules: Record<string, unknown> = {}
  const overrides = new Map<
    string,
    { files: string[]; rules: Record<string, unknown> }
  >()
  const ignore: string[] = []
  for (const entry of entries) {
    if (entry.ignores) {
      for (const pat of entry.ignores) {
        if (!ignore.includes(pat)) ignore.push(pat)
      }
    }
    const mapped: Record<string, unknown> = {}
    for (const [source, parsed] of entry.rules) {
      const row = mapRule(source, parsed)
      mappings.push(row)
      if (row.status === '✅ 直接映射' && row.target) {
        mapped[row.target] = buildSetting(parsed)
      }
    }
    if (Object.keys(mapped).length === 0) continue
    if (entry.files && entry.files.length > 0) {
      const key = entry.files.join('\u0000')
      const existing = overrides.get(key)
      if (existing) {
        Object.assign(existing.rules, mapped)
      } else {
        overrides.set(key, { files: entry.files, rules: mapped })
      }
    } else {
      Object.assign(globalRules, mapped)
    }
  }
  const config: LintsightConfig = { rules: globalRules }
  if (ignore.length > 0) config.ignore = ignore
  if (overrides.size > 0) config.overrides = [...overrides.values()]
  return { mappings, config, warnings: ctx.warnings }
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
  lines.push('ESLint → lintsight 迁移报告 (migrate v1)')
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
  const globalCount = Object.keys(result.config.rules ?? {}).length
  const overrideCount = result.config.overrides?.length ?? 0
  lines.push(
    `初版配置规则数：${globalCount}（仅写入 ✅ 直接映射项）` +
      (overrideCount > 0 ? `；overrides：${overrideCount} 组` : '')
  )
  return lines.join('\n')
}

/** 未映射/需手写清单（--mapping-report；供人工校准规则映射表） */
export function formatMappingReport(result: EslintMigrationResult): string {
  const pending = result.mappings.filter((m) => m.status !== '✅ 直接映射')
  if (pending.length === 0) return '未映射清单：无（所有规则均 ✅ 直接映射）'
  const lines = [`未映射/需手写清单（${pending.length} 条）：`]
  for (const m of pending) {
    lines.push(`- ${m.source} → ${m.target ?? '-'} [${m.status}] ${m.note}`)
  }
  return lines.join('\n')
}
