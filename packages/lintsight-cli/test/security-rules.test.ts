/**
 * P0 安全语法级规则契约（v0.1① 定稿清单，S4）：每条 ≥3 bad / ≥2 good，CWE/OWASP 映射见清单。
 * 期望位置来自实现前 fixture 设计 + 探测校准（用例先行）。
 * 断言只看目标 ruleId 诊断，内置噪音与跨规则交叉不进契约。
 */
import { describe, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { defineRuleTester } from '@lintsight/rule-sdk/testing'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

interface Case {
  file: string
  expect: { line: number; column: number }[]
  /** 规则选项组（如 { testFiles: 'report' }）；缺省 = 产品默认配置 */
  options?: Record<string, unknown>
}

async function runCases(ruleId: string, cases: Case[]) {
  const tester = defineRuleTester({ ruleId })
  const results = await tester.run(cases, { cwd: ROOT })
  return { tester, results }
}

describe('P0 安全规则契约', () => {
  test('no-hardcoded-credentials (CWE-798)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-hardcoded-credentials.bad-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-hardcoded-credentials.bad-2.ts',
        expect: [{ line: 2, column: 14 }]
      },
      {
        file: 'fixtures/ts/no-hardcoded-credentials.bad-3.ts',
        expect: [{ line: 3, column: 3 }]
      },
      { file: 'fixtures/ts/no-hardcoded-credentials.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-hardcoded-credentials.good-2.ts', expect: [] },
      // T1.19 #2 反哺：裸 token 承载词元语义（纯字母短值）不触发
      { file: 'fixtures/ts/no-hardcoded-credentials.good-3.ts', expect: [] },
      // T1.19 #3 反哺：值与键名自指（ACCESS_TOKEN = 'access_token'）不触发
      { file: 'fixtures/ts/no-hardcoded-credentials.good-4.ts', expect: [] },
      // —— M2.7 testFiles 豁免选项组（RuleTester 按选项分组叠加 oxlintrc；fixtures/options/ 不进全量扫描面）——
      {
        // 测试文件（*.test. 后缀）内 fixture 凭证 → 默认豁免
        file: 'fixtures/options/no-hardcoded-credentials.testfile.bad-1.test.ts',
        expect: []
      },
      {
        // 普通文件（非 test 名）硬编码凭证 → 默认仍报（豁免不误伤主口径）
        file: 'fixtures/options/no-hardcoded-credentials.testfile.good-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        // 测试文件 + { testFiles: 'report' } → 恢复报告
        // （⚠️ 独立 fixture：tester 结果按 file 合并，同文件跨选项组会串组）
        file: 'fixtures/options/no-hardcoded-credentials.testfile.report-1.test.ts',
        expect: [{ line: 4, column: 3 }],
        options: { testFiles: 'report' }
      },
      // cleancode 误报反哺：locale/i18n 文案文件整体豁免
      {
        file: 'fixtures/options/locale/no-hardcoded-credentials.good-1.ts',
        expect: []
      },
      // Pencilblue 误报反哺：语言代码文件名（de-DE.ts）的 UI 文案豁免
      {
        file: 'fixtures/options/locale-lang/de-DE.ts',
        expect: []
      }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-hardcoded-credentials',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-unsafe-regex (CWE-1333)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-1.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-2.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-3.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-4.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-5.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-6.ts',
        expect: [{ line: 4, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-7.ts',
        expect: [{ line: 2, column: 28 }]
      },
      {
        file: 'fixtures/ts/no-unsafe-regex.bad-8.ts',
        expect: [{ line: 3, column: 10 }]
      },
      { file: 'fixtures/ts/no-unsafe-regex.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-unsafe-regex.good-2.ts', expect: [] },
      { file: 'fixtures/ts/no-unsafe-regex.good-3.ts', expect: [] },
      // CVE-2018-3738 修复后误报反哺：互斥前缀分组不是嵌套量词
      { file: 'fixtures/ts/no-unsafe-regex.good-4.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-unsafe-regex',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-prototype-pollution-syntax (CWE-1321)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-prototype-pollution-syntax.bad-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-prototype-pollution-syntax.bad-2.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-prototype-pollution-syntax.bad-3.ts',
        expect: [{ line: 3, column: 12 }]
      },
      {
        file: 'fixtures/ts/no-prototype-pollution-syntax.good-1.ts',
        expect: []
      },
      {
        file: 'fixtures/ts/no-prototype-pollution-syntax.good-2.ts',
        expect: []
      },
      // Express 误报反哺：对象字面量 __proto__ 设定原型不是原型污染
      {
        file: 'fixtures/ts/no-prototype-pollution-syntax.good-3.ts',
        expect: []
      }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-prototype-pollution-syntax',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-child-process-nonliteral (CWE-78)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-1.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-2.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-3.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-4.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-5.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-6.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-7.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-child-process-nonliteral.bad-8.ts',
        expect: [{ line: 5, column: 10 }]
      },
      { file: 'fixtures/ts/no-child-process-nonliteral.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-child-process-nonliteral.good-2.ts', expect: [] },
      { file: 'fixtures/ts/no-child-process-nonliteral.good-3.ts', expect: [] },
      { file: 'fixtures/ts/no-child-process-nonliteral.good-4.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-child-process-nonliteral',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-non-literal-fs-filename (CWE-22, low 禁门禁)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-1.ts',
        expect: [{ line: 5, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-2.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-3.ts',
        expect: [{ line: 5, column: 3 }]
      },
      // T1.19 #1 反哺：私有函数内但路径为局部变量（非参数）→ 仍报
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-4.ts',
        expect: [{ line: 6, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-5.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-6.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-7.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-8.ts',
        expect: [{ line: 6, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-9.ts',
        expect: [{ line: 6, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-fs-filename.bad-10.ts',
        expect: [{ line: 6, column: 10 }]
      },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-2.ts', expect: [] },
      // T1.19 #1 反哺：未导出 helper 的路径参数（含闭包引用外层参数）→ 豁免
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-3.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-4.ts', expect: [] },
      // OSSF postPatch 误报反哺：安全来源/命名路径变量不触发
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-5.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-6.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-7.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-8.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-9.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-fs-filename.good-10.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-non-literal-fs-filename',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-non-literal-require (CWE-94)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-non-literal-require.bad-1.ts',
        expect: [{ line: 3, column: 15 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-require.bad-2.ts',
        expect: [{ line: 3, column: 18 }]
      },
      {
        file: 'fixtures/ts/no-non-literal-require.bad-3.ts',
        expect: [{ line: 3, column: 19 }]
      },
      { file: 'fixtures/ts/no-non-literal-require.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-non-literal-require.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-non-literal-require',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-weak-hash (CWE-327)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-weak-hash.bad-1.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-weak-hash.bad-2.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-weak-hash.bad-3.ts',
        expect: [{ line: 5, column: 10 }]
      },
      { file: 'fixtures/ts/no-weak-hash.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-weak-hash.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases('lintsight/no-weak-hash', cases)
    for (const c of cases) tester.expect(results, c)
  })

  test('no-math-random-secret (CWE-338)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-math-random-secret.bad-1.ts',
        expect: [{ line: 3, column: 9 }]
      },
      {
        file: 'fixtures/ts/no-math-random-secret.bad-2.ts',
        expect: [{ line: 3, column: 9 }]
      },
      {
        file: 'fixtures/ts/no-math-random-secret.bad-3.ts',
        expect: [{ line: 3, column: 3 }]
      },
      { file: 'fixtures/ts/no-math-random-secret.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-math-random-secret.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-math-random-secret',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-sensitive-storage (CWE-312)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-sensitive-storage.bad-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-sensitive-storage.bad-2.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-sensitive-storage.bad-3.ts',
        expect: [{ line: 5, column: 3 }]
      },
      { file: 'fixtures/ts/no-sensitive-storage.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-sensitive-storage.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-sensitive-storage',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-innerhtml-assignment (CWE-79)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-innerhtml-assignment.bad-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-innerhtml-assignment.bad-2.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-innerhtml-assignment.bad-3.ts',
        expect: [{ line: 3, column: 3 }]
      },
      { file: 'fixtures/ts/no-innerhtml-assignment.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-innerhtml-assignment.good-2.ts', expect: [] },
      { file: 'fixtures/ts/no-innerhtml-assignment.good-3.ts', expect: [] },
      { file: 'fixtures/ts/no-innerhtml-assignment.good-4.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-innerhtml-assignment',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-sql-concat (CWE-89)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-sql-concat.bad-1.ts',
        expect: [{ line: 3, column: 13 }]
      },
      {
        file: 'fixtures/ts/no-sql-concat.bad-2.ts',
        expect: [{ line: 3, column: 13 }]
      },
      {
        file: 'fixtures/ts/no-sql-concat.bad-3.ts',
        expect: [{ line: 3, column: 13 }]
      },
      { file: 'fixtures/ts/no-sql-concat.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-sql-concat.good-2.ts', expect: [] },
      { file: 'fixtures/ts/no-sql-concat.good-3.ts', expect: [] }
    ]
    const { tester, results } = await runCases('lintsight/no-sql-concat', cases)
    for (const c of cases) tester.expect(results, c)
  })

  test('no-cors-wildcard (CWE-942)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-cors-wildcard.bad-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-cors-wildcard.bad-2.ts',
        expect: [{ line: 4, column: 5 }]
      },
      {
        file: 'fixtures/ts/no-cors-wildcard.bad-3.ts',
        expect: [{ line: 5, column: 10 }]
      },
      { file: 'fixtures/ts/no-cors-wildcard.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-cors-wildcard.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-cors-wildcard',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-vm-dynamic-code (CWE-94)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-vm-dynamic-code.bad-1.ts',
        expect: [{ line: 5, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-vm-dynamic-code.bad-2.ts',
        expect: [{ line: 3, column: 10 }]
      },
      {
        file: 'fixtures/ts/no-vm-dynamic-code.bad-3.ts',
        expect: [{ line: 5, column: 10 }]
      },
      { file: 'fixtures/ts/no-vm-dynamic-code.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-vm-dynamic-code.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-vm-dynamic-code',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-insecure-cookie (CWE-614/1004)', async () => {
    const cases: Case[] = [
      {
        file: 'fixtures/ts/no-insecure-cookie.bad-1.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-insecure-cookie.bad-2.ts',
        expect: [{ line: 3, column: 3 }]
      },
      {
        file: 'fixtures/ts/no-insecure-cookie.bad-3.ts',
        expect: [{ line: 3, column: 3 }]
      },
      { file: 'fixtures/ts/no-insecure-cookie.good-1.ts', expect: [] },
      { file: 'fixtures/ts/no-insecure-cookie.good-2.ts', expect: [] },
      // Express clearCookie 内部 this.cookie 与非响应对象 cookie 方法误报反哺
      { file: 'fixtures/ts/no-insecure-cookie.good-3.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-insecure-cookie',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-unsafe-trust-bypass (CWE-79, M3 召回扩充)', async () => {
    const cases: Case[] = [
      {
        // juice-shop localXss 形态：bypassSecurityTrustResourceUrl(动态值)
        file: 'fixtures/ts/no-unsafe-trust-bypass.bad-1.ts',
        expect: [{ line: 3, column: 23 }]
      },
      {
        // 模板串插值 + Html 信任（另一 trust 方法 + 另一实参形态）
        file: 'fixtures/ts/no-unsafe-trust-bypass.bad-2.ts',
        expect: [{ line: 3, column: 18 }]
      },
      {
        // Script 信任方法族（全集覆盖）
        file: 'fixtures/ts/no-unsafe-trust-bypass.bad-3.ts',
        expect: [{ line: 3, column: 19 }]
      },
      // safe case：纯字面量实参（与 no-innerhtml-assignment 单 severity 口径一致）
      { file: 'fixtures/ts/no-unsafe-trust-bypass.good-1.ts', expect: [] },
      // safe case：走 sanitize() 正道（净化而非信任绕过）
      { file: 'fixtures/ts/no-unsafe-trust-bypass.good-2.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-unsafe-trust-bypass',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })

  test('no-serve-index (CWE-548, M3 召回扩充)', async () => {
    const cases: Case[] = [
      {
        // juice-shop accessLog 形态：serveIndex('logs')
        file: 'fixtures/ts/no-serve-index.bad-1.ts',
        expect: [{ line: 2, column: 26 }]
      },
      {
        // juice-shop directoryListing 形态：中间件链 + details 视图
        file: 'fixtures/ts/no-serve-index.bad-2.ts',
        expect: [{ line: 2, column: 39 }]
      },
      {
        // require 形态 + 最少参数
        file: 'fixtures/ts/no-serve-index.bad-3.ts',
        expect: [{ line: 3, column: 18 }]
      },
      {
        // require 立即调用（M3 review ④ 漏报面）
        file: 'fixtures/ts/no-serve-index.bad-4.ts',
        expect: [{ line: 2, column: 1 }]
      },
      {
        // require 别名形态（绑定名非 serveIndex，M3 review ④ 漏报面）
        file: 'fixtures/ts/no-serve-index.bad-5.ts',
        expect: [{ line: 3, column: 19 }]
      },
      // safe case：:file 路由按名下载（无目录列表）
      { file: 'fixtures/ts/no-serve-index.good-1.ts', expect: [] },
      // safe case：express.static 不列举目录
      { file: 'fixtures/ts/no-serve-index.good-2.ts', expect: [] },
      // safe case：其他模块 require 不进别名表（防误报守卫）
      { file: 'fixtures/ts/no-serve-index.good-3.ts', expect: [] }
    ]
    const { tester, results } = await runCases(
      'lintsight/no-serve-index',
      cases
    )
    for (const c of cases) tester.expect(results, c)
  })
})
