import { describe, expect, test } from 'bun:test'
import {
  classifyOssfPostHit,
  countBy,
  isScannableFile,
  mapLinesThroughDiff,
  nearLine,
  normalizeRelativePath,
  parseGithubRepo,
  parseSink,
  resolveSinkFile,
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
    expect(rulesForOssfWeakness('Insecure randomness', ['CWE-338'])).toContain(
      'lintsight/no-math-random-secret'
    )
    expect(
      rulesForOssfWeakness('Remote property injection', ['CWE-250', 'CWE-400'])
    ).toContain('lintsight/no-prototype-pollution-syntax')
    expect(
      rulesForOssfWeakness('Remote code execution', ['CWE-502'])
    ).toContain('lintsight-engine/no-code-injection')
  })

  test('resolveSinkFile：精确命中 / 唯一 basename 回退 / 缺失', () => {
    const files = [
      'lib/optimizer/validator.js',
      'lib/content-type-parser.js',
      'test/validator.js',
      'lib/validator.js'
    ]
    expect(resolveSinkFile('lib/optimizer/validator.js', files)).toEqual({
      file: 'lib/optimizer/validator.js',
      exact: true,
      ambiguous: false
    })
    expect(resolveSinkFile('content-type-parser.js', files)).toEqual({
      file: 'lib/content-type-parser.js',
      exact: false,
      ambiguous: false
    })
    // 多 basename 命中时确定性地选最短路径并标注 ambiguous 供数据排查
    const ambiguous = resolveSinkFile('validator.js', files)
    expect(ambiguous).not.toBeNull()
    expect(ambiguous!.ambiguous).toBe(true)
    expect(ambiguous!.file).toBe('lib/validator.js')
    expect(resolveSinkFile('missing.js', files)).toBeNull()
  })

  test('isScannableFile：支持扩展名与 shebang 无扩展名脚本', () => {
    expect(isScannableFile('lib/index.js')).toBe(true)
    expect(isScannableFile('src/main.ts')).toBe(true)
    expect(isScannableFile('bin/public', '#!/usr/bin/env node\n')).toBe(true)
    expect(isScannableFile('bin/http-live', '#!/usr/bin/env node')).toBe(true)
    expect(isScannableFile('bin/public', '#!/bin/sh\n')).toBe(false)
    expect(isScannableFile('config.yaml', 'key: value')).toBe(false)
    expect(isScannableFile('bin/public', undefined)).toBe(false)
  })

  test('mapLinesThroughDiff：前后行号映射（未变/插入/修改/删除）', () => {
    const same = 'a\nb\nc'
    const identity = mapLinesThroughDiff(same, same)
    expect(identity.changed).toBe(false)
    expect(identity.map.slice(1)).toEqual([1, 2, 3])

    const pre = 'a\nb\nc\nd'
    const inserted = mapLinesThroughDiff(pre, 'a\nx\nb\nc\nd')
    expect(inserted.changed).toBe(true)
    expect(inserted.map[1]).toBe(1)
    expect(inserted.map[2]).toBe(3)
    expect(inserted.map[3]).toBe(4)
    expect(inserted.map[4]).toBe(5)

    const modified = mapLinesThroughDiff(
      'a\nold\nc',
      'a\nnew1\nnew2\nc'
    )
    expect(modified.map[1]).toBe(1)
    expect(modified.map[2]).toBe(2)
    expect(modified.map[3]).toBe(4)

    const deleted = mapLinesThroughDiff('a\ngone\nc', 'a\nc')
    expect(deleted.map[1]).toBe(1)
    expect(deleted.map[2]).toBe(0)
    expect(deleted.map[3]).toBe(2)
  })


  test('OSSF post 人工分流分类：syntax-ban / residual-risk / guard-unrecognized / unknown fallback', () => {
    expect(classifyOssfPostHit('CVE-2017-1001004#0').classification).toBe(
      'syntax-ban-expected'
    )
    expect(classifyOssfPostHit('CVE-2017-16029#0').classification).toBe(
      'residual-risk'
    )
    expect(classifyOssfPostHit('CVE-2018-16485#0').classification).toBe(
      'guard-unrecognized'
    )
    expect(classifyOssfPostHit('CVE-XXXX-0000#0')).toEqual({
      classification: 'unclassified',
      note: '未人工分流的新 postPatch 命中，需补充标注或规则修复'
    })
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
