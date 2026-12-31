/**
 * migrate v1 单测：静态 ESLint 配置解析 → 映射报告 + 配置（options 静态转换 /
 * files·ignores→overrides / 本地 extends·import preset 展开 / mapping report）。
 * 约束：不执行配置 JS；无法静态转换的 options 明确标 🔄 并说明原因。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  formatMappingReport,
  formatMigrationReport,
  migrateFromEslintConfig,
  validateConfig
} from '../src/index'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-migrate-v1-'))
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

const SAMPLE = `import js from '@eslint/js'
export default [
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    ignores: ['dist/**'],
    rules: {
      // 注释不应干扰解析
      'no-unused-vars': ['error', { vars: 'all' }],
      eqeqeq: 'error',
      'no-debugger': 2,
      'prefer-const': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      '@typescript-eslint/custom-unknown': 'error',
      'react/no-danger': 'error',
      'my-plugin/foo': 'error',
      'some-unknown-core-rule': 'warn',
      semi: ['off'],
      ...other.rules,
    }
  },
  { rules: { 'no-console': 1 } }
]
`

describe('migrate v1: options/overrides/映射报告', () => {
  test('flat config：options 静态转换 + files/ignores→overrides + 本地路径映射', () => {
    const r = migrateFromEslintConfig(SAMPLE)
    const bySource = new Map(
      [...r.mappings].reverse().map((m) => [m.source, m])
    )
    expect(r.mappings).toHaveLength(12)

    expect(bySource.get('eqeqeq')).toMatchObject({
      target: 'eqeqeq',
      status: '✅ 直接映射',
      severity: 'error'
    })
    expect(bySource.get('no-debugger')).toMatchObject({
      target: 'no-debugger',
      status: '✅ 直接映射',
      severity: 'error'
    })
    // options 对象字面量 → JSON 转换后直接映射
    expect(bySource.get('no-unused-vars')).toMatchObject({
      target: 'no-unused-vars',
      status: '✅ 直接映射',
      convertedOptions: { vars: 'all' }
    })
    expect(
      bySource.get('@typescript-eslint/no-misused-promises')
    ).toMatchObject({
      target: 'typescript/no-misused-promises',
      status: '✅ 直接映射',
      convertedOptions: { checksVoidReturn: false }
    })
    expect(bySource.get('semi')).toMatchObject({
      status: '✅ 直接映射',
      severity: 'off'
    })
    expect(bySource.get('@typescript-eslint/no-explicit-any')).toMatchObject({
      target: 'typescript/no-explicit-any',
      status: '✅ 直接映射',
      severity: 'warn'
    })
    expect(bySource.get('@typescript-eslint/custom-unknown')).toMatchObject({
      status: '🔄 需手写'
    })
    expect(bySource.get('react/no-danger')).toMatchObject({
      target: 'react/no-danger',
      status: '🔄 需手写'
    })
    expect(bySource.get('some-unknown-core-rule')).toMatchObject({
      status: '🔄 需手写'
    })
    expect(bySource.get('my-plugin/foo')).toMatchObject({
      target: null,
      status: '➖ 无对应'
    })

    // 全局规则只有 no-console；带 files 的进入 overrides；ignores → config.ignore
    expect(r.config.rules).toEqual({ 'no-console': 'warn' })
    expect(r.config.ignore).toEqual(['dist/**'])
    expect(r.config.overrides).toHaveLength(1)
    const override = r.config.overrides![0]
    expect(override.files).toEqual(['**/*.ts'])
    expect(override.rules).toEqual({
      eqeqeq: 'error',
      'no-debugger': 'error',
      'prefer-const': 'warn',
      'no-unused-vars': ['error', { vars: 'all' }],
      'typescript/no-explicit-any': 'warn',
      'typescript/no-misused-promises': ['error', { checksVoidReturn: false }],
      semi: 'off'
    })
    expect(validateConfig(r.config).ok).toBeTrue()
    // 外部包 preset / 展开表达式被警告跳过
    expect(
      r.warnings.some((w) => w.includes('js.configs.recommended'))
    ).toBeTrue()
    expect(r.warnings.some((w) => w.includes('展开'))).toBeTrue()

    const mappingReport = formatMappingReport(r)
    expect(mappingReport).toContain('未映射/需手写清单')
    expect(mappingReport).toContain('my-plugin/foo')
    expect(mappingReport).not.toContain('eqeqeq')
  })

  test('options 无法静态转换（函数/正则/非对象/多参数）→ 🔄 且不写入配置', () => {
    const r = migrateFromEslintConfig(`export default [{
      rules: {
        'no-unused-vars': ['error', { vars: 'all', ignorePattern: /x/ }],
        'no-shadow': ['warn', someIdentifier],
        'no-var': ['error', 'not-object'],
        'prefer-const': ['error', { a: 1 }, { b: 2 }],
        eqeqeq: 'error'
      }
    }]`)
    const bySource = new Map(r.mappings.map((m) => [m.source, m]))
    for (const rule of [
      'no-unused-vars',
      'no-shadow',
      'no-var',
      'prefer-const'
    ]) {
      expect(bySource.get(rule)?.status, rule).toBe('🔄 需手写')
      expect(bySource.get(rule)?.note, rule).toContain('options')
    }
    expect(r.config.rules).toEqual({ eqeqeq: 'error' })
    expect(validateConfig(r.config).ok).toBeTrue()
  })

  test('.eslintrc.json（JSONC）：rules + overrides(files) + ignorePatterns', () => {
    const r = migrateFromEslintConfig(`{
      // JSONC 注释
      "rules": {
        "no-undef": "error",
        "eqeqeq": "error",
        "custom/plugin": "warn"
      },
      "ignorePatterns": ["build/**"],
      "overrides": [{
        "files": ["src/**"],
        "rules": { "eqeqeq": "off", "no-unused-vars": ["warn", { "args": "none" }] }
      }]
    }`)
    expect(r.config.rules).toEqual({
      'no-undef': 'error',
      eqeqeq: 'error'
    })
    expect(r.config.ignore).toEqual(['build/**'])
    expect(r.config.overrides).toHaveLength(1)
    expect(r.config.overrides![0].files).toEqual(['src/**'])
    expect(r.config.overrides![0].rules).toEqual({
      eqeqeq: 'off',
      'no-unused-vars': ['warn', { args: 'none' }]
    })
    expect(
      r.mappings.some(
        (m) => m.source === 'custom/plugin' && m.status === '➖ 无对应'
      )
    ).toBeTrue()
    expect(validateConfig(r.config).ok).toBeTrue()
  })

  test('本地 preset 展开：import 默认导出 + extends 本地 JSON + module.exports', async () => {
    const dir = path.join(TMP, 'preset')
    await Bun.write(
      path.join(dir, 'base.json'),
      JSON.stringify({
        rules: { 'no-undef': 'error' },
        overrides: [{ files: ['test/**'], rules: { 'no-console': 'off' } }]
      })
    )
    await Bun.write(
      path.join(dir, 'shared.js'),
      `export default [{
      rules: { 'no-var': 'error' }
    }]`
    )
    const file = path.join(dir, 'eslint.config.js')
    const text = `import shared from './shared.js'
export default [
  shared,
  { extends: './base.json', rules: { 'prefer-const': 'warn' } },
  { rules: { eqeqeq: 'error' } }
]`
    const r = migrateFromEslintConfig(text, { cwd: dir, filePath: file })
    expect(r.config.rules).toEqual({
      'no-var': 'error',
      'no-undef': 'error',
      'prefer-const': 'warn',
      eqeqeq: 'error'
    })
    expect(r.config.overrides).toEqual([
      { files: ['test/**'], rules: { 'no-console': 'off' } }
    ])
    // CJS require 本地 preset + module.exports
    const cjsText = `const base = require('./base.json')
module.exports = [base, { rules: { semi: 'off' } }]`
    const r2 = migrateFromEslintConfig(cjsText, {
      cwd: dir,
      filePath: path.join(dir, 'eslint.config.cjs')
    })
    expect(r2.config.rules).toEqual({ 'no-undef': 'error', semi: 'off' })
    expect(validateConfig(r2.config).ok).toBeTrue()
  })

  test('对象 spread 合并保留 rules 与 files 作用域；尾随逗号与 Unicode 转义', async () => {
    const dir = path.join(TMP, 'spread')
    await Bun.write(
      path.join(dir, 'shared.js'),
      `export default { rules: { eqeqeq: 'error', 'no-var': 'warn' } }`
    )
    const text = `import shared from './shared.js'
export default [{
  files: ['**/*.ts'],
  ...shared,
  rules: { 'prefer-const': ['warn', { destructuring: 'all' },], },
}]`
    const r = migrateFromEslintConfig(text, {
      cwd: dir,
      filePath: path.join(dir, 'eslint.config.js')
    })
    expect(r.warnings).toEqual([])
    expect(r.config.rules ?? {}).toEqual({})
    expect(r.config.overrides).toEqual([
      {
        files: ['**/*.ts'],
        rules: {
          eqeqeq: 'error',
          'no-var': 'warn',
          'prefer-const': ['warn', { destructuring: 'all' }]
        }
      }
    ])
    expect(validateConfig(r.config).ok).toBeTrue()

    // spread 在显式 rules 之后 → spread 规则覆盖同名（源码顺序）
    const r2 = migrateFromEslintConfig(
      `import shared from './shared.js'
export default [{
  files: ['**/*.ts'],
  rules: { eqeqeq: 'off', 'prefer-const': 'warn' },
  ...shared
}]`,
      { cwd: dir, filePath: path.join(dir, 'eslint.config.js') }
    )
    expect(r2.config.overrides![0].rules).toEqual({
      eqeqeq: 'error',
      'no-var': 'warn',
      'prefer-const': 'warn'
    })

    // \uXXXX / \u{...} / \xXX 转义解析（规则名与 options 字符串）
    const r3 = migrateFromEslintConfig(`export default [{
      rules: {
        'no-var': '\\u0065rror',
        'prefer-const': ['warn', { destructuring: '\\u{61}ll', ignoreReadBeforeAssign: true }],
        'no-unused-vars': ['warn', { vars: '\\x61ll' }]
      }
    }]`)
    expect(r3.config.rules).toEqual({
      'no-var': 'error',
      'prefer-const': [
        'warn',
        { destructuring: 'all', ignoreReadBeforeAssign: true }
      ],
      'no-unused-vars': ['warn', { vars: 'all' }]
    })
    expect(r3.warnings).toEqual([])
  })

  test('空配置/无 rules → 空映射不报错；报告格式可读', () => {
    const r = migrateFromEslintConfig('export default []')
    expect(r.mappings).toEqual([])
    expect(r.config.rules).toEqual({})
    expect(r.warnings).toEqual([])
    const report = formatMigrationReport(r)
    expect(report).toContain('迁移报告')
    expect(report).toContain('初版配置规则数：0')
  })
})
