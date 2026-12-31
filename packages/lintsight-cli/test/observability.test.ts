/**
 * O8 缓存/扫描可观测性：PipelineResult.stats、--stats-json 文件、LINTSIGHT_STATS=1 stderr 行、
 * `--log-level info` 规范化 cache 行；不改变 JSON 报告契约。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPipeline } from '../src/pipeline'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-o8-stats-'))
const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

async function project(name: string): Promise<string> {
  const dir = path.join(TMP, name)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, '.oxlintrc.json'),
    JSON.stringify({ rules: { 'no-var': 'error' } })
  )
  await writeFile(path.join(dir, 'a.ts'), 'var a = 1\nconsole.log(a)\n')
  return dir
}

describe('O8 stats 可观测性', () => {
  test('runPipeline.stats：no-cache bypass；二次缓存命中/未命中统计', async () => {
    const dir = await project('pipeline')
    const r0 = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(r0.stats).toMatchObject({
      files: 1,
      cacheHits: 0,
      cacheMisses: 1,
      cacheBypassed: true,
      ignored: 0,
      skippedGenerated: 0,
      baselineSuppressed: 0
    })
    expect(r0.stats!.degraded).toBe(false)
    expect(typeof r0.stats!.engineScanned).toBe('number')

    const r1 = await runPipeline(['.'], { cwd: dir })
    expect(r1.stats).toMatchObject({
      files: 1,
      cacheHits: 0,
      cacheMisses: 1,
      cacheBypassed: false
    })
    const r2 = await runPipeline(['.'], { cwd: dir })
    expect(r2.stats).toMatchObject({
      files: 1,
      cacheHits: 1,
      cacheMisses: 0,
      cacheBypassed: false
    })
  })

  test('CLI --stats-json 落盘 + --log-level info cache 行；LINTSIGHT_STATS=1 stderr 行', async () => {
    const dir = await project('cli')
    const run = (args: string[], env?: Record<string, string>) =>
      Bun.spawn(['bun', 'run', CLI_PATH, ...args], {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, ...env }
      })

    const p1 = run([
      '.',
      '--format',
      'json',
      '--log-level',
      'info',
      '--stats-json',
      's1.json'
    ])
    const [out1, err1, code1] = await Promise.all([
      new Response(p1.stdout).text(),
      new Response(p1.stderr).text(),
      p1.exited
    ])
    expect(code1).toBe(1)
    expect(err1).toContain('cache: hits=0 misses=1 bypass=false')
    expect(JSON.parse(out1).contractVersion).toBe('5')
    const s1 = JSON.parse(await readFile(path.join(dir, 's1.json'), 'utf8'))
    expect(s1).toMatchObject({
      files: 1,
      cacheHits: 0,
      cacheMisses: 1,
      cacheBypassed: false
    })

    const p2 = run(['.', '--stats-json', 's2.json'])
    const [, , code2] = await Promise.all([
      new Response(p2.stdout).text(),
      new Response(p2.stderr).text(),
      p2.exited
    ])
    expect(code2).toBe(1)
    const s2 = JSON.parse(await readFile(path.join(dir, 's2.json'), 'utf8'))
    expect(s2).toMatchObject({ cacheHits: 1, cacheMisses: 0 })

    const p3 = run(['.', '--no-cache', '--format', 'json'], {
      LINTSIGHT_STATS: '1'
    })
    const [out3, err3, code3] = await Promise.all([
      new Response(p3.stdout).text(),
      new Response(p3.stderr).text(),
      p3.exited
    ])
    expect(code3).toBe(1)
    // stdout 保持纯 JSON 报告；stats 走 stderr
    expect(JSON.parse(out3).contractVersion).toBe('5')
    const statsLine = err3
      .split('\n')
      .find((l) => l.startsWith('[lintsight:stats] '))
    expect(statsLine).toBeDefined()
    const stats3 = JSON.parse(statsLine!.slice('[lintsight:stats] '.length))
    expect(stats3).toMatchObject({
      files: 1,
      cacheBypassed: true,
      cacheHits: 0,
      cacheMisses: 1
    })
  })
})
