/**
 * O2 本地 baseline 过滤测试：
 * - parse/load/write/match 纯函数与文件校验（字段路径错误、v1 指纹提示、重复项去重）；
 * - pipeline：更新基线 exit 0、基线下二次扫描 exit 0、新增问题 exit 1 仅输出新增、
 *   --include-suppressed 标记 new/existing、指纹漂移（插行）稳定、缓存不存 baseline 状态；
 * - CLI 参数 / 退出码 / 提示。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LintsightDiagnostic } from '@lintsight/diagnostic'
import {
  loadBaseline,
  matchBaseline,
  parseBaseline,
  writeBaseline
} from '../src/baseline'
import { expectedEngineRules } from '../src/engine-bridge'
import { runPipeline } from '../src/pipeline'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-baseline-test-'))
const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

function diag(
  fingerprintV2: string,
  file = 'a.ts',
  line = 1,
  severity: 'error' | 'warning' = 'error'
): LintsightDiagnostic {
  return {
    contractVersion: '5',
    ruleId: 'eslint/no-var',
    severity,
    message: 'Unexpected var',
    file,
    span: { offset: 0, length: 3, line, column: 1 },
    fingerprint: 'f'.repeat(64),
    fingerprintV2,
    fingerprintVersion: '2',
    owner: 'oxlint-native'
  }
}

describe('O2 baseline 文件解析与匹配', () => {
  test('parseBaseline：合法文件 + 重复 fingerprint 保留首次 note/line', () => {
    const res = parseBaseline(
      JSON.stringify({
        version: 1,
        contractVersion: '5',
        fingerprintVersion: '2',
        generatedAt: '2026-12-30T00:00:00.000Z',
        toolVersion: '0.0.1',
        entries: [
          {
            fingerprint: 'b'.repeat(64),
            ruleId: 'eslint/no-var',
            file: 'b.ts',
            line: 2,
            note: 'legacy'
          },
          {
            fingerprint: 'b'.repeat(64),
            ruleId: 'eslint/no-var',
            file: 'b.ts',
            line: 99,
            note: 'later'
          },
          { fingerprint: 'a'.repeat(64) }
        ]
      })
    )
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
    expect(res.baseline!.entries).toEqual([
      {
        fingerprint: 'b'.repeat(64),
        ruleId: 'eslint/no-var',
        file: 'b.ts',
        line: 2,
        note: 'legacy'
      },
      { fingerprint: 'a'.repeat(64) }
    ])
  })

  test('parseBaseline：非法 JSON / 根类型 / 版本 / 字段路径错误', () => {
    const bads: [string, RegExp][] = [
      ['{', /非法 JSON/],
      ['[]', /\$: 期望 JSON 对象/],
      [
        JSON.stringify({ version: 2, fingerprintVersion: '2', entries: [] }),
        /version: 期望 1/
      ],
      [
        JSON.stringify({ version: 1, fingerprintVersion: '1', entries: [] }),
        /fingerprintVersion:.*--update-baseline/
      ],
      [
        JSON.stringify({ version: 1, fingerprintVersion: '2', entries: 'x' }),
        /entries: 期望数组/
      ],
      [
        JSON.stringify({
          version: 1,
          fingerprintVersion: '2',
          entries: [{ fingerprint: '' }]
        }),
        /entries\[0\]\.fingerprint/
      ],
      [
        JSON.stringify({
          version: 1,
          fingerprintVersion: '2',
          entries: [{ fingerprint: 'a'.repeat(64), line: -1, note: 1 }]
        }),
        /entries\[0\]\.line.*entries\[0\]\.note/s
      ],
      [
        JSON.stringify({
          version: 1,
          fingerprintVersion: '2',
          entries: [null]
        }),
        /entries\[0\]: 期望对象/
      ]
    ]
    for (const [text, pattern] of bads) {
      const res = parseBaseline(text)
      expect(res.ok, text).toBe(false)
      expect(res.baseline).toBeNull()
      expect(res.errors.join('\n')).toMatch(pattern)
    }
  })

  test('writeBaseline + loadBaseline + matchBaseline：排序/去重/原子写/匹配只认 v2', async () => {
    const dir = await mkdtemp(path.join(TMP, 'write-'))
    const file = path.join(dir, 'nested', 'baseline.json')
    const meta = {
      contractVersion: '5',
      toolVersion: '0.0.1',
      generatedAt: '2026-12-30T00:00:00.000Z'
    }
    const count = await writeBaseline(
      file,
      [
        diag('b'.repeat(64), 'b.ts', 2),
        diag('a'.repeat(64), 'a.ts', 1),
        diag('a'.repeat(64), 'a.ts', 9)
      ],
      meta
    )
    expect(count).toBe(2)
    expect(await readdir(path.dirname(file))).toEqual(['baseline.json'])
    const raw = JSON.parse(await readFile(file, 'utf8'))
    expect(raw).toMatchObject({
      version: 1,
      contractVersion: '5',
      fingerprintVersion: '2',
      generatedAt: meta.generatedAt,
      toolVersion: meta.toolVersion
    })
    expect(
      raw.entries.map((e: { fingerprint: string }) => e.fingerprint)
    ).toEqual(['a'.repeat(64), 'b'.repeat(64)])
    expect(raw.entries[0]).toEqual({
      fingerprint: 'a'.repeat(64),
      ruleId: 'eslint/no-var',
      file: 'a.ts',
      line: 1
    })
    expect((await readFile(file, 'utf8')).endsWith('\n')).toBe(true)

    const loaded = await loadBaseline(file)
    expect(loaded.ok).toBe(true)
    const matched = matchBaseline(
      [
        diag('a'.repeat(64), 'a.ts'),
        diag('c'.repeat(64), 'c.ts'),
        diag('b'.repeat(64), 'b.ts')
      ],
      loaded.baseline!
    )
    expect(matched.existingDiagnostics.map((d) => d.fingerprintV2)).toEqual([
      'a'.repeat(64),
      'b'.repeat(64)
    ])
    expect(matched.newDiagnostics.map((d) => d.fingerprintV2)).toEqual([
      'c'.repeat(64)
    ])
    expect([...matched.existingFingerprints].sort()).toEqual([
      'a'.repeat(64),
      'b'.repeat(64)
    ])

    const missing = await loadBaseline(path.join(dir, 'nope.json'))
    expect(missing.ok).toBe(false)
    expect(missing.errors[0]).toContain('无法读取 baseline 文件')
  })
})

function noVar(diags: LintsightDiagnostic[]): LintsightDiagnostic[] {
  return diags.filter((d) => d.ruleId === 'eslint/no-var')
}

async function withProject<T>(name: string, fn: (dir: string) => Promise<T>) {
  const dir = path.join(TMP, name)
  await mkdir(dir, { recursive: true })
  await Bun.write(
    path.join(dir, '.oxlintrc.json'),
    JSON.stringify({ rules: { 'no-var': 'error' } })
  )
  await writeFile(path.join(dir, 'a.ts'), 'var a = 1\nconsole.log(a)\n')
  await writeFile(path.join(dir, 'b.ts'), 'var b = 2\nconsole.log(b)\n')
  return fn(dir)
}

describe('O2 pipeline baseline 集成', () => {
  test('更新基线 exit 0 → 二扫 exit 0 → 新增 error exit 1 且只输出新增 → include-suppressed 标记', async () => {
    await withProject('flow', async (dir) => {
      const baselineFile = 'lintsight-baseline.json'
      const r0 = await runPipeline(['.'], {
        cwd: dir,
        updateBaseline: baselineFile,
        cache: false
      })
      expect(r0.exitCode).toBe(0)
      expect(r0.report).not.toBeNull()
      expect(r0.baseline).toMatchObject({
        entries: r0.report!.diagnostics.length,
        updated: true
      })
      const all = r0.report!.diagnostics
      expect(noVar(all)).toHaveLength(2)
      expect(all.every((d) => d.baselineStatus === 'new')).toBe(true)
      const saved = parseBaseline(
        await readFile(path.join(dir, baselineFile), 'utf8')
      )
      expect(saved.ok).toBe(true)
      expect(saved.baseline!.contractVersion).toBe('5')
      expect(saved.baseline!.entries).toHaveLength(all.length)

      const r1 = await runPipeline(['.'], {
        cwd: dir,
        baseline: baselineFile,
        cache: false
      })
      expect(r1.exitCode).toBe(0)
      expect(r1.report).not.toBeNull()
      expect(r1.report!.contractVersion).toBe('5')
      expect(r1.report!.diagnostics).toEqual([])
      expect(r1.report!.summary).toEqual({
        error: 0,
        warning: 0,
        info: 0,
        newError: 0,
        newWarning: 0,
        baselineSuppressed: all.length
      })

      // include-suppressed：全部输出且逐条标记 existing
      const r1b = await runPipeline(['.'], {
        cwd: dir,
        baseline: baselineFile,
        includeSuppressed: true,
        cache: false
      })
      expect(r1b.exitCode).toBe(0)
      expect(r1b.report!.diagnostics).toHaveLength(all.length)
      expect(
        r1b.report!.diagnostics.every((d) => d.baselineStatus === 'existing')
      ).toBe(true)
      expect(r1b.report!.summary.newError).toBe(0)
      expect(r1b.report!.summary.baselineSuppressed).toBe(all.length)

      // 引入新问题 → 只输出新增，exit 1
      await writeFile(path.join(dir, 'c.ts'), 'var c = 3\nconsole.log(c)\n')
      const r2 = await runPipeline(['.'], {
        cwd: dir,
        baseline: baselineFile,
        cache: false
      })
      expect(r2.exitCode).toBe(1)
      const newVars = noVar(r2.report!.diagnostics)
      expect(newVars).toHaveLength(1)
      expect(newVars[0].file).toBe('c.ts')
      expect(newVars[0].baselineStatus).toBe('new')
      expect(r2.report!.summary.baselineSuppressed).toBe(all.length)
      expect(r2.report!.summary.newError).toBe(1)

      const r2b = await runPipeline(['.'], {
        cwd: dir,
        baseline: baselineFile,
        includeSuppressed: true,
        cache: false
      })
      expect(r2b.exitCode).toBe(1)
      expect(r2b.report!.diagnostics).toHaveLength(all.length + 1)
      expect(
        r2b.report!.diagnostics.filter((d) => d.baselineStatus === 'existing')
      ).toHaveLength(all.length)
      expect(r2b.report!.summary.newError).toBe(1)
      expect(r2b.report!.summary.error).toBe(all.length + 1)
    })
  })

  test('指纹漂移稳定：诊断上方插行 → v2 指纹命中基线，仍 exit 0', async () => {
    await withProject('drift', async (dir) => {
      const baselineFile = 'baseline.json'
      await runPipeline(['.'], {
        cwd: dir,
        updateBaseline: baselineFile,
        cache: false
      })
      // a.ts 顶部插入 5 行注释（行号/offset 漂移，行内容不变）
      await writeFile(
        path.join(dir, 'a.ts'),
        `${'// inserted\n'.repeat(5)}var a = 1\nconsole.log(a)\n`
      )
      const r = await runPipeline(['.'], {
        cwd: dir,
        baseline: baselineFile,
        cache: false
      })
      expect(r.exitCode).toBe(0)
      expect(r.report!.summary.baselineSuppressed).toBeGreaterThanOrEqual(2)
      expect(noVar(r.report!.diagnostics)).toHaveLength(0)
    })
  })

  test('baseline 缺失/损坏/旧指纹版本 → exit 2 且错误可操作', async () => {
    await withProject('invalid', async (dir) => {
      const missing = await runPipeline(['.'], {
        cwd: dir,
        baseline: 'missing.json',
        cache: false
      })
      expect(missing.exitCode).toBe(2)
      expect(missing.report).toBeNull()
      expect(missing.error).toContain('baseline 无效')
      expect(missing.error).toContain('missing.json')

      await writeFile(path.join(dir, 'bad.json'), '{')
      const bad = await runPipeline(['.'], {
        cwd: dir,
        baseline: 'bad.json',
        cache: false
      })
      expect(bad.exitCode).toBe(2)
      expect(bad.report).toBeNull()
      expect(bad.error).toContain('非法 JSON')

      await writeFile(
        path.join(dir, 'v1.json'),
        JSON.stringify({ version: 1, fingerprintVersion: 'v1', entries: [] })
      )
      const old = await runPipeline(['.'], {
        cwd: dir,
        baseline: 'v1.json',
        cache: false
      })
      expect(old.exitCode).toBe(2)
      expect(old.error).toContain('fingerprintVersion')
      expect(old.error).toContain('--update-baseline')
    })
  })

  test('baseline 不进缓存：缓存命中时替换基线立即生效，缓存条目不存 baselineStatus', async () => {
    await withProject('cache', async (dir) => {
      const baselineFile = 'baseline.json'
      await runPipeline(['.'], {
        cwd: dir,
        updateBaseline: baselineFile
      })
      // 二次扫描命中缓存 + 基线过滤
      const hit = await runPipeline(['.'], { cwd: dir, baseline: baselineFile })
      expect(hit.exitCode).toBe(0)
      expect(noVar(hit.report!.diagnostics)).toHaveLength(0)

      // 检查缓存条目本身不携带 baselineStatus
      const cacheDir = path.join(dir, '.lintsight-cache', 'cache')
      const files = await readdir(cacheDir)
      expect(files.length).toBeGreaterThan(0)
      const entries = await Promise.all(
        files.map(async (f) =>
          JSON.parse(await readFile(path.join(cacheDir, f), 'utf8'))
        )
      )
      for (const entry of entries as {
        diagnostics: { baselineStatus?: string }[]
      }[]) {
        expect(
          entry.diagnostics.every((d) => d.baselineStatus === undefined)
        ).toBe(true)
      }

      // 换空基线（内容缓存仍命中）→ 立即报出原有问题 exit 1
      await writeBaseline(path.join(dir, baselineFile), [], {
        contractVersion: '5',
        toolVersion: '0.0.1'
      })
      const r = await runPipeline(['.'], { cwd: dir, baseline: baselineFile })
      expect(r.exitCode).toBe(1)
      expect(noVar(r.report!.diagnostics)).toHaveLength(2)
    })
  })

  test('跨文件引擎诊断纳入 baseline：update 后二扫抑制稳定，pathEvents.file 保留', async () => {
    if (process.platform === 'win32') return
    await withProject('cross-file', async (dir) => {
      await mkdir(path.join(dir, 'src'), { recursive: true })
      await writeFile(path.join(dir, 'src', 'run.ts'), 'const a = 1\n')
      await writeFile(path.join(dir, 'src', 'handler.ts'), 'const b = 2\n')
      const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`
      const engineDiag = JSON.stringify({
        type: 'diagnostic',
        ruleId: 'lintsight-engine/no-command-injection',
        severity: 'error',
        message:
          'Untrusted input from req.query reaches child_process.exec. (no-command-injection)',
        file: 'src/run.ts',
        span: { offset: 0, length: 5, line: 1, column: 1 },
        pathEvents: [
          {
            kind: 'source',
            node: 'req.query',
            offset: 10,
            line: 2,
            column: 3,
            file: 'src/handler.ts'
          },
          {
            kind: 'sink',
            node: 'child_process.exec',
            offset: 0,
            line: 1,
            column: 1
          }
        ]
      })
      const summary = JSON.stringify({
        type: 'summary',
        version: 'test',
        files: 2,
        rules: expectedEngineRules()
      })
      const fake = path.join(dir, 'fake-engine.sh')
      await writeFile(
        fake,
        `#!/bin/sh\nprintf '%s\\n' ${shQuote(engineDiag)} ${shQuote(summary)}\n`
      )
      await chmod(fake, 0o755)
      const saved = process.env.OXLINT_ENGINE_BIN
      process.env.OXLINT_ENGINE_BIN = fake
      try {
        const r1 = await runPipeline(['.'], {
          cwd: dir,
          updateBaseline: 'baseline.json',
          cache: false
        })
        expect(r1.exitCode).toBe(0)
        const d1 = r1.report!.diagnostics.find(
          (d) => d.ruleId === 'lintsight-engine/no-command-injection'
        )
        expect(d1).toBeDefined()
        expect(d1!.file).toBe('src/run.ts')
        expect(d1!.pathEvents![0].file).toBe('src/handler.ts')
        expect(d1!.baselineStatus).toBe('new')
        expect(r1.baseline!.entries).toBe(r1.report!.diagnostics.length)

        const r2 = await runPipeline(['.'], {
          cwd: dir,
          baseline: 'baseline.json',
          cache: false
        })
        expect(r2.exitCode).toBe(0)
        expect(
          r2.report!.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-command-injection'
          )
        ).toHaveLength(0)
        expect(r2.report!.summary.baselineSuppressed).toBe(
          r1.report!.diagnostics.length
        )
        expect(r2.report!.summary.newError).toBe(0)
      } finally {
        if (saved === undefined) delete process.env.OXLINT_ENGINE_BIN
        else process.env.OXLINT_ENGINE_BIN = saved
      }
    })
  })

  test('CLI：--update-baseline / --baseline / --include-suppressed / 缺参数 exit 2', async () => {
    await withProject('cli', async (dir) => {
      const run = (args: string[]) =>
        Bun.spawn(['bun', 'run', CLI_PATH, ...args], {
          cwd: dir,
          stdout: 'pipe',
          stderr: 'pipe'
        })
      const p1 = run(['.', '--no-cache', '--update-baseline', 'baseline.json'])
      const [out1, err1, code1] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p1.stderr).text(),
        p1.exited
      ])
      expect(code1, err1).toBe(0)
      expect(err1).toContain('baseline written')
      expect(JSON.parse(out1).contractVersion).toBe('5')

      const p2 = run([
        '.',
        '--no-cache',
        '--baseline',
        'baseline.json',
        '--include-suppressed'
      ])
      const [out2, err2, code2] = await Promise.all([
        new Response(p2.stdout).text(),
        new Response(p2.stderr).text(),
        p2.exited
      ])
      expect(code2, err2).toBe(0)
      const report2 = JSON.parse(out2)
      expect(
        report2.diagnostics.every(
          (d: { baselineStatus?: string }) => d.baselineStatus === 'existing'
        )
      ).toBe(true)
      expect(report2.summary.baselineSuppressed).toBe(
        report2.diagnostics.length
      )

      const p3 = run(['.', '--baseline'])
      const [, err3, code3] = await Promise.all([
        new Response(p3.stdout).text(),
        new Response(p3.stderr).text(),
        p3.exited
      ])
      expect(code3).toBe(2)
      expect(err3).toContain('缺少路径参数')
    })
  })
})
