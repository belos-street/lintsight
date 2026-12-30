/**
 * T1.11 注册表 CI 校验（design-m1 §4.6，双报消解 §3.6 的数据基础）：
 * - plugins/lintsight-rules 的每条规则必须在册，且四元组字段与 meta 一致；
 * - 注册表不得有指向不存在规则的陈旧条目；
 * - ruleId 命名空间契约（铁律 6）。
 * bun test 即 CI 门禁——新规则漏登记此处直接红。
 */
import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pluginDefault from '../../../plugins/lintsight-rules/index.js'
import { getRegistryEntry, registry, type Confidence } from '../src/registry'

const plugin = pluginDefault as unknown as {
  name: string
  rules: Record<
    string,
    {
      meta: {
        typeRequirement: string
        category: string
        confidence: Confidence
        severity: 'error' | 'warning'
        tags: string[]
        docs: { description: string; rationale: string }
      }
    }
  >
}
const PLUGIN_PREFIX = `${plugin.name}/`

describe('规则注册表 CI 校验（T1.11）', () => {
  test('插件每条规则必须在册，owner=lintsight-js，状态合法', () => {
    const pluginRuleIds = Object.keys(plugin.rules).map(
      (k) => `${PLUGIN_PREFIX}${k}`
    )
    expect(pluginRuleIds.length).toBeGreaterThan(0)
    for (const ruleId of pluginRuleIds) {
      const entry = getRegistryEntry(ruleId)
      expect(
        entry,
        `${ruleId} 未在注册表登记——新增规则必须同步登记四元组`
      ).toBeDefined()
      expect(entry!.owner).toBe('lintsight-js')
      expect(['active', 'retired']).toContain(entry!.status)
    }
  })

  test('注册表 detection 层与 meta.typeRequirement 映射一致（none→syntax / local→local）', () => {
    for (const [key, rule] of Object.entries(plugin.rules)) {
      const entry = getRegistryEntry(`${PLUGIN_PREFIX}${key}`)
      const expected =
        rule.meta.typeRequirement === 'local' ? 'local' : 'syntax'
      expect(entry!.detection, `${PLUGIN_PREFIX}${key}`).toBe(expected)
    }
  })

  test('注册表 confidence 与 meta.confidence 一致（T1.19 误报标注反哺通道）', () => {
    for (const [key, rule] of Object.entries(plugin.rules)) {
      const entry = getRegistryEntry(`${PLUGIN_PREFIX}${key}`)
      expect(entry!.confidence, `${PLUGIN_PREFIX}${key}`).toBe(
        rule.meta.confidence
      )
    }
  })

  test('注册表 description/defaultSeverity 与插件 meta 逐字一致（M3 SARIF rules[] 元数据源）', () => {
    for (const [key, rule] of Object.entries(plugin.rules)) {
      const entry = getRegistryEntry(`${PLUGIN_PREFIX}${key}`)
      expect(entry!.description, `${PLUGIN_PREFIX}${key}.description`).toBe(
        rule.meta.docs.description
      )
      expect(entry!.defaultSeverity, `${PLUGIN_PREFIX}${key}`).toBe(
        rule.meta.severity
      )
    }
    // engine 条目（无插件承载）同样必须有元数据：SARIF rules[] 从注册表构建
    for (const entry of registry) {
      expect(
        entry.description.length,
        `${entry.ruleId}.description`
      ).toBeGreaterThan(0)
      expect(['error', 'warning'], `${entry.ruleId}.defaultSeverity`).toContain(
        entry.defaultSeverity
      )
    }
  })

  test('注册表 tags/rationale 与插件 meta 一致（O3 SARIF 元数据源防漂移）', () => {
    for (const [key, rule] of Object.entries(plugin.rules)) {
      const entry = getRegistryEntry(`${PLUGIN_PREFIX}${key}`)
      expect(entry!.tags ?? [], `${PLUGIN_PREFIX}${key}.tags`).toEqual(
        rule.meta.tags
      )
      expect(entry!.rationale, `${PLUGIN_PREFIX}${key}.rationale`).toBe(
        rule.meta.docs.rationale
      )
    }
  })

  test('lintsight-js 条目不得指向不存在的插件规则（防陈旧条目）', () => {
    for (const entry of registry) {
      if (entry.owner !== 'lintsight-js') continue // oxlint-native / lintsight-engine 条目非插件承载
      const key = entry.ruleId.slice(PLUGIN_PREFIX.length)
      expect(
        plugin.rules[key],
        `注册表条目 ${entry.ruleId} 指向不存在的插件规则`
      ).toBeDefined()
    }
  })

  test('ruleId 命名空间契约（铁律 6 + design-m2 §4.2：lintsight/<name> 或 lintsight-engine/<name>）', () => {
    for (const entry of registry) {
      expect(entry.ruleId).toMatch(/^lintsight(-engine)?\/[a-z0-9-]+$/)
    }
  })

  test('supersedes 消解对（M2 §4.4）：仅 engine 条目可用，目标为在册 JS 或 engine 规则', () => {
    for (const entry of registry) {
      if (!entry.supersedes) continue
      expect(entry.owner, `${entry.ruleId}.supersedes`).toBe('lintsight-engine')
      for (const target of entry.supersedes) {
        expect(target, `${entry.ruleId}.supersedes 不得自指`).not.toBe(
          entry.ruleId
        )
        const t = getRegistryEntry(target)
        expect(
          t,
          `${entry.ruleId}.supersedes 目标 ${target} 未登记`
        ).toBeDefined()
        expect(
          ['lintsight-js', 'lintsight-engine'],
          `${entry.ruleId}.supersedes 目标 ${target} owner`
        ).toContain(t!.owner)
      }
    }
    // 消解锚点条目在册（engine→JS 与 engine→engine）
    const pt = getRegistryEntry('lintsight-engine/no-path-traversal')
    expect(pt?.supersedes).toContain('lintsight/no-non-literal-fs-filename')
    const ci = getRegistryEntry('lintsight-engine/no-code-injection')
    expect(ci?.supersedes).toContain('lintsight-engine/no-eval')
    const hi = getRegistryEntry('lintsight-engine/no-html-injection')
    expect(hi?.supersedes).toContain('lintsight/no-innerhtml-assignment')
  })

  test('engine 条目 owner/detection 合法（lintsight-engine 条目 CI 校验）', () => {
    const engineEntries = registry.filter((e) => e.owner === 'lintsight-engine')
    expect(engineEntries.length).toBeGreaterThan(0)
    for (const entry of engineEntries) {
      expect(entry.ruleId).toMatch(/^lintsight-engine\//)
      expect(['syntax', 'local', 'taint']).toContain(entry.detection)
      expect(['active', 'retired']).toContain(entry.status)
    }
  })

  test('引擎规则面同步（R6）：源码扫描 ↔ 注册表双向自动校验，防手工清单漂移', async () => {
    // 手工清单曾在 M3 漏掉 no-open-redirect；改为扫描 Rust 源码中的规则 id 字面量。
    const rustDir = fileURLToPath(
      new URL('../../../crates/lintsight-engine/src/', import.meta.url)
    )
    const sourceIds = new Set<string>()
    const collectRs = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true })
      const nested = await Promise.all(
        entries.map(async (e) => {
          const full = path.join(dir, e.name)
          if (e.isDirectory()) return collectRs(full)
          return e.name.endsWith('.rs') ? [full] : []
        })
      )
      return nested.flat()
    }
    const files = (await collectRs(rustDir)).sort()
    const texts = await Promise.all(files.map((f) => readFile(f, 'utf8')))
    for (const text of texts) {
      for (const m of text.matchAll(/"(lintsight-engine\/[a-z0-9-]+)"/g)) {
        sourceIds.add(m[1])
      }
    }
    expect(sourceIds.size).toBeGreaterThan(0)
    expect(sourceIds.has('lintsight-engine/no-open-redirect')).toBe(true)
    for (const ruleId of [...sourceIds].sort()) {
      expect(getRegistryEntry(ruleId), `${ruleId} 未登记`).toBeDefined()
    }
    // 反向：active 引擎注册表条目必须有源码实现（retired 豁免）
    for (const entry of registry) {
      if (entry.owner !== 'lintsight-engine' || entry.status !== 'active')
        continue
      expect(
        sourceIds.has(entry.ruleId),
        `${entry.ruleId} 注册表条目无源码实现`
      ).toBe(true)
    }
  })
})
