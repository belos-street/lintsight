/**
 * `lintsight migrate --from eslint` CLI 适配层测试（v0）：参数/输出/写盘/错误退出码。
 */
import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runMigrateCommand } from '../src/migrate'

const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const ESLINT_CONFIG = `export default [{
  rules: {
    eqeqeq: 'error',
    'no-unused-vars': ['error', { vars: 'all' }],
    'my-plugin/foo': 'warn'
  }
}]
`

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-migrate-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('migrate v1 CLI', () => {
  test('报告 + --output 写配置 + --mapping-report；缺失参数/配置返回 2', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'eslint.config.mjs'), ESLINT_CONFIG)
      const out: string[] = []
      const err: string[] = []
      const io = {
        out: (s: string) => out.push(s),
        err: (s: string) => err.push(s)
      }
      const code = await runMigrateCommand(
        [
          '--from',
          'eslint',
          '--output',
          'lintsight.config.json',
          '--mapping-report'
        ],
        { cwd: dir, io }
      )
      expect(code).toBe(0)
      expect(out.join('\n')).toContain('✅ 直接映射')
      expect(out.join('\n')).toContain('options 已静态转换')
      expect(out.join('\n')).toContain('➖ 无对应')
      expect(out.join('\n')).toContain('未映射/需手写清单')
      expect(out.join('\n')).toContain('my-plugin/foo')
      const written = JSON.parse(
        await readFile(path.join(dir, 'lintsight.config.json'), 'utf8')
      ) as { rules: Record<string, unknown> }
      expect(written.rules).toEqual({
        eqeqeq: 'error',
        'no-unused-vars': ['error', { vars: 'all' }]
      })

      // 参数/环境错误 → exit 2
      expect(
        await runMigrateCommand(['--config', 'eslint.config.mjs'], {
          cwd: dir,
          io
        })
      ).toBe(2)
      expect(
        await runMigrateCommand(['--from', 'eslint', '--config', 'nope.js'], {
          cwd: dir,
          io
        })
      ).toBe(2)
      expect(err.join('\n')).toContain('--from eslint')
    })
  })

  test('--json 输出机器可读结果；空目录无配置 → exit 2', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'eslint.config.js'), ESLINT_CONFIG)
      const out: string[] = []
      const code = await runMigrateCommand(['--from', 'eslint', '--json'], {
        cwd: dir,
        io: { out: (s) => out.push(s), err: () => {} }
      })
      expect(code).toBe(0)
      const parsed = JSON.parse(out.join('\n')) as {
        mappings: { source: string; status: string }[]
        config: { rules: Record<string, unknown> }
      }
      expect(parsed.mappings).toHaveLength(3)
      expect(parsed.config.rules).toEqual({
        eqeqeq: 'error',
        'no-unused-vars': ['error', { vars: 'all' }]
      })

      const out2: string[] = []
      const code2 = await runMigrateCommand(
        ['--from', 'eslint', '--json', '--mapping-report'],
        { cwd: dir, io: { out: (s) => out2.push(s), err: () => {} } }
      )
      expect(code2).toBe(0)
      const parsed2 = JSON.parse(out2.join('\n')) as {
        unmapped: { source: string }[]
      }
      expect(parsed2.unmapped.map((m) => m.source)).toEqual(['my-plugin/foo'])

      const empty = await mkdtemp(
        path.join(tmpdir(), 'lintsight-migrate-empty-')
      )
      try {
        const err: string[] = []
        expect(
          await runMigrateCommand(['--from', 'eslint'], {
            cwd: empty,
            io: { out: () => {}, err: (s) => err.push(s) }
          })
        ).toBe(2)
        expect(err.join('\n')).toContain('未找到 eslint 配置')
      } finally {
        await rm(empty, { recursive: true, force: true })
      }
    })
  })

  test('CLI 子命令接线：bun cli.ts migrate --from eslint --json', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'eslint.config.mjs'), ESLINT_CONFIG)
      const proc = Bun.spawn(
        ['bun', 'run', CLI_PATH, 'migrate', '--from', 'eslint', '--json'],
        { cwd: dir, stdout: 'pipe', stderr: 'pipe' }
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
      ])
      expect(code, stderr).toBe(0)
      expect(JSON.parse(stdout).config.rules.eqeqeq).toBe('error')
      // 仅作为路径参数校验：迁移命令不依赖扫描目录
      expect(PROJECT_ROOT.length).toBeGreaterThan(0)
    })
  })
})
