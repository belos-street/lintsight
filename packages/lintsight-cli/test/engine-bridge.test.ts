/**
 * T2.1 M2 引擎桥接测试（design-m2 §4.3）：fail-open 降级路径 + spawn 联通 + pipeline 集成。
 * 联通用例依赖 cargo release 产物（crates/lintsight-engine/target/release/），未构建时自动跳过；
 * 降级用例通过 OXLINT_ENGINE_BIN 注入假二进制（不存在 / 协议损坏）。
 */
import { describe, expect, test } from 'bun:test'
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  expectedEngineRules,
  missingEngineRules,
  resolveEngineBin,
  resolveTsPaths,
  runEngine,
  typeAwareEnvFingerprint
} from '../src/engine-bridge'
import { runPipeline } from '../src/pipeline'

const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const engineBin = resolveEngineBin(PROJECT_ROOT)

function engineEnv(bin: string): Record<string, string> {
  return { OXLINT_ENGINE_BIN: bin }
}

describe('engine-bridge: 二进制解析与降级', () => {
  test('OXLINT_ENGINE_BIN 显式优先于探测链', () => {
    expect(resolveEngineBin(tmpdir(), engineEnv('/opt/custom-engine'))).toBe(
      '/opt/custom-engine'
    )
  })

  test('规则面对账（M3 review ②）：常驻面缺席检出，opt-in 缺席不误报', () => {
    // 期望面由注册表驱动：常驻引擎规则必含（陈旧二进制丢的就是这些）
    expect(expectedEngineRules()).toContain('lintsight-engine/no-open-redirect')
    expect(expectedEngineRules()).toContain('lintsight-engine/no-eval')
    // 满面 → 零缺失
    expect(missingEngineRules(expectedEngineRules())).toEqual([])
    // 陈旧产物形态（缺 no-open-redirect 等）→ 检出缺席项
    const missing = missingEngineRules(['lintsight-engine/no-eval'])
    expect(missing).toContain('lintsight-engine/no-open-redirect')
    expect(missing).not.toContain('lintsight-engine/no-eval')
    // opt-in 规则（配置/包表驱动）缺席是正常形态，不进对账
    expect(missing).not.toContain('lintsight-engine/arch-boundaries')
    expect(missing).not.toContain('lintsight-engine/no-deep-import')
  })

  test('files 为空 → 不调用引擎，正常形态返回', async () => {
    const r = await runEngine([], {
      cwd: tmpdir(),
      env: engineEnv('/opt/never-spawned')
    })
    expect(r).toEqual({ diagnostics: null, degraded: false })
  })

  test('二进制不存在 → spawn 失败 → 降级（degraded=true）', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-miss-'))
    try {
      const r = await runEngine(['a.ts'], {
        cwd: dir,
        env: engineEnv(path.join(dir, 'no-such-bin'))
      })
      expect(r.diagnostics).toBeNull()
      expect(r.degraded).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('协议损坏（exit 0 但输出非 JSON）→ 降级', async () => {
    if (process.platform === 'win32') return
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-bad-'))
    try {
      const fake = path.join(dir, 'fake-engine.sh')
      await writeFile(fake, '#!/bin/sh\necho "not json"\n')
      await chmod(fake, 0o755)
      const r = await runEngine(['a.ts'], {
        cwd: dir,
        env: engineEnv(fake)
      })
      expect(r.diagnostics).toBeNull()
      expect(r.degraded).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!engineBin)('engine-bridge: spawn 联通（真实 sidecar）', () => {
  test('eval 文件命中 lintsight-engine/no-eval；干净文件返回空诊断数组', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-e2e-'))
    try {
      await writeFile(path.join(dir, 'bad.ts'), 'eval("1+1")\n')
      await writeFile(path.join(dir, 'ok.ts'), 'const a = 1\nconsole.log(a)\n')
      const r = await runEngine(['bad.ts', 'ok.ts'], { cwd: dir })
      expect(r.degraded).toBe(false)
      expect(r.diagnostics).not.toBeNull()
      const hits = r.diagnostics!.filter(
        (d) => d.ruleId === 'lintsight-engine/no-eval'
      )
      expect(hits).toHaveLength(1)
      expect(hits[0].file).toBe('bad.ts')
      expect(hits[0].span.line).toBe(1)
      expect(r.diagnostics!.every((d) => d.file !== 'ok.ts')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rayon 并行确定性（T2.6）：多文件多次运行输出一致', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-det-'))
    try {
      const files = Array.from({ length: 12 }, (_, i) => `f${i}.ts`)
      await Promise.all(
        files.map((name, i) =>
          writeFile(
            path.join(dir, name),
            i % 3 === 0 ? `eval("x${i}")\n` : `const a${i} = ${i}\n`
          )
        )
      )
      const r1 = await runEngine(files, { cwd: dir })
      const r2 = await runEngine(files, { cwd: dir })
      expect(r1.degraded).toBe(false)
      // JSON Lines 输出确定性：par_iter 保序 collect，与串行一致（M1-DR4）
      expect(JSON.stringify(r2.diagnostics)).toBe(
        JSON.stringify(r1.diagnostics)
      )
      expect(r1.diagnostics).toHaveLength(4) // i%3===0 的 4 个文件命中 eval
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('engine-bridge: pipeline 集成（degraded 透传）', () => {
  test('引擎失败 → runPipeline 仍出纯 M1 结果且 degraded=true', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-pipe-'))
    try {
      await writeFile(
        path.join(dir, '.oxlintrc.json'),
        JSON.stringify({ rules: { 'no-var': 'error' } })
      )
      await writeFile(path.join(dir, 'a.ts'), 'var a = 1\n')
      const r = await runPipeline(['.'], {
        cwd: dir,
        env: engineEnv(path.join(dir, 'no-such-bin'))
      })
      expect(r.exitCode).toBe(1)
      expect(r.degraded).toBe(true)
      expect(
        r.report?.diagnostics.some((d) => d.ruleId === 'eslint/no-var')
      ).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('--concurrency 透传：引擎进程收到 --concurrency <n>', async () => {
    if (process.platform === 'win32') return
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-conc-'))
    const argsFile = path.join(dir, 'args.txt')
    const fake = path.join(dir, 'args-engine.sh')
    try {
      const rules = JSON.stringify(expectedEngineRules())
      await writeFile(
        fake,
        `#!/bin/sh
printf '%s\\n' "$@" > "${argsFile}"
printf '%s\\n' '{"type":"summary","version":"test","files":0,"rules":${rules}}'
`
      )
      await chmod(fake, 0o755)
      const r = await runEngine(['a.ts'], {
        cwd: dir,
        concurrency: 3,
        env: engineEnv(fake)
      })
      expect(r.degraded).toBe(false)
      const recorded = (await Bun.file(argsFile).text()).trim().split('\n')
      expect(recorded).toContain('--concurrency')
      expect(recorded).toContain('3')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('R1 降级→恢复：缓存 M1 不得让引擎诊断永久缺失（文件内容不变重扫）', async () => {
    if (process.platform === 'win32') return
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-engine-recover-'))
    const fake = path.join(dir, 'fake-engine.sh')
    try {
      await writeFile(
        path.join(dir, '.oxlintrc.json'),
        JSON.stringify({ rules: { 'no-var': 'error' } })
      )
      await writeFile(path.join(dir, 'a.ts'), 'var a = 1\nconsole.log(a)\n')
      const rules = JSON.stringify(expectedEngineRules())
      await writeFile(
        fake,
        `#!/bin/sh
if [ -f "${dir}/healthy" ]; then
  printf '%s\\n' '{"type":"diagnostic","ruleId":"lintsight-engine/no-eval","severity":"error","message":"eval()","file":"a.ts","span":{"offset":0,"length":3,"line":1,"column":1}}'
  printf '%s\\n' '{"type":"summary","version":"test","files":1,"rules":${rules}}'
else
  echo boom >&2
  exit 2
fi
`
      )
      await chmod(fake, 0o755)
      const env = engineEnv(fake)

      // 首轮引擎失败：M1 结果正常，缓存落盘（只含 M1）
      const r1 = await runPipeline(['.'], { cwd: dir, env })
      expect(r1.degraded).toBe(true)
      expect(
        r1.report?.diagnostics.some((d) => d.ruleId === 'eslint/no-var')
      ).toBe(true)
      expect(
        r1.report?.diagnostics.some(
          (d) => d.ruleId === 'lintsight-engine/no-eval'
        )
      ).toBe(false)

      // 引擎恢复，文件内容不变（M1 全缓存命中）→ 引擎诊断必须恢复
      await writeFile(path.join(dir, 'healthy'), '1')
      const r2 = await runPipeline(['.'], { cwd: dir, env })
      expect(r2.degraded).toBe(false)
      expect(
        r2.report?.diagnostics.some((d) => d.ruleId === 'eslint/no-var')
      ).toBe(true)
      expect(
        r2.report?.diagnostics.some(
          (d) => d.ruleId === 'lintsight-engine/no-eval'
        )
      ).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!engineBin)(
  'engine-bridge: 双报消解集成（T2.5 supersedes）',
  () => {
    test('no-path-traversal 命中行抑制 no-non-literal-fs-filename，他行保留', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-supersede-'))
      try {
        // jsPlugins 直指 monorepo 产物（业务项目 node_modules 形态的等价短路）
        await writeFile(
          path.join(dir, '.oxlintrc.json'),
          JSON.stringify({
            jsPlugins: [
              fileURLToPath(
                new URL(
                  '../../../plugins/lintsight-rules/index.js',
                  import.meta.url
                )
              )
            ],
            rules: { 'lintsight/no-non-literal-fs-filename': 'warn' }
          })
        )
        await writeFile(
          path.join(dir, 'db.ts'),
          `import fs from 'node:fs'
import path from 'node:path'
const files = fs.readdirSync('./data')
for (const filePath of files) {
  fs.readFileSync(path.join('./data', filePath))
}
const externalFilePath = process.argv[2]
fs.readFileSync(externalFilePath)
`
        )
        const r = await runPipeline(['.'], { cwd: dir })
        const engine =
          r.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-path-traversal'
          ) ?? []
        const js =
          r.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight/no-non-literal-fs-filename'
          ) ?? []
        expect(engine).toHaveLength(1)
        expect(engine[0].span.line).toBe(5)
        // L5 的 JS 版被 engine 版抑制（同文件同行）；L8 无 engine 命中 → 保留
        expect(js).toHaveLength(1)
        expect(js[0].span.line).toBe(8)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
)

describe.skipIf(!engineBin)(
  'engine-bridge: 双报消解 engine→engine（O1b）',
  () => {
    test('no-code-injection 同位置抑制 no-eval；其他行 no-eval 保留', async () => {
      const dir = await mkdtemp(
        path.join(tmpdir(), 'lintsight-supersede-engine-')
      )
      try {
        await writeFile(
          path.join(dir, 'eval.ts'),
          `export function handler(req) {\n  eval(req.body.code)\n}\nfunction raw() {\n  eval('1+1')\n}\n`
        )
        const r = await runPipeline(['.'], { cwd: dir, cache: false })
        expect(r.report).not.toBeNull()
        const noCode =
          r.report!.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-code-injection'
          ) ?? []
        const noEval =
          r.report!.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-eval'
          ) ?? []
        expect(noCode).toHaveLength(1)
        expect(noCode[0].span.line).toBe(2)
        // L2 被 engine→engine supersedes 抑制；L5 无数据流命中 → no-eval 保留
        expect(noEval).toHaveLength(1)
        expect(noEval[0].span.line).toBe(5)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
)

describe.skipIf(!engineBin)('engine-bridge: arch 规则集成（T2.4）', () => {
  test('resolveTsPaths：JSONC tsconfig → best-match 排序映射表；fail-open', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-tspaths-'))
    try {
      // JSONC（注释 + 尾逗号）+ baseUrl 相对解析
      await writeFile(
        path.join(dir, 'tsconfig.json'),
        `{
          // 注释不应破坏解析
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@lib/*": ["src/lib/*"],
              "@app/core/*": ["src/app/core/*"],
            }
          }
        }`
      )
      const m = await resolveTsPaths(dir)
      expect(m).not.toBeNull()
      // 根 tsconfig 的 dir = ""；best-match：固定前缀长者优先
      expect(m!.map((x) => x.pattern)).toEqual(['@app/core/*', '@lib/*'])
      expect(m![0].dir).toBe('')
      expect(m![1].targets).toEqual(['src/lib/*'])

      // 无 tsconfig / 无 paths → null（fail-open）
      const empty = await mkdtemp(
        path.join(tmpdir(), 'lintsight-tspaths-empty-')
      )
      try {
        expect(await resolveTsPaths(empty)).toBeNull()
        await writeFile(
          path.join(empty, 'tsconfig.json'),
          '{ "compilerOptions": {} }'
        )
        expect(await resolveTsPaths(empty)).toBeNull()
        // 坏 JSONC → null 不抛
        await writeFile(path.join(empty, 'tsconfig.json'), '{ broken')
        expect(await resolveTsPaths(empty)).toBeNull()
      } finally {
        await rm(empty, { recursive: true, force: true })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('R1 typeAwareEnvFingerprint：tsconfig 内容变化 → 指纹变化；缺文件 fail-open', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-ta-fp-'))
    try {
      const f1 = await typeAwareEnvFingerprint(dir)
      expect(f1).toMatch(/^[0-9a-f]{64}$/)
      await writeFile(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true } })
      )
      const f2 = await typeAwareEnvFingerprint(dir)
      expect(f2).not.toBe(f1)
      await writeFile(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: false } })
      )
      const f3 = await typeAwareEnvFingerprint(dir)
      expect(f3).not.toBe(f2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('FR-304① 嵌套 tsconfig：per-package paths 各归各 + node_modules 跳过', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-tspaths-nested-'))
    try {
      await mkdir(path.join(dir, 'packages/a'), { recursive: true })
      await mkdir(path.join(dir, 'packages/b'), { recursive: true })
      await mkdir(path.join(dir, 'packages/a/node_modules/x'), {
        recursive: true
      })
      await writeFile(
        path.join(dir, 'packages/a/tsconfig.json'),
        JSON.stringify({
          compilerOptions: { paths: { '@self/*': ['src/*'] } }
        })
      )
      await writeFile(
        path.join(dir, 'packages/b/tsconfig.json'),
        JSON.stringify({
          compilerOptions: { paths: { '@self/*': ['lib/*'] } }
        })
      )
      // node_modules 内 tsconfig 必须跳过
      await writeFile(
        path.join(dir, 'packages/a/node_modules/x/tsconfig.json'),
        JSON.stringify({
          compilerOptions: { paths: { '@self/*': ['evil/*'] } }
        })
      )
      // 发现范围 = cwd 根 tsconfig + 扫描根（'.' = dir 全树）
      const m = await resolveTsPaths(dir, ['.'])
      expect(m).not.toBeNull()
      expect(m).toHaveLength(2) // node_modules 内的 evil tsconfig 必须被跳过
      const a = m!.find((x) => x.dir === 'packages/a')
      const b = m!.find((x) => x.dir === 'packages/b')
      expect(a?.targets).toEqual(['packages/a/src/*'])
      expect(b?.targets).toEqual(['packages/b/lib/*'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('FR-304 别名兜底端到端：tsconfig paths 别名 import 命中 zone 边界', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-arch-alias-'))
    try {
      await cp(path.join(PROJECT_ROOT, 'plugins'), path.join(dir, 'plugins'), {
        recursive: true
      })
      await mkdir(path.join(dir, 'src/app'), { recursive: true })
      await mkdir(path.join(dir, 'src/lib'), { recursive: true })
      await writeFile(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@lib/*': ['src/lib/*'] }
          }
        })
      )
      await writeFile(
        path.join(dir, 'lintsight.config.json'),
        JSON.stringify({
          rules: {},
          arch: {
            zones: [
              { name: 'app', match: ['src/app/**'], allow: [] },
              { name: 'lib', match: ['src/lib/**'], allow: ['src/app/**'] }
            ]
          }
        })
      )
      await writeFile(path.join(dir, 'src/lib/util.ts'), 'export const u = 1\n')
      await writeFile(
        path.join(dir, 'src/app/a.ts'),
        "import { u } from '@lib/util'\nconsole.log(u)\n"
      )
      const r = await runPipeline(['.'], { cwd: dir })
      const hits =
        r.report?.diagnostics.filter(
          (d) => d.ruleId === 'lintsight-engine/arch-boundaries'
        ) ?? []
      expect(hits).toHaveLength(1)
      expect(hits[0].message).toContain('src/lib/util')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('zone 越界 import → lintsight-engine/arch-boundaries 进统一报告', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-arch-'))
    try {
      // lintsight.config.json 形态要求插件产物可解析（业务项目布局）
      await cp(path.join(PROJECT_ROOT, 'plugins'), path.join(dir, 'plugins'), {
        recursive: true
      })
      await mkdir(path.join(dir, 'src/core'), { recursive: true })
      await mkdir(path.join(dir, 'src/ui'), { recursive: true })
      await writeFile(
        path.join(dir, 'lintsight.config.json'),
        JSON.stringify({
          rules: {},
          arch: {
            zones: [
              { name: 'core', match: ['src/core/**'], allow: [] },
              { name: 'ui', match: ['src/ui/**'], allow: ['src/core/**'] }
            ]
          }
        })
      )
      await writeFile(path.join(dir, 'src/ui/b.ts'), 'export const b = 2\n')
      // core allow 为空 → 跨 zone 引用越界
      await writeFile(
        path.join(dir, 'src/core/a.ts'),
        "import { b } from '../ui/b'\nconsole.log(b)\n"
      )
      // ui → core：allow 放行
      await writeFile(
        path.join(dir, 'src/ui/c.ts'),
        "import { b } from '../core/a'\nconsole.log(b)\n"
      )
      const r = await runPipeline(['.'], { cwd: dir })
      const hits =
        r.report?.diagnostics.filter(
          (d) => d.ruleId === 'lintsight-engine/arch-boundaries'
        ) ?? []
      expect(hits).toHaveLength(1)
      expect(hits[0].file).toBe('src/core/a.ts')
      expect(hits[0].span.line).toBe(1)
      expect(hits[0].owner).toBe('lintsight-engine')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!engineBin)(
  'engine-bridge: FR-304②③ opt-in 引擎能力（importCycles / enforceExports）',
  () => {
    test('R1 图规则与部分缓存：改一个文件形成 a↔b 环仍能检出；改回无环旧诊断消失', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-cycle-cache-'))
      try {
        await cp(
          path.join(PROJECT_ROOT, 'plugins'),
          path.join(dir, 'plugins'),
          {
            recursive: true
          }
        )
        await writeFile(
          path.join(dir, 'lintsight.config.json'),
          JSON.stringify({
            rules: { 'lintsight/no-empty-catch': 'error' },
            arch: { zones: [], importCycles: true }
          })
        )
        const badA = [
          "import { b } from './b'",
          'try {',
          '  const x = b',
          '  console.log(x)',
          '} catch (e) {}',
          'export const a = 1',
          ''
        ].join('\n')
        const cleanB = [
          'try {',
          '  console.log(1)',
          '} catch (e) {}',
          'export const b = 2',
          ''
        ].join('\n')
        const cyclicB = [
          "import { a } from './a'",
          'try {',
          '  console.log(a)',
          '} catch (e) {}',
          'export const b = 2',
          ''
        ].join('\n')
        await writeFile(path.join(dir, 'a.ts'), badA)
        await writeFile(path.join(dir, 'b.ts'), cleanB)

        // 首轮：无环；两文件均有 M1 诊断 → 均写缓存
        const r1 = await runPipeline(['.'], { cwd: dir })
        expect(
          r1.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-import-cycle'
          )
        ).toHaveLength(0)

        // 只改 b.ts（a.ts 缓存命中）：仍须基于全量文件图检出环
        await writeFile(path.join(dir, 'b.ts'), cyclicB)
        const r2 = await runPipeline(['.'], { cwd: dir })
        const cycles2 =
          r2.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-import-cycle'
          ) ?? []
        expect(cycles2).toHaveLength(2)
        expect(cycles2.map((d) => d.file).sort()).toEqual(['a.ts', 'b.ts'])

        // 改回无环（a.ts 仍缓存命中）：旧环诊断不得残留
        await writeFile(path.join(dir, 'b.ts'), cleanB)
        const r3 = await runPipeline(['.'], { cwd: dir })
        expect(
          r3.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-import-cycle'
          )
        ).toHaveLength(0)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    test('importCycles: a↔b 循环 → 每文件 1 条；菱形依赖不报；开关关闭零报告', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-cycles-'))
      try {
        await cp(
          path.join(PROJECT_ROOT, 'plugins'),
          path.join(dir, 'plugins'),
          {
            recursive: true
          }
        )
        await mkdir(path.join(dir, 'src'), { recursive: true })
        await writeFile(
          path.join(dir, 'lintsight.config.json'),
          JSON.stringify({
            rules: {},
            arch: { zones: [], importCycles: true }
          })
        )
        await writeFile(
          path.join(dir, 'src/a.ts'),
          "import { b } from './b'\nexport const a = 1\n"
        )
        await writeFile(
          path.join(dir, 'src/b.ts'),
          "import { a } from './a'\nexport const b = 2\n"
        )
        // 菱形（非环）：main → x / main → y / x → z / y → z
        await writeFile(
          path.join(dir, 'src/main.ts'),
          "import './x'\nimport './y'\n"
        )
        await writeFile(path.join(dir, 'src/x.ts'), "import './z'\n")
        await writeFile(path.join(dir, 'src/y.ts'), "import './z'\n")
        await writeFile(path.join(dir, 'src/z.ts'), 'export const z = 3\n')

        const r = await runPipeline(['.'], { cwd: dir })
        const hits =
          r.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-import-cycle'
          ) ?? []
        expect(hits).toHaveLength(2)
        const files = hits.map((h) => h.file).sort()
        expect(files).toEqual(['src/a.ts', 'src/b.ts'])
        // message 携带确定性环链（真实路径口径）
        expect(hits[0].message).toContain('src/a.ts → src/b.ts → src/a.ts')

        // 开关关闭（默认）→ 零报告（opt-in 语义回归哨兵）
        await writeFile(
          path.join(dir, 'lintsight.config.json'),
          JSON.stringify({ rules: {}, arch: { zones: [] } })
        )
        const r2 = await runPipeline(['.'], { cwd: dir })
        expect(
          r2.report?.diagnostics.some(
            (d) => d.ruleId === 'lintsight-engine/no-import-cycle'
          )
        ).toBe(false)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    test('enforceExports: 深导入未在 exports 键集 → 报；根导入/键集命中/无 exports 包不报', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'lintsight-exports-'))
      try {
        await cp(
          path.join(PROJECT_ROOT, 'plugins'),
          path.join(dir, 'plugins'),
          {
            recursive: true
          }
        )
        await mkdir(path.join(dir, 'packages/api/src'), { recursive: true })
        await mkdir(path.join(dir, 'legacy'), { recursive: true })
        await writeFile(
          path.join(dir, 'lintsight.config.json'),
          JSON.stringify({
            rules: {},
            arch: { zones: [], enforceExports: true }
          })
        )
        await writeFile(
          path.join(dir, 'packages/api/package.json'),
          JSON.stringify({
            name: '@corp/api',
            exports: { '.': './src/index.ts', './public/*': './src/*.ts' }
          })
        )
        await writeFile(
          path.join(dir, 'legacy/package.json'),
          JSON.stringify({ name: 'legacy-pkg' }) // 无 exports → 不约束
        )
        await writeFile(
          path.join(dir, 'packages/api/src/index.ts'),
          'export {}'
        )
        await writeFile(path.join(dir, 'packages/api/src/util.ts'), 'export {}')
        await writeFile(
          path.join(dir, 'app.ts'),
          [
            "import { x } from '@corp/api/src/internal'", // 深导入 → 报
            "import { y } from '@corp/api/public/util'", // 键集 ./public/* 命中 → 不报
            "import api from '@corp/api'", // 根导入（键 .）→ 不报
            "import l from 'legacy-pkg/anything'", // 无 exports 包 → 不报
            "import './local'", // 相对导入 → 不报
            ''
          ].join('\n')
        )

        const r = await runPipeline(['.'], { cwd: dir })
        const hits =
          r.report?.diagnostics.filter(
            (d) => d.ruleId === 'lintsight-engine/no-deep-import'
          ) ?? []
        expect(hits).toHaveLength(1)
        expect(hits[0].file).toBe('app.ts')
        expect(hits[0].span.line).toBe(1)
        expect(hits[0].message).toContain("'@corp/api/src/internal'")
        expect(hits[0].message).toContain('@corp/api')
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
)
