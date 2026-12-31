/**
 * R3 桥接健壮性回归：子进程超时（kill 后降级/报错）+ 引擎 JSONL 协议结构校验。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expectedEngineRules, runEngine } from '../src/engine-bridge'
import { runOxlint } from '../src/oxlint-bridge'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-bridge-robust-'))
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

async function script(name: string, body: string): Promise<string> {
  const file = path.join(TMP, name)
  await writeFile(file, body)
  await chmod(file, 0o755)
  return file
}

function setEnv(name: string, value: string | undefined): () => void {
  const prev = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => {
    if (prev === undefined) delete process.env[name]
    else process.env[name] = prev
  }
}

const POSIX_ONLY = process.platform === 'win32'

describe.skipIf(POSIX_ONLY)('R3 子进程超时', () => {
  test('runEngine：假引擎睡眠 → 超时后降级返回（不无限等待）', async () => {
    const bin = await script('sleep-engine.sh', '#!/bin/sh\nsleep 5\n')
    const restore = setEnv('OXLINT_ENGINE_BIN', bin)
    try {
      const start = Date.now()
      const r = await runEngine(['a.ts'], { cwd: TMP, timeoutMs: 100 })
      expect(r.degraded).toBe(true)
      expect(r.diagnostics).toBeNull()
      expect(Date.now() - start).toBeLessThan(3000)
    } finally {
      restore()
    }
  })

  test('runOxlint：假 oxlint 睡眠 → 超时返回 ok=false（不无限等待）', async () => {
    const bin = await script('sleep-oxlint.sh', '#!/bin/sh\nsleep 5\n')
    const restore = setEnv('OXLINT_BIN', bin)
    try {
      const start = Date.now()
      const r = await runOxlint(['.'], { cwd: TMP, timeoutMs: 100 })
      expect(r.ok).toBe(false)
      expect(r.output).toBeNull()
      expect(r.stderr).toContain('timed out')
      expect(Date.now() - start).toBeLessThan(3000)
    } finally {
      restore()
    }
  })
})

describe.skipIf(POSIX_ONLY)('R3 引擎协议结构校验', () => {
  const summary = JSON.stringify({
    type: 'summary',
    version: 'test',
    files: 1,
    rules: expectedEngineRules()
  })

  async function runFake(
    name: string,
    lines: string[]
  ): Promise<Awaited<ReturnType<typeof runEngine>>> {
    const bin = await script(
      name,
      `#!/bin/sh\nprintf '%s\\n' ${lines.map((l) => `'${l.replaceAll("'", "'\\''")}'`).join(' ')}\n`
    )
    const restore = setEnv('OXLINT_ENGINE_BIN', bin)
    try {
      return await runEngine(['a.ts'], { cwd: TMP })
    } finally {
      restore()
    }
  }

  test('diagnostic 缺 span → degraded（不得把畸形诊断透传给下游）', async () => {
    const r = await runFake('bad-span.sh', [
      JSON.stringify({
        type: 'diagnostic',
        ruleId: 'lintsight-engine/no-eval',
        severity: 'error',
        message: 'eval',
        file: 'a.ts'
      }),
      summary
    ])
    expect(r.degraded).toBe(true)
    expect(r.diagnostics).toBeNull()
  })

  test('未知记录类型 → degraded（不得静默跳过）', async () => {
    const r = await runFake('unknown-line.sh', [
      JSON.stringify({ type: 'mystery', payload: 1 }),
      summary
    ])
    expect(r.degraded).toBe(true)
    expect(r.diagnostics).toBeNull()
  })

  test('缺少 summary 尾记录 → degraded', async () => {
    const r = await runFake('no-summary.sh', [
      JSON.stringify({
        type: 'diagnostic',
        ruleId: 'lintsight-engine/no-eval',
        severity: 'error',
        message: 'eval',
        file: 'a.ts',
        span: { offset: 0, length: 4, line: 1, column: 1 }
      })
    ])
    expect(r.degraded).toBe(true)
    expect(r.diagnostics).toBeNull()
  })

  test('合规 diagnostic + summary → 正常合并', async () => {
    const r = await runFake('good.sh', [
      JSON.stringify({
        type: 'diagnostic',
        ruleId: 'lintsight-engine/no-eval',
        severity: 'error',
        message: 'eval',
        file: 'a.ts',
        span: { offset: 0, length: 4, line: 1, column: 1 }
      }),
      summary
    ])
    expect(r.degraded).toBe(false)
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics![0].ruleId).toBe('lintsight-engine/no-eval')
  })
})
