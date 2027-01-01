import { isTestFile } from '../is-test-file.js'

/**
 * no-hardcoded-credentials —— P0 安全（v0.1① #1，CWE-798 / OWASP A07·A02）。
 * 选项（M2.7）：testFiles='exempt'（默认）测试文件豁免——fixture 样例凭证是 corpus 误报大头
 * （T1.19 三真实项目口径一致）；'report' 恢复全量报告。测试文件判定见 is-test-file.js。
 */
export default {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-798', 'owasp-a07'],
    fixable: undefined,
    schema: [
      {
        type: 'object',
        properties: {
          testFiles: { type: 'string', enum: ['exempt', 'report'] }
        },
        additionalProperties: false
      }
    ],
    messages: {
      hardcoded:
        'Possible hardcoded credential for "{{name}}": move it to environment variables or a secret manager. (no-hardcoded-credentials)'
    },
    docs: {
      description:
        '禁止硬编码凭证（password/secret/token/api_key 等命名 + 字符串字面量）',
      rationale:
        '硬编码凭证会随代码进仓库与构建产物，泄露后难以轮换；应走环境变量或密钥管理服务。',
      badExamples: [
        "const apiKey = 'sk-live-9af83c2e7b'",
        "db.password = 'sup3r-s3cret'"
      ],
      goodExamples: ['const apiKey = process.env.API_KEY'],
      falsePositives: [
        '键名命中但值为占位/空/非凭证语义（长度 < 6 的字符串不触发）',
        '值与键名自指（normalize 后相同，如 ACCESS_TOKEN = "access_token"）——值只是键名的机器形式复述，零信息量（T1.19 #3 误报反哺：hono 项目 cookie 名常量）',
        '裸 token 属性承载非凭证语义（语言学词元/设计 token 等）：值不含数字/非字母字符且长度 < 12 时不触发（Lexio 项目 diffTokens 词元误报实证，T1.19 #2）',
        "测试文件（*.test.* / *.spec.* / test(s)/ / __tests__/）默认豁免，options 传 { testFiles: 'report' } 恢复报告",
        'i18n/locale 文案文件（路径含 locale(s)/i18n/lang/translations 段，或 de-DE.ts/en-US.js 等语言代码文件名）整体豁免：tokenTip/回收token/PASSWORD 等键是 UI 文案而非凭证（cleancode 7 例 / Pencilblue 220 例误报反哺）'
      ]
    }
  },
  create(context) {
    // 选项（M2.7）：测试文件默认豁免（context.filename 为绝对路径字符串，判定见 is-test-file.js）；
    // context.options 兼容 ESLint 形态（数组），同 no-empty-catch
    const opts = Array.isArray(context.options)
      ? (context.options[0] ?? {})
      : (context.options ?? {})
    const policy = opts.testFiles ?? 'exempt'
    const testFile = isTestFile(context.filename)
    // create 顶部提前返回：豁免时零 visitor 注册，逐 visitor 判断零成本
    if (testFile && policy === 'exempt') return {}
    // 本地化文案文件整体豁免：键名命中 token/password 的文案不是凭证。
    // 除 locale/i18n 路径段外，也豁免语言代码文件名（de-DE.js / en-US.ts 等 Pencilblue 误报反哺）。
    const filename = context.filename ?? ''
    if (
      /(?:^|[\\/])(?:locales?|i18n|lang|translations?)(?:[\\/]|$)/i.test(
        filename
      ) ||
      /(?:^|[\\/])[a-z]{2}[-_][A-Za-z]{2}\.[cm]?[jt]sx?$/i.test(filename)
    ) {
      return {}
    }

    const NAME =
      /(password|passwd|pwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key)/i

    function isSuspectName(name) {
      return typeof name === 'string' && NAME.test(name)
    }
    // 值与键名自指（normalize 后相同，如 ACCESS_TOKEN = 'access_token'）→ 跳过：
    // 值只是键名的机器形式复述，信息量为零（T1.19 #3 误报反哺）
    function isSelfReferential(name, value) {
      if (typeof name !== 'string') return false
      const norm = (s) => s.toLowerCase().replace(/[_\-\s]/g, '')
      return norm(value.value) === norm(name)
    }
    function isCredentialLiteral(value, name) {
      if (
        value?.type !== 'Literal' ||
        typeof value.value !== 'string' ||
        value.value.length < 6
      ) {
        return false
      }
      if (isSelfReferential(name, value)) return false
      // 裸 token 多义（语言学词元/设计 token/会话 token）——要求值具备凭证形态：
      // 含数字或非字母字符，或长度 ≥ 12；纯字母短词不触发（T1.19 #2 误报反哺）
      if (/^token$/i.test(name ?? '')) {
        const v = value.value
        return v.length >= 12 || /\d/.test(v) || /[^a-zA-Z]/.test(v)
      }
      return true
    }
    function report(node, name) {
      context.report({ node, messageId: 'hardcoded', data: { name } })
    }

    return {
      VariableDeclarator(node) {
        if (
          node.id?.type === 'Identifier' &&
          isSuspectName(node.id.name) &&
          isCredentialLiteral(node.init, node.id.name)
        ) {
          report(node, node.id.name)
        }
      },
      Property(node) {
        const keyName =
          node.key?.type === 'Identifier' ? node.key.name : node.key?.value
        if (
          node.kind === 'init' &&
          isSuspectName(keyName) &&
          isCredentialLiteral(node.value, keyName)
        ) {
          report(node, keyName)
        }
      },
      AssignmentExpression(node) {
        const target = node.left
        const name =
          target?.type === 'Identifier'
            ? target.name
            : target?.type === 'MemberExpression' &&
                target.property?.type === 'Identifier'
              ? target.property.name
              : null
        if (isSuspectName(name) && isCredentialLiteral(node.right, name)) {
          report(node, name)
        }
      }
    }
  }
}
