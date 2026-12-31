/**
 * T1.5~T1.7 config-bridge 单测：JSONC 解析 / schema 友好错误 / 翻译 / 等价报告 / 生成。
 * overrides 与 jsPlugins 绝对路径的 oxlint 侧实测见 T1.8（设计文档 §6/§9）。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createIgnoreMatcher,
  effectiveIgnorePatterns,
  equivalenceReport,
  generateOxlintrc,
  parseConfig,
  resolveRulesPluginPath,
  translate
} from '../src/index'

const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

afterAll(async () => {
  await rm(path.join(PROJECT_ROOT, '.lintsight-cache', 'config-bridge-test'), {
    recursive: true,
    force: true
  })
})

describe('JSONC 解析（stripJsonComments / 尾逗号）', () => {
  test('注释剥离，字符串内 // 不误伤', () => {
    const r = parseConfig(`{
      // 行注释
      "rules": { "lintsight/a": "error" }, /* 块注释 */
      "ignore": ["http://keep-in-string/**"]
    }`)
    expect(r.ok).toBeTrue()
    expect(r.config!.ignore).toEqual(['http://keep-in-string/**'])
  })
  test('尾随逗号容忍', () => {
    const r = parseConfig(`{ "rules": { "a": "off", }, "ignore": [], }`)
    expect(r.ok).toBeTrue()
    expect(r.config!.rules!['a']).toBe('off')
  })
  test('字符串内尾逗号不剥离', () => {
    const r = parseConfig(`{ "ignore": ["a,b,"] }`)
    expect(r.config!.ignore).toEqual(['a,b,'])
  })
})

describe('schema 校验（友好错误含字段路径）', () => {
  test('非法 severity → 报出 rules["x"] 路径与期望值', () => {
    const r = parseConfig('{ "rules": { "lintsight/x": "fatal" } }')
    expect(r.ok).toBeFalse()
    expect(r.errors[0]).toContain('rules["lintsight/x"]')
    expect(r.errors[0]).toContain("'error' | 'warn' | 'off'")
  })
  test('非对象根 / overrides.files 类型错误', () => {
    expect(parseConfig('[]').ok).toBeFalse()
    const r = parseConfig('{ "overrides": [{ "files": "not-array" }] }')
    expect(r.errors[0]).toContain('overrides[0].files')
  })
  test('数组选项形式合法', () => {
    const r = parseConfig(
      '{ "rules": { "lintsight/x": ["error", { "entropy": true }] } }'
    )
    expect(r.ok).toBeTrue()
  })
  test('通配规则键显式拒绝（v0.1① 拍板）', () => {
    const r = parseConfig('{ "rules": { "lintsight/*": "warn" } }')
    expect(r.ok).toBeFalse()
    expect(r.errors[0]).toContain('不支持通配规则键')
  })
})

describe('arch 配置校验（T2.4）', () => {
  test('合法 zones 通过并透传', () => {
    const r = parseConfig(`{
      "arch": { "zones": [
        { "name": "core", "match": ["src/core/**"], "allow": [] },
        { "name": "ui", "match": ["src/ui/**"], "allow": ["src/core/**"] }
      ] }
    }`)
    expect(r.ok).toBeTrue()
    expect(r.config!.arch!.zones).toHaveLength(2)
    expect(r.config!.arch!.zones[1]).toEqual({
      name: 'ui',
      match: ['src/ui/**'],
      allow: ['src/core/**']
    })
  })

  test('match 空数组 / name 缺失 / zones 非数组 → 字段路径报错', () => {
    const empty = parseConfig(
      '{ "arch": { "zones": [{ "name": "x", "match": [], "allow": [] }] } }'
    )
    expect(empty.ok).toBeFalse()
    expect(empty.errors[0]).toContain('arch.zones[0].match')

    const noName = parseConfig(
      '{ "arch": { "zones": [{ "match": ["a/**"] }] } }'
    )
    expect(noName.ok).toBeFalse()
    expect(noName.errors[0]).toContain('arch.zones[0].name')

    const badZones = parseConfig('{ "arch": { "zones": "nope" } }')
    expect(badZones.ok).toBeFalse()
    expect(badZones.errors[0]).toContain('arch.zones')
  })

  test('arch 缺省 → undefined（规则不注册）', () => {
    const r = parseConfig('{ "rules": {} }')
    expect(r.config!.arch).toBeUndefined()
  })

  test('FR-304②③ arch opt-in 开关：布尔透传 / 非布尔报错 / 缺省 undefined', () => {
    const ok = parseConfig(
      '{ "arch": { "zones": [], "importCycles": true, "enforceExports": true } }'
    )
    expect(ok.ok).toBeTrue()
    expect(ok.config!.arch!.importCycles).toBe(true)
    expect(ok.config!.arch!.enforceExports).toBe(true)

    const bad = parseConfig(
      '{ "arch": { "zones": [], "importCycles": "yes" } }'
    )
    expect(bad.ok).toBeFalse()
    expect(bad.errors[0]).toContain('arch.importCycles')

    const missing = parseConfig('{ "arch": { "zones": [] } }')
    expect(missing.ok).toBeTrue()
    expect(missing.config!.arch!.importCycles).toBeUndefined()
    expect(missing.config!.arch!.enforceExports).toBeUndefined()
  })

  test('O7 useGitignore 校验：布尔透传 / 非布尔报错 / 缺省 true', () => {
    expect(parseConfig('{ "useGitignore": false }').config!.useGitignore).toBe(
      false
    )
    expect(parseConfig('{ "rules": {} }').config!.useGitignore).toBeUndefined()
    const bad = parseConfig('{ "useGitignore": "no" }')
    expect(bad.ok).toBeFalse()
    expect(bad.errors[0]).toContain('useGitignore')
  })

  test('typeAware 校验（T2.5 剩余项）：布尔合法 / 非布尔报错 / 缺省 undefined', () => {
    const ok = parseConfig('{ "typeAware": true }')
    expect(ok.ok).toBeTrue()
    expect(ok.config!.typeAware).toBe(true)

    const bad = parseConfig('{ "typeAware": "yes" }')
    expect(bad.ok).toBeFalse()
    expect(bad.errors[0]).toContain('typeAware')

    const absent = parseConfig('{ "rules": {} }')
    expect(absent.config!.typeAware).toBeUndefined()
  })

  test('O1b plugins 校验：合法 enum 通过 / 非数组 / 未知插件 / 非字符串报错', () => {
    const ok = parseConfig('{ "plugins": ["react", "jsx-a11y"] }')
    expect(ok.ok).toBeTrue()
    expect(ok.config!.plugins).toEqual(['react', 'jsx-a11y'])

    const notArray = parseConfig('{ "plugins": "react" }')
    expect(notArray.ok).toBeFalse()
    expect(notArray.errors[0]).toContain('plugins')

    const unknown = parseConfig('{ "plugins": ["react", "not-a-plugin"] }')
    expect(unknown.ok).toBeFalse()
    expect(unknown.errors[0]).toContain('plugins[1]')
    expect(unknown.errors[0]).toContain('not-a-plugin')

    const notString = parseConfig('{ "plugins": [123] }')
    expect(notString.ok).toBeFalse()
    expect(notString.errors[0]).toContain('plugins[0]')

    expect(parseConfig('{ "rules": {} }').config!.plugins).toBeUndefined()
  })
})

describe('翻译器', () => {
  const config = parseConfig(`{
    "rules": { "lintsight/a": "off", "lintsight/b": ["error", { "x": 1 }] },
    "ignore": ["dist/**"],
    "overrides": [
      { "files": ["**/*.vue"], "processor": "@lintsight/vue" },
      { "files": ["src/legacy/**"], "rules": { "lintsight/a": "warn" } }
    ]
  }`).config!

  test("'off' → 'allow'（oxlint 合法值），数组选项保真", () => {
    const { oxlintrc } = translate(config, {
      rulesPluginPath: '/abs/rules/index.js'
    })
    expect(oxlintrc.rules['lintsight/a']).toBe('allow')
    expect(oxlintrc.rules['lintsight/b']).toEqual(['error', { x: 1 }])
  })

  test('builtin-mapping categories 合入；ignore 不进 oxlintrc（B1：pipeline 侧执行）', () => {
    const { oxlintrc } = translate(config, {
      rulesPluginPath: '/abs/rules/index.js'
    })
    expect(oxlintrc.categories).toEqual({ correctness: 'error' })
    // oxlint 的 ignorePatterns 相对 oxlintrc 所在目录解析（生成配置在 .lintsight-cache/
    // 下一层）→ 写入即死配置，且 `..` 形态会致配置解析失败；故由 pipeline 侧过滤承担
    expect('ignorePatterns' in oxlintrc).toBeFalse()
    // 生效模式 = 内置默认 + 用户 ignore（供 pipeline 匹配）
    const patterns = effectiveIgnorePatterns(config)
    expect(patterns).toContain('dist/**')
    expect(patterns).toContain('**/*.min.js')
  })

  test('overrides：processor 条目跳过（引擎侧行为），rules 条目照译', () => {
    const { oxlintrc } = translate(config, {
      rulesPluginPath: '/abs/rules/index.js'
    })
    expect(oxlintrc.overrides).toEqual([
      { files: ['src/legacy/**'], rules: { 'lintsight/a': 'warn' } }
    ])
  })

  test('jsPlugins 透传（实测支持绝对路径）', () => {
    const { oxlintrc } = translate(config, {
      rulesPluginPath: '/abs/rules/index.js'
    })
    expect(oxlintrc.jsPlugins).toEqual(['/abs/rules/index.js'])
  })

  test('O1b plugins 透传到 .oxlintrc.plugins；缺省不写字段', () => {
    const withPlugins = parseConfig(
      '{ "plugins": ["react", "jsx-a11y"] }'
    ).config!
    const { oxlintrc } = translate(withPlugins, {
      rulesPluginPath: '/abs/rules/index.js'
    })
    expect(oxlintrc.plugins).toEqual(['react', 'jsx-a11y'])

    const { oxlintrc: none } = translate(config, {
      rulesPluginPath: '/abs/rules/index.js'
    })
    expect('plugins' in none).toBeFalse()
  })
})

describe('等价报告', () => {
  test('lintsight/* → ✅ 自有插件；processor → 🔄 需手写', () => {
    const rows = equivalenceReport({
      rules: { 'lintsight/a': 'error' },
      ignore: [],
      overrides: [{ files: ['**/*.vue'], processor: '@lintsight/vue' }]
    })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      rule: 'lintsight/a',
      status: '✅ 直接映射',
      note: '自有 JS Plugin 规则'
    })
    expect(rows[1].status).toBe('🔄 需手写')
  })
})

describe('文件面', () => {
  test('resolveRulesPluginPath：monorepo dev 形态命中 plugins/', () => {
    const p = resolveRulesPluginPath(PROJECT_ROOT)
    expect(
      p.endsWith(path.join('plugins', 'lintsight-rules', 'index.js'))
    ).toBeTrue()
  })

  test('generateOxlintrc：写入 cache 目录，规则与 jsPlugins 落盘', async () => {
    const cacheDir = path.join(
      PROJECT_ROOT,
      '.lintsight-cache',
      'config-bridge-test'
    )
    const out = await generateOxlintrc(
      PROJECT_ROOT,
      path.join(PROJECT_ROOT, 'lintsight.config.json'),
      cacheDir
    )
    expect(out.oxlintrcPath.startsWith(cacheDir)).toBeTrue()
    const doc = (await Bun.file(out.oxlintrcPath).json()) as {
      rules: Record<string, unknown>
      jsPlugins: string[]
    }
    expect(doc.rules['lintsight/no-empty-catch']).toBe('error')
    expect(
      doc.jsPlugins[0].endsWith(
        path.join('plugins', 'lintsight-rules', 'index.js')
      )
    ).toBeTrue()
    expect(
      out.equivalent.some((r) => r.rule === 'lintsight/no-empty-catch')
    ).toBeTrue()
    // B1/B2：生效忽略模式与产物跳过开关随生成结果下发 pipeline
    expect(out.ignore).toContain('**/*.min.js')
    expect(out.ignoreGenerated).toBeTrue()
    expect('ignorePatterns' in doc).toBeFalse()
  })
})

describe('ignore 匹配器（B1：pipeline 侧执行）', () => {
  test('目录 glob / 文件名 glob / 目录名前缀 三种形态', () => {
    const m = createIgnoreMatcher(['docs/assets/**', '**/*.min.js', 'coverage'])
    expect(m.matches('docs/assets/a.js')).toBeTrue()
    expect(m.matches('docs/assets/sub/a.js')).toBeTrue()
    expect(m.matches('docs/b.js')).toBeFalse()
    expect(m.matches('a/b/x.min.js')).toBeTrue()
    // 目录名前缀语义：'coverage' 亦命中其下文件
    expect(m.matches('coverage/lcov-report/a.js')).toBeTrue()
    expect(m.matches('src/coverage.ts')).toBeFalse()
    expect(m.invalid).toEqual([])
  })

  test('锚定 vs 非锚定：docs/assets/** 不匹配更深的同名路径', () => {
    const m = createIgnoreMatcher(['docs/assets/**'])
    expect(m.matches('pkg/docs/assets/a.ts')).toBeFalse()
    expect(
      createIgnoreMatcher(['**/docs/assets/**']).matches('pkg/docs/assets/a.ts')
    ).toBeTrue()
  })

  test('非法模式（..）记入 invalid 且不中断（fail-open）', () => {
    const m = createIgnoreMatcher(['../out-of-root/**', 'src/gen/**'])
    expect(m.invalid).toEqual(['../out-of-root/**'])
    expect(m.matches('src/gen/a.ts')).toBeTrue()
  })

  test('空模式与 ./ 前缀归一', () => {
    const m = createIgnoreMatcher(['', '  ', './dist/**'])
    expect(m.matches('dist/a.js')).toBeTrue()
    expect(m.invalid).toEqual([])
  })

  test('ignoreGenerated 校验：布尔透传 / 非布尔报错 / 缺省 true', () => {
    expect(
      parseConfig('{ "ignoreGenerated": false }').config!.ignoreGenerated
    ).toBeFalse()
    const bad = parseConfig('{ "ignoreGenerated": "yes" }')
    expect(bad.ok).toBeFalse()
    expect(bad.errors[0]).toContain('ignoreGenerated')
    expect(
      parseConfig('{ "rules": {} }').config!.ignoreGenerated
    ).toBeUndefined()
  })
})
