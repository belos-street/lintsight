/**
 * @lintsight/diagnostic —— 统一诊断模型、oxlint JSON 归一化、指纹、规则注册表（design-m1 §4.4/§4.6）。
 * contractVersion="5"（O1c PathEvent.file 跨文件事件）（O2）：字段变更必须递增并以快照测试锁定。
 * v2 变更：诊断可携带 pathEvents（引擎证据链 → SARIF codeFlows/relatedLocations）。
 * v3 变更（O4 指纹 v2）：新增 `fingerprintV2`（上下文稳定指纹）+ `fingerprintVersion`，
 *   保留 `fingerprint` = v1（sha256(ruleId+file+span+message)）至少一个版本兼容。
 * v4 变更（O2 本地 baseline）：诊断可携带 `baselineStatus`（"new" | "existing"）；
 *   报告 summary 增加 `newError` / `newWarning` / `baselineSuppressed`。
 */

import { getRegistryEntry } from './registry'

export const CONTRACT_VERSION = '5'
/** 稳定指纹口径版本（诊断字段 `fingerprintVersion`） */
export const FINGERPRINT_VERSION = '2' as const

// —— oxlint 原始 JSON 形状（`-f json`，oxlint 1.83.0 实测，见 docs/spikes/vertical-slice-m1.md） ——

export interface OxlintSpan {
  /** 字节偏移 */
  offset: number
  length: number
  /** 1-based */
  line: number
  /** 1-based */
  column: number
}

export interface OxlintDiagnostic {
  message: string
  /** 原始 code，如 "eslint(no-debugger)"、"lintsight(no-empty-catch)"；
   * **缺失** = oxc 解析错误或 JS plugin 崩溃（见 normalizeDiagnostics 的细分逻辑） */
  code?: string
  severity: string
  filename: string
  labels: { span: OxlintSpan }[]
  url?: string
  help?: string
}

export interface OxlintJsonOutput {
  diagnostics: OxlintDiagnostic[]
  number_of_files: number
  number_of_rules: number
}

// —— 归一化后的桥接 DTO ——

/** 引擎证据链事件（M3 契约 v2）：过程内 taint path 的有序步骤，
 * 消费面映射为 SARIF codeFlows（threadFlows.locations）与 relatedLocations。
 * 行/列为 1-based（与 OxlintSpan 口径一致）。 */
export interface PathEvent {
  kind: 'source' | 'propagation' | 'sanitizer' | 'sink'
  /** AST 节点描述文本（如 "CallExpression readFile"） */
  node: string
  /** 字节偏移（文件内锚点；跨文件事件偏移属于 file 指向的文件） */
  offset: number
  /** 1-based */
  line: number
  /** 1-based */
  column: number
  /** O1c：跨文件事件所在文件（相对 root POSIX 路径；省略 = 诊断同文件） */
  file?: string
}

export interface NormalizedDiagnostic {
  ruleId: string
  severity: string
  message: string
  /** 相对项目根的 POSIX 路径（.vue 已由上层回映射） */
  file: string
  span: OxlintSpan
}

// —— 统一诊断模型（平台消费面） ——

export type Owner = 'oxlint-native' | 'lintsight-js' | 'lintsight-engine'

export interface LintsightDiagnostic {
  contractVersion: string
  ruleId: string
  severity: string
  message: string
  file: string
  span: OxlintSpan
  /** v1 位置/文案指纹（兼容保留：sha256(ruleId+file+span+message)） */
  fingerprint: string
  /** v2 上下文稳定指纹（对行号漂移/无关改动/message 文案稳定） */
  fingerprintV2: string
  /** 指纹口径版本（当前 "2"） */
  fingerprintVersion: typeof FINGERPRINT_VERSION
  owner: Owner
  /** 引擎数据流证据链（taint path）；JS 语法级诊断无此字段 */
  pathEvents?: PathEvent[]
  /** O2：baseline 分类（仅启用 --baseline/--update-baseline 时出现） */
  baselineStatus?: 'new' | 'existing'
}

// —— 归一化 ——

/** "eslint(no-debugger)" → "eslint/no-debugger"；已含 "/" 的原样返回。
 * ⚠️ code 缺失兜底：JS plugin 崩溃时 oxlint 输出无 code 的诊断（实测 "Error running JS plugin"），归一为 internal/oxlint-plugin-error 供下游过滤。 */
export function normalizeRuleId(code: string): string {
  const m = (code ?? '').match(/^([\w-]+)\(([\w-]+)\)$/)
  if (m) return `${m[1]}/${m[2]}`
  return code || 'internal/oxlint-plugin-error'
}

/** 把 filename 归一为相对项目根的 POSIX 路径。
 * 实测（oxlint 1.83.0）：相对输入 → 相对路径；绝对输入 → 去掉开头 '/' 的路径。两种都要兜住。
 * 候选顺序：先试 '/'+filename（还原被剥的绝对路径），再试 root+filename（相对路径）——
 * 顺序反了会让 root+『被剥路径』的拼接产生虚假前缀匹配。 */
export function normalizeFilePath(
  filename: string,
  projectRoot: string
): string {
  const toPosix = (p: string) => p.replace(/\\/g, '/')
  const normalizedFilename = toPosix(filename)
  const root = toPosix(projectRoot).replace(/\/+$/, '')
  const winDrive = (p: string) => /^[A-Za-z]:\//.test(p)
  const startsWithRoot = (abs: string): boolean => {
    if (abs.length <= root.length || abs[root.length] !== '/') return false
    const prefix = abs.slice(0, root.length)
    // Windows 盘符路径大小写不敏感；POSIX 保持大小写敏感
    return winDrive(root)
      ? prefix.toLowerCase() === root.toLowerCase()
      : prefix === root
  }
  const isAbs =
    normalizedFilename.startsWith('/') || winDrive(normalizedFilename)
  const trimmed = isAbs
    ? normalizedFilename
    : normalizedFilename.replace(/^\.\/+/, '')
  const candidates = isAbs ? [trimmed] : [`/${trimmed}`, `${root}/${trimmed}`]
  for (const abs of candidates) {
    if (startsWithRoot(abs)) return abs.slice(root.length + 1)
  }
  return trimmed
}

/** M2 type-aware 编排（spike ③ 结论）：tsgolint 对 TS7 已移除的 tsconfig 选项
 * （downlevelIteration/baseUrl/paths 等）输出 typescript(tsconfig-error) error 级诊断，
 * 非用户代码问题且不可阻断——统一降级为 info（不进 exit code）。 */
export const TYPE_AWARE_ERROR_RULE_ID = 'typescript/tsconfig-error'

/** 无 code 诊断细分（corpus 扩容 express/juice-shop 实测）：oxlint JSON 里 code 缺失
 * 有两类——① oxc 解析错误（语法残缺片段 / CJS-ESM 混用，message 为解析器措辞）；
 * ② JS plugin 崩溃（message = "Error running JS plugin"，spike 实测）。两类必须
 * 分开归一：前者是扫描对象自身问题，后者是引擎侧缺陷。 */
export const INTERNAL_PLUGIN_ERROR_RULE_ID = 'internal/oxlint-plugin-error'
export const INTERNAL_PARSE_ERROR_RULE_ID = 'internal/parse-error'

const PLUGIN_ERROR_MARKER = 'Error running JS plugin'

function isSpanValue(v: unknown): v is OxlintSpan {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const s = v as Record<string, unknown>
  return (
    typeof s.offset === 'number' &&
    typeof s.length === 'number' &&
    typeof s.line === 'number' &&
    typeof s.column === 'number' &&
    Number.isFinite(s.offset) &&
    Number.isFinite(s.length) &&
    Number.isFinite(s.line) &&
    Number.isFinite(s.column)
  )
}

export function normalizeDiagnostics(
  output: OxlintJsonOutput,
  projectRoot: string
): NormalizedDiagnostic[] {
  // O5：oxlint 对读入失败文件（如非 UTF-8）会输出无 filename/无 labels 的诊断；
  // 这类条目无法定位文件，防御性跳过（不因单文件 I/O 问题崩溃整轮扫描）。
  return output.diagnostics.flatMap((d) => {
    if (
      typeof d !== 'object' ||
      d === null ||
      typeof d.message !== 'string' ||
      typeof d.filename !== 'string' ||
      d.filename.length === 0
    ) {
      return []
    }
    const rawCode = typeof d.code === 'string' ? d.code : undefined
    let ruleId: string
    if (rawCode) {
      ruleId = normalizeRuleId(rawCode)
    } else if (d.message.includes(PLUGIN_ERROR_MARKER)) {
      ruleId = INTERNAL_PLUGIN_ERROR_RULE_ID
    } else {
      ruleId = INTERNAL_PARSE_ERROR_RULE_ID
    }
    const severity = typeof d.severity === 'string' ? d.severity : 'error'
    const labels = Array.isArray(d.labels) ? d.labels : []
    const rawSpan = labels[0]?.span
    return [
      {
        ruleId,
        severity: ruleId === TYPE_AWARE_ERROR_RULE_ID ? 'info' : severity,
        message: d.message,
        file: normalizeFilePath(d.filename, projectRoot),
        span: isSpanValue(rawSpan)
          ? rawSpan
          : { offset: 0, length: 0, line: 0, column: 0 }
      }
    ]
  })
}

// —— 指纹（M1-DR2） ——

/** M1 指纹 = sha256(ruleId + file + span + message 文本)。
 * 设计口径为 messageId，但 oxlint JSON 无 messageId 字段（spike ④ 实测），
 * 降级为 message 文本参与哈希——规则 messages 文案变更视同 breaking，走显式评审。 */
export function computeFingerprint(d: NormalizedDiagnostic): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(
    `${d.ruleId}\u0000${d.file}\u0000${d.span.offset}:${d.span.length}:${d.span.line}:${d.span.column}\u0000${d.message}`
  )
  return hasher.digest('hex')
}

export function deriveOwner(ruleId: string): Owner {
  if (ruleId.startsWith('lintsight/')) return 'lintsight-js'
  if (ruleId.startsWith('lintsight-engine/')) return 'lintsight-engine'
  return 'oxlint-native'
}

// —— 指纹 v2（O4：上下文稳定指纹，候选 A） ——

function sha256Hex(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex')
}

export interface LineIndex {
  /** 1-based 行数 */
  readonly lineCount: number
  /** 1-based 取原始行文本（去尾随 \r；越界返回空串） */
  lineText(line: number): string
}

export function createLineIndex(source: string): LineIndex {
  const lines = source.split('\n')
  return {
    lineCount: lines.length,
    lineText(line: number): string {
      if (!Number.isInteger(line) || line < 1 || line > lines.length) return ''
      return lines[line - 1].replace(/\r$/, '')
    }
  }
}

/** 行文本归一化：去首尾空白 + 折叠内部空白（对缩进/尾随空白稳定） */
export function normalizeLineText(lineText: string): string {
  return lineText.replace(/\s+/g, ' ').trim()
}

export interface FingerprintV2Context {
  /** 诊断所在源码行文本（原始；内部会归一化；不可得时显式传 ''） */
  lineText: string
  /** 同 (ruleId, file, lineSnippetHash) 组内 occurrence 序号（1-based，缺省 1） */
  occurrence?: number
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * O4 指纹 v2：`sha256(ruleId \0 file \0 ruleSig \0 lineSnippetHash \0 occurrence)`。
 * - 不含 offset/line/message：对上方插行与 message 文案/变量名变化稳定；
 * - oxlint JSON 无 messageId → `ruleSig = ruleId`（当前 ruleId 重复出现一次是有意
 *   保留 ruleSig 扩展位，未来接 messageId 时替换；多 message 变体由行文本+occ 区分）；
 * - file 归一化反斜杠为 `/`；lineSnippetHash = sha256(normalizeLineText(lineText))。
 */
export function computeFingerprintV2(
  d: Pick<NormalizedDiagnostic, 'ruleId' | 'file'>,
  ctx: FingerprintV2Context
): string {
  const file = d.file.replace(/\\/g, '/')
  const ruleSig = d.ruleId
  const snippetHash = sha256Hex(normalizeLineText(ctx.lineText))
  const occurrence = Math.max(1, Math.trunc(ctx.occurrence ?? 1))
  return sha256Hex(
    `${d.ruleId}\u0000${file}\u0000${ruleSig}\u0000${snippetHash}\u0000${occurrence}`
  )
}

/**
 * 批量生成统一诊断：按 (ruleId, file, 行文本 hash) 分组分配确定性 occurrence，
 * 组内按 (line, column, offset, message) 排序（行号漂移/无关编辑不改变相对序）。
 * 保留输入顺序返回。
 */
export function toLintsightDiagnostics(
  diagnostics: (NormalizedDiagnostic & { pathEvents?: PathEvent[] })[],
  lineTextOf: (d: NormalizedDiagnostic) => string
): LintsightDiagnostic[] {
  const snippets = diagnostics.map((d) => normalizeLineText(lineTextOf(d)))
  const groups = new Map<string, number[]>()
  diagnostics.forEach((d, idx) => {
    const key = `${d.ruleId}\u0000${d.file.replace(/\\/g, '/')}\u0000${sha256Hex(snippets[idx])}`
    const list = groups.get(key) ?? []
    list.push(idx)
    groups.set(key, list)
  })
  const occurrences = new Array<number>(diagnostics.length).fill(1)
  for (const indices of groups.values()) {
    indices.sort(
      (a, b) =>
        diagnostics[a].span.line - diagnostics[b].span.line ||
        diagnostics[a].span.column - diagnostics[b].span.column ||
        diagnostics[a].span.offset - diagnostics[b].span.offset ||
        compareCodePoint(diagnostics[a].message, diagnostics[b].message) ||
        a - b
    )
    indices.forEach((idx, i) => {
      occurrences[idx] = i + 1
    })
  }
  return diagnostics.map((d, idx) =>
    toLintsightDiagnostic(d, {
      lineText: snippets[idx],
      occurrence: occurrences[idx]
    })
  )
}

// —— 双报消解（M2 T2.5，design-m2 §4.4 归属矩阵） ——

/**
 * 数据流版命中 → 抑制同位置低置信/语法版本。
 * 消解对由注册表 supersedes 字段登记（engine 条目）；位置口径 = 同文件同行
 * （配对 ruleId 语义上同一问题，行级比 span 精确匹配鲁棒——JS 规则与引擎对
 * 同一 fs 调用的锚点 span 不同，实测 db.ts 列号相差 4）。
 * 支持 engine→JS 与 engine→engine（如 no-code-injection 抑制同位置 no-eval）。
 * 纯函数：返回过滤后的数组（未被 supersedes 的 engine 诊断保留）。
 */
export function suppressSuperseded<T extends LintsightDiagnostic>(
  diagnostics: T[]
): T[] {
  // 命中位置 → 被抑制的 ruleId 集合
  const suppressed = new Map<string, Set<string>>()
  for (const d of diagnostics) {
    const entry = getRegistryEntry(d.ruleId)
    if (entry?.owner !== 'lintsight-engine' || !entry.supersedes?.length)
      continue
    const key = `${d.file}\u0000${d.span.line}`
    const set = suppressed.get(key) ?? new Set<string>()
    for (const t of entry.supersedes) {
      if (t !== d.ruleId) set.add(t)
    }
    suppressed.set(key, set)
  }
  if (suppressed.size === 0) return diagnostics
  return diagnostics.filter((d) => {
    const set = suppressed.get(`${d.file}\u0000${d.span.line}`)
    return !set?.has(d.ruleId)
  })
}

/**
 * 单诊断统一模型（O4 起 `v2` 上下文必填：生产路径统一走 `toLintsightDiagnostics`
 * 按文件 LineIndex + occurrence 分组生成，避免静默退化空行上下文）。
 */
export function toLintsightDiagnostic(
  d: NormalizedDiagnostic & { pathEvents?: PathEvent[] },
  v2: FingerprintV2Context
): LintsightDiagnostic {
  return {
    contractVersion: CONTRACT_VERSION,
    ruleId: d.ruleId,
    severity: d.severity,
    message: d.message,
    file: d.file,
    span: d.span,
    fingerprint: computeFingerprint(d),
    fingerprintV2: computeFingerprintV2(d, v2),
    fingerprintVersion: FINGERPRINT_VERSION,
    owner: deriveOwner(d.ruleId),
    // 空数组等同无证据链：省略字段保持 JSON 报告面干净（SARIF 侧同口径）
    ...(d.pathEvents?.length ? { pathEvents: d.pathEvents } : {})
  }
}

// —— 确定性排序（M1-DR4：并行扫描下保证报告与指纹跨运行稳定） ——

export function sortDiagnostics<T extends LintsightDiagnostic>(
  diagnostics: T[]
): T[] {
  return diagnostics.sort(
    (a, b) =>
      compareCodePoint(a.file, b.file) ||
      a.span.offset - b.span.offset ||
      compareCodePoint(a.ruleId, b.ruleId)
  )
}
