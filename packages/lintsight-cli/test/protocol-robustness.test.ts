/**
 * O5 2.2 协议桥接健壮性：
 * - parseEngineRecord 边界/随机畸形记录（永不抛异常，非法返回 null）；
 * - runEngine 假脚本：空行/CRLF、多 summary、尾后记录、非法 UTF-8、超长行、超大 stderr；
 * - runOxlint + pipeline：非 JSON / 截断 JSON / 超大 stderr → output=null 且 exit 2 契约保持。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  expectedEngineRules,
  parseEngineRecord,
  runEngine
} from '../src/engine-bridge'
import { runOxlint } from '../src/oxlint-bridge'
import { runPipeline } from '../src/pipeline'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-protocol-robust-'))
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

function setEnv(name: string, value: string | undefined): () => void {
  const prev = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => {
    if (prev === undefined) delete process.env[name]
    else process.env[name] = prev
  }
}

/** sh 单引号转义（假脚本快速启动：避免每个用例付 Bun 启动成本） */
function shQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`
}

async function shellScript(name: string, body: string): Promise<string> {
  const file = path.join(TMP, `${name.replace(/\.sh$/, '')}.sh`)
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
  return file
}

function printfLines(...lines: string[]): string {
  return `printf '%s\\n' ${lines.map(shQuote).join(' ')}`
}

const SUMMARY = JSON.stringify({
  type: 'summary',
  version: 'test',
  files: 1,
  rules: expectedEngineRules()
})

const VALID_DIAG = {
  type: 'diagnostic',
  ruleId: 'lintsight-engine/no-eval',
  severity: 'error',
  message: 'eval()',
  file: 'a.ts',
  span: { offset: 0, length: 4, line: 1, column: 1 }
}

describe('O5 parseEngineRecord 边界与随机畸形记录', () => {
  test('合法 diagnostic / pathEvents / summary 通过；结构保真', () => {
    expect(parseEngineRecord(VALID_DIAG)).toEqual({
      kind: 'diagnostic',
      value: {
        ruleId: 'lintsight-engine/no-eval',
        severity: 'error',
        message: 'eval()',
        file: 'a.ts',
        span: { offset: 0, length: 4, line: 1, column: 1 }
      }
    })
    const withEvents = {
      ...VALID_DIAG,
      pathEvents: [
        {
          kind: 'source',
          node: 'fs.readdirSync',
          offset: 0,
          line: 1,
          column: 1,
          file: 'src/upstream.ts'
        },
        { kind: 'sink', node: 'fs.readFileSync', offset: 4, line: 1, column: 5 }
      ]
    }
    expect(parseEngineRecord(withEvents)).toEqual({
      kind: 'diagnostic',
      value: {
        ...parseEngineRecord(VALID_DIAG)!.value!,
        pathEvents: withEvents.pathEvents
      }
    })
    expect(parseEngineRecord(JSON.parse(SUMMARY))).toEqual({
      kind: 'summary',
      version: 'test',
      rules: expectedEngineRules()
    })
  })

  test('缺字段/类型错/超大数字/NaN/Infinity/pathEvents 非法 → null', () => {
    const badSpan = [
      'not-an-object',
      null,
      [],
      { ...VALID_DIAG.span, offset: '1' },
      { ...VALID_DIAG.span, length: -1 },
      { ...VALID_DIAG.span, line: 1.5 },
      { ...VALID_DIAG.span, column: NaN },
      { ...VALID_DIAG.span, offset: Infinity },
      { ...VALID_DIAG.span, length: -Infinity },
      { ...VALID_DIAG.span, line: Number('1e309') },
      { ...VALID_DIAG.span, column: 2 ** 32 },
      { ...VALID_DIAG.span, offset: 1e20 },
      { ...VALID_DIAG.span, length: Number.MAX_SAFE_INTEGER }
    ]
    const badPathEvents = [
      'not-array',
      [null],
      [{}],
      [{ kind: 'bogus', node: 'x', offset: 0, line: 1, column: 1 }],
      [{ kind: 'source', node: 1, offset: 0, line: 1, column: 1 }],
      [{ kind: 'source', node: 'x', offset: NaN, line: 1, column: 1 }],
      [{ kind: 'source', node: 'x', offset: 0, line: Infinity, column: 1 }],
      [{ kind: 'sink', node: 'x', offset: -1, line: 1, column: 1 }],
      [{ kind: 'source', node: 'x', offset: 0, line: 1, column: 1, file: '' }],
      [{ kind: 'source', node: 'x', offset: 0, line: 1, column: 1, file: 1 }]
    ]
    const invalid: unknown[] = [
      null,
      [],
      'str',
      1,
      {},
      { ...VALID_DIAG, type: 'unknown' },
      { ...VALID_DIAG, ruleId: undefined },
      { ...VALID_DIAG, ruleId: '' },
      { ...VALID_DIAG, ruleId: 1 },
      { ...VALID_DIAG, severity: 'fatal' },
      { ...VALID_DIAG, message: undefined },
      { ...VALID_DIAG, message: 1 },
      { ...VALID_DIAG, file: undefined },
      { ...VALID_DIAG, file: '' },
      { ...VALID_DIAG, span: undefined },
      ...badSpan.map((span) => ({ ...VALID_DIAG, span })),
      ...badPathEvents.map((pathEvents) => ({ ...VALID_DIAG, pathEvents })),
      { type: 'summary' },
      { type: 'summary', rules: 'x' },
      { type: 'summary', rules: [1] },
      { type: 'summary', rules: [], version: 1 },
      { type: 'summary', rules: [], files: -1 },
      { type: 'summary', rules: [], files: 1.5 },
      { type: 'summary', rules: [], files: Infinity },
      { type: 'summary', rules: [], files: '1' }
    ]
    for (const rec of invalid) {
      expect(parseEngineRecord(rec), JSON.stringify(rec)).toBeNull()
    }
    expect(
      parseEngineRecord({ type: 'summary', rules: [], files: 0 })?.kind
    ).toBe('summary')
    expect(parseEngineRecord({ type: 'summary', rules: [] })?.kind).toBe(
      'summary'
    )
  })

  test('固定种子随机畸形对象 200 组：parseEngineRecord 永不 throw', () => {
    let seed = 0x5eed1234
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
    const weird = [
      undefined,
      null,
      true,
      false,
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      Number('1e309'),
      '',
      'x',
      [],
      {},
      'lintsight-engine/no-eval'
    ]
    for (let i = 0; i < 200; i++) {
      const rec: Record<string, unknown> = {}
      if (rand() < 0.8) rec.type = rand() < 0.5 ? 'diagnostic' : 'summary'
      if (rand() < 0.9) rec.ruleId = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.7) rec.severity = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.7) rec.message = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.7) rec.file = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.7) rec.span = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.5)
        rec.pathEvents = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.5) rec.rules = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.5) rec.files = weird[Math.floor(rand() * weird.length)]
      if (rand() < 0.5) rec.version = weird[Math.floor(rand() * weird.length)]
      let parsed: ReturnType<typeof parseEngineRecord>
      expect(
        () => {
          parsed = parseEngineRecord(rec)
        },
        `iter=${i} rec=${JSON.stringify(rec)}`
      ).not.toThrow()
      if (parsed && parsed.kind === 'diagnostic') {
        expect(typeof parsed.value.ruleId).toBe('string')
        expect(Number.isInteger(parsed.value.span.offset)).toBe(true)
      }
    }
  })
})

const POSIX_ONLY = process.platform === 'win32'

describe.skipIf(POSIX_ONLY)('O5 runEngine 假脚本协议边界', () => {
  async function runFakeEngine(
    name: string,
    body: string,
    opts: { timeoutMs?: number } = {}
  ): Promise<{ result: Awaited<ReturnType<typeof runEngine>>; ms: number }> {
    const bin = await shellScript(name, body)
    const restore = setEnv('OXLINT_ENGINE_BIN', bin)
    const start = Date.now()
    try {
      const result = await runEngine(['a.ts'], {
        cwd: TMP,
        timeoutMs: opts.timeoutMs
      })
      return { result, ms: Date.now() - start }
    } finally {
      restore()
    }
  }

  test('空输出/无 summary/多 summary/summary 后有记录 → degraded', async () => {
    const cases: [string, string][] = [
      ['empty.sh', ''],
      ['no-summary.sh', printfLines(JSON.stringify(VALID_DIAG))],
      ['multi-summary.sh', printfLines(SUMMARY, SUMMARY)],
      ['after-summary.sh', printfLines(SUMMARY, JSON.stringify(VALID_DIAG))]
    ]
    const results = await Promise.all(
      cases.map(async ([name, body]) => {
        const { result } = await runFakeEngine(name, body)
        return { name, result }
      })
    )
    for (const { name, result } of results) {
      expect(result.degraded, name).toBe(true)
      expect(result.diagnostics, name).toBeNull()
    }
  })

  test('CRLF/空行/空白行兼容：合规记录 + summary 正常返回', async () => {
    const out = `${JSON.stringify(VALID_DIAG)}\r\n\r\n   \r\n${SUMMARY}\r\n`
    const { result } = await runFakeEngine(
      'crlf.sh',
      `printf '%s' ${shQuote(out)}`
    )
    expect(result.degraded).toBe(false)
    expect(result.diagnostics).toHaveLength(1)
    expect(result.diagnostics![0].ruleId).toBe('lintsight-engine/no-eval')
  })

  test('非法 UTF-8 stdout → degraded（严格解码，不把替换字符透传）', async () => {
    const { result } = await runFakeEngine(
      'bad-utf8.sh',
      "printf '\\173\\377\\376\\175\\012'"
    )
    expect(result.degraded).toBe(true)
    expect(result.diagnostics).toBeNull()
  })

  test('超长非法行（1MB）→ degraded 且不挂起', async () => {
    const { result, ms } = await runFakeEngine(
      'huge-line.sh',
      "head -c 1048576 /dev/zero | tr '\\0' x; printf '\\n'",
      { timeoutMs: 5000 }
    )
    expect(result.degraded).toBe(true)
    expect(result.diagnostics).toBeNull()
    expect(ms).toBeLessThan(3000)
  })

  test('超大 stderr（512KB）不阻塞，合法 stdout 正常解析', async () => {
    const { result, ms } = await runFakeEngine(
      'huge-stderr.sh',
      `head -c 524288 /dev/zero | tr '\\0' e >&2; ${printfLines(JSON.stringify(VALID_DIAG), SUMMARY)}`,
      { timeoutMs: 5000 }
    )
    expect(result.degraded).toBe(false)
    expect(result.diagnostics).toHaveLength(1)
    expect(ms).toBeLessThan(3000)
  })
})

describe.skipIf(POSIX_ONLY)(
  'O5 oxlint bridge 畸形输出与 pipeline exit 2 契约',
  () => {
    async function project(name: string): Promise<string> {
      const dir = path.join(TMP, name)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, '.oxlintrc.json'), '{"rules":{}}')
      await writeFile(path.join(dir, 'a.ts'), 'const a = 1\nconsole.log(a)\n')
      return dir
    }

    test('非 JSON / 截断 JSON / 形状错误 → runOxlint output=null，pipeline exit 2', async () => {
      const cases = [
        ['non-json-oxlint.sh', `printf 'not json\\n'`],
        ['truncated-oxlint.sh', `printf '{"diagnostics":['`],
        [
          'wrong-shape-oxlint.sh',
          `printf '%s' '{"diagnostics":"nope","number_of_files":1}'`
        ],
        ['no-count-oxlint.sh', `printf '%s' '{"diagnostics":[]}'`]
      ] as const
      const prepared = await Promise.all(
        cases.map(async ([name, body]) => ({
          name,
          bin: await shellScript(name, body),
          dir: await project(`ox-${name}`)
        }))
      )
      for (const { name, bin, dir } of prepared) {
        const restore = setEnv('OXLINT_BIN', bin)
        try {
          // 顺序执行：OXLINT_BIN 是进程级环境变量，不能并行切换
          // oxlint-disable-next-line no-await-in-loop
          const single = await runOxlint(['a.ts'], { cwd: dir })
          expect(single.output, name).toBeNull()
          expect(single.ok, name).toBe(true)

          // oxlint-disable-next-line no-await-in-loop
          const r = await runPipeline(['.'], { cwd: dir, cache: false })
          expect(r.exitCode, name).toBe(2)
          expect(r.report, name).toBeNull()
          expect(r.error, name).toContain('oxlint runtime failure')
        } finally {
          restore()
        }
      }
    })

    test('超大 stderr + exit 2 → output=null 且不阻塞，pipeline exit 2', async () => {
      const bin = await shellScript(
        'huge-stderr-oxlint.sh',
        "head -c 524288 /dev/zero | tr '\\0' e >&2; exit 2"
      )
      const dir = await project('ox-huge-stderr')
      const restore = setEnv('OXLINT_BIN', bin)
      try {
        const start = Date.now()
        const single = await runOxlint(['a.ts'], { cwd: dir })
        expect(single.ok).toBe(false)
        expect(single.exitCode).toBe(2)
        expect(single.output).toBeNull()
        expect(single.stderr.length).toBeGreaterThanOrEqual(512 * 1024)
        expect(Date.now() - start).toBeLessThan(3000)

        const r = await runPipeline(['.'], { cwd: dir, cache: false })
        expect(r.exitCode).toBe(2)
        expect(r.report).toBeNull()
        expect(r.error).toContain('exit=2')
      } finally {
        restore()
      }
    })

    test('O5 回归：非 UTF-8 文件（oxlint 输出无 filename 诊断）不崩溃，正常文件继续', async () => {
      const dir = path.join(TMP, 'ox-non-utf8')
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, '.oxlintrc.json'),
        JSON.stringify({ rules: { 'no-var': 'error' } })
      )
      await writeFile(path.join(dir, 'ok.ts'), 'var x = 1\nconsole.log(x)\n')
      await writeFile(
        path.join(dir, 'bad.ts'),
        new Uint8Array([0xff, 0xfe, 0x00])
      )

      const r = await runPipeline(['.'], { cwd: dir, cache: false })
      expect(r.exitCode).toBe(1)
      expect(r.report).not.toBeNull()
      const diags = r.report!.diagnostics
      expect(
        diags.some((d) => d.ruleId === 'eslint/no-var' && d.file === 'ok.ts')
      ).toBe(true)
      expect(diags.every((d) => d.file.length > 0)).toBe(true)
      expect(diags.some((d) => d.message.includes('Failed to open file'))).toBe(
        false
      )
    })

    test('超大 stderr + 合法 JSON stdout → 仍可正常解析（流并发消费）', async () => {
      const bin = await shellScript(
        'huge-stderr-valid-oxlint.sh',
        `head -c 524288 /dev/zero | tr '\\0' w >&2; printf '%s' '{"number_of_files":1,"diagnostics":[]}'`
      )
      const dir = await project('ox-huge-stderr-valid')
      const restore = setEnv('OXLINT_BIN', bin)
      try {
        const start = Date.now()
        const single = await runOxlint(['a.ts'], { cwd: dir })
        expect(single.ok).toBe(true)
        expect(single.output).not.toBeNull()
        expect(single.output!.number_of_files).toBe(1)
        expect(Date.now() - start).toBeLessThan(3000)
      } finally {
        restore()
      }
    })
  }
)
