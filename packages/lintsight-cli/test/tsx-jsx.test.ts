/**
 * O1b TSX/JSX 支持回归：fixtures 扫描契约、Vue lang=tsx 虚拟块、.jsx 含 TS 注解负例归类。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runPipeline } from '../src/pipeline'

const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-tsx-jsx-'))

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

describe('O1b TSX/JSX 一等支持', () => {
  test('扫描 fixtures/tsx + fixtures/jsx：无解析错误，自有规则命中并可定位', async () => {
    const r = await runPipeline(['fixtures/tsx', 'fixtures/jsx'], {
      cwd: PROJECT_ROOT,
      cache: false
    })
    expect(r.exitCode).toBe(1)
    expect(r.report).not.toBeNull()
    const diags = r.report!.diagnostics
    expect(diags.some((d) => d.ruleId === 'internal/parse-error')).toBeFalse()

    const own = diags.filter((d) => d.ruleId === 'lintsight/no-empty-catch')
    expect(own).toHaveLength(2)
    const tsx = own.find(
      (d) => d.file === 'fixtures/tsx/no-empty-catch.bad-1.tsx'
    )
    const jsx = own.find(
      (d) => d.file === 'fixtures/jsx/no-empty-catch.bad-1.jsx'
    )
    expect(tsx).toBeDefined()
    expect(jsx).toBeDefined()
    // catch 所在行/列与源码一致（TSX: 第 7 行；JSX: 第 5 行）
    expect(tsx!.span.line).toBe(7)
    expect(jsx!.span.line).toBe(5)
  })

  test('Vue <script lang="tsx"> 虚拟块：提取/1:1 行对齐/虚拟扩展名', async () => {
    const { selectScriptBlock, buildVirtualContent, virtualizeVue } =
      await import('@lintsight/vue-processor')
    const vue = `<template><div>{{ title }}</div></template>

<script setup lang="tsx">
type Props = { title: string }
const title: string = 'ok'
const el = <div className="x">{title}</div>
</script>
`
    const { block, warnings } = selectScriptBlock(vue)
    expect(warnings).toHaveLength(0)
    expect(block).not.toBeNull()
    expect(block!.lang).toBe('tsx')
    const virtual = buildVirtualContent(vue, block!)
    expect(virtual.split('\n')[5]).toContain('const el = <div')
    expect(virtual.split('\n')[0]).toBe('')

    const dir = await mkdtemp(path.join(TMP, 'vue-tsx-'))
    const vueAbs = path.join(dir, 'Card.vue')
    await writeFile(vueAbs, vue)
    const v = await virtualizeVue(vueAbs, dir)
    expect(v).not.toBeNull()
    expect(v!.lang).toBe('tsx')
    expect(v!.virtualAbs.endsWith('.tsx')).toBeTrue()
  })

  test('.jsx 含 TS 类型注解 → 归类为 internal/parse-error（非运行错误）', async () => {
    const dir = await mkdtemp(path.join(TMP, 'bad-jsx-'))
    await writeFile(
      path.join(dir, 'bad.jsx'),
      'const x: number = 1\nexport const el = <div>{x}</div>\n'
    )
    const r = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(r.report).not.toBeNull()
    expect(r.exitCode).toBe(1)
    expect(
      r.report!.diagnostics.some((d) => d.ruleId === 'internal/parse-error')
    ).toBeTrue()
  })
})
