/**
 * T1.18 语料库基线核心库单测（双报检测 / 指纹摘要 / 基线 diff）。
 * 端到端扫描门禁在 scripts/corpus-baseline.ts（需语料克隆，不进 bun test）。
 */
import { describe, expect, test } from 'bun:test'
import {
  buildDigest,
  detectDoubleReports,
  diffDigest,
  mapCodefixes,
  parseChallengesYml
} from './corpus-lib'
import type { LintsightDiagnostic } from '@lintsight/diagnostic'

function diag(
  ruleId: string,
  owner: 'lintsight-js' | 'oxlint-native',
  file = 'a.ts',
  offset = 0,
  length = 5
): LintsightDiagnostic {
  return {
    contractVersion: '1',
    ruleId,
    severity: 'error',
    message: 'm',
    file,
    span: { offset, length, line: 1, column: 1 },
    fingerprint: `${ruleId}-${file}-${offset}`,
    owner
  }
}

describe('corpus-lib: 双报检测', () => {
  test('同位置跨引擎双 owner → 双报事件', () => {
    const events = detectDoubleReports([
      diag('lintsight/no-empty-catch', 'lintsight-js', 'a.ts', 100, 11),
      diag('eslint/no-empty', 'oxlint-native', 'a.ts', 100, 11)
    ])
    expect(events).toHaveLength(1)
    expect(events[0].file).toBe('a.ts')
    expect(events[0].rules.map((r) => r.owner).sort()).toEqual([
      'lintsight-js',
      'oxlint-native'
    ])
  })

  test('同引擎多规则 / 不同位置 / 不同文件 → 不算双报', () => {
    const events = detectDoubleReports([
      diag('eslint/no-empty', 'oxlint-native', 'a.ts', 100, 11),
      diag('eslint/no-unused-vars', 'oxlint-native', 'a.ts', 100, 11), // 同位置同引擎
      diag('lintsight/no-empty-catch', 'lintsight-js', 'a.ts', 200, 11), // 同文件不同位置
      diag('lintsight/no-empty-catch', 'lintsight-js', 'b.ts', 100, 11) // 不同文件
    ])
    expect(events).toHaveLength(0)
  })

  test('engine 同位置多规则 → 双报事件；engine 与 JS/native 同位置亦计入', () => {
    const engineDiag = (
      ruleId: string,
      owner: 'lintsight-engine' | 'lintsight-js' | 'oxlint-native',
      offset: number
    ): LintsightDiagnostic => ({
      ...diag(ruleId, 'oxlint-native', 'a.ts', offset),
      owner
    })
    const events = detectDoubleReports([
      engineDiag('lintsight-engine/no-code-injection', 'lintsight-engine', 0),
      engineDiag('lintsight-engine/no-eval', 'lintsight-engine', 0),
      engineDiag('lintsight-engine/no-path-traversal', 'lintsight-engine', 10),
      engineDiag('lintsight/no-non-literal-fs-filename', 'lintsight-js', 10)
    ])
    expect(events).toHaveLength(2)
    expect(events.every((e) => e.file === 'a.ts')).toBeTrue()
    expect(events[0].rules.map((r) => r.ruleId)).toEqual([
      'lintsight-engine/no-code-injection',
      'lintsight-engine/no-eval'
    ])
    expect(events[1].rules.map((r) => r.ruleId)).toEqual([
      'lintsight-engine/no-path-traversal',
      'lintsight/no-non-literal-fs-filename'
    ])
  })

  test('语义独立白名单：sync-io + path-traversal 同位置不算双报；其他组合仍算', () => {
    const engineDiag = (
      ruleId: string,
      owner: 'lintsight-engine' | 'lintsight-js'
    ): LintsightDiagnostic => ({
      ...diag(ruleId, 'oxlint-native', 'a.ts', 12, 14),
      owner
    })
    expect(
      detectDoubleReports([
        engineDiag('lintsight-engine/no-path-traversal', 'lintsight-engine'),
        engineDiag('lintsight/no-sync-io-in-async', 'lintsight-js')
      ])
    ).toHaveLength(0)
    expect(
      detectDoubleReports([
        engineDiag('lintsight-engine/no-path-traversal', 'lintsight-engine'),
        engineDiag('lintsight/no-non-literal-fs-filename', 'lintsight-js')
      ])
    ).toHaveLength(1)
  })

  test('双报事件按 file+offset 确定性排序', () => {
    const events = detectDoubleReports([
      diag('lintsight/no-empty-catch', 'lintsight-js', 'b.ts', 5, 1),
      diag('eslint/no-empty', 'oxlint-native', 'b.ts', 5, 1),
      diag('lintsight/no-empty-catch', 'lintsight-js', 'a.ts', 9, 1),
      diag('eslint/no-empty', 'oxlint-native', 'a.ts', 9, 1)
    ])
    expect(events.map((e) => e.file)).toEqual(['a.ts', 'b.ts'])
  })
})

describe('corpus-lib: 摘要与 diff', () => {
  test('buildDigest：byRule 计数排序 + 指纹哈希稳定', () => {
    const d1 = buildDigest([
      diag('r/b', 'oxlint-native'),
      diag('r/a', 'oxlint-native'),
      diag('r/a', 'oxlint-native', 'b.ts')
    ])
    expect(d1.total).toBe(3)
    expect(d1.byRule).toEqual({ 'r/a': 2, 'r/b': 1 })
    const d2 = buildDigest([
      diag('r/a', 'oxlint-native', 'b.ts'),
      diag('r/b', 'oxlint-native'),
      diag('r/a', 'oxlint-native')
    ])
    expect(d2.fingerprintsHash).toBe(d1.fingerprintsHash) // 顺序无关
  })

  test('diffDigest：一致 → unchanged；增删 → 指纹级与 ruleId 级差异', () => {
    const base = buildDigest([
      diag('r/a', 'oxlint-native'),
      diag('r/b', 'oxlint-native', 'b.ts', 10)
    ])
    expect(diffDigest(base, buildDigest([
      diag('r/a', 'oxlint-native'),
      diag('r/b', 'oxlint-native', 'b.ts', 10)
    ])).unchanged).toBe(true)

    const current = buildDigest([
      diag('r/a', 'oxlint-native'),
      diag('r/c', 'oxlint-native', 'c.ts', 20)
    ])
    const diff = diffDigest(base, current)
    expect(diff.unchanged).toBe(false)
    expect(diff.byRuleDelta).toEqual({ 'r/b': -1, 'r/c': 1 })
    expect(diff.newFingerprints).toEqual(['r/c-c.ts-20'])
    expect(diff.goneFingerprints).toEqual(['r/b-b.ts-10'])
  })
})

describe('corpus-lib: challenges.yml 解析（juice-shop 召回制度化）', () => {
  const YML = `-
  name: 'Password Hash Leak'
  category: 'Sensitive Data Exposure'
  description: "Obtain the password (hash) of the currently logged-in user."
  difficulty: 2
  hints:
    - 'You need to understand what happens "behind the scenes".'
    - 'Look for an API endpoint that already returns some user information.'
  mitigationUrl: 'https://owasp.org/API-Security/editions/2019/en/0xa3-excessive-data-exposure'
  key: passwordHashLeakChallenge
  disabledEnv:
    - Docker
-
  name: 'CSRF' # FIXME No e2e test automation!
  category: 'Broken Access Control'
  description: 'Perform a CSRF attack.'
  key: csrfChallenge
-
  name: 'No Key Item'
  category: 'Misc'
`

  test('块分隔 - + 两空格字段 → key/name/category；嵌套列表跳过', () => {
    const items = parseChallengesYml(YML)
    expect(items).toHaveLength(2) // 第 3 项无 key 不入册
    expect(items[0]).toEqual({
      key: 'passwordHashLeakChallenge',
      name: 'Password Hash Leak',
      category: 'Sensitive Data Exposure'
    })
    expect(items[1].key).toBe('csrfChallenge')
  })

  test('引号剥离取成对引号内内容（YAML 注释尾巴不影响 name）', () => {
    const items = parseChallengesYml(YML)
    expect(items[1].name).toBe('CSRF')
  })

  test('末尾无块分隔符 → 最后一个完整 item 仍入册', () => {
    const items = parseChallengesYml('-\n  key: aChallenge\n  name: A\n')
    expect(items).toEqual([
      { key: 'aChallenge', name: 'A', category: '' }
    ])
  })
})

describe('corpus-lib: codefixes 文件名映射', () => {
  test('<key>_<n>.ts / <key>_<n>_correct.ts → key 归组', () => {
    const map = mapCodefixes([
      'data/static/codefixes/unionSqlInjectionChallenge_1.ts',
      'data/static/codefixes/unionSqlInjectionChallenge_2.ts',
      'data/static/codefixes/unionSqlInjectionChallenge_3_correct.ts',
      'data/static/codefixes/dbSchemaChallenge_1.ts'
    ])
    expect(map.get('unionSqlInjectionChallenge')).toHaveLength(3)
    expect(map.get('dbSchemaChallenge')).toEqual([
      'data/static/codefixes/dbSchemaChallenge_1.ts'
    ])
    expect(map.size).toBe(2)
  })
})
