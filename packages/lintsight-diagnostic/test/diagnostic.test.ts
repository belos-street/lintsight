/**
 * T1.2 diagnostic 防御归一化清单单测（全部来自竖切实证，spike 报告 §关键实证）。
 */
import { describe, expect, test } from 'bun:test'
import {
  CONTRACT_VERSION,
  FINGERPRINT_VERSION,
  computeFingerprint,
  computeFingerprintV2,
  createLineIndex,
  normalizeDiagnostics,
  normalizeFilePath,
  normalizeLineText,
  normalizeRuleId,
  sortDiagnostics,
  suppressSuperseded,
  toLintsightDiagnostic,
  toLintsightDiagnostics,
  TYPE_AWARE_ERROR_RULE_ID,
  type LintsightDiagnostic,
  type NormalizedDiagnostic,
  type PathEvent
} from '../src/index'

const ROOT = '/Users/dev/repo'

const toDiag = (
  d: Parameters<typeof toLintsightDiagnostic>[0]
): ReturnType<typeof toLintsightDiagnostic> =>
  toLintsightDiagnostic(d, { lineText: '' })

describe('normalizeRuleId', () => {
  test('plugin(rule) → plugin/rule', () => {
    expect(normalizeRuleId('eslint(no-debugger)')).toBe('eslint/no-debugger')
    expect(normalizeRuleId('lintsight(no-empty-catch)')).toBe(
      'lintsight/no-empty-catch'
    )
  })
  test('已含 / 或非标准格式原样返回', () => {
    expect(normalizeRuleId('lintsight/no-empty-catch')).toBe(
      'lintsight/no-empty-catch'
    )
    expect(normalizeRuleId('weird')).toBe('weird')
  })
})

describe('normalizeFilePath（双候选兜底）', () => {
  test('相对路径 → 相对项目根', () => {
    expect(normalizeFilePath('fixtures/a.ts', ROOT)).toBe('fixtures/a.ts')
  })
  test('绝对路径 → 相对项目根', () => {
    expect(normalizeFilePath('/Users/dev/repo/fixtures/a.ts', ROOT)).toBe(
      'fixtures/a.ts'
    )
  })
  test('oxlint 剥掉开头 / 的绝对路径（实测怪癖）', () => {
    expect(normalizeFilePath('Users/dev/repo/fixtures/a.ts', ROOT)).toBe(
      'fixtures/a.ts'
    )
  })
  test('项目根带尾斜杠不影响判断', () => {
    expect(normalizeFilePath('fixtures/a.ts', '/Users/dev/repo/')).toBe(
      'fixtures/a.ts'
    )
    expect(
      normalizeFilePath('/Users/dev/repo/fixtures/a.ts', '/Users/dev/repo/')
    ).toBe('fixtures/a.ts')
  })
  test('项目外路径原样返回', () => {
    expect(normalizeFilePath('/somewhere/else/a.ts', ROOT)).toBe(
      '/somewhere/else/a.ts'
    )
    expect(normalizeFilePath('elsewhere/a.ts', ROOT)).toBe('elsewhere/a.ts')
  })
})

describe('fingerprint（M1-DR2）', () => {
  const base: NormalizedDiagnostic = {
    ruleId: 'lintsight/no-empty-catch',
    severity: 'error',
    message: 'Unexpected empty catch block.',
    file: 'fixtures/a.ts',
    span: { offset: 10, length: 7, line: 3, column: 5 }
  }
  test('同输入同指纹，64 位 hex', () => {
    expect(computeFingerprint(base)).toBe(computeFingerprint(base))
    expect(computeFingerprint(base)).toMatch(/^[0-9a-f]{64}$/)
  })
  test('message 文本变化 → 指纹漂移（文案变更为 breaking 的依据）', () => {
    expect(
      computeFingerprint({ ...base, message: 'Different copy.' })
    ).not.toBe(computeFingerprint(base))
  })
  test('span 变化 → 指纹漂移', () => {
    expect(
      computeFingerprint({ ...base, span: { ...base.span, line: 4 } })
    ).not.toBe(computeFingerprint(base))
  })
})

describe('fingerprint v2（O4 上下文稳定指纹）', () => {
  const base: NormalizedDiagnostic = {
    ruleId: 'eslint/no-empty',
    severity: 'error',
    message: 'Empty block statement.',
    file: 'src/a.ts',
    span: { offset: 30, length: 5, line: 3, column: 3 }
  }
  const lineText = '  try {} catch {}'

  test('行号漂移（上方插 5 行）→ v1 变、v2 不变', () => {
    const v1Old = computeFingerprint(base)
    const v1Shifted = computeFingerprint({
      ...base,
      span: { ...base.span, offset: 80, line: 8 }
    })
    expect(v1Shifted).not.toBe(v1Old)

    const ctxOld = { lineText }
    const ctxShifted = { lineText } // 行内容不变，仅行号/offset 变（v2 输入不含位置）
    expect(computeFingerprintV2(base, ctxOld)).toBe(
      computeFingerprintV2(
        { ...base, span: { ...base.span, offset: 80, line: 8 } },
        ctxShifted
      )
    )
  })

  test('message 文案/变量名变化 → v1 变、v2 不变', () => {
    const changed = { ...base, message: "Variable 'renamed' is unused." }
    expect(computeFingerprint(changed)).not.toBe(computeFingerprint(base))
    expect(computeFingerprintV2(changed, { lineText })).toBe(
      computeFingerprintV2(base, { lineText })
    )
  })

  test('同行空白/缩进/尾随空白归一 → v2 稳定；行内容改动 → v2 变化', () => {
    expect(normalizeLineText('  try  {}   catch {}  ')).toBe('try {} catch {}')
    expect(
      computeFingerprintV2(base, { lineText: '  try {} catch {}   ' })
    ).toBe(computeFingerprintV2(base, { lineText }))
    expect(
      computeFingerprintV2(base, { lineText: '  try { throw e } catch {}' })
    ).not.toBe(computeFingerprintV2(base, { lineText }))
  })

  test('createLineIndex：1-based 行文本 / CRLF / 越界空串', () => {
    const idx = createLineIndex('a\r\nb\r\nc')
    expect(idx.lineCount).toBe(3)
    expect(idx.lineText(1)).toBe('a')
    expect(idx.lineText(2)).toBe('b')
    expect(idx.lineText(3)).toBe('c')
    expect(idx.lineText(0)).toBe('')
    expect(idx.lineText(9)).toBe('')
  })

  test('同 (ruleId,file,行文本) 的 occurrence 区分且与输入顺序无关', () => {
    const d1 = { ...base, span: { offset: 10, length: 4, line: 2, column: 1 } }
    const d2 = { ...base, span: { offset: 40, length: 4, line: 2, column: 17 } }
    const line = 'x = 1; x = 1'
    const out1 = toLintsightDiagnostics([d1, d2], () => line)
    const out2 = toLintsightDiagnostics([d2, d1], () => line)
    expect(out1[0].fingerprintV2).not.toBe(out1[1].fingerprintV2)
    expect(out1[0].fingerprintV2).toBe(out2[1].fingerprintV2)
    expect(out1[1].fingerprintV2).toBe(out2[0].fingerprintV2)
    expect(out1.every((d) => d.fingerprintVersion === '2')).toBe(true)
    expect(out1[0].fingerprintV2).toBe(
      computeFingerprintV2(d1, { lineText: line, occurrence: 1 })
    )
    expect(out1[1].fingerprintV2).toBe(
      computeFingerprintV2(d2, { lineText: line, occurrence: 2 })
    )
    expect(out1[1].fingerprintV2).not.toBe(
      computeFingerprintV2(d2, { lineText: line, occurrence: 1 })
    )
  })

  test('同文件同规则重复命中（不同行相同文本）→ occurrence 稳定且行漂移不变', () => {
    const mk = (line: number, offset: number) => ({
      ...base,
      span: { offset, length: 4, line, column: 1 }
    })
    const oldA = mk(2, 10)
    const oldB = mk(5, 60)
    const newA = mk(7, 90)
    const newB = mk(10, 140)
    const outOld = toLintsightDiagnostics([oldA, oldB], () => 'eval(x)')
    const outNew = toLintsightDiagnostics([newA, newB], () => 'eval(x)')
    expect(outOld[0].fingerprintV2).toBe(outNew[0].fingerprintV2)
    expect(outOld[1].fingerprintV2).toBe(outNew[1].fingerprintV2)
    expect(outOld[0].fingerprintV2).not.toBe(outOld[1].fingerprintV2)
  })
})

describe('owner 推导与统一模型', () => {
  test('lintsight/ 前缀 → lintsight-js，其余 → oxlint-native', () => {
    const d = toDiag({
      ruleId: 'lintsight/no-empty-catch',
      severity: 'error',
      message: 'm',
      file: 'a.ts',
      span: { offset: 0, length: 1, line: 1, column: 1 }
    })
    expect(d.owner).toBe('lintsight-js')
    expect(d.contractVersion).toBe(CONTRACT_VERSION)
    expect(CONTRACT_VERSION).toBe('5')
    expect(d.fingerprintVersion).toBe(FINGERPRINT_VERSION)
    expect(FINGERPRINT_VERSION).toBe('2')
    expect(d.fingerprintV2).toMatch(/^[0-9a-f]{64}$/)
    expect(
      toDiag({
        ruleId: 'eslint/no-debugger',
        severity: 'warning',
        message: 'm',
        file: 'a.ts',
        span: { offset: 0, length: 1, line: 1, column: 1 }
      }).owner
    ).toBe('oxlint-native')
  })

  test('owner 推导：lintsight-engine/ 前缀 → lintsight-engine', () => {
    expect(
      toDiag({
        ruleId: 'lintsight-engine/no-path-traversal',
        severity: 'error',
        message: 'm',
        file: 'a.ts',
        span: { offset: 0, length: 1, line: 1, column: 1 }
      }).owner
    ).toBe('lintsight-engine')
  })

  test('pathEvents 透传（契约 v2）：非空保留，空/缺省省略', () => {
    const events: PathEvent[] = [
      {
        kind: 'source',
        node: 'req.query.name',
        offset: 10,
        line: 3,
        column: 5
      },
      {
        kind: 'sink',
        node: 'fs.readFileSync',
        offset: 40,
        line: 5,
        column: 3
      }
    ]
    const withEvents = toDiag({
      ruleId: 'lintsight-engine/no-path-traversal',
      severity: 'error',
      message: 'm',
      file: 'a.ts',
      span: { offset: 40, length: 1, line: 5, column: 3 },
      pathEvents: events
    })
    expect(withEvents.pathEvents).toEqual(events)

    const empty = toDiag({
      ruleId: 'lintsight-engine/no-path-traversal',
      severity: 'error',
      message: 'm',
      file: 'a.ts',
      span: { offset: 40, length: 1, line: 5, column: 3 },
      pathEvents: []
    })
    expect(empty.pathEvents).toBeUndefined()
    expect(
      toDiag({
        ruleId: 'lintsight/no-empty-catch',
        severity: 'error',
        message: 'm',
        file: 'a.ts',
        span: { offset: 0, length: 1, line: 1, column: 1 }
      }).pathEvents
    ).toBeUndefined()
  })
})

describe('确定性排序（M1-DR4）', () => {
  test('乱序输入 → (file, offset, ruleId) 稳定有序', () => {
    const mk = (file: string, offset: number, ruleId: string) =>
      toDiag({
        ruleId,
        severity: 'warning',
        message: 'm',
        file,
        span: { offset, length: 1, line: 1, column: 1 }
      })
    const input = [
      mk('b.ts', 1, 'z/rule'),
      mk('a.ts', 9, 'a/rule'),
      mk('a.ts', 2, 'z/rule'),
      mk('a.ts', 2, 'a/rule')
    ]
    const out = sortDiagnostics([...input])
    expect(out.map((d) => `${d.file}:${d.span.offset}:${d.ruleId}`)).toEqual([
      'a.ts:2:a/rule',
      'a.ts:2:z/rule',
      'a.ts:9:a/rule',
      'b.ts:1:z/rule'
    ])
  })
})

describe('normalizeDiagnostics', () => {
  test('oxlint JSON → 归一化 DTO，无 labels 时 span 兜底零值', () => {
    const out = normalizeDiagnostics(
      {
        diagnostics: [
          {
            message: 'm',
            code: 'eslint(x)',
            severity: 'warning',
            filename: 'Users/dev/repo/a.ts',
            labels: []
          }
        ],
        number_of_files: 1,
        number_of_rules: 9
      },
      ROOT
    )
    expect(out[0]).toEqual({
      ruleId: 'eslint/x',
      severity: 'warning',
      message: 'm',
      file: 'a.ts',
      span: { offset: 0, length: 0, line: 0, column: 0 }
    })
  })

  test('O5 畸形条目防御：缺 filename 的 oxlint 读入失败诊断跳过；坏 labels 兜底零 span', () => {
    const out = normalizeDiagnostics(
      {
        diagnostics: [
          {
            // oxlint 非 UTF-8/读入失败诊断：无 filename、无 labels（实测形态）
            message:
              'Failed to open file bad.ts with error "stream did not contain valid UTF-8"',
            severity: 'error',
            labels: []
          } as unknown as Parameters<
            typeof normalizeDiagnostics
          >[0]['diagnostics'][number],
          {
            message: 'm',
            code: 'eslint(x)',
            severity: 'warning',
            filename: 'a.ts',
            labels: 'not-array' as unknown as { span: OxlintSpan }[]
          },
          {
            message: 'm2',
            code: 'eslint(y)',
            severity: 'error',
            filename: 'b.ts',
            labels: [{} as { span: OxlintSpan }]
          }
        ],
        number_of_files: 2,
        number_of_rules: 2
      },
      ROOT
    )
    expect(out).toHaveLength(2)
    expect(out[0].file).toBe('a.ts')
    expect(out[0].span).toEqual({ offset: 0, length: 0, line: 0, column: 0 })
    expect(out[1].file).toBe('b.ts')
    expect(out[1].span).toEqual({ offset: 0, length: 0, line: 0, column: 0 })
  })

  test('type-aware 编排（spike ③）：typescript(tsconfig-error) 降级为 info', () => {
    const out = normalizeDiagnostics(
      {
        diagnostics: [
          {
            message: "Option 'baseUrl' is deprecated.",
            code: 'typescript(tsconfig-error)',
            severity: 'error',
            filename: 'a.ts',
            labels: [{ span: { offset: 0, length: 4, line: 1, column: 1 } }]
          }
        ],
        number_of_files: 1,
        number_of_rules: 1
      },
      ROOT
    )
    expect(out[0].ruleId).toBe(TYPE_AWARE_ERROR_RULE_ID)
    expect(out[0].severity).toBe('info')
  })

  test('无 code 诊断细分（corpus 扩容实测）：parse 错误与插件崩溃分开归一', () => {
    const out = normalizeDiagnostics(
      {
        diagnostics: [
          {
            // 解析错误（故意残缺片段 / CJS-ESM 混用）——非引擎侧缺陷
            message: 'Cannot use import statement outside a module',
            severity: 'error',
            filename: 'a.cjs',
            labels: [{ span: { offset: 0, length: 0, line: 1, column: 1 } }]
          },
          {
            // JS plugin 崩溃（spike 实测形态）
            message: 'Error running JS plugin',
            severity: 'error',
            filename: 'b.ts',
            labels: []
          }
        ],
        number_of_files: 2,
        number_of_rules: 1
      } as never,
      ROOT
    )
    expect(out[0].ruleId).toBe('internal/parse-error')
    expect(out[1].ruleId).toBe('internal/oxlint-plugin-error')
  })
})

describe('suppressSuperseded（M2 T2.5 双报消解，design-m2 §4.4）', () => {
  const diag = (
    ruleId: string,
    file: string,
    line: number,
    offset: number
  ): LintsightDiagnostic => ({
    contractVersion: CONTRACT_VERSION,
    ruleId,
    severity: 'error',
    message: 'm',
    file,
    span: { offset, length: 10, line, column: 1 },
    fingerprint: 'f'.repeat(64),
    fingerprintV2: 'e'.repeat(64),
    fingerprintVersion: FINGERPRINT_VERSION,
    owner: ruleId.startsWith('lintsight-engine/')
      ? 'lintsight-engine'
      : ruleId.startsWith('lintsight/')
        ? 'lintsight-js'
        : 'oxlint-native'
  })

  test('engine 命中行 → 同文件同行 JS 版抑制；他行/他文件保留', () => {
    const input = [
      diag('lintsight/no-non-literal-fs-filename', 'a.ts', 159, 4700), // 同行 → 抑制
      diag('lintsight/no-non-literal-fs-filename', 'a.ts', 155, 4400), // 他行 → 保留
      diag('lintsight/no-non-literal-fs-filename', 'b.ts', 159, 4700), // 他文件 → 保留
      diag('lintsight-engine/no-path-traversal', 'a.ts', 159, 4791), // engine 恒保留
      diag('eslint/no-var', 'a.ts', 159, 100) // 非 lintsight-js → 不受消解影响
    ]
    const out = suppressSuperseded(input)
    // 纯过滤保序：a.ts:159 的 JS 版被抑制，其余原序保留
    expect(out.map((d) => `${d.ruleId}@${d.file}:${d.span.line}`)).toEqual([
      'lintsight/no-non-literal-fs-filename@a.ts:155',
      'lintsight/no-non-literal-fs-filename@b.ts:159',
      'lintsight-engine/no-path-traversal@a.ts:159',
      'eslint/no-var@a.ts:159'
    ])
  })

  test('engine→engine 消解：no-code-injection 同位置抑制 no-eval；他行保留', () => {
    const input = [
      diag('lintsight-engine/no-eval', 'a.ts', 24, 100),
      diag('lintsight-engine/no-code-injection', 'a.ts', 24, 100),
      diag('lintsight-engine/no-eval', 'a.ts', 25, 200)
    ]
    const out = suppressSuperseded(input)
    expect(out.map((d) => `${d.ruleId}@${d.span.line}`)).toEqual([
      'lintsight-engine/no-code-injection@24',
      'lintsight-engine/no-eval@25'
    ])
  })

  test('engine→JS 消解：no-html-injection 抑制同位置 M1 innerHTML 诊断', () => {
    const input = [
      diag('lintsight/no-innerhtml-assignment', 'a.ts', 10, 50),
      diag('lintsight-engine/no-html-injection', 'a.ts', 10, 55)
    ]
    const out = suppressSuperseded(input)
    expect(out.map((d) => d.ruleId)).toEqual([
      'lintsight-engine/no-html-injection'
    ])
  })

  test('无 engine 命中 → 原样返回（零开销路径）', () => {
    const input = [diag('lintsight/no-non-literal-fs-filename', 'a.ts', 1, 0)]
    expect(suppressSuperseded(input)).toEqual(input)
  })
})
