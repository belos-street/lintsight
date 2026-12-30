/**
 * O4 指纹稳定性度量（模拟编辑场景，v1 vs v2；确定性、离线）。
 *
 * 用法：
 *   bun run scripts/fingerprint-stability.ts                      # fixtures/ts + fixtures/vue
 *   bun run scripts/fingerprint-stability.ts corpus/repos corpus/react-sample
 *
 * 输出：诊断规模/规则数/message 形态统计 + 各模拟编辑场景 v1/v2 稳定率 +
 * v2 同组 occurrence 唯一性 + 诊断行内容编辑（预期失效）校验。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPipeline } from '../packages/lintsight-cli/src/pipeline'
import {
  computeFingerprintV2,
  createLineIndex,
  normalizeLineText,
  toLintsightDiagnostics,
  type LineIndex,
  type NormalizedDiagnostic
} from '@lintsight/diagnostic'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

interface Scenario {
  name: string
  v1Stable: number
  v2Stable: number
  total: number
}

function pct(n: number, total: number): string {
  return total === 0 ? 'n/a' : `${((n / total) * 100).toFixed(1)}%`
}

async function loadLineIndexes(
  files: string[]
): Promise<Map<string, LineIndex>> {
  const map = new Map<string, LineIndex>()
  await Promise.all(
    files.map(async (file) => {
      try {
        const text = await Bun.file(path.resolve(ROOT, file)).text()
        map.set(file, createLineIndex(text))
      } catch {
        map.set(file, createLineIndex(''))
      }
    })
  )
  return map
}

async function loadSources(files: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  await Promise.all(
    files.map(async (file) => {
      try {
        map.set(file, await Bun.file(path.resolve(ROOT, file)).text())
      } catch {
        map.set(file, '')
      }
    })
  )
  return map
}

function compareScenario(
  name: string,
  oldDiags: NormalizedDiagnostic[],
  newDiags: NormalizedDiagnostic[],
  oldIndex: Map<string, LineIndex>,
  newIndex: Map<string, LineIndex>
): Scenario {
  const oldOut = toLintsightDiagnostics(oldDiags, (d) =>
    (oldIndex.get(d.file) ?? createLineIndex('')).lineText(d.span.line)
  )
  const newOut = toLintsightDiagnostics(newDiags, (d) =>
    (newIndex.get(d.file) ?? createLineIndex('')).lineText(d.span.line)
  )
  let v1Stable = 0
  let v2Stable = 0
  for (let i = 0; i < oldOut.length; i++) {
    if (oldOut[i].fingerprint === newOut[i].fingerprint) v1Stable++
    if (oldOut[i].fingerprintV2 === newOut[i].fingerprintV2) v2Stable++
  }
  return { name, v1Stable, v2Stable, total: oldDiags.length }
}

async function main(): Promise<void> {
  const paths =
    process.argv.slice(2).length > 0
      ? process.argv.slice(2)
      : ['fixtures/ts', 'fixtures/vue']
  const result = await runPipeline(paths, { cwd: ROOT, cache: false })
  if (!result.report) {
    console.error(`fingerprint-stability: scan failed — ${result.error}`)
    process.exit(2)
  }
  const diagnostics: NormalizedDiagnostic[] = result.report.diagnostics.map(
    (d) => ({
      ruleId: d.ruleId,
      severity: d.severity,
      message: d.message,
      file: d.file,
      span: d.span
    })
  )
  const files = [...new Set(diagnostics.map((d) => d.file))]
  const oldIndex = await loadLineIndexes(files)
  const sources = await loadSources(files)

  const scenarios: Scenario[] = []

  // 1) 文件顶部插入 5 行注释（行号/offset 漂移）
  {
    const inserted = '// inserted line\n'.repeat(5)
    const newIndex = new Map<string, LineIndex>()
    for (const [file, source] of sources) {
      newIndex.set(file, createLineIndex(inserted + source))
    }
    const newDiags = diagnostics.map((d) => ({
      ...d,
      span: {
        ...d.span,
        offset: d.span.offset + inserted.length,
        line: d.span.line + 5
      }
    }))
    scenarios.push(
      compareScenario(
        'insert-5-lines-above',
        diagnostics,
        newDiags,
        oldIndex,
        newIndex
      )
    )
  }

  // 2) 每行加 2 空格缩进（同行空白归一）
  {
    const newIndex = new Map<string, LineIndex>()
    for (const [file, source] of sources) {
      const indented = source
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n')
      newIndex.set(file, createLineIndex(indented))
    }
    const newDiags = diagnostics.map((d) => ({
      ...d,
      span: {
        ...d.span,
        offset: d.span.offset + 2 * Math.max(1, d.span.line),
        column: d.span.column + 2
      }
    }))
    scenarios.push(
      compareScenario(
        'indent-2-spaces',
        diagnostics,
        newDiags,
        oldIndex,
        newIndex
      )
    )
  }

  // 3) message 渲染参数/文案变化（v1 含 message；v2 不含）
  {
    const newDiags = diagnostics.map((d) => ({
      ...d,
      message: `${d.message} (renamed-var)`
    }))
    scenarios.push(
      compareScenario(
        'message-text-change',
        diagnostics,
        newDiags,
        oldIndex,
        oldIndex
      )
    )
  }

  // 4) 诊断行内容编辑（预期 v2 失效/变化，用于灵敏度对照）
  {
    const newIndex = new Map<string, LineIndex>()
    for (const [file, source] of sources) {
      const modified = source
        .split('\n')
        .map((line) => (line.length > 0 ? `X${line}` : line))
        .join('\n')
      newIndex.set(file, createLineIndex(modified))
    }
    const newDiags = diagnostics.map((d) => ({
      ...d,
      span: {
        ...d.span,
        offset: d.span.offset + Math.max(0, d.span.line - 1),
        column: d.span.column + 1
      }
    }))
    scenarios.push(
      compareScenario(
        'diagnostic-line-edit',
        diagnostics,
        newDiags,
        oldIndex,
        newIndex
      )
    )
  }

  const oldOut = toLintsightDiagnostics(diagnostics, (d) =>
    (oldIndex.get(d.file) ?? createLineIndex('')).lineText(d.span.line)
  )
  const uniqueV2 = new Set(oldOut.map((d) => d.fingerprintV2)).size
  const ruleIds = new Set(diagnostics.map((d) => d.ruleId))
  const messages = new Set(diagnostics.map((d) => d.message))
  const dynamicMessages = diagnostics.filter((d) =>
    /['"`\d]/.test(d.message)
  ).length

  console.log(`scan: ${result.report.files} files / ${diagnostics.length} diagnostics`)
  console.log(
    `rules=${ruleIds.size} uniqueMessages=${messages.size} dynamicMessageCandidates=${dynamicMessages}`
  )
  console.log(`v2Unique=${uniqueV2}/${oldOut.length} (collisions=${oldOut.length - uniqueV2})`)
  console.log('| scenario | total | v1 stable | v2 stable |')
  console.log('| --- | ---: | ---: | ---: |')
  for (const s of scenarios) {
    console.log(
      `| ${s.name} | ${s.total} | ${s.v1Stable} (${pct(s.v1Stable, s.total)}) | ${s.v2Stable} (${pct(s.v2Stable, s.total)}) |`
    )
  }
  // 冒烟：同一诊断 lineText 归一化后再算应稳定
  if (diagnostics.length > 0) {
    const sample = oldOut[0]
    const normalized = normalizeLineText(
      (oldIndex.get(sample.file) ?? createLineIndex('')).lineText(
        sample.span.line
      )
    )
    if (
      computeFingerprintV2(sample, { lineText: normalized }) !==
      sample.fingerprintV2
    ) {
      console.error('fingerprint-stability: normalized line mismatch')
      process.exit(1)
    }
  }
}

if (import.meta.main) await main()
