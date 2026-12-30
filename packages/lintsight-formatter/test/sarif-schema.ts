/**
 * 官方 SARIF 2.1.0 JSON Schema 离线校验辅助（O3）。
 *
 * Schema 来源（vendor，不在测试时联网）：
 * - URL: https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json
 * - 上游仓库: https://github.com/oasis-tcs/sarif-spec
 * - 抓取日期: 2026-12-30；上游 main HEAD 当时为 d428b42f8d4770c02cad2978d55b17252462eb2b
 * - 文件 SHA-256: f1f400f3cf9124c452278f868629b976ad04e3b4a0d77c8df8654c1d8d16310e
 *   （与 GitHub API 列出的 path 提交 a560296ca8c921f3bdb8d4a8db57ab83dae968a7
 *   内容语义一致，仅空白格式差异）
 *
 * 校验器：ajv 8.21.0 + ajv-draft-04 1.0.0（schema 为 draft-04）+ ajv-formats 3.0.1。
 */
import { readFileSync } from 'node:fs'
import Ajv from 'ajv-draft-04'
import addFormats from 'ajv-formats'

const schema = JSON.parse(
  readFileSync(new URL('./schema/sarif-2.1.0.json', import.meta.url), 'utf8')
)

const ajv = new Ajv({ allErrors: true, strict: false })
addFormats(ajv)
const validate = ajv.compile(schema)

/** 校验 SARIF 对象并通过则返回；失败时抛出含 instancePath + message 的错误 */
export function assertValidSarif(sarif: unknown): void {
  if (validate(sarif)) return
  const details = (validate.errors ?? [])
    .map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`.trim())
    .join('\n')
  throw new Error(`SARIF 2.1.0 schema validation failed:\n${details}`)
}

/** 解析 SARIF JSON 文本并做官方 schema 校验 */
export function parseValidSarif(text: string): Record<string, unknown> {
  const sarif = JSON.parse(text) as Record<string, unknown>
  assertValidSarif(sarif)
  return sarif
}
