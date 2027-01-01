/** no-innerhtml-assignment —— P0 安全（v0.1① #10，CWE-79 / OWASP A03，◆ M2 taint 接管，单 severity）。 */
export default {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-79', 'owasp-a03'],
    fixable: undefined,
    messages: {
      htmlSink:
        'Assigning non-literal content to "{{sink}}" enables XSS; sanitize the input or use textContent. (no-innerhtml-assignment)'
    },
    docs: {
      description: '禁止向 innerHTML/outerHTML/document.write 写入非字面量内容',
      rationale:
        '动态 HTML 注入是 XSS 主入口；纯字面量是静态内容不触发（单 severity，降噪走 allow/ignore）。数据流级检测由 M2 taint 接管（◆）。',
      badExamples: ['el.innerHTML = userInput', 'document.write(userContent)'],
      goodExamples: [
        "el.innerHTML = '<b>static</b>'",
        'el.textContent = userInput'
      ],
      falsePositives: [
        '右值已过 DOMPurify 等净化器的场景（taint 版可识别 sanitizer）',
        '净化器启发式：调用名含 sanitize/escape/purify/renderMarkdown 等视为已净化（anzai renderMarkdown/escapeHtml 误报反哺）；无法证明自定义净化器安全时按需 ignore',
        '静态拼接：模板插值仅含全大写常量标识符（STYLE/AVATAR/ICON_X 等导入静态常量）或净化器调用时不报（anzai widget 误报反哺）',
        'DOMPurify ? DOMPurify.sanitize(x) : x 条件净化分支视为已净化（OSSF CVE-2018-19048 修复后误报反哺）',
        'document.implementation.createHTMLDocument() 创建的离屏沙箱文档内 innerHTML 不触发（OSSF CVE-2017-0931 修复后误报反哺）'
      ]
    }
  },
  create(context) {
    // 净化/转义函数名启发式（单文件无跨模块数据流；M2 taint 负责数据流级判定）
    const SAFE_CALL =
      /(?:^|[_$])(?:sanitize|sanitizeHtml|escape|escapeHtml|purify|renderMarkdown|renderSafe|safeHtml|toSafeHtml)$/i
    // 全大写常量标识符约定（STYLE / AVATAR / ICON_X 等静态导入常量）
    const STATIC_CONST_NAME = /^[A-Z][A-Z0-9_]*$/
    // 显式净化/转义命名变量（sanitizedValue / safeHtml 等）
    const SAFE_VALUE_NAME = /^(?:safe|sanitized|escaped|purified)/i

    function safeCallName(node) {
      const callee = node?.callee
      if (!callee) return null
      if (callee.type === 'Identifier') return callee.name
      if (
        callee.type === 'MemberExpression' &&
        callee.property?.type === 'Identifier'
      )
        return callee.property.name
      return null
    }
    function isGuardedSanitizerCall(branch, test) {
      if (branch?.type !== 'CallExpression') return false
      const brand = safeCallName(branch)
      if (typeof brand !== 'string' || !SAFE_CALL.test(brand)) return false
      const obj = branch.callee?.object
      return (
        test?.type === 'Identifier' &&
        obj?.type === 'Identifier' &&
        obj.name === test.name
      )
    }
    function isSafeHtml(node) {
      if (!node) return false
      if (node.type === 'Literal' && typeof node.value === 'string') return true
      if (node.type === 'TemplateLiteral') {
        return (node.expressions ?? []).every(isSafeTemplateExpr)
      }
      if (node.type === 'Identifier') {
        return (
          STATIC_CONST_NAME.test(node.name) || SAFE_VALUE_NAME.test(node.name)
        )
      }
      if (node.type === 'CallExpression') {
        const name = safeCallName(node)
        return typeof name === 'string' && SAFE_CALL.test(name)
      }
      if (node.type === 'ConditionalExpression') {
        if (isSafeHtml(node.consequent) && isSafeHtml(node.alternate))
          return true
        return (
          isGuardedSanitizerCall(node.consequent, node.test) ||
          isGuardedSanitizerCall(node.alternate, node.test)
        )
      }
      if (node.type === 'BinaryExpression' && node.operator === '+') {
        return isSafeHtml(node.left) && isSafeHtml(node.right)
      }
      if (node.type === 'ChainExpression') return isSafeHtml(node.expression)
      return false
    }
    function isSafeTemplateExpr(node) {
      if (!node) return false
      if (node.type === 'Literal') {
        return typeof node.value === 'string' || typeof node.value === 'number'
      }
      if (node.type === 'Identifier') {
        return (
          STATIC_CONST_NAME.test(node.name) || SAFE_VALUE_NAME.test(node.name)
        )
      }
      if (node.type === 'CallExpression') {
        const name = safeCallName(node)
        return typeof name === 'string' && SAFE_CALL.test(name)
      }
      if (node.type === 'TemplateLiteral') return isSafeHtml(node)
      if (node.type === 'ConditionalExpression') {
        return (
          isSafeTemplateExpr(node.consequent) &&
          isSafeTemplateExpr(node.alternate)
        )
      }
      if (node.type === 'BinaryExpression' && node.operator === '+') {
        return isSafeTemplateExpr(node.left) && isSafeTemplateExpr(node.right)
      }
      return false
    }
    const SINKS = new Set(['innerHTML', 'outerHTML'])
    // 离屏沙箱文档标识符（createHTMLDocument 及其 createElement 产物）
    const inertVars = new Set()
    function calleeProperty(node) {
      const callee = node?.callee
      if (
        callee?.type === 'MemberExpression' &&
        callee.property?.type === 'Identifier'
      ) {
        return callee.property.name
      }
      return null
    }
    function isInertElementCreation(node) {
      if (node?.type !== 'CallExpression') return false
      if (calleeProperty(node) !== 'createElement') return false
      const obj = node.callee.object
      return obj?.type === 'Identifier' && inertVars.has(obj.name)
    }
    function isInertTarget(target) {
      const obj = target?.object
      return obj?.type === 'Identifier' && inertVars.has(obj.name)
    }

    return {
      VariableDeclarator(node) {
        if (node.id?.type !== 'Identifier' || !node.init) return
        if (
          node.init.type === 'CallExpression' &&
          calleeProperty(node.init) === 'createHTMLDocument'
        ) {
          inertVars.add(node.id.name)
          return
        }
        if (isInertElementCreation(node.init)) inertVars.add(node.id.name)
      },
      AssignmentExpression(node) {
        const target = node.left
        if (
          target?.type === 'MemberExpression' &&
          target.property?.type === 'Identifier' &&
          SINKS.has(target.property.name)
        ) {
          if (isInertTarget(target)) return
          if (!isSafeHtml(node.right)) {
            context.report({
              node,
              messageId: 'htmlSink',
              data: { sink: target.property.name }
            })
          }
        }
      },
      CallExpression(node) {
        const callee = node.callee
        if (
          callee?.type === 'MemberExpression' &&
          callee.object?.type === 'Identifier' &&
          callee.object.name === 'document' &&
          callee.property?.type === 'Identifier' &&
          (callee.property.name === 'write' ||
            callee.property.name === 'writeln')
        ) {
          const arg0 = node.arguments?.[0]
          if (arg0 && !isSafeHtml(arg0)) {
            context.report({
              node,
              messageId: 'htmlSink',
              data: { sink: `document.${callee.property.name}` }
            })
          }
        }
      }
    }
  }
}
