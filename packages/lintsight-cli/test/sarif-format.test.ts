/**
 * O3 CLI 端到端 SARIF 合规：真实 CLI 输出以官方 SARIF 2.1.0 schema 校验，
 * 并锁定规则目录元数据（short/fullDescription、helpUri 百分号编码、properties.tags）。
 */
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { assertValidSarif } from '../../lintsight-formatter/test/sarif-schema'

const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

async function runCli(format: 'sarif' | 'json', target: string) {
  const proc = Bun.spawn(
    ['bun', 'run', CLI_PATH, target, '--format', format, '--no-cache'],
    { cwd: PROJECT_ROOT, stdout: 'pipe', stderr: 'pipe' }
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  return { stdout, stderr, code }
}

describe('O3 CLI SARIF 合规', () => {
  test('--format sarif 输出通过官方 schema 且规则元数据完整', async () => {
    const { stdout, stderr, code } = await runCli(
      'sarif',
      'fixtures/ts/no-sql-concat.bad-1.ts'
    )
    // 安全规则 error（exit 1），stderr 无运行错误
    expect(code).toBe(1)
    expect(stderr).toBe('')

    const sarif = JSON.parse(stdout)
    assertValidSarif(sarif)

    const run = sarif.runs[0]
    const rule = run.tool.driver.rules.find(
      (r: { id: string }) => r.id === 'lintsight/no-sql-concat'
    )
    expect(rule).toBeDefined()
    expect(rule.shortDescription.text.length).toBeGreaterThan(0)
    expect(rule.fullDescription.text.length).toBeGreaterThan(0)
    expect(rule.fullDescription.text).not.toBe(rule.shortDescription.text)
    expect(rule.helpUri).toBe(
      'https://github.com/belos-street/lintsight#%E8%A7%84%E5%88%99%E9%9D%A2'
    )
    expect(rule.properties.tags).toEqual(['cwe-89', 'owasp-a03'])

    const result = run.results.find(
      (r: { ruleId: string }) => r.ruleId === 'lintsight/no-sql-concat'
    )
    expect(result).toBeDefined()
    expect(result.ruleIndex).toBe(
      run.tool.driver.rules.findIndex(
        (r: { id: string }) => r.id === 'lintsight/no-sql-concat'
      )
    )
    expect(result.locations[0].physicalLocation.artifactLocation.uri).toBe(
      'fixtures/ts/no-sql-concat.bad-1.ts'
    )
  })
})
