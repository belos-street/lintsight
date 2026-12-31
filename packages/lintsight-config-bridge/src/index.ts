/**
 * @lintsight/config-bridge（design-m1 §4.2）：
 * lintsight.config.json（JSONC）→ schema 校验 → 翻译为 .oxlintrc（写入 .lintsight-cache/，spawn 经 --config 传入）。
 * 附等价报告（✅ 直接映射 / 🔄 需手写 / ➖ 无对应）供迁移与评审。
 */

import { parseJsonc } from './jsonc'
import { builtinMapping } from './builtin-mapping'

// —— 配置类型 ——

type Severity = 'error' | 'warn' | 'off'
type RuleSetting = Severity | [Severity, Record<string, unknown>]

export interface LintsightOverride {
  files: string[]
  rules?: Record<string, RuleSetting>
  /** 引擎侧行为：触发 VueProcessor 虚拟化，不翻译进 .oxlintrc */
  processor?: string
}

/** 架构边界 zone（T2.4）：文件按 match 首匹配归zone；同 zone 互引恒允许；
 * 跨 zone import 的目标必须命中 allow（词法 glob，v0 不解析别名/别名路径） */
export interface ArchZone {
  name: string
  /** 文件归属 glob（POSIX 相对路径） */
  match: string[]
  /** 允许 import 的目标 glob（同 zone 恒允许，无需列举） */
  allow: string[]
}

export interface ArchConfig {
  zones: ArchZone[]
  /** 循环依赖检测（FR-304②，lintsight-engine/no-import-cycle）：opt-in，默认 false */
  importCycles?: boolean
  /** package exports 面约束（FR-304③，lintsight-engine/no-deep-import）：opt-in，默认 false */
  enforceExports?: boolean
}

export interface LintsightConfig {
  rules?: Record<string, RuleSetting>
  /** 忽略的路径 glob（相对扫描根或项目根；pipeline 侧匹配执行——B1） */
  ignore?: string[]
  /** 疑似打包/压缩产物跳过开关（B2，默认 true；false = 连产物一起扫） */
  ignoreGenerated?: boolean
  /** O7：读取扫描树内 .gitignore 规则（默认 true；false 可关闭） */
  useGitignore?: boolean
  overrides?: LintsightOverride[]
  /** M2 引擎架构规则（design-m2 §4.1 arch-rules）；undefined = 不启用 */
  arch?: ArchConfig
  /** type-aware 编排（FR-305，spike ③）：true = oxlint spawn 追加 --type-aware
   *（tsgolint 伴生依赖缺失时自动降级纯 M1 并提示）。开销 +23~38%，默认关闭 */
  typeAware?: boolean
  /** O1b：oxlint 内置插件启用集（透传 `.oxlintrc.plugins`，如 ["react","jsx-a11y"]）。
   * ⚠️ oxlint 语义：设置 plugins 会覆盖默认插件集，需显式列出所需全部插件 */
  plugins?: string[]
}

/** oxlint 1.83 内置插件白名单（与 configuration_schema.json LintPluginOptionsSchema 同步） */
const OXLINT_BUILTIN_PLUGINS = [
  'eslint',
  'react',
  'unicorn',
  'typescript',
  'oxc',
  'import',
  'jsdoc',
  'jest',
  'vitest',
  'jsx-a11y',
  'nextjs',
  'react-perf',
  'promise',
  'node',
  'vue'
] as const

// —— schema 校验（手写，报友好错误：字段路径 + 期望值） ——

const SEVERITIES = new Set(['error', 'warn', 'off'])

/** 规则键必须逐条列举（v0.1① 拍板：不支持通配 severity——oxlint 规则键无通配语义） */
function validateRuleKey(path: string, key: string, errors: string[]): void {
  if (key.includes('*'))
    errors.push(`${path}: 不支持通配规则键 '${key}'，规则须逐条列举`)
}

function validateRuleSetting(path: string, v: unknown, errors: string[]): void {
  if (typeof v === 'string') {
    if (!SEVERITIES.has(v))
      errors.push(
        `${path}: 期望 'error' | 'warn' | 'off' 或 [级别, 选项对象]，得到 '${v}'`
      )
    return
  }
  if (Array.isArray(v)) {
    if (
      v.length !== 2 ||
      !SEVERITIES.has(v[0]) ||
      typeof v[1] !== 'object' ||
      v[1] === null ||
      Array.isArray(v[1])
    ) {
      errors.push(
        `${path}: 数组形式期望 [级别, 选项对象]，如 ["error", { "entropy": true }]`
      )
    }
    return
  }
  errors.push(
    `${path}: 期望 'error' | 'warn' | 'off' 或 [级别, 选项对象]，得到 ${typeof v}`
  )
}

export function validateConfig(raw: unknown): {
  ok: boolean
  errors: string[]
  config: LintsightConfig | null
} {
  const errors: string[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ['根节点: 期望 JSON 对象'], config: null }
  }
  const o = raw as Record<string, unknown>
  const config: LintsightConfig = {}

  if (o.rules !== undefined) {
    if (
      typeof o.rules !== 'object' ||
      o.rules === null ||
      Array.isArray(o.rules)
    ) {
      errors.push('rules: 期望对象，键为规则 id，值为级别或 [级别, 选项]')
    } else {
      config.rules = {}
      for (const [k, v] of Object.entries(o.rules)) {
        validateRuleKey(`rules["${k}"]`, k, errors)
        validateRuleSetting(`rules["${k}"]`, v, errors)
      }
      if (errors.length === 0)
        config.rules = o.rules as Record<string, RuleSetting>
    }
  }
  if (o.ignore !== undefined) {
    if (
      !Array.isArray(o.ignore) ||
      o.ignore.some((x) => typeof x !== 'string')
    ) {
      errors.push('ignore: 期望字符串数组（glob）')
    } else {
      config.ignore = o.ignore as string[]
    }
  }
  if (o.ignoreGenerated !== undefined) {
    if (typeof o.ignoreGenerated !== 'boolean') {
      errors.push('ignoreGenerated: 期望布尔值（默认 true）')
    } else {
      config.ignoreGenerated = o.ignoreGenerated
    }
  }
  if (o.useGitignore !== undefined) {
    if (typeof o.useGitignore !== 'boolean') {
      errors.push('useGitignore: 期望布尔值（默认 true）')
    } else {
      config.useGitignore = o.useGitignore
    }
  }
  if (o.overrides !== undefined) {
    if (!Array.isArray(o.overrides)) {
      errors.push('overrides: 期望数组')
    } else {
      config.overrides = []
      o.overrides.forEach((item, i) => {
        const p = `overrides[${i}]`
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          errors.push(`${p}: 期望对象`)
          return
        }
        const it = item as Record<string, unknown>
        if (
          !Array.isArray(it.files) ||
          it.files.some((x) => typeof x !== 'string')
        ) {
          errors.push(`${p}.files: 期望字符串数组（glob）`)
          return
        }
        const entry: LintsightOverride = { files: it.files as string[] }
        if (it.processor !== undefined) {
          if (typeof it.processor !== 'string') {
            errors.push(`${p}.processor: 期望字符串（如 "@lintsight/vue"）`)
            return
          }
          entry.processor = it.processor
        }
        if (it.rules !== undefined) {
          if (
            typeof it.rules !== 'object' ||
            it.rules === null ||
            Array.isArray(it.rules)
          ) {
            errors.push(`${p}.rules: 期望对象`)
            return
          }
          for (const [k, v] of Object.entries(it.rules)) {
            validateRuleKey(`${p}.rules["${k}"]`, k, errors)
            validateRuleSetting(`${p}.rules["${k}"]`, v, errors)
          }
          entry.rules = it.rules as Record<string, RuleSetting>
        }
        config.overrides!.push(entry)
      })
    }
  }
  if (o.arch !== undefined) {
    if (
      typeof o.arch !== 'object' ||
      o.arch === null ||
      Array.isArray(o.arch)
    ) {
      errors.push('arch: 期望对象')
    } else {
      const zones = (o.arch as Record<string, unknown>).zones
      if (!Array.isArray(zones)) {
        errors.push('arch.zones: 期望数组')
      } else {
        config.arch = { zones: [] }
        zones.forEach((z, i) => {
          const p = `arch.zones[${i}]`
          if (typeof z !== 'object' || z === null || Array.isArray(z)) {
            errors.push(`${p}: 期望对象`)
            return
          }
          const zone = z as Record<string, unknown>
          if (typeof zone.name !== 'string' || zone.name === '') {
            errors.push(`${p}.name: 期望非空字符串`)
            return
          }
          const isStrArr = (v: unknown) =>
            Array.isArray(v) && v.every((x) => typeof x === 'string')
          if (!isStrArr(zone.match) || (zone.match as string[]).length === 0) {
            errors.push(`${p}.match: 期望非空字符串数组（glob）`)
            return
          }
          if (!isStrArr(zone.allow)) {
            errors.push(
              `${p}.allow: 期望字符串数组（glob）；同 zone 互引无需列举`
            )
            return
          }
          config.arch!.zones.push({
            name: zone.name,
            match: zone.match as string[],
            allow: zone.allow as string[]
          })
        })
        // FR-304②③ opt-in 开关（缺省 false）
        for (const key of ['importCycles', 'enforceExports'] as const) {
          const v = (o.arch as Record<string, unknown>)[key]
          if (v === undefined) continue
          if (typeof v !== 'boolean') {
            errors.push(`arch.${key}: 期望布尔值（默认 false）`)
          } else {
            config.arch![key] = v
          }
        }
        if (errors.length > 0) config.arch = undefined
      }
    }
  }
  if (o.typeAware !== undefined) {
    if (typeof o.typeAware !== 'boolean') {
      errors.push('typeAware: 期望布尔值（默认 false；tsgolint 缺失自动降级）')
    } else {
      config.typeAware = o.typeAware
    }
  }
  if (o.plugins !== undefined) {
    if (!Array.isArray(o.plugins)) {
      errors.push('plugins: 期望字符串数组（oxlint 内置插件名）')
    } else {
      const plugins: string[] = []
      o.plugins.forEach((p, i) => {
        if (typeof p !== 'string') {
          errors.push(`plugins[${i}]: 期望字符串`)
        } else if (!(OXLINT_BUILTIN_PLUGINS as readonly string[]).includes(p)) {
          errors.push(
            `plugins[${i}]: 未知 oxlint 插件 '${p}'（支持：${OXLINT_BUILTIN_PLUGINS.join(', ')}）`
          )
        } else {
          plugins.push(p)
        }
      })
      if (errors.length === 0) config.plugins = plugins
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    config: errors.length === 0 ? config : null
  }
}

export function parseConfig(text: string): {
  ok: boolean
  errors: string[]
  config: LintsightConfig | null
} {
  let raw: unknown
  try {
    raw = parseJsonc(text)
  } catch (e) {
    return {
      ok: false,
      errors: [`配置不是合法 JSONC：${(e as Error).message}`],
      config: null
    }
  }
  return validateConfig(raw)
}

// —— 等价报告（v0 简化口径：lintsight/* → 自有插件直译；其余 → 内置直译；结构不合法 → 无对应） ——

export interface EquivalenceRow {
  rule: string
  status: '✅ 直接映射' | '🔄 需手写' | '➖ 无对应'
  note: string
}

export function equivalenceReport(config: LintsightConfig): EquivalenceRow[] {
  const rows: EquivalenceRow[] = []
  for (const rule of Object.keys(config.rules ?? {})) {
    rows.push(
      rule.startsWith('lintsight/')
        ? { rule, status: '✅ 直接映射', note: '自有 JS Plugin 规则' }
        : { rule, status: '✅ 直接映射', note: 'oxlint 内置规则原名直译' }
    )
  }
  for (const [i, o] of (config.overrides ?? []).entries()) {
    if (o.processor) {
      rows.push({
        rule: `overrides[${i}].processor=${o.processor}`,
        status: '🔄 需手写',
        note: 'processor 为引擎侧行为（VueProcessor 虚拟化），不进 .oxlintrc'
      })
    }
  }
  return rows
}

// —— 翻译 ——

export interface OxlintrcDoc {
  jsPlugins: string[]
  categories: Record<string, 'allow' | 'error' | 'warn'>
  rules: Record<string, unknown>
  overrides?: { files: string[]; rules?: Record<string, unknown> }[]
  plugins?: string[]
}

/** 规则设置：'off' → oxlint 的 'allow'（实测合法值集合为 allow/error/warn） */
function translateSetting(v: RuleSetting): unknown {
  if (typeof v === 'string') return v === 'off' ? 'allow' : v
  const [level, options] = v
  return [level === 'off' ? 'allow' : level, options]
}

export function translate(
  config: LintsightConfig,
  opts: { rulesPluginPath: string }
): { oxlintrc: OxlintrcDoc; equivalent: EquivalenceRow[] } {
  const rules: Record<string, unknown> = { ...builtinMapping.rules }
  for (const [k, v] of Object.entries(config.rules ?? {}))
    rules[k] = translateSetting(v)

  const overrides = (config.overrides ?? [])
    .filter((o) => o.rules && Object.keys(o.rules).length > 0)
    .map((o) => ({
      files: o.files,
      rules: Object.fromEntries(
        Object.entries(o.rules!).map(([k, v]) => [k, translateSetting(v)])
      )
    }))

  const oxlintrc: OxlintrcDoc = {
    jsPlugins: [opts.rulesPluginPath],
    categories: { ...builtinMapping.categories },
    rules,
    ...(overrides.length > 0 ? { overrides } : {}),
    ...(config.plugins !== undefined ? { plugins: [...config.plugins] } : {})
  }
  return { oxlintrc, equivalent: equivalenceReport(config) }
}

// —— ignore 匹配（B1） ——

/** 生效忽略模式 = 内置默认（builtinMapping.ignorePatterns）+ 用户 config.ignore */
export function effectiveIgnorePatterns(config: LintsightConfig): string[] {
  return [...builtinMapping.ignorePatterns, ...(config.ignore ?? [])]
}

export interface IgnoreMatcher {
  /** relPath（相对扫描根或项目根的 POSIX 路径）是否命中忽略模式 */
  matches(relPath: string): boolean
  /** 非法模式（`..` 等，Bun.Glob 拒绝）——调用方负责告警；不因配置笔误中断扫描 */
  invalid: string[]
}

/**
 * ignore 模式匹配器（B1：pipeline 侧执行）。
 *
 * 语义：
 * - 模式相对**扫描根或项目根**匹配（`docs/assets/**` 命中 `docs/assets/a.js`）；
 * - 无通配结尾的模式额外按**目录前缀**匹配（`dist` 亦命中 `dist/a.js`），
 *   避免用户写目录名时不生效；
 * - 模式含 `..` 等非法形态 → 记入 invalid（fail-open：不抛出、不中断扫描）。
 *
 * ⚠️ 不可依赖 oxlint 的 ignorePatterns 承担此职责：其模式严格相对「oxlintrc 所在
 * 目录」解析（实测报错原文 "patterns are resolved within the config file's
 * directory"），而生成配置在 .lintsight-cache/ 下一层 → 项目根相对模式不可达。
 */
export function createIgnoreMatcher(patterns: string[]): IgnoreMatcher {
  const globs: Bun.Glob[] = []
  const invalid: string[] = []
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue
    const norm = raw.trim().replace(/\\/g, '/')
    if (!norm) continue
    // 绝对路径 / 越根的相对形态：相对路径匹配语义下永不命中 → 显式记为 invalid，
    // 避免「配了但静默不生效」的失败模式（Bun.Glob 本身不拒绝这类模式，会静默吞掉）
    if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) {
      invalid.push(raw)
      continue
    }
    const rel = norm.replace(/^\.\//, '')
    if (rel.split('/').includes('..')) {
      invalid.push(raw)
      continue
    }
    const candidates = rel.endsWith('/**')
      ? [rel]
      : [rel, `${rel.replace(/\/+$/, '')}/**`] // 目录名前缀语义
    for (const c of candidates) {
      try {
        globs.push(new Bun.Glob(c))
      } catch {
        invalid.push(raw)
        break
      }
    }
  }
  return {
    invalid,
    matches(relPath: string): boolean {
      const rel = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
      return globs.some((g) => g.match(rel))
    }
  }
}

// —— 文件面 ——

import { existsSync } from 'node:fs'
import path from 'node:path'

/** 定位自有规则插件（jsPlugins 需要）：monorepo dev 形态 → plugins/；业务项目形态 → node_modules 包路径 */
export function resolveRulesPluginPath(projectRoot: string): string {
  const candidates = [
    path.join(projectRoot, 'plugins/lintsight-rules/index.js'),
    path.join(projectRoot, 'node_modules/@lintsight/rules-core/dist/index.js')
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error(
    'lintsight 规则插件未找到：期望 plugins/lintsight-rules/index.js（monorepo）或 node_modules/@lintsight/rules-core（业务项目）'
  )
}

/** 解析生效的 lintsight 配置文件：显式路径 > cwd/lintsight.config.json > null（回落 oxlint 自动发现） */
export function resolveConfigFile(
  cwd: string,
  explicit?: string
): string | null {
  const target = explicit ?? path.join(cwd, 'lintsight.config.json')
  const abs = path.resolve(cwd, target)
  return existsSync(abs) ? abs : null
}

export interface GeneratedConfig {
  /** 生成的 .oxlintrc 绝对路径（.lintsight-cache/oxlintrc.json） */
  oxlintrcPath: string
  equivalent: EquivalenceRow[]
  /** M2 引擎架构规则配置（undefined = 未启用）；直传 engine stdin，不进 .oxlintrc */
  arch?: ArchConfig
  /** type-aware 编排（FR-305）；oxlint spawn 参数，不进 .oxlintrc */
  typeAware?: boolean
  /** 生效忽略模式（内置默认 + 用户 ignore）；pipeline 侧匹配执行（B1） */
  ignore: string[]
  /** 疑似打包产物跳过开关（B2）；缺省 true */
  ignoreGenerated: boolean
  /** O7：是否读取 .gitignore（缺省 true；false 关闭） */
  useGitignore: boolean
}

/** 生成 .oxlintrc 到 .lintsight-cache/（不污染项目根），返回路径与等价报告 */
export async function generateOxlintrc(
  cwd: string,
  configPath: string,
  cacheDir: string
): Promise<GeneratedConfig> {
  const text = await Bun.file(configPath).text()
  const parsed = parseConfig(text)
  if (!parsed.ok || !parsed.config) {
    throw new Error(
      `lintsight 配置无效（${configPath}）:\n${parsed.errors.map((e) => `  - ${e}`).join('\n')}`
    )
  }
  const rulesPluginPath = resolveRulesPluginPath(cwd)
  const { oxlintrc, equivalent } = translate(parsed.config, { rulesPluginPath })
  const oxlintrcPath = path.join(cacheDir, 'oxlintrc.json')
  await Bun.write(oxlintrcPath, JSON.stringify(oxlintrc, null, 2))
  return {
    oxlintrcPath,
    equivalent,
    arch: parsed.config.arch,
    typeAware: parsed.config.typeAware,
    ignore: effectiveIgnorePatterns(parsed.config),
    ignoreGenerated: parsed.config.ignoreGenerated ?? true,
    useGitignore: parsed.config.useGitignore ?? true
  }
}

/** tsconfig.json 是 JSONC（注释/尾逗号）——供 cli 侧读取 tsconfig paths（FR-304 别名兜底） */
export { parseJsonc } from './jsonc'

/** O7 `.gitignore` 语义子集（pipeline 目录遍历与独立测试共用） */
export {
  createGitignoreMatcher,
  loadGitignoreRules,
  matchesGitignore,
  parseGitignore,
  type GitignoreRule
} from './gitignore'

/** lintsight migrate v1：eslint.config.* / .eslintrc.json 静态映射（options/overrides/本地 preset） */
export {
  formatMappingReport,
  formatMigrationReport,
  migrateFromEslintConfig
} from './migrate'
export type {
  EslintMigrationResult,
  EslintRuleMapping,
  MigrateOptions,
  MigrateStatus
} from './migrate'
