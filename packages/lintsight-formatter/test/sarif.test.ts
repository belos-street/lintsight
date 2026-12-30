/**
 * T2.5 SARIF 2.1.0 报告器测试：schema 结构锁定（平台对接契约）。
 * level 映射 error→error / warning→warning / info→note；rules 数组去重排序。
 * M3 补强：toolVersion / rules 元数据 / partialFingerprints / codeFlows + relatedLocations。
 */
import { describe, expect, test } from 'bun:test'
import { formatSarif, toArtifactUri, type SarifRuleMeta } from '../src/sarif'
import { assertValidSarif, parseValidSarif } from './sarif-schema'

const report = {
  contractVersion: '4',
  files: 2,
  summary: {
    error: 1,
    warning: 1,
    info: 1,
    newError: 1,
    newWarning: 1,
    baselineSuppressed: 0
  },
  diagnostics: [
    {
      contractVersion: '4',
      ruleId: 'lintsight-engine/no-path-traversal',
      severity: 'error',
      message:
        'Untrusted filename from fs.readdirSync reaches fs.readFileSync.',
      file: 'src/lib/db.ts',
      span: { offset: 4791, length: 34, line: 159, column: 33 },
      fingerprint: 'f'.repeat(64),
      fingerprintV2: '1'.repeat(64),
      fingerprintVersion: '2' as const,
      owner: 'lintsight-engine' as const,
      pathEvents: [
        {
          kind: 'source',
          node: 'fs.readdirSync',
          offset: 4700,
          line: 155,
          column: 21
        },
        {
          kind: 'sink',
          node: 'fs.readFileSync',
          offset: 4791,
          line: 159,
          column: 33
        }
      ]
    },
    {
      contractVersion: '4',
      ruleId: 'lintsight/no-sync-io-in-async',
      severity: 'warning',
      message: 'sync io in async',
      file: 'src/a.ts',
      span: { offset: 10, length: 5, line: 3, column: 3 },
      fingerprint: 'e'.repeat(64),
      fingerprintV2: '2'.repeat(64),
      fingerprintVersion: '2' as const,
      owner: 'lintsight-js' as const
    },
    {
      contractVersion: '4',
      ruleId: 'typescript/tsconfig-error',
      severity: 'info',
      message: "Option 'baseUrl' is deprecated.",
      file: 'src/a.ts',
      span: { offset: 0, length: 4, line: 1, column: 1 },
      fingerprint: 'd'.repeat(64),
      fingerprintV2: '3'.repeat(64),
      fingerprintVersion: '2' as const,
      owner: 'oxlint-native' as const
    }
  ]
}

describe('formatSarif（SARIF 2.1.0）', () => {
  const sarif = parseValidSarif(formatSarif(report))

  test('顶层结构：$schema / version / runs[0].tool.driver', () => {
    expect(sarif.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json')
    expect(sarif.version).toBe('2.1.0')
    expect(sarif.runs).toHaveLength(1)
    expect(sarif.runs[0].tool.driver.name).toBe('lintsight')
    // rules 去重且确定性排序（含跨 owner 规则）
    expect(
      sarif.runs[0].tool.driver.rules.map((r: { id: string }) => r.id)
    ).toEqual([
      'lintsight-engine/no-path-traversal',
      'lintsight/no-sync-io-in-async',
      'typescript/tsconfig-error'
    ])
  })

  test('results：ruleIndex / level 映射 / 物理位置', () => {
    const results = sarif.runs[0].results
    expect(results).toHaveLength(3)
    expect(results[0].ruleId).toBe('lintsight-engine/no-path-traversal')
    expect(results[0].ruleIndex).toBe(0)
    expect(results[0].level).toBe('error')
    expect(results[0].message.text).toContain('readdirSync')
    expect(results[0].locations[0].physicalLocation).toEqual({
      artifactLocation: { uri: 'src/lib/db.ts' },
      region: { startLine: 159, startColumn: 33 }
    })
    expect(results[1].level).toBe('warning')
    // type-aware 降级诊断 → SARIF note
    expect(results[2].ruleId).toBe('typescript/tsconfig-error')
    expect(results[2].level).toBe('note')
  })

  test('M3：toolVersion 缺省不写 version/semanticVersion', () => {
    expect(sarif.runs[0].tool.driver.version).toBeUndefined()
    expect(sarif.runs[0].tool.driver.semanticVersion).toBeUndefined()
  })

  test('M3+O4：partialFingerprints 同时输出 V1 兼容键与 V2 稳定键', () => {
    const results = sarif.runs[0].results
    expect(results[0].partialFingerprints).toEqual({
      lintsightFingerprintV1: 'f'.repeat(64),
      lintsightFingerprintV2: '1'.repeat(64)
    })
    expect(results[1].partialFingerprints).toEqual({
      lintsightFingerprintV1: 'e'.repeat(64),
      lintsightFingerprintV2: '2'.repeat(64)
    })
  })

  test('M3：region 0 值兜底夹取 ≥1（schema minimum: 1）', () => {
    // 无 labels 诊断归一化兜底 {line:0,column:0}——落笔 SARIF 前夹取，防非法报告
    const zeroReport = {
      ...report,
      diagnostics: [
        {
          ...report.diagnostics[1],
          span: { offset: 0, length: 0, line: 0, column: 0 },
          pathEvents: [
            { kind: 'source', node: 'x', offset: 0, line: 0, column: 0 }
          ]
        }
      ]
    }
    const out = parseValidSarif(formatSarif(zeroReport))
    const r = (out.runs as any)[0].results[0]
    expect(r.locations[0].physicalLocation.region).toEqual({
      startLine: 1,
      startColumn: 1
    })
    // 证据链事件位置同夹取（threadFlowLocation + relatedLocations 双写面）
    expect(
      r.codeFlows[0].threadFlows[0].locations[0].location.physicalLocation
        .region
    ).toEqual({ startLine: 1, startColumn: 1 })
    expect(r.relatedLocations[0].physicalLocation.region).toEqual({
      startLine: 1,
      startColumn: 1
    })
  })

  test('M3：pathEvents → codeFlows（executionOrder 序）+ relatedLocations 双写，不落 kind 枚举字段', () => {
    const taint = sarif.runs[0].results[0]
    const threadLocations = taint.codeFlows[0].threadFlows[0].locations
    expect(threadLocations).toHaveLength(2)
    expect(threadLocations[0].executionOrder).toBe(1)
    expect(threadLocations[0].location.message.text).toBe(
      'source: fs.readdirSync'
    )
    expect(threadLocations[0].location.physicalLocation.region).toEqual({
      startLine: 155,
      startColumn: 21
    })
    expect(threadLocations[1].executionOrder).toBe(2)
    expect(threadLocations[1].location.message.text).toBe(
      'sink: fs.readFileSync'
    )
    expect(taint.relatedLocations).toHaveLength(2)
    // R6：relatedLocations 唯一 id（1-based，消费者跳转锚点）
    expect(taint.relatedLocations[0].id).toBe(1)
    expect(taint.relatedLocations[1].id).toBe(2)
    expect(taint.relatedLocations[1].message.text).toBe('sink: fs.readFileSync')
    // kind 语义只进 message.text，location 上不出现 schema 外字段
    expect(taint.relatedLocations[0].kind).toBeUndefined()
    // 无证据链的诊断不带 codeFlows/relatedLocations
    expect(sarif.runs[0].results[1].codeFlows).toBeUndefined()
    expect(sarif.runs[0].results[1].relatedLocations).toBeUndefined()
  })

  test('M3：无规则目录回退 — rules[] 仅 id+name（name = 末段）', () => {
    const rules = sarif.runs[0].tool.driver.rules
    expect(rules[0]).toEqual({
      id: 'lintsight-engine/no-path-traversal',
      name: 'no-path-traversal'
    })
  })

  test('M3：规则目录传入 → shortDescription / defaultConfiguration / helpUri', () => {
    const ruleMeta: SarifRuleMeta[] = [
      {
        id: 'lintsight-engine/no-path-traversal',
        name: 'no-path-traversal',
        shortDescription: '外部可控文件名未消毒抵达 fs 读写（CWE-22）',
        fullDescription: '外部可控文件名未消毒抵达 fs 读写（CWE-22）详细说明',
        defaultLevel: 'error',
        helpUri:
          'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2',
        helpText: '避免将请求参数直接拼接进文件路径。',
        tags: ['security', 'CWE-22']
      },
      {
        id: 'typescript/tsconfig-error',
        shortDescription: 'tsconfig 诊断（type-aware 编排降级为 info）',
        defaultLevel: 'note'
      }
    ]
    const out = parseValidSarif(formatSarif(report, { rules: ruleMeta })) as any
    const rules = out.runs[0].tool.driver.rules
    expect(rules[0]).toEqual({
      id: 'lintsight-engine/no-path-traversal',
      name: 'no-path-traversal',
      shortDescription: { text: '外部可控文件名未消毒抵达 fs 读写（CWE-22）' },
      fullDescription: {
        text: '外部可控文件名未消毒抵达 fs 读写（CWE-22）详细说明'
      },
      defaultConfiguration: { level: 'error' },
      helpUri:
        'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2',
      help: { text: '避免将请求参数直接拼接进文件路径。' },
      properties: { tags: ['security', 'CWE-22'] }
    })
    // 无 helpUri（oxlint-native）→ 不写该字段
    expect(rules[2].id).toBe('typescript/tsconfig-error')
    expect(rules[2].helpUri).toBeUndefined()
    expect(rules[2].fullDescription).toBeUndefined()
    expect(rules[2].help).toBeUndefined()
    expect(rules[2].properties).toBeUndefined()
    expect(rules[2].defaultConfiguration).toEqual({ level: 'note' })
  })

  test('M3：toolVersion → driver.version + semanticVersion', () => {
    const out = parseValidSarif(
      formatSarif(report, { toolVersion: '0.3.0' })
    ) as any
    expect(out.runs[0].tool.driver.version).toBe('0.3.0')
    expect(out.runs[0].tool.driver.semanticVersion).toBe('0.3.0')
  })
})

describe('O3 SARIF 官方 schema 合规与 URI 编码', () => {
  test('正常报告（pathEvents/partialFingerprints/toolVersion/rules 元数据）通过官方 schema', () => {
    const ruleMeta: SarifRuleMeta[] = [
      {
        id: 'lintsight-engine/no-path-traversal',
        name: 'no-path-traversal',
        shortDescription: '外部可控文件名未消毒抵达 fs 读写（CWE-22）',
        fullDescription: '外部可控文件名未消毒抵达 fs 读写（CWE-22）',
        defaultLevel: 'error',
        helpUri:
          'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2',
        helpText: '使用白名单校验文件名。',
        tags: ['security', 'CWE-22']
      },
      {
        id: 'lintsight/no-sync-io-in-async',
        name: 'no-sync-io-in-async',
        shortDescription: '禁止在 async 函数内调用文件系统同步 API',
        fullDescription: '禁止在 async 函数内调用文件系统同步 API',
        defaultLevel: 'warning',
        helpUri:
          'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2'
      },
      {
        id: 'typescript/tsconfig-error',
        name: 'tsconfig-error',
        shortDescription: 'tsconfig 诊断（type-aware 编排降级为 info）',
        fullDescription: 'tsconfig 诊断（type-aware 编排降级为 info）',
        defaultLevel: 'note'
      }
    ]
    const text = formatSarif(report, {
      toolVersion: '0.4.0',
      rules: ruleMeta
    })
    const sarif = parseValidSarif(text) as any
    expect(sarif.version).toBe('2.1.0')
    expect(sarif.runs[0].tool.driver.version).toBe('0.4.0')
    expect(sarif.runs[0].results[0].codeFlows).toBeDefined()
    expect(sarif.runs[0].results[0].relatedLocations).toHaveLength(2)
    expect(sarif.runs[0].results[0].partialFingerprints).toEqual({
      lintsightFingerprintV1: 'f'.repeat(64),
      lintsightFingerprintV2: '1'.repeat(64)
    })
  })

  test('空诊断报告通过官方 schema（rules/results 为空数组）', () => {
    const emptyReport = {
      contractVersion: '4',
      files: 0,
      summary: {
        error: 0,
        warning: 0,
        info: 0,
        newError: 0,
        newWarning: 0,
        baselineSuppressed: 0
      },
      diagnostics: []
    }
    const sarif = parseValidSarif(formatSarif(emptyReport)) as any
    expect(sarif.runs).toHaveLength(1)
    expect(sarif.runs[0].results).toEqual([])
    expect(sarif.runs[0].tool.driver.rules).toEqual([])
  })

  test('0 行列坐标夹取后通过官方 schema（含事件位置）', () => {
    const zeroReport = {
      contractVersion: '4',
      files: 1,
      summary: {
        error: 1,
        warning: 0,
        info: 0,
        newError: 1,
        newWarning: 0,
        baselineSuppressed: 0
      },
      diagnostics: [
        {
          ...report.diagnostics[0],
          span: { offset: 0, length: 0, line: 0, column: 0 },
          pathEvents: [
            { kind: 'source', node: 'x', offset: 0, line: 0, column: 0 }
          ]
        }
      ]
    }
    parseValidSarif(formatSarif(zeroReport))
  })

  test('带空格/中文/#/? 的路径 → 合法 URI reference 且输出转义', () => {
    expect(toArtifactUri('src/lib/db.ts')).toBe('src/lib/db.ts')
    expect(toArtifactUri('src\\lib\\db.ts')).toBe('src/lib/db.ts')
    expect(toArtifactUri('src/带 空格/#x?.ts')).toBe(
      'src/%E5%B8%A6%20%E7%A9%BA%E6%A0%BC/%23x%3F.ts'
    )
    expect(toArtifactUri('100%.ts')).toBe('100%25.ts')
    expect(toArtifactUri('/abs/a b.ts')).toBe('/abs/a%20b.ts')

    const specialReport = {
      ...report,
      diagnostics: [
        {
          ...report.diagnostics[1],
          file: 'src/带 空格/#x?.ts',
          pathEvents: [
            {
              kind: 'source',
              node: 'req.query',
              offset: 0,
              line: 2,
              column: 1
            }
          ]
        }
      ]
    }
    const sarif = parseValidSarif(formatSarif(specialReport)) as any
    const result = sarif.runs[0].results[0]
    expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe(
      'src/%E5%B8%A6%20%E7%A9%BA%E6%A0%BC/%23x%3F.ts'
    )
    expect(
      result.relatedLocations[0].physicalLocation.artifactLocation.uri
    ).toBe('src/%E5%B8%A6%20%E7%A9%BA%E6%A0%BC/%23x%3F.ts')
  })

  test('跨文件 PathEvent.file：事件使用自己的文件并编码（O1c 预留）', () => {
    const crossFileReport = {
      ...report,
      diagnostics: [
        {
          ...report.diagnostics[0],
          pathEvents: [
            {
              kind: 'source',
              node: 'req.query',
              offset: 0,
              line: 2,
              column: 1,
              file: 'src/入口 文件.ts'
            },
            {
              kind: 'sink',
              node: 'fs.readFileSync',
              offset: 5,
              line: 9,
              column: 3,
              file: 'src/lib/target.ts'
            }
          ]
        }
      ]
    }
    const sarif = parseValidSarif(formatSarif(crossFileReport)) as any
    const result = sarif.runs[0].results[0]
    expect(
      result.relatedLocations[0].physicalLocation.artifactLocation.uri
    ).toBe('src/%E5%85%A5%E5%8F%A3%20%E6%96%87%E4%BB%B6.ts')
    expect(
      result.relatedLocations[1].physicalLocation.artifactLocation.uri
    ).toBe('src/lib/target.ts')
    expect(
      result.codeFlows[0].threadFlows[0].locations[0].location.physicalLocation
        .artifactLocation.uri
    ).toBe('src/%E5%85%A5%E5%8F%A3%20%E6%96%87%E4%BB%B6.ts')
  })

  test('有/无规则目录两种 rules[] 均通过官方 schema', () => {
    parseValidSarif(formatSarif(report))
    parseValidSarif(
      formatSarif(report, {
        rules: [
          {
            id: 'lintsight/no-sync-io-in-async',
            name: 'no-sync-io-in-async',
            shortDescription: '禁止在 async 函数内调用文件系统同步 API',
            fullDescription: '禁止在 async 函数内调用文件系统同步 API',
            defaultLevel: 'warning',
            helpUri:
              'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2',
            tags: ['performance']
          }
        ]
      })
    )
  })

  test('O2 baselineStatus → properties + existing → SARIF suppressions（schema 合规）', () => {
    const baselineReport = {
      ...report,
      diagnostics: [
        {
          ...report.diagnostics[1],
          baselineStatus: 'new' as const
        },
        {
          ...report.diagnostics[2],
          baselineStatus: 'existing' as const
        }
      ]
    }
    const sarif = parseValidSarif(formatSarif(baselineReport)) as any
    const [newResult, existingResult] = sarif.runs[0].results
    expect(newResult.properties).toEqual({ baselineStatus: 'new' })
    expect(newResult.suppressions).toBeUndefined()
    expect(existingResult.properties).toEqual({ baselineStatus: 'existing' })
    expect(existingResult.suppressions).toEqual([
      {
        kind: 'external',
        status: 'accepted',
        justification: 'matched lintsight baseline'
      }
    ])
  })

  test('校验失败输出 instancePath + message（诊断可定位）', () => {
    expect(() =>
      assertValidSarif({ version: '2.1.0', runs: [{ results: 'bad' }] })
    ).toThrow(/\/runs\/0\/results/)
  })
})
