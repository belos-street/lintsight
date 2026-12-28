/**
 * migrate v0 单测：静态 ESLint 配置解析 → 映射报告 + 初版配置。
 * 约束：不执行配置 JS；选项不自动迁移；未知项如实标注 🔄/➖。
 */
import { describe, expect, test } from 'bun:test'
import {
  formatMigrationReport,
  migrateFromEslintConfig,
  validateConfig
} from '../src/index'

const SAMPLE = `import js from '@eslint/js'
export default [
  js.configs.recommended,
  {
    files: ['**/*.ts'],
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

describe('migrate v0: migrateFromEslintConfig', () => {
  test('flat config 静态解析：直接映射/需手写/无对应 + 初版配置可用', () => {
    const r = migrateFromEslintConfig(SAMPLE)
    const bySource = new Map(r.mappings.map((m) => [m.source, m]))
    expect(r.mappings).toHaveLength(12)

    // core 无 options → ✅ 写入初版配置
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
    expect(bySource.get('prefer-const')).toMatchObject({
      status: '✅ 直接映射',
      severity: 'warn'
    })
    expect(bySource.get('semi')).toMatchObject({
      status: '✅ 直接映射',
      severity: 'off'
    })
    expect(bySource.get('no-console')).toMatchObject({
      status: '✅ 直接映射',
      severity: 'warn'
    })

    // 带 options 的规则 → 🔄（不写入初版配置）
    expect(bySource.get('no-unused-vars')).toMatchObject({
      target: 'no-unused-vars',
      status: '🔄 需手写'
    })
    expect(
      bySource.get('@typescript-eslint/no-misused-promises')
    ).toMatchObject({
      target: 'typescript/no-misused-promises',
      status: '🔄 需手写'
    })

    // TS 无 options 映射成功
    expect(bySource.get('@typescript-eslint/no-explicit-any')).toMatchObject({
      target: 'typescript/no-explicit-any',
      status: '✅ 直接映射',
      severity: 'warn'
    })
    expect(bySource.get('@typescript-eslint/custom-unknown')).toMatchObject({
      status: '🔄 需手写'
    })
    // 已知插件前缀：目标同名，但保守标 🔄
    expect(bySource.get('react/no-danger')).toMatchObject({
      target: 'react/no-danger',
      status: '🔄 需手写'
    })
    // 未知 core / 自定义插件
    expect(bySource.get('some-unknown-core-rule')).toMatchObject({
      status: '🔄 需手写'
    })
    expect(bySource.get('my-plugin/foo')).toMatchObject({
      target: null,
      status: '➖ 无对应'
    })

    // 初版配置：只写入 ✅ 项
    expect(r.config.rules).toEqual({
      eqeqeq: 'error',
      'no-debugger': 'error',
      'prefer-const': 'warn',
      'typescript/no-explicit-any': 'warn',
      semi: 'off',
      'no-console': 'warn'
    })
    expect(validateConfig(r.config).ok).toBeTrue()
    // 展开表达式被警告
    expect(r.warnings.some((w) => w.includes('展开'))).toBeTrue()
  })

  test('.eslintrc.json 形态（JSONC + 重复规则取最后）', () => {
    const r = migrateFromEslintConfig(`{
      // JSONC 注释
      "rules": {
        "no-undef": "error",
        "eqeqeq": "error",
        "custom/plugin": "warn"
      },
      "overrides": [{ "rules": { "eqeqeq": "off" } }]
    }`)
    const eq = r.mappings.find((m) => m.source === 'eqeqeq')
    expect(eq).toMatchObject({ status: '✅ 直接映射', severity: 'off' })
    expect(r.config.rules?.eqeqeq).toBe('off')
    expect(r.mappings.find((m) => m.source === 'custom/plugin')?.status).toBe(
      '➖ 无对应'
    )
    expect(r.warnings.some((w) => w.includes('多次出现'))).toBeTrue()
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
