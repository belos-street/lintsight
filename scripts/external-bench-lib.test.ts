import { describe, expect, test } from 'bun:test'
import {
  countBy,
  nearLine,
  normalizeRelativePath,
  parseGithubRepo,
  parseSink,
  rulesForOssfWeakness,
  rulesForSecBenchClass,
  stratifiedSample
} from './external-bench-lib'
import { readExternalManifest } from './external-bench-sync'

describe('external-bench-lib 纯函数', () => {
  test('stratifiedSample：按组轮询采样、保序确定、limit=0 全量', () => {
    const items = [
      { id: 'a1', g: 'a' },
      { id: 'a2', g: 'a' },
      { id: 'b1', g: 'b' },
      { id: 'c1', g: 'c' }
    ]
    expect(
      stratifiedSample(items, 3, (x) => x.g).map((x) => x.id)
    ).toEqual(['a1', 'b1', 'c1'])
    // limit >= 总数 → 直接返回排序后全量
    expect(
      stratifiedSample(items, 4, (x) => x.g).map((x) => x.id)
    ).toEqual(['a1', 'a2', 'b1', 'c1'])
    expect(stratifiedSample(items, 0, (x) => x.g)).toHaveLength(4)
  })

  test('parseSink / 路径归一 / github repo 解析', () => {
    expect(parseSink('lib/field.js:50:20')).toEqual({
      file: 'lib/field.js',
      line: 50,
      column: 20
    })
    expect(parseSink('index.js:5')).toEqual({
      file: 'index.js',
      line: 5,
      column: 1
    })
    expect(parseSink('n/a')).toBeNull()
    expect(normalizeRelativePath('./src\\a.ts')).toBe('src/a.ts')
    expect(parseGithubRepo('https://github.com/lodash/lodash.git')).toEqual({
      owner: 'lodash',
      name: 'lodash'
    })
    expect(parseGithubRepo('not-github')).toBeNull()
    expect(nearLine(10, 12, 3)).toBeTrue()
    expect(nearLine(10, 14, 3)).toBeFalse()
    expect(countBy(['a', 'b', 'a'], (x) => x)).toEqual({ a: 2, b: 1 })
  })

  test('SecBench/OSSF 规则映射', () => {
    expect(rulesForSecBenchClass('prototype-pollution')).toContain(
      'lintsight-engine/no-prototype-pollution-merge'
    )
    expect(rulesForSecBenchClass('redos')).toEqual([
      'lintsight/no-unsafe-regex'
    ])
    expect(
      rulesForOssfWeakness('Uncontrolled data used in path expression', [
        'CWE-022'
      ])
    ).toContain('lintsight-engine/no-path-traversal')
    expect(
      rulesForOssfWeakness('Prototype-polluting function', ['CWE-915'])
    ).toContain('lintsight-engine/no-prototype-pollution-merge')
    expect(
      rulesForOssfWeakness('Polynomial regular expression used on uncontrolled data', [
        'CWE-1333'
      ])
    ).toContain('lintsight/no-unsafe-regex')
    expect(
      rulesForOssfWeakness('Database query built from user-controlled sources', [
        'CWE-89'
      ])
    ).toContain('lintsight/no-sql-concat')
  })

  test('external manifest：数据集与 commit 锁定完整', async () => {
    const manifest = await readExternalManifest()
    const names = manifest.datasets.map((d) => d.name)
    expect(names).toEqual([
      'secbench',
      'ossf-cve',
      'bugjs',
      'codeql-js',
      'semgrep-rules'
    ])
    for (const d of manifest.datasets) {
      expect(d.commit).toMatch(/^[0-9a-f]{40}$/)
    }
  })
})
