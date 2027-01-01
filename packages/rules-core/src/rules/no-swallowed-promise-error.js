/** no-swallowed-promise-error —— P0 正确性（v0.1① #3，边界见 docs）。 */
export default {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      swallowed:
        'Caught error "{{name}}" is neither referenced nor rethrown: the failure is silently swallowed. (no-swallowed-promise-error)'
    },
    docs: {
      description:
        '禁止 catch 到错误后无任何处理动作（引用/抛出/恢复分支/日志/注释均视为处理）',
      rationale:
        '吞错是故障排查的第一障碍；至少应记录、上报、回退恢复或原样/包装抛出。与 no-unused-vars(caughtErrors) 分工：内置只管「未使用变量」，本条语义是「吞错」（未引用且无任何处理动作）。',
      badExamples: ['catch (e) { console.error("failed") }'],
      goodExamples: [
        'catch (e) { console.error("failed", e) }',
        'catch (e) { throw e }'
      ],
      falsePositives: [
        '无 binding 的 catch {} / 零语句 catch 由 no-empty-catch 覆盖（或属有意忽略）',
        '显式恢复动作不算吞错：return/break/continue 回退、状态赋值、日志/上报调用（BugsJS 493 例误报反哺）',
        'catch 内注释说明有意忽略（如 // ignore to parse by fallback）视为已处理',
        '仅记录上下文但确认错误无需处理的场景，可行内 ignore'
      ]
    }
  },
  create(context) {
    function walk(node, match) {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node)) return node.some((child) => walk(child, match))
      if (match(node)) return true
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        if (walk(node[key], match)) return true
      }
      return false
    }

    const isControlTransfer = (n) =>
      n.type === 'ThrowStatement' ||
      n.type === 'ReturnStatement' ||
      n.type === 'BreakStatement' ||
      n.type === 'ContinueStatement'
    // 恢复动作：日志/上报/清理调用、回退状态赋值、自增等（BugsJS 真实代码反哺）
    const isRecoveryAction = (n) =>
      n.type === 'CallExpression' ||
      n.type === 'AssignmentExpression' ||
      n.type === 'UpdateExpression'

    return {
      CatchClause(node) {
        // 无 binding / 零语句 catch 归 no-empty-catch（避免重复报告）
        if (!node.param || node.param.type !== 'Identifier') return
        if ((node.body?.body?.length ?? 0) === 0) return
        const name = node.param.name
        const hasReference = walk(
          node.body,
          (n) => n.type === 'Identifier' && n.name === name
        )
        const hasHandling =
          hasReference ||
          walk(node.body, (n) => isControlTransfer(n) || isRecoveryAction(n))
        const hasComments =
          (context.sourceCode?.getCommentsInside?.(node) ?? []).length > 0
        if (!hasHandling && !hasComments) {
          context.report({ node, messageId: 'swallowed', data: { name } })
        }
      }
    }
  }
}
