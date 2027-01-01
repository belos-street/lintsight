/** no-empty-promise-catch —— P0 正确性（v0.1① #9）。confidence=medium（T1.19 试用反哺：text-rpg 写队列隔离模式误报 1 例）。 */
export default {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    schema: [
      {
        type: 'object',
        properties: { allowComments: { type: 'boolean' } },
        additionalProperties: false
      }
    ],
    messages: {
      emptyCatchCallback:
        '.catch() handler is empty: the rejection is silently swallowed. Handle the error or rethrow it. (no-empty-promise-catch)'
    },
    docs: {
      description: '禁止 .catch(() => {}) 形式的静默吞错',
      rationale:
        '空 catch 回调与空 catch 块同样危险；与 no-empty-catch 分工：本条管 promise 链的回调面。',
      badExamples: ['fetch(url).catch(() => {})'],
      goodExamples: ['fetch(url).catch((e) => logger.error(e))'],
      falsePositives: [
        '命名处理器（.catch(handleError)）无法证明为空，保守不报',
        'promise 链隔离层：catch 后的原 promise 仍暴露给调用方（如 writeQueue.set(id, next.catch(() => {})); return next），错误未被实际吞掉——text-rpg storage.ts 实测误报（T1.19 首例标注，confidence high→medium）',
        'best-effort 清理：临时文件删除等收尾操作失败无需处理（如 unlink(virtualFile).catch(() => {})）——lintsight 自身 pipeline dogfood 实测（T2.4）',
        '显式 void / catch 块内错误回报 / finally 清理中的 .catch(() => {}) 视为有意 best-effort（anzai 后端 SSE/清理误报反哺）',
        '回调内注释占位默认放行（allowComments 默认 true；传 false 恢复严格）'
      ]
    }
  },
  create(context) {
    const opts = Array.isArray(context.options)
      ? (context.options[0] ?? {})
      : (context.options ?? {})
    const allowComments = opts.allowComments !== false

    // 显式 void（fire-and-forget 标记）/ catch 块内 / finally 清理 → 有意忽略
    function isIntentionalErrorContext(node) {
      let child = node
      let cur = node.parent
      while (cur) {
        if (cur.type === 'UnaryExpression' && cur.operator === 'void')
          return true
        if (cur.type === 'CatchClause') return true
        if (
          cur.type === 'TryStatement' &&
          cur.finalizer &&
          cur.finalizer === child
        )
          return true
        if (
          cur.type === 'FunctionDeclaration' ||
          cur.type === 'FunctionExpression' ||
          cur.type === 'ArrowFunctionExpression' ||
          cur.type === 'Program'
        )
          break
        child = cur
        cur = cur.parent
      }
      return false
    }

    return {
      CallExpression(node) {
        if (isIntentionalErrorContext(node)) return
        const callee = node.callee
        if (
          callee?.type !== 'MemberExpression' ||
          callee.property?.name !== 'catch'
        )
          return
        const cb = node.arguments?.[0]
        if (!cb) return
        const isEmpty =
          (cb.type === 'ArrowFunctionExpression' ||
            cb.type === 'FunctionExpression') &&
          ((cb.body?.type === 'BlockStatement' && cb.body.body.length === 0) ||
            (cb.body?.type === 'Identifier' && cb.body.name === 'undefined'))
        if (!isEmpty) return
        if (
          allowComments &&
          (context.sourceCode?.getCommentsInside?.(cb) ?? []).length > 0
        ) {
          return
        }
        context.report({ node, messageId: 'emptyCatchCallback' })
      }
    }
  }
}
