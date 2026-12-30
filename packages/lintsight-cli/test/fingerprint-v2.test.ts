/**
 * O4 指纹 v2 端到端回归：插行稳定性（v1 变 / v2 不变）、无关文件编辑稳定、
 * 同文件同规则同位置重复 occurrence 区分、缓存二轮一致性。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runPipeline } from '../src/pipeline'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-fp-v2-'))

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

async function project(name: string): Promise<string> {
  const dir = path.join(TMP, name)
  await Bun.write(
    path.join(dir, '.oxlintrc.json'),
    JSON.stringify({ rules: { 'no-var': 'error' } })
  )
  return dir
}

describe('O4 指纹 v2 稳定性（pipeline 端到端）', () => {
  test('上方插入 5 行 → v1 漂移、v2 稳定；无关文件编辑 → v2 稳定', async () => {
    const dir = await project('shift')
    const file = path.join(dir, 'a.ts')
    await writeFile(file, 'var a = 1\nconsole.log(a)\n')
    await writeFile(path.join(dir, 'other.ts'), 'const ok = 1\n')

    const r1 = await runPipeline(['.'], { cwd: dir, cache: false })
    const d1 = r1.report?.diagnostics.find(
      (d) => d.ruleId === 'eslint/no-var' && d.file === 'a.ts'
    )
    expect(d1).toBeDefined()
    expect(d1!.contractVersion).toBe('3')
    expect(d1!.fingerprintVersion).toBe('2')
    expect(d1!.fingerprintV2).toMatch(/^[0-9a-f]{64}$/)

    // 上方插 5 行注释（行号/offset 变化）
    await writeFile(
      file,
      `${'// inserted\n'.repeat(5)}var a = 1\nconsole.log(a)\n`
    )
    // 修改无关文件（不影响 a.ts 指纹）
    await writeFile(path.join(dir, 'other.ts'), 'const ok = 2\n')
    const r2 = await runPipeline(['.'], { cwd: dir, cache: false })
    const d2 = r2.report?.diagnostics.find(
      (d) => d.ruleId === 'eslint/no-var' && d.file === 'a.ts'
    )
    expect(d2).toBeDefined()
    expect(d2!.span.line).toBe(6)
    expect(d1!.fingerprint).not.toBe(d2!.fingerprint)
    expect(d2!.fingerprintV2).toBe(d1!.fingerprintV2)
  })

  test('同文件同规则同位置重复命中 → v2 互异且插行后各自稳定', async () => {
    const dir = await project('duplicate')
    const file = path.join(dir, 'dup.ts')
    // 同一行同规则两处命中（同一 lineSnippet，靠 occurrence 区分）
    const body = 'var a = 1; var b = 2\nconsole.log(a, b)\n'
    await writeFile(file, body)

    const r1 = await runPipeline(['.'], { cwd: dir, cache: false })
    const vars1 =
      r1.report?.diagnostics.filter(
        (d) => d.ruleId === 'eslint/no-var' && d.file === 'dup.ts'
      ) ?? []
    expect(vars1).toHaveLength(2)
    expect(vars1[0].span.line).toBe(1)
    expect(vars1[1].span.line).toBe(1)
    const v2s = new Set(vars1.map((d) => d.fingerprintV2))
    expect(v2s.size).toBe(2)

    await writeFile(file, `${'// shift\n'.repeat(5)}${body}`)
    const r2 = await runPipeline(['.'], { cwd: dir, cache: false })
    const vars2 =
      r2.report?.diagnostics.filter(
        (d) => d.ruleId === 'eslint/no-var' && d.file === 'dup.ts'
      ) ?? []
    expect(vars2.map((d) => d.fingerprintV2)).toEqual(
      vars1.map((d) => d.fingerprintV2)
    )
  })

  test('缓存二轮命中：含 dual fingerprint 的诊断等价返回', async () => {
    const dir = await project('cache')
    await writeFile(path.join(dir, 'a.ts'), 'var x = 1\nconsole.log(x)\n')
    const r1 = await runPipeline(['.'], { cwd: dir })
    const r2 = await runPipeline(['.'], { cwd: dir })
    expect(r2.report?.diagnostics).toEqual(r1.report?.diagnostics)
    expect(
      r2.report?.diagnostics.every(
        (d) =>
          d.contractVersion === '3' &&
          d.fingerprintVersion === '2' &&
          /^[0-9a-f]{64}$/.test(d.fingerprintV2)
      )
    ).toBeTrue()
  })
})
