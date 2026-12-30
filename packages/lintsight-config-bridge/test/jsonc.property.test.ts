/**
 * O5 2.1 JSONC 解析属性测试（固定种子、无外部依赖、确定性可复现）。
 * 覆盖：合法 JSON 往返（注释/空白/尾随逗号/转义/中文/emoji）；非法截断/未闭合
 * 注释/未闭合字符串必须抛 Error 而不挂起；strip* 不误伤字符串内 `//`、`/*`、`,`。
 */
import { describe, expect, test } from 'bun:test'
import {
  parseJsonc,
  stripJsonComments,
  stripTrailingCommas
} from '../src/jsonc'

/** 确定性 PRNG（mulberry32） */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SEEDS = [1, 42, 1337, 20261230, 0xdeadbeef]
const rawIters = Number(process.env.JSONC_PROP_ITERS ?? 200)
const ITERATIONS = Number.isInteger(rawIters) && rawIters > 0 ? rawIters : 200

function pick<T>(r: () => number, list: readonly T[]): T {
  return list[Math.floor(r() * list.length)]
}

function randomString(r: () => number): string {
  const pieces = [
    'a',
    'Z',
    '0',
    ' ',
    '"',
    '\\',
    '//',
    '/*',
    '*/',
    ',',
    '\n',
    '\t',
    '中文',
    '😀',
    '\\"',
    '\\\\',
    'null',
    ':',
    '[',
    ']'
  ]
  const len = Math.floor(r() * 8)
  let s = ''
  for (let i = 0; i < len; i++) s += pick(r, pieces)
  return s
}

function randomValue(r: () => number, depth = 0): unknown {
  if (depth >= 3 || r() < 0.45) {
    return pick(r, [
      null,
      true,
      false,
      Math.floor(r() * 200) - 100,
      r() * 100 - 50,
      randomString(r)
    ])
  }
  if (r() < 0.5) {
    const n = Math.floor(r() * 4)
    return Array.from({ length: n }, () => randomValue(r, depth + 1))
  }
  const obj: Record<string, unknown> = {}
  const n = Math.floor(r() * 4)
  for (let i = 0; i < n; i++) {
    obj[randomString(r) || `k${i}`] = randomValue(r, depth + 1)
  }
  return obj
}

/** 合法位置插入的空白/注释（注释内容不含块注释终止符与换行） */
function trivia(r: () => number): string {
  const n = Math.floor(r() * 3)
  let out = ''
  for (let i = 0; i < n; i++) {
    const kind = pick(r, ['ws', 'line', 'block', 'ws', 'line'] as const)
    if (kind === 'ws') out += pick(r, [' ', '\n', '\t', '  \n  '])
    else if (kind === 'line')
      out += `// ${randomString(r).replace(/[\r\n]/g, ' ')}\n`
    else out += `/* ${randomString(r).replace(/\*\//g, '* /')} */`
  }
  return out
}

function emitJsonc(r: () => number, value: unknown): string {
  const pad = () => trivia(r)
  if (value === null || typeof value !== 'object') {
    return pad() + JSON.stringify(value) + pad()
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return pad() + '[' + pad() + ']' + pad()
    const items = value.map((v) => emitJsonc(r, v))
    const trailing = r() < 0.5 ? ',' : ''
    return (
      pad() +
      '[' +
      pad() +
      items.join(',' + pad()) +
      pad() +
      trailing +
      pad() +
      ']' +
      pad()
    )
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return pad() + '{' + pad() + '}' + pad()
  const body = entries
    .map(
      ([k, v]) =>
        pad() + JSON.stringify(k) + pad() + ':' + pad() + emitJsonc(r, v)
    )
    .join(',' + pad())
  const trailing = r() < 0.5 ? ',' : ''
  return pad() + '{' + pad() + body + pad() + trailing + pad() + '}' + pad()
}

describe('O5 JSONC 属性测试', () => {
  test(`合法 JSON 往返 ${ITERATIONS} 组（固定种子）`, () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const seed = (SEEDS[i % SEEDS.length] + i * 7919) >>> 0
      const r = rng(seed)
      const value = randomValue(r)
      const text = emitJsonc(r, value)
      let parsed: unknown
      try {
        parsed = parseJsonc(text)
      } catch (e) {
        throw new Error(
          `seed=${seed} JSONC parse failed: ${(e as Error).message}\n${text}`,
          { cause: e }
        )
      }
      try {
        expect(parsed).toEqual(value)
      } catch (e) {
        throw new Error(
          `seed=${seed} roundtrip mismatch: ${(e as Error).message}\n${text}`,
          { cause: e }
        )
      }
    }
  })

  test('非法输入（截断/未闭合字符串/未闭合注释）抛 Error 而非挂起', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const seed = (SEEDS[i % SEEDS.length] + i * 104729) >>> 0
      const r = rng(seed)
      // 包一层对象再随机截断：切片缺少闭合 `}`，必为非法 JSON
      const valid = JSON.stringify({ v: randomValue(r) })
      const cut = Math.floor(r() * (valid.length - 1)) + 1
      const cases = [
        valid.slice(0, cut), // 截断（含非空/空）
        '"unterminated',
        '"escaped \\" still open',
        '{"a": 1} /* never closed',
        '/* only comment',
        '{ "a": "\\', // 末尾反斜杠
        '[1,,2]',
        '{"a":1} trailing'
      ]
      for (const text of cases) {
        expect(
          () => parseJsonc(text),
          `seed=${seed} input=${JSON.stringify(text)}`
        ).toThrow()
      }
      // 明确未闭合块注释错误文案
      expect(() => parseJsonc('{} /* unclosed')).toThrow(
        /unterminated block comment/
      )
    }
  })

  test('stripJsonComments / stripTrailingCommas 不误伤字符串内 //、/*、逗号、转义引号', () => {
    const src = `{
      // 注释
      "url": "http://keep-me//x",
      "block": "/* keep */",
      "comma": "a,b,}",
      "escaped": "quote \\" // /* , still string",
      "trail": [1, 2, ],
    }`
    const stripped = stripJsonComments(src)
    expect(stripped).toContain('"http://keep-me//x"')
    expect(stripped).toContain('"/* keep */"')
    expect(stripped).toContain('"quote \\" // /* , still string"')
    expect(stripped).not.toContain('// 注释')

    const noTrailing = stripTrailingCommas(stripped)
    expect(noTrailing).not.toContain('[1, 2, ]')
    expect(noTrailing).toContain('"a,b,}"')
    expect(noTrailing).toContain('"quote \\" // /* , still string"')

    const parsed = JSON.parse(noTrailing) as Record<string, unknown>
    expect(parsed).toEqual({
      url: 'http://keep-me//x',
      block: '/* keep */',
      comma: 'a,b,}',
      escaped: 'quote " // /* , still string',
      trail: [1, 2]
    })

    // CRLF 行注释 + 文件尾行注释
    expect(parseJsonc('{\r\n // c\r\n "a": 1\r\n}')).toEqual({ a: 1 })
    expect(parseJsonc('{"a": 1} // tail')).toEqual({ a: 1 })
  })
})
