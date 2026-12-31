/**
 * O7 扫描面治理：.gitignore（根/嵌套/取反/目录剪枝）默认生效、useGitignore 关闭、
 * config ignore 优先、显式文件输入不受 ignore 影响、多输入去重、symlink 安全、
 * 外部扫描根诊断 file 归一为相对扫描根 POSIX。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPipeline } from '../src/pipeline'

const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const BAD = 'try {\n  risky()\n} catch (e) {}\n'
const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-o7-'))

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

async function makeProject(name: string, config?: unknown): Promise<string> {
  const dir = path.join(TMP, name)
  await mkdir(dir, { recursive: true })
  await cp(path.join(PROJECT_ROOT, 'plugins'), path.join(dir, 'plugins'), {
    recursive: true
  })
  await writeFile(
    path.join(dir, 'lintsight.config.json'),
    JSON.stringify(
      config ?? {
        rules: { 'lintsight/no-empty-catch': 'error' }
      }
    )
  )
  return dir
}

function hitFiles(diagnostics: { ruleId: string; file: string }[]): string[] {
  return [
    ...new Set(
      diagnostics
        .filter((d) => d.ruleId === 'lintsight/no-empty-catch')
        .map((d) => d.file)
    )
  ].sort()
}

describe('O7 .gitignore 与 ignore 优先级', () => {
  test('根/嵌套 .gitignore、取反、目录剪枝、config ignore 优先；useGitignore:false 关闭', async () => {
    const dir = await makeProject('gitignore-flow', {
      rules: { 'lintsight/no-empty-catch': 'error' },
      ignore: ['config-ignored/**']
    })
    await writeFile(
      path.join(dir, '.gitignore'),
      [
        '# comment',
        '*.gen.ts',
        '!keep.gen.ts',
        '/generated/',
        'nested-drop.ts',
        ''
      ].join('\n')
    )
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await mkdir(path.join(dir, 'generated/deep'), { recursive: true })
    await mkdir(path.join(dir, 'sub'), { recursive: true })
    await mkdir(path.join(dir, 'config-ignored'), { recursive: true })
    await writeFile(path.join(dir, 'src/keep.ts'), BAD)
    await writeFile(path.join(dir, 'src/drop.gen.ts'), BAD)
    await writeFile(path.join(dir, 'src/keep.gen.ts'), BAD)
    await writeFile(path.join(dir, 'generated/deep/out.ts'), BAD)
    await writeFile(path.join(dir, 'sub/nested-drop.ts'), BAD)
    await writeFile(path.join(dir, 'sub/other.ts'), BAD)
    await writeFile(path.join(dir, 'sub/.gitignore'), 'nested-drop.ts\n')
    await writeFile(path.join(dir, 'config-ignored/x.ts'), BAD)

    const r = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(r.exitCode).toBe(1)
    expect(hitFiles(r.report!.diagnostics)).toEqual([
      'src/keep.gen.ts',
      'src/keep.ts',
      'sub/other.ts'
    ])

    // 关闭 gitignore（pipeline 选项 / CLI --no-gitignore 透传面）
    const rOff = await runPipeline(['.'], {
      cwd: dir,
      cache: false,
      useGitignore: false
    })
    expect(hitFiles(rOff.report!.diagnostics)).toEqual([
      'generated/deep/out.ts',
      'src/drop.gen.ts',
      'src/keep.gen.ts',
      'src/keep.ts',
      'sub/nested-drop.ts',
      'sub/other.ts'
    ])
  })

  test('显式文件输入不受 .gitignore/config ignore 影响', async () => {
    const dir = await makeProject('explicit', {
      rules: { 'lintsight/no-empty-catch': 'error' },
      ignore: ['explicit.ts']
    })
    await writeFile(path.join(dir, '.gitignore'), 'explicit.ts\n')
    await writeFile(path.join(dir, 'explicit.ts'), BAD)
    const r = await runPipeline(['explicit.ts'], { cwd: dir, cache: false })
    expect(r.exitCode).toBe(1)
    expect(hitFiles(r.report!.diagnostics)).toEqual(['explicit.ts'])
  })

  test('配置 useGitignore:false 关闭 .gitignore', async () => {
    const dir = await makeProject('config-off', {
      rules: { 'lintsight/no-empty-catch': 'error' },
      useGitignore: false
    })
    await writeFile(path.join(dir, '.gitignore'), 'drop.ts\n')
    await writeFile(path.join(dir, 'drop.ts'), BAD)
    const r = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(hitFiles(r.report!.diagnostics)).toEqual(['drop.ts'])
  })

  test('扫描子目录仍读取项目根/仓库根 .gitignore（显式根被忽略时不被整棵剪枝）', async () => {
    const dir = await makeProject('parent-gitignore', {
      rules: { 'lintsight/no-empty-catch': 'error' }
    })
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(
      path.join(dir, '.gitignore'),
      'src/drop.ts\n*.gen.ts\nsrc/generated/\n'
    )
    await writeFile(path.join(dir, 'src/drop.ts'), BAD)
    await writeFile(path.join(dir, 'src/keep.ts'), BAD)
    await writeFile(path.join(dir, 'src/drop.gen.ts'), BAD)
    await mkdir(path.join(dir, 'src/generated'), { recursive: true })
    await writeFile(path.join(dir, 'src/generated/out.ts'), BAD)

    const r = await runPipeline(['src'], { cwd: dir, cache: false })
    expect(hitFiles(r.report!.diagnostics)).toEqual(['src/keep.ts'])

    // 父级 .gitignore 明确忽略扫描根本身时：显式根仍扫描（不被父级规则整体清空）
    await writeFile(path.join(dir, '.gitignore'), 'src/\n')
    const rExplicit = await runPipeline(['src'], {
      cwd: dir,
      cache: false
    })
    expect(hitFiles(rExplicit.report!.diagnostics)).toEqual([
      'src/drop.gen.ts',
      'src/drop.ts',
      'src/generated/out.ts',
      'src/keep.ts'
    ])
  })

  test('CLI --no-gitignore 关闭 .gitignore 读取', async () => {
    const dir = await makeProject('cli-off', {
      rules: { 'lintsight/no-empty-catch': 'error' }
    })
    await writeFile(path.join(dir, '.gitignore'), 'drop.ts\n')
    await writeFile(path.join(dir, 'drop.ts'), BAD)
    await writeFile(path.join(dir, 'keep.ts'), BAD)
    const proc = Bun.spawn(
      [
        'bun',
        'run',
        CLI_PATH,
        '.',
        '--format',
        'json',
        '--no-cache',
        '--no-gitignore'
      ],
      { cwd: dir, stdout: 'pipe', stderr: 'pipe' }
    )
    const [stdout, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited
    ])
    expect(code).toBe(1)
    const report = JSON.parse(stdout) as {
      diagnostics: { ruleId: string; file: string }[]
    }
    expect(hitFiles(report.diagnostics)).toEqual(['drop.ts', 'keep.ts'])
  })
})

describe('O7 路径归一/去重/symlink', () => {
  test('重叠多输入去重且确定性排序', async () => {
    const dir = await makeProject('dedup')
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src/a.ts'), BAD)
    await writeFile(path.join(dir, 'src/b.ts'), BAD)
    const r = await runPipeline(['src', 'src', 'src/a.ts', '.'], {
      cwd: dir,
      cache: false
    })
    expect(hitFiles(r.report!.diagnostics)).toEqual(['src/a.ts', 'src/b.ts'])
    // 去重后：src/a.ts、src/b.ts + 项目内 plugins/lintsight-rules/index.js
    expect(r.report!.files).toBe(3)
  })

  test('外部扫描根：诊断 file 相对扫描根 POSIX（不再是绝对路径）', async () => {
    const host = await makeProject('external-host')
    const target = path.join(TMP, 'external-target')
    await mkdir(path.join(target, 'src'), { recursive: true })
    await writeFile(path.join(target, 'src/a.ts'), BAD)
    const r = await runPipeline([target], { cwd: host, cache: false })
    expect(r.exitCode).toBe(1)
    expect(hitFiles(r.report!.diagnostics)).toEqual(['src/a.ts'])

    // 显式外部文件输入 → 诊断 file 为 basename
    const rFile = await runPipeline([path.join(target, 'src/a.ts')], {
      cwd: host,
      cache: false
    })
    expect(rFile.exitCode).toBe(1)
    expect(hitFiles(rFile.report!.diagnostics)).toEqual(['a.ts'])
  })

  test('多个外部扫描根同相对路径不碰撞（根标签前缀）；与 cwd 文件碰撞亦消歧', async () => {
    const host = await makeProject('multi-host', {
      rules: { 'lintsight/no-empty-catch': 'error' }
    })
    const extA = path.join(TMP, 'multi-extA')
    const extB = path.join(TMP, 'multi-extB')
    await Promise.all(
      [extA, extB].map(async (dir) => {
        await mkdir(path.join(dir, 'src'), { recursive: true })
        await writeFile(path.join(dir, 'src/a.ts'), BAD)
      })
    )
    const r = await runPipeline([extA, extB], { cwd: host, cache: false })
    expect(r.exitCode).toBe(1)
    expect(hitFiles(r.report!.diagnostics)).toEqual([
      'multi-extA/src/a.ts',
      'multi-extB/src/a.ts'
    ])
    expect(r.report!.files).toBe(2)

    // cwd 内 src/a.ts 与外部根内 src/a.ts 同名 → 外部根加标签前缀
    await mkdir(path.join(host, 'src'), { recursive: true })
    await writeFile(path.join(host, 'src/a.ts'), BAD)
    const r2 = await runPipeline(['src', extA], {
      cwd: host,
      cache: false
    })
    expect(hitFiles(r2.report!.diagnostics)).toEqual([
      'multi-extA/src/a.ts',
      'src/a.ts'
    ])
  })

  test('目录遍历不跟随 symlink（循环 symlink 不无限递归）', async () => {
    const dir = await makeProject('symlink')
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src/a.ts'), BAD)
    try {
      await symlink(path.join(dir, 'src'), path.join(dir, 'link-src'))
      await symlink(dir, path.join(dir, 'loop'))
      await symlink(path.join(dir, 'src/a.ts'), path.join(dir, 'file-link.ts'))
    } catch {
      // Windows 无权限创建 symlink 时跳过该平台用例（Linux/macOS CI 覆盖）
      return
    }
    const r = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(hitFiles(r.report!.diagnostics)).toEqual(['src/a.ts'])
    // src/a.ts + plugins/lintsight-rules/index.js；symlink 目录/文件不重复、不循环
    expect(r.report!.files).toBe(2)
  })
})
