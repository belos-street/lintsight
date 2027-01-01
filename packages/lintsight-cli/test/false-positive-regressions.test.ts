/**
 * 真实项目误报回归（cleancode / anzai dogfood 反哺）：
 * - Vue 虚拟块模板引用识别：模板中使用的导入/变量不被 no-unused-vars 误报；
 * - 原 .vue 非空，脚本仅注释时不被 no-empty-file 误报；
 * - 无 lintsight.config.json 时回退读取项目根 oxlint.json。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runPipeline } from '../src/pipeline'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-fp-regression-'))

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

describe('真实项目误报回归', () => {
  test('Vue 模板引用不计 no-unused-vars；comment-only script 不计 empty-file', async () => {
    const dir = path.join(TMP, 'vue-template')
    await Bun.write(
      path.join(dir, '.oxlintrc.json'),
      JSON.stringify({
        rules: {
          'no-unused-vars': 'error',
          'unicorn/no-empty-file': 'warn'
        }
      })
    )
    await Bun.write(
      path.join(dir, 'Comp.vue'),
      `<script setup lang="ts">
import { ref } from 'vue'
import AConfigProvider from './AConfigProvider.vue'
const count = ref(0)
const theme = 'light'
const unused = ref(1)
</script>

<template>
  <a-config-provider :theme="theme">{{ count }}</a-config-provider>
</template>
`
    )
    await Bun.write(
      path.join(dir, 'CommentOnly.vue'),
      `<script setup lang="ts">
// 纯模板组件：script 仅注释
</script>

<template>
  <div>ok</div>
</template>
`
    )
    const r = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(r.report).not.toBeNull()
    const unused = r.report!.diagnostics.filter((d) =>
      d.ruleId.endsWith('/no-unused-vars')
    )
    expect(unused.map((d) => d.message)).toEqual([
      "Variable 'unused' is declared but never used. Unused variables should start with a '_'."
    ])
    expect(
      r.report!.diagnostics.some(
        (d) =>
          d.file === 'CommentOnly.vue' && d.ruleId.endsWith('/no-empty-file')
      )
    ).toBe(false)
  })

  test('无 lintsight.config.json 时回退读取项目根 oxlint.json', async () => {
    const dir = path.join(TMP, 'oxlint-json')
    await Bun.write(
      path.join(dir, 'oxlint.json'),
      JSON.stringify({ rules: { 'no-var': 'error' } })
    )
    await Bun.write(path.join(dir, 'a.ts'), 'var a = 1\nconsole.log(a)\n')
    const r = await runPipeline(['.'], { cwd: dir, cache: false })
    expect(r.exitCode).toBe(1)
    expect(
      r.report?.diagnostics.some((d) => d.ruleId === 'eslint/no-var')
    ).toBe(true)
  })
})
