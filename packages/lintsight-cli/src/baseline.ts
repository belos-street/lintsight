/**
 * O2 本地 baseline 过滤核心（设计见 docs/design/baseline-v0.1.md）：
 * - 文件格式版本 1，仅按 O4 稳定指纹 v2 精确匹配；
 * - entries 的 ruleId/file/line/note 仅用于人读/排查，重复 fingerprint 去重保留首次；
 * - 写盘原子（同目录临时文件 + rename），失败抛错由 pipeline 收敛为 exit 2。
 */
import path from 'node:path'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { LintsightDiagnostic } from '@lintsight/diagnostic'

export const BASELINE_VERSION = 1
export const BASELINE_FINGERPRINT_VERSION = '2' as const

export interface BaselineEntry {
  fingerprint: string
  ruleId?: string
  file?: string
  line?: number
  note?: string
}

export interface BaselineFile {
  version: typeof BASELINE_VERSION
  contractVersion?: string
  fingerprintVersion: typeof BASELINE_FINGERPRINT_VERSION
  generatedAt?: string
  toolVersion?: string
  entries: BaselineEntry[]
}

export interface BaselineParseResult {
  ok: boolean
  baseline: BaselineFile | null
  errors: string[]
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 纯函数解析/校验 baseline JSON 文本；错误信息带字段路径（如 entries[0].fingerprint） */
export function parseBaseline(text: string): BaselineParseResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return {
      ok: false,
      baseline: null,
      errors: [`$: 非法 JSON：${(e as Error).message}`]
    }
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      baseline: null,
      errors: ['$: 期望 JSON 对象']
    }
  }
  const errors: string[] = []
  if (raw.version !== BASELINE_VERSION) {
    errors.push(
      `version: 期望 ${BASELINE_VERSION}，得到 ${JSON.stringify(raw.version)}`
    )
  }
  if (raw.fingerprintVersion !== BASELINE_FINGERPRINT_VERSION) {
    const got = JSON.stringify(raw.fingerprintVersion)
    const hint =
      raw.fingerprintVersion === '1' || raw.fingerprintVersion === 'v1'
        ? '（v1 指纹基线已不兼容，请用 --update-baseline 重建 v2 基线）'
        : ''
    errors.push(
      `fingerprintVersion: 期望 "${BASELINE_FINGERPRINT_VERSION}"，得到 ${got}${hint}`
    )
  }
  for (const key of [
    'contractVersion',
    'generatedAt',
    'toolVersion'
  ] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string') {
      errors.push(`${key}: 期望字符串，得到 ${typeof raw[key]}`)
    }
  }
  const seen = new Set<string>()
  const entries: BaselineEntry[] = []
  if (!Array.isArray(raw.entries)) {
    errors.push('entries: 期望数组')
  } else {
    raw.entries.forEach((item, i) => {
      const p = `entries[${i}]`
      if (!isPlainObject(item)) {
        errors.push(`${p}: 期望对象`)
        return
      }
      if (
        typeof item.fingerprint !== 'string' ||
        item.fingerprint.length === 0
      ) {
        errors.push(`${p}.fingerprint: 期望非空字符串`)
        return
      }
      if (item.ruleId !== undefined && typeof item.ruleId !== 'string') {
        errors.push(`${p}.ruleId: 期望字符串`)
      }
      if (item.file !== undefined && typeof item.file !== 'string') {
        errors.push(`${p}.file: 期望字符串`)
      }
      if (
        item.line !== undefined &&
        (typeof item.line !== 'number' ||
          !Number.isInteger(item.line) ||
          item.line < 0)
      ) {
        errors.push(`${p}.line: 期望非负整数`)
      }
      if (item.note !== undefined && typeof item.note !== 'string') {
        errors.push(`${p}.note: 期望字符串`)
      }
      if (seen.has(item.fingerprint)) return // 重复 fingerprint：保留首次 note/line
      seen.add(item.fingerprint)
      entries.push({
        fingerprint: item.fingerprint,
        ...(typeof item.ruleId === 'string' ? { ruleId: item.ruleId } : {}),
        ...(typeof item.file === 'string' ? { file: item.file } : {}),
        ...(typeof item.line === 'number' ? { line: item.line } : {}),
        ...(typeof item.note === 'string' ? { note: item.note } : {})
      })
    })
  }
  if (errors.length > 0) {
    return { ok: false, baseline: null, errors }
  }
  return {
    ok: true,
    baseline: {
      version: BASELINE_VERSION,
      ...(typeof raw.contractVersion === 'string'
        ? { contractVersion: raw.contractVersion }
        : {}),
      fingerprintVersion: BASELINE_FINGERPRINT_VERSION,
      ...(typeof raw.generatedAt === 'string'
        ? { generatedAt: raw.generatedAt }
        : {}),
      ...(typeof raw.toolVersion === 'string'
        ? { toolVersion: raw.toolVersion }
        : {}),
      entries
    },
    errors: []
  }
}

export async function loadBaseline(
  filePath: string
): Promise<BaselineParseResult> {
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch (e) {
    return {
      ok: false,
      baseline: null,
      errors: [`$: 无法读取 baseline 文件 ${filePath}: ${(e as Error).message}`]
    }
  }
  return parseBaseline(text)
}

/** 按 fingerprintV2 精确匹配；保持输入诊断顺序 */
export function matchBaseline(
  diagnostics: readonly LintsightDiagnostic[],
  baseline: BaselineFile
): {
  newDiagnostics: LintsightDiagnostic[]
  existingDiagnostics: LintsightDiagnostic[]
  existingFingerprints: Set<string>
} {
  const known = new Set(baseline.entries.map((e) => e.fingerprint))
  const newDiagnostics: LintsightDiagnostic[] = []
  const existingDiagnostics: LintsightDiagnostic[] = []
  for (const d of diagnostics) {
    if (known.has(d.fingerprintV2)) existingDiagnostics.push(d)
    else newDiagnostics.push(d)
  }
  return { newDiagnostics, existingDiagnostics, existingFingerprints: known }
}

export interface WriteBaselineMeta {
  contractVersion: string
  toolVersion: string
  generatedAt?: string
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 原子写 baseline：当前全部诊断（去重 fingerprintV2，按指纹码点排序）。
 * 返回实际写入的 entries 数量；IO 失败向上抛，由调用方收敛 exit 2。
 */
export async function writeBaseline(
  filePath: string,
  diagnostics: readonly LintsightDiagnostic[],
  meta: WriteBaselineMeta
): Promise<number> {
  const seen = new Set<string>()
  const entries: BaselineEntry[] = []
  for (const d of diagnostics) {
    if (seen.has(d.fingerprintV2)) continue
    seen.add(d.fingerprintV2)
    entries.push({
      fingerprint: d.fingerprintV2,
      ruleId: d.ruleId,
      file: d.file,
      line: d.span.line
    })
  }
  entries.sort((a, b) => compareCodePoint(a.fingerprint, b.fingerprint))
  const baseline: BaselineFile = {
    version: BASELINE_VERSION,
    contractVersion: meta.contractVersion,
    fingerprintVersion: BASELINE_FINGERPRINT_VERSION,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    toolVersion: meta.toolVersion,
    entries
  }
  const abs = path.resolve(filePath)
  const dir = path.dirname(abs)
  await mkdir(dir, { recursive: true })
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    await writeFile(tmp, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    await rename(tmp, abs)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
  return entries.length
}
