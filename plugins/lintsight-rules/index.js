// packages/rules-core/src/rules/no-empty-catch.js
var no_empty_catch_default = {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'high',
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
      emptyCatch:
        'Unexpected empty catch block. Handle the error or rethrow it. (no-empty-catch)'
    },
    docs: {
      description: '禁止空的 catch 块',
      rationale:
        '空 catch 会静默吞掉错误，掩盖线上故障的根因；应处理、记录或重新抛出。',
      badExamples: ['try { risky(); } catch (e) {}'],
      goodExamples: [
        'try { risky(); } catch (e) { logger.error(e); throw e; }',
        'try { cleanup() } catch { /* best-effort：忽略已退出进程的 kill 错误 */ }'
      ],
      falsePositives: [
        '零语句但含注释占位的有意忽略默认放行（cleancode/anzai 实测噪音反哺）；传 { allowComments: false } 可要求必须写处理语句'
      ]
    }
  },
  create(context) {
    const opts = Array.isArray(context.options)
      ? (context.options[0] ?? {})
      : (context.options ?? {})
    const allowComments = opts.allowComments !== false
    return {
      CatchClause(node) {
        const statements = node.body?.body ?? []
        if (statements.length === 0) {
          if (allowComments) {
            const comments = context.sourceCode?.getCommentsInside?.(node) ?? []
            if (comments.length > 0) return
          }
          context.report({ node, messageId: 'emptyCatch' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-async-array-method.js
var no_async_array_method_default = {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'high',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      asyncArrayMethod:
        'Array.prototype.{{method}} does not await async callbacks: the returned Promise is ignored. Use for...of with await, or Promise.all. (no-async-array-method)'
    },
    docs: {
      description: '禁止向 forEach/map/filter/reduce 等数组方法传入 async 回调',
      rationale:
        '数组方法不感知 Promise，async 回调返回的 Promise 被静默丢弃：forEach 的异常不会冒泡、map 的结果不是数据而是 Promise 数组、reduce 的聚合值是 Promise。',
      badExamples: ['ids.forEach(async (id) => { await save(id) })'],
      goodExamples: [
        'for (const id of ids) { await save(id) }',
        'await Promise.all(ids.map((id) => save(id)))'
      ],
      falsePositives: [
        '自定义类实现同名方法且确有 Promise 语义时误报（duck typing 限制，可行内 ignore）'
      ]
    }
  },
  create(context) {
    const METHODS = new Set([
      'forEach',
      'map',
      'filter',
      'reduce',
      'reduceRight',
      'some',
      'every'
    ])
    function consumedByPromiseAll(node) {
      const parent = node.parent
      if (parent?.type !== 'CallExpression') return false
      const pc = parent.callee
      return (
        pc?.type === 'MemberExpression' &&
        pc.object?.type === 'Identifier' &&
        pc.object.name === 'Promise' &&
        pc.property?.name === 'all'
      )
    }
    return {
      CallExpression(node) {
        const callee = node.callee
        if (!callee || callee.type !== 'MemberExpression') return
        if (!callee.property || callee.property.type !== 'Identifier') return
        const method = callee.property.name
        if (!METHODS.has(method)) return
        const cb = node.arguments?.[0]
        if (!cb) return
        if (
          (cb.type === 'ArrowFunctionExpression' ||
            cb.type === 'FunctionExpression') &&
          cb.async &&
          !(method === 'map' && consumedByPromiseAll(node))
        ) {
          context.report({
            node,
            messageId: 'asyncArrayMethod',
            data: { method }
          })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-floating-promise.js
var no_floating_promise_default = {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'local',
    tags: [],
    fixable: undefined,
    messages: {
      floating:
        'Promise is created but its result is neither awaited, voided, nor returned; rejections become unhandled. (no-floating-promise)'
    },
    docs: {
      description:
        '禁止产生未处理的 Promise（表达式语句中的 Promise 值未 await / void / return）',
      rationale:
        '未被接住的 Promise 一旦 reject 就是 unhandled rejection，线上表现为静默失败；M2 将由 typescript/no-floating-promises（type-aware）接管。',
      badExamples: ['save(id)', 'Promise.resolve(1).then(v => v + 1)'],
      goodExamples: [
        'await save(id)',
        'void fireAndForget()',
        'return save(id)'
      ],
      falsePositives: [
        'fire-and-forget 意图需显式 void 标注（这正是本规则的诉求）',
        '启发式基于同文件 async 声明与 Async 后缀命名，跨文件导入的异步函数可能漏报（保守不误报）'
      ]
    }
  },
  create(context) {
    const PROMISE_STATICS = new Set([
      'resolve',
      'reject',
      'all',
      'allSettled',
      'race',
      'any'
    ])
    const asyncNames = new Set()
    function collectAsyncNames(node) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) collectAsyncNames(child)
        return
      }
      if (node.type === 'FunctionDeclaration' && node.async && node.id) {
        asyncNames.add(node.id.name)
      } else if (
        (node.type === 'FunctionExpression' ||
          node.type === 'ArrowFunctionExpression') &&
        node.async &&
        node.id
      ) {
        asyncNames.add(node.id.name)
      } else if (
        node.type === 'MethodDefinition' &&
        node.value?.async &&
        node.key?.type === 'Identifier'
      ) {
        asyncNames.add(node.key.name)
      } else if (
        node.type === 'Property' &&
        node.value?.async &&
        node.key?.type === 'Identifier'
      ) {
        asyncNames.add(node.key.name)
      }
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        collectAsyncNames(node[key])
      }
    }
    return {
      Program(node) {
        collectAsyncNames(node)
      },
      ExpressionStatement(node) {
        const expr = node.expression
        if (!expr || expr.type !== 'CallExpression') return
        const callee = expr.callee
        if (!callee) return
        if (
          callee.type === 'MemberExpression' &&
          callee.property?.type === 'Identifier' &&
          callee.property.name === 'then'
        ) {
          context.report({ node: expr, messageId: 'floating' })
          return
        }
        if (
          callee.type === 'MemberExpression' &&
          callee.object?.type === 'Identifier' &&
          callee.object.name === 'Promise' &&
          callee.property?.type === 'Identifier' &&
          PROMISE_STATICS.has(callee.property.name)
        ) {
          context.report({ node: expr, messageId: 'floating' })
          return
        }
        const name =
          callee.type === 'Identifier'
            ? callee.name
            : callee.type === 'MemberExpression' &&
                callee.property?.type === 'Identifier'
              ? callee.property.name
              : null
        if (name && (asyncNames.has(name) || name.endsWith('Async'))) {
          context.report({ node: expr, messageId: 'floating' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-swallowed-promise-error.js
var no_swallowed_promise_error_default = {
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
    const isRecoveryAction = (n) =>
      n.type === 'CallExpression' ||
      n.type === 'AssignmentExpression' ||
      n.type === 'UpdateExpression'
    return {
      CatchClause(node) {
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

// packages/rules-core/src/rules/no-closure-loop-var.js
var no_closure_loop_var_default = {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'high',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      loopVar:
        'Variable declared with "var" inside a loop is captured by a closure: all closures share one binding. Use "let" instead. (no-closure-loop-var)'
    },
    docs: {
      description: '禁止循环内 var 声明的变量被闭包捕获',
      rationale:
        'var 是函数级作用域，循环内闭包共享同一绑定，回调执行时读到的都是最后一次迭代的值；let 每次迭代独立绑定。与内置 eslint/no-loop-func 分工：内置覆盖所有函数表达式捕获（误报面宽）不启用，本条仅 var+捕获，语法可证。',
      badExamples: ['for (var i = 0; i < n; i++) { setTimeout(() => log(i)) }'],
      goodExamples: [
        'for (let i = 0; i < n; i++) { setTimeout(() => log(i)) }'
      ],
      falsePositives: ['循环内 var 但未被任何闭包引用时不报（见 valid 用例）']
    }
  },
  create(context) {
    function collect(node, onVar, onFunction) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) collect(child, onVar, onFunction)
        return
      }
      if (node.type === 'VariableDeclaration' && node.kind === 'var') {
        for (const decl of node.declarations ?? []) {
          if (decl.id?.type === 'Identifier') onVar(decl.id.name)
        }
      }
      if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      ) {
        onFunction(node)
      }
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        collect(node[key], onVar, onFunction)
      }
    }
    function referencesAny(node, names) {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node))
        return node.some((child) => referencesAny(child, names))
      if (node.type === 'Identifier' && names.has(node.name)) return true
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        if (referencesAny(node[key], names)) return true
      }
      return false
    }
    function checkLoop(loop) {
      const varNames = new Set()
      const functions = []
      for (const part of [loop.init, loop.left]) {
        if (part?.type === 'VariableDeclaration' && part.kind === 'var') {
          for (const decl of part.declarations ?? []) {
            if (decl.id?.type === 'Identifier') varNames.add(decl.id.name)
          }
        }
      }
      collect(
        loop.body,
        (name) => varNames.add(name),
        (fn) => functions.push(fn)
      )
      if (varNames.size === 0 || functions.length === 0) return
      for (const fn of functions) {
        if (referencesAny(fn.body, varNames)) {
          context.report({ node: loop, messageId: 'loopVar' })
          return
        }
      }
    }
    return {
      ForStatement: checkLoop,
      ForInStatement: checkLoop,
      ForOfStatement: checkLoop,
      WhileStatement: checkLoop,
      DoWhileStatement: checkLoop
    }
  }
}

// packages/rules-core/src/rules/no-array-map-side-effect.js
var no_array_map_side_effect_default = {
  meta: {
    category: 'correctness',
    severity: 'warning',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      mapSideEffect:
        'Return value of .map() is discarded: use forEach for side effects, or consume the mapped result. (no-array-map-side-effect)'
    },
    docs: {
      description: '禁止丢弃 map 的返回结果（回调有返回值却被当作语句执行）',
      rationale:
        'map 的契约是「转换并产出新数组」，结果被丢弃说明意图是副作用，应使用 forEach；丢弃有返回值的映射结果多半是漏接 bug。回调漏 return 的场景由映射清单 array-callback-return 覆盖。',
      badExamples: ['users.map((u) => send(u))'],
      goodExamples: [
        'const names = users.map((u) => u.name)',
        'users.forEach((u) => send(u))'
      ],
      falsePositives: [
        '链中后续仍消费 map 结果的中间写法（本条只看语句级丢弃）'
      ]
    }
  },
  create(context) {
    function hasReturnWithArgument(node) {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node))
        return node.some((child) => hasReturnWithArgument(child))
      if (node.type === 'ReturnStatement' && node.argument) return true
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        if (hasReturnWithArgument(node[key])) return true
      }
      return false
    }
    return {
      ExpressionStatement(node) {
        const expr = node.expression
        if (expr?.type !== 'CallExpression') return
        const callee = expr.callee
        if (
          callee?.type !== 'MemberExpression' ||
          callee.property?.name !== 'map'
        )
          return
        const cb = expr.arguments?.[0]
        if (!cb) return
        const returns =
          cb.type === 'ArrowFunctionExpression' &&
          cb.body?.type !== 'BlockStatement'
            ? true
            : !!cb.body && hasReturnWithArgument(cb.body)
        if (returns) {
          context.report({ node: expr, messageId: 'mapSideEffect' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-json-structured-clone.js
var no_json_structured_clone_default = {
  meta: {
    category: 'correctness',
    severity: 'warning',
    confidence: 'high',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      structuredClone:
        'JSON.parse(JSON.stringify(...)) silently drops Date, Map, Set, undefined and functions; use structuredClone(). (no-json-structured-clone)'
    },
    docs: {
      description: '禁止用 JSON 序列化做深拷贝',
      rationale:
        'JSON 往返会静默丢失 Date/Map/Set/undefined/函数/循环引用，是常见的数据损坏源；运行环境支持时用 structuredClone()。',
      badExamples: ['const copy = JSON.parse(JSON.stringify(state))'],
      goodExamples: ['const copy = structuredClone(state)'],
      falsePositives: ['确知数据为纯 JSON 可序列化结构时可配 allow: true']
    }
  },
  create(context) {
    function isJsonCall(node, method) {
      return (
        node?.type === 'CallExpression' &&
        node.callee?.type === 'MemberExpression' &&
        node.callee.object?.type === 'Identifier' &&
        node.callee.object.name === 'JSON' &&
        node.callee.property?.name === method
      )
    }
    return {
      CallExpression(node) {
        if (!isJsonCall(node, 'parse')) return
        const arg = node.arguments?.[0]
        if (isJsonCall(arg, 'stringify')) {
          context.report({ node, messageId: 'structuredClone' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-ignored-reduce-result.js
var no_ignored_reduce_result_default = {
  meta: {
    category: 'correctness',
    severity: 'error',
    confidence: 'high',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      ignoredReduce:
        'Return value of .reduce() is discarded: the aggregation result is lost. (no-ignored-reduce-result)'
    },
    docs: {
      description: '禁止丢弃 reduce/reduceRight 的聚合结果',
      rationale:
        'reduce 的契约是聚合产出；结果被丢弃说明遍历目的与写法不符，聚合逻辑多半白做。',
      badExamples: ['items.reduce((acc, n) => acc + n, 0)'],
      goodExamples: ['const total = items.reduce((acc, n) => acc + n, 0)'],
      falsePositives: ['无']
    }
  },
  create(context) {
    return {
      ExpressionStatement(node) {
        const expr = node.expression
        if (expr?.type !== 'CallExpression') return
        const prop = expr.callee?.property
        if (
          prop?.type === 'Identifier' &&
          (prop.name === 'reduce' || prop.name === 'reduceRight')
        ) {
          context.report({ node: expr, messageId: 'ignoredReduce' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-empty-promise-catch.js
var no_empty_promise_catch_default = {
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

// packages/rules-core/src/rules/no-async-constructor-call.js
var no_async_constructor_call_default = {
  meta: {
    category: 'correctness',
    severity: 'warning',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      asyncConstructorCall:
        'Async method "{{name}}" is called in constructor without await: async initialization is not complete. Use void to make it explicit, or move it out. (no-async-constructor-call)'
    },
    docs: {
      description: '禁止 constructor 中调用本类 async 方法而不 await / void',
      rationale:
        'constructor 无法 await，异步初始化被静默丢弃；应显式 void（表明 fire-and-forget）或将初始化移出构造器。',
      badExamples: ['constructor() { this.connect() }'],
      goodExamples: [
        'constructor() { void this.connect() }',
        'const c = new Client(); await c.connect()'
      ],
      falsePositives: ['.then 链亦视为未完成初始化（本条从严）']
    }
  },
  create(context) {
    function findHandledCalls(node, handled) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) findHandledCalls(child, handled)
        return
      }
      if (
        node.type === 'AwaitExpression' &&
        node.argument?.type === 'CallExpression'
      ) {
        handled.add(node.argument)
      }
      if (
        node.type === 'UnaryExpression' &&
        node.operator === 'void' &&
        node.argument?.type === 'CallExpression'
      ) {
        handled.add(node.argument)
      }
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        findHandledCalls(node[key], handled)
      }
    }
    function findAsyncConstructorCalls(node, asyncMethods, handled) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node)
          findAsyncConstructorCalls(child, asyncMethods, handled)
        return
      }
      if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      ) {
        return
      }
      if (
        node.type === 'CallExpression' &&
        node.callee?.type === 'MemberExpression' &&
        node.callee.object?.type === 'ThisExpression' &&
        node.callee.property?.type === 'Identifier' &&
        asyncMethods.has(node.callee.property.name) &&
        !handled.has(node)
      ) {
        context.report({
          node,
          messageId: 'asyncConstructorCall',
          data: { name: node.callee.property.name }
        })
      }
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        findAsyncConstructorCalls(node[key], asyncMethods, handled)
      }
    }
    return {
      MethodDefinition(node) {
        if (node.kind !== 'constructor') return
        const classNode = node.parent?.parent
        if (!classNode || !Array.isArray(classNode.body?.body)) return
        const asyncMethods = new Set()
        for (const el of classNode.body.body) {
          if (
            el.type === 'MethodDefinition' &&
            el.kind !== 'constructor' &&
            el.value?.async &&
            el.key?.type === 'Identifier'
          ) {
            asyncMethods.add(el.key.name)
          }
        }
        if (asyncMethods.size === 0) return
        const body = node.value?.body
        if (!body) return
        const handled = new Set()
        findHandledCalls(body, handled)
        findAsyncConstructorCalls(body, asyncMethods, handled)
      }
    }
  }
}

// packages/rules-core/src/rules/no-sync-io-in-async.js
var no_sync_io_in_async_default = {
  meta: {
    category: 'correctness',
    severity: 'warning',
    confidence: 'high',
    typeRequirement: 'none',
    tags: [],
    fixable: undefined,
    messages: {
      syncIo:
        '"{{name}}" blocks the event loop inside an async function; use the promise API instead. (no-sync-io-in-async)'
    },
    docs: {
      description: '禁止在 async 函数内调用文件系统同步 API',
      rationale:
        'async 的价值是让出事件循环；内部再调 *Sync 会阻塞整个进程，高并发下是吞吐杀手。',
      badExamples: ['async function load(p) { return readFileSync(p) }'],
      goodExamples: ['async function load(p) { return readFile(p, "utf8") }'],
      falsePositives: ['启动期一次性脚本中的同步 IO（可忽略或行内 ignore）']
    }
  },
  create(context) {
    const SYNC_IO = new Set([
      'readFileSync',
      'writeFileSync',
      'appendFileSync',
      'existsSync',
      'mkdirSync',
      'rmSync',
      'rmdirSync',
      'unlinkSync',
      'copyFileSync',
      'statSync',
      'lstatSync',
      'readdirSync',
      'renameSync',
      'accessSync'
    ])
    function walkNoFunctions(node, onCall) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) walkNoFunctions(child, onCall)
        return
      }
      if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
      ) {
        return
      }
      if (node.type === 'CallExpression') onCall(node)
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        walkNoFunctions(node[key], onCall)
      }
    }
    function check(node) {
      if (!node.async) return
      walkNoFunctions(node.body, (call) => {
        const callee = call.callee
        let name = null
        if (callee?.type === 'Identifier') name = callee.name
        else if (
          callee?.type === 'MemberExpression' &&
          callee.property?.type === 'Identifier'
        ) {
          name = callee.property.name
        }
        if (name && SYNC_IO.has(name)) {
          context.report({ node: call, messageId: 'syncIo', data: { name } })
        }
      })
    }
    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check
    }
  }
}

// packages/rules-core/src/is-test-file.js
function isTestFile(filename) {
  if (typeof filename !== 'string') return false
  const segments = filename.toLowerCase().split('/')
  const basename = segments[segments.length - 1]
  if (basename.includes('.test.') || basename.includes('.spec.')) return true
  return segments.some(
    (s) => s === '__tests__' || s === 'test' || s === 'tests'
  )
}

// packages/rules-core/src/rules/no-hardcoded-credentials.js
var no_hardcoded_credentials_default = {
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
    const opts = Array.isArray(context.options)
      ? (context.options[0] ?? {})
      : (context.options ?? {})
    const policy = opts.testFiles ?? 'exempt'
    const testFile = isTestFile(context.filename)
    if (testFile && policy === 'exempt') return {}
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

// packages/rules-core/src/rules/no-unsafe-regex.js
var no_unsafe_regex_default = {
  meta: {
    category: 'security',
    severity: 'warning',
    confidence: 'high',
    typeRequirement: 'none',
    tags: ['cwe-1333', 'owasp-a05'],
    fixable: undefined,
    messages: {
      unsafeRegex:
        'Regex has a nested quantifier (ReDoS backtracking pattern); constrain the inner group or use a linear alternative. (no-unsafe-regex)'
    },
    docs: {
      description: '检测正则中的嵌套量词与重叠分支（ReDoS 静态特征）',
      rationale:
        '量词修饰的分组外层再接量词会造成指数级回溯，恶意输入即可打挂服务（ReDoS）。完整可判定性不存在，本条按静态特征保守报。',
      badExamples: [
        '/(a+)+$/',
        'new RegExp("(\\\\d+)*\\\\d")',
        'RegExp("(a+)+")'
      ],
      goodExamples: [
        '/^[a-z]+\\d{4}$/',
        'new RegExp("^\\\\d{4}-\\\\d{2}$")',
        '/^(?:\\.[a-z][a-z0-9]*)+$/'
      ],
      falsePositives: [
        '特征法对已被锚定/原子组约束的写法仍会告警，按需行内 ignore',
        '字符类内的 * / + 是字面量而非量词：[^*]+ / [a-z+]+ 不触发（anzai markdown 误报反哺）',
        '互斥前缀分隔的重复分组（如 (?:\\.[a-z][a-z0-9]*)+、(?:ab+)+）不构成歧义回溯（CVE-2018-3738 修复后误报反哺）',
        '正则变量定义与使用分离时优先报告使用行位置（对齐 benchmark sink）；仅定义未使用时仍报告定义行'
      ]
    }
  },
  create(context) {
    const isRegexMeta = (ch) => '^$.*+?()[]{}|\\'.includes(ch)
    function findClosingParen(s, open) {
      let depth = 0
      let inClass = false
      for (let i = open; i < s.length; i++) {
        const ch = s[i]
        if (ch === '\\') {
          i++
          continue
        }
        if (inClass) {
          if (ch === ']') inClass = false
          continue
        }
        if (ch === '[') {
          inClass = true
          continue
        }
        if (ch === '(') depth++
        else if (ch === ')') {
          depth--
          if (depth === 0) return i
        }
      }
      return -1
    }
    function stripGroupPrefix(content) {
      if (
        content.startsWith('?:') ||
        content.startsWith('?=') ||
        content.startsWith('?!')
      ) {
        return content.slice(2)
      }
      if (content.startsWith('?<=') || content.startsWith('?<!')) {
        return content.slice(3)
      }
      const named = /^\?<[^>]+>/.exec(content)
      return named ? content.slice(named[0].length) : content
    }
    function hasInnerQuantifier(s) {
      let inClass = false
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]
        if (ch === '\\') {
          i++
          continue
        }
        if (inClass) {
          if (ch === ']') inClass = false
          continue
        }
        if (ch === '[') {
          inClass = true
          continue
        }
        if (ch === '*' || ch === '+' || ch === '?') {
          if (ch === '?') {
            const prev = i > 0 ? s[i - 1] : ''
            if (
              prev === '' ||
              prev === '(' ||
              prev === '|' ||
              prev === '?' ||
              prev === '*' ||
              prev === '+'
            )
              continue
          } else if (i > 0 && (s[i - 1] === '?' || s[i - 1] === '*')) {
            continue
          }
          return true
        }
        if (ch === '{') {
          const q = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(i))
          if (q && (q[2] !== undefined || q[1] === undefined)) return true
        }
      }
      return false
    }
    function splitTopLevelAlternatives(s) {
      const parts = []
      let start = 0
      let depth = 0
      let inClass = false
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]
        if (ch === '\\') {
          i++
          continue
        }
        if (inClass) {
          if (ch === ']') inClass = false
          continue
        }
        if (ch === '[') inClass = true
        else if (ch === '(') depth++
        else if (ch === ')') depth--
        else if (ch === '|' && depth === 0) {
          parts.push(s.slice(start, i))
          start = i + 1
        }
      }
      parts.push(s.slice(start))
      return parts
    }
    function hasOverlappingAlternatives(content) {
      const alts = splitTopLevelAlternatives(content)
      if (alts.length < 2) return false
      for (let i = 0; i < alts.length; i++) {
        for (let j = i + 1; j < alts.length; j++) {
          const a = alts[i]
          const b = alts[j]
          if (!a || !b) continue
          if (a === b) return true
          if (a.startsWith(b) || b.startsWith(a)) return true
          const pa = parseAtom(a, 0)
          const pb = parseAtom(b, 0)
          if (
            pa &&
            pb &&
            pa.next === a.length &&
            pb.next === b.length &&
            atomsOverlap(pa, pb)
          ) {
            return true
          }
        }
      }
      return false
    }
    function charClassMatches(cls, ch) {
      let negated = false
      let i = 0
      if (cls.startsWith('^')) {
        negated = true
        i = 1
      }
      let matched = false
      let uncertain = false
      const atomAt = (idx) => {
        if (cls[idx] === '\\') {
          const esc = cls[idx + 1]
          if (esc === undefined) return { char: null, next: idx + 1, uncertain }
          if (
            esc === 'd' ||
            esc === 'w' ||
            esc === 's' ||
            esc === 'D' ||
            esc === 'W' ||
            esc === 'S'
          ) {
            let m = false
            if (esc === 'd') m = /\d/.test(ch)
            else if (esc === 'w') m = /\w/.test(ch)
            else if (esc === 's') m = /\s/.test(ch)
            else if (esc === 'D') m = !/\d/.test(ch)
            else if (esc === 'W') m = !/\w/.test(ch)
            else m = !/\s/.test(ch)
            return {
              char: m ? null : '\x00NO_MATCH',
              next: idx + 2,
              matched: m
            }
          }
          return { char: esc, next: idx + 2 }
        }
        return { char: cls[idx], next: idx + 1 }
      }
      while (i < cls.length) {
        const first = atomAt(i)
        if (!first.uncertain && first.matched) matched = true
        if (first.next >= cls.length + 1) {
          uncertain = true
          break
        }
        if (cls[first.next] === '-' && first.next + 1 < cls.length) {
          const second = atomAt(first.next + 1)
          if (first.char !== null && second.char !== null) {
            const lo = first.char
            const hi = second.char
            if (ch >= lo && ch <= hi) matched = true
          } else if (first.matched || second.matched) {
            matched = true
          } else {
            uncertain = true
          }
          i = second.next
        } else {
          if (first.char === ch) matched = true
          i = first.next
        }
      }
      if (uncertain && !matched) return true
      return negated ? !matched : matched
    }
    function restCanMatch(rest, ch) {
      for (let i = 0; i < rest.length; i++) {
        const cur = rest[i]
        if (cur === '\\') {
          const esc = rest[i + 1]
          if (esc === undefined) return true
          if (esc === ch) return true
          if (esc === 'd' && /\d/.test(ch)) return true
          if (esc === 'w' && /\w/.test(ch)) return true
          if (esc === 's' && /\s/.test(ch)) return true
          if (esc === 'D' && !/\d/.test(ch)) return true
          if (esc === 'W' && !/\w/.test(ch)) return true
          if (esc === 'S' && !/\s/.test(ch)) return true
          i++
          continue
        }
        if (cur === '[') {
          let end = i + 1
          while (end < rest.length) {
            if (rest[end] === '\\') end += 2
            else if (rest[end] === ']') break
            else end++
          }
          const cls = rest.slice(i + 1, end)
          if (charClassMatches(cls, ch)) return true
          i = end
          continue
        }
        if (cur === '.') return true
        if (cur === ch) return true
      }
      return false
    }
    function hasSafeDelimiter(content) {
      if (content.startsWith('\\')) {
        if (content.length >= 2 && !/[A-Za-z0-9]/.test(content[1])) {
          const ch = content[1]
          const rest = content.slice(2)
          if (rest && !/^[*+?{]/.test(rest) && !restCanMatch(rest, ch)) {
            return true
          }
        }
      } else if (content.length > 0 && !isRegexMeta(content[0])) {
        const ch = content[0]
        const rest = content.slice(1)
        if (rest && !/^[*+?{]/.test(rest) && !restCanMatch(rest, ch)) {
          return true
        }
      }
      let ch
      let rest
      if (content.endsWith('\\') && content.length >= 2) {
        const prev = content[content.length - 2]
        if (prev === '\\') return false
      }
      if (
        content.length >= 2 &&
        content[content.length - 2] === '\\' &&
        !/[A-Za-z0-9]/.test(content[content.length - 1])
      ) {
        ch = content[content.length - 1]
        rest = content.slice(0, -2)
      } else if (content.length >= 1) {
        const last = content[content.length - 1]
        if (!isRegexMeta(last)) {
          const before = content[content.length - 2]
          if (before && /[*+?{]/.test(before)) return false
          ch = last
          rest = content.slice(0, -1)
        }
      }
      if (ch !== undefined && rest && !restCanMatch(rest, ch)) return true
      return false
    }
    function parseAtom(s, i) {
      const ch = s[i]
      if (ch === '\\') {
        const esc = s[i + 1]
        if (esc === undefined) return null
        if ('dwsDWS'.includes(esc)) {
          return { kind: 'shorthand', value: esc, next: i + 2 }
        }
        if (esc === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 2, i + 4))) {
          return {
            kind: 'literal',
            char: String.fromCharCode(parseInt(s.slice(i + 2, i + 4), 16)),
            next: i + 4
          }
        }
        if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
          return {
            kind: 'literal',
            char: String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)),
            next: i + 6
          }
        }
        return { kind: 'literal', char: esc, next: i + 2 }
      }
      if (ch === '[') {
        let end = i + 1
        while (end < s.length) {
          if (s[end] === '\\') end += 2
          else if (s[end] === ']') break
          else end++
        }
        if (end >= s.length) return null
        return { kind: 'class', raw: s.slice(i + 1, end), next: end + 1 }
      }
      if (ch === '.') return { kind: 'any', next: i + 1 }
      if (isRegexMeta(ch) || ch === '|' || ch === ')') return null
      return { kind: 'literal', char: ch, next: i + 1 }
    }
    function parseQuantifier(s, i) {
      const ch = s[i]
      if (ch === '*') return { min: 0, max: Infinity, next: i + 1 }
      if (ch === '+') return { min: 1, max: Infinity, next: i + 1 }
      if (ch === '?') return { min: 0, max: 1, next: i + 1 }
      if (ch === '{') {
        const q = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(i))
        if (!q) return null
        const min = Number(q[1])
        const max =
          q[2] === undefined ? min : q[2] === '' ? Infinity : Number(q[2])
        return { min, max, next: i + q[0].length }
      }
      return null
    }
    const MATCH_SAMPLES = [
      'a',
      'Z',
      'z',
      '0',
      '9',
      '_',
      ' ',
      '.',
      '-',
      ',',
      '?',
      '!',
      '@',
      '/',
      ':',
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      '\\',
      '"',
      "'",
      '+',
      '*',
      '$',
      '^',
      '|'
    ]
    function atomMatches(atom, ch) {
      if (atom.kind === 'any') return true
      if (atom.kind === 'literal') return atom.char === ch
      if (atom.kind === 'class') return charClassMatches(atom.raw, ch)
      if (atom.kind === 'shorthand') {
        if (atom.value === 'd') return /\d/.test(ch)
        if (atom.value === 'D') return !/\d/.test(ch)
        if (atom.value === 'w') return /\w/.test(ch)
        if (atom.value === 'W') return !/\w/.test(ch)
        if (atom.value === 's') return /\s/.test(ch)
        if (atom.value === 'S') return !/\s/.test(ch)
      }
      return false
    }
    function atomsOverlap(a, b) {
      return MATCH_SAMPLES.some(
        (ch) => atomMatches(a, ch) && atomMatches(b, ch)
      )
    }
    function hasInternalQuantifierOverlap(content) {
      const tokens = []
      for (let i = 0; i < content.length;) {
        const atom = parseAtom(content, i)
        if (!atom) return false
        i = atom.next
        const q = parseQuantifier(content, i)
        if (q) {
          i = q.next
          if (content[i] === '?') i++
        }
        tokens.push({ atom, quantifier: q })
      }
      for (let i = 0; i < tokens.length; i++) {
        const qi = tokens[i].quantifier
        if (!qi || qi.max <= 1) continue
        let optionalBetween = true
        for (let j = i + 1; j < tokens.length; j++) {
          const tj = tokens[j]
          if (tj.quantifier && tj.quantifier.max > 1) {
            if (optionalBetween && atomsOverlap(tokens[i].atom, tj.atom)) {
              return true
            }
          }
          const qj = tj.quantifier
          if (!qj || qj.min > 0) optionalBetween = false
          if (!optionalBetween && tj.quantifier && tj.quantifier.max > 1) {
            break
          }
        }
      }
      return false
    }
    function hasNestedQuantifier(pattern) {
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === '\\') {
          i++
          continue
        }
        if (pattern[i] === '[') {
          i++
          while (i < pattern.length) {
            if (pattern[i] === '\\') i += 2
            else if (pattern[i] === ']') break
            else i++
          }
          continue
        }
        if (pattern[i] !== '(') continue
        const close = findClosingParen(pattern, i)
        if (close < 0) continue
        const after = pattern.slice(close + 1)
        const outer = /^\s*([*+]|\{\d+,\})/.exec(after)
        if (!outer) continue
        const content = stripGroupPrefix(pattern.slice(i + 1, close))
        const alts = splitTopLevelAlternatives(content)
        if (hasOverlappingAlternatives(content)) return true
        if (alts.length > 1) {
          if (!alts.some((a) => hasInnerQuantifier(a))) continue
          if (
            alts.every(
              (a) =>
                (!hasInnerQuantifier(a) && !hasInternalQuantifierOverlap(a)) ||
                (hasSafeDelimiter(a) && !hasInternalQuantifierOverlap(a))
            )
          ) {
            continue
          }
          return true
        }
        if (hasInternalQuantifierOverlap(content)) return true
        if (!hasInnerQuantifier(content)) continue
        if (hasSafeDelimiter(content)) continue
        return true
      }
      return /\[[^\]\\]*\][+*]\s*[+*{]/.test(pattern)
    }
    function unwrapNode(node) {
      let cur = node
      while (
        cur &&
        (cur.type === 'TSAsExpression' ||
          cur.type === 'TSTypeAssertion' ||
          cur.type === 'TSNonNullExpression' ||
          cur.type === 'ParenthesizedExpression' ||
          cur.type === 'ChainExpression')
      ) {
        cur = cur.expression
      }
      return cur
    }
    function staticString(node) {
      node = unwrapNode(node)
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return node.value
      if (node?.type === 'TemplateLiteral') {
        let out = ''
        for (let i = 0; i < node.quasis.length; i++) {
          const q = node.quasis[i]
          out += q?.value?.cooked ?? q?.value?.raw ?? ''
          if (i < node.expressions.length) {
            const part = staticString(node.expressions[i])
            if (part === null) return null
            out += part
          }
        }
        return out
      }
      if (node?.type === 'BinaryExpression' && node.operator === '+') {
        const left = staticString(node.left)
        const right = staticString(node.right)
        return left !== null && right !== null ? left + right : null
      }
      return null
    }
    function literalPattern(node) {
      return staticString(node)
    }
    function boundVariableName(node) {
      let cur = node
      let parent = node.parent
      while (
        parent &&
        (parent.type === 'TSAsExpression' ||
          parent.type === 'TSTypeAssertion' ||
          parent.type === 'TSNonNullExpression' ||
          parent.type === 'ParenthesizedExpression')
      ) {
        cur = parent
        parent = parent.parent
      }
      if (
        parent?.type === 'VariableDeclarator' &&
        parent.init === cur &&
        parent.id?.type === 'Identifier'
      ) {
        return parent.id.name
      }
      if (
        parent?.type === 'AssignmentExpression' &&
        parent.right === cur &&
        parent.left?.type === 'Identifier'
      ) {
        return parent.left.name
      }
      return null
    }
    function memberName(node) {
      if (node?.type === 'Identifier') return node.name
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return node.value
      return null
    }
    function boundMemberName(node) {
      let cur = node
      let parent = node.parent
      while (
        parent &&
        (parent.type === 'TSAsExpression' ||
          parent.type === 'TSTypeAssertion' ||
          parent.type === 'TSNonNullExpression' ||
          parent.type === 'ParenthesizedExpression')
      ) {
        cur = parent
        parent = parent.parent
      }
      if (
        parent?.type === 'AssignmentExpression' &&
        parent.right === cur &&
        parent.left?.type === 'MemberExpression'
      ) {
        return memberName(parent.left.property)
      }
      if (
        parent?.type === 'Property' &&
        parent.value === cur &&
        parent.kind === 'init'
      ) {
        return memberName(parent.key)
      }
      return null
    }
    const regexVars = new Map()
    const pendingDefs = new Map()
    const memberRegexVars = new Map()
    const pendingMemberDefs = new Map()
    function recordPattern(node, pattern) {
      if (typeof pattern !== 'string' || !hasNestedQuantifier(pattern)) return
      const varName = boundVariableName(node)
      if (varName) {
        regexVars.set(varName, pattern)
        pendingDefs.set(varName, { node, used: false })
        return
      }
      const memName = boundMemberName(node)
      if (memName) {
        memberRegexVars.set(memName, pattern)
        pendingMemberDefs.set(memName, { node, used: false })
        return
      }
      context.report({ node, messageId: 'unsafeRegex' })
    }
    function markUsed(name, isMember) {
      const table = isMember ? pendingMemberDefs : pendingDefs
      const pending = table.get(name)
      if (pending) pending.used = true
    }
    function reportUsage(node, name, isMember) {
      const table = isMember ? memberRegexVars : regexVars
      if (!table.has(name)) return false
      markUsed(name, isMember)
      return true
    }
    function checkUsageExpr(node, expr) {
      let matched = false
      const visit = (n) => {
        if (matched || !n || typeof n !== 'object') return
        if (Array.isArray(n)) {
          for (const c of n) visit(c)
          return
        }
        if (n.type === 'Identifier') {
          if (reportUsage(node, n.name, false)) matched = true
          return
        }
        if (n.type === 'MemberExpression') {
          const prop = memberName(n.property)
          if (prop && reportUsage(node, prop, true)) {
            matched = true
            return
          }
          visit(n.object)
          return
        }
        if (
          n.type === 'CallExpression' ||
          n.type === 'NewExpression' ||
          n.type === 'FunctionExpression' ||
          n.type === 'ArrowFunctionExpression'
        ) {
          return
        }
        for (const key of Object.keys(n)) {
          if (key === 'parent' || key === 'range' || key === 'loc') continue
          visit(n[key])
        }
      }
      visit(expr)
      return matched
    }
    const USAGE_METHODS = new Set([
      'test',
      'exec',
      'match',
      'matchAll',
      'search',
      'split',
      'replace',
      'replaceAll'
    ])
    function memberProperty(node) {
      const prop = node?.callee?.property
      if (node?.callee?.type !== 'MemberExpression') return null
      if (prop?.type === 'Identifier') return prop.name
      if (prop?.type === 'Literal' && typeof prop.value === 'string')
        return prop.value
      return null
    }
    return {
      Literal(node) {
        if (node.regex) recordPattern(node, node.regex.pattern)
      },
      NewExpression(node) {
        if (
          node.callee?.type !== 'Identifier' ||
          node.callee.name !== 'RegExp'
        ) {
          return
        }
        const pattern = literalPattern(node.arguments?.[0])
        if (pattern !== null) recordPattern(node, pattern)
      },
      CallExpression(node) {
        const callee = node.callee
        if (callee?.type === 'Identifier' && callee.name === 'RegExp') {
          const pattern = literalPattern(node.arguments?.[0])
          if (pattern !== null) recordPattern(node, pattern)
          return
        }
        if (callee?.type !== 'MemberExpression') return
        const method = memberProperty(node)
        if (!method || !USAGE_METHODS.has(method)) return
        if (method === 'test' || method === 'exec') {
          if (checkUsageExpr(node, callee.object)) {
            context.report({ node, messageId: 'unsafeRegex' })
          }
          return
        }
        const arg0 = node.arguments?.[0]
        if (arg0 && checkUsageExpr(node, arg0)) {
          context.report({ node, messageId: 'unsafeRegex' })
        }
      },
      'Program:exit'() {
        for (const entry of pendingDefs.values()) {
          if (!entry.used) {
            context.report({ node: entry.node, messageId: 'unsafeRegex' })
          }
        }
        for (const entry of pendingMemberDefs.values()) {
          if (!entry.used) {
            context.report({ node: entry.node, messageId: 'unsafeRegex' })
          }
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-prototype-pollution-syntax.js
var no_prototype_pollution_syntax_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'high',
    typeRequirement: 'none',
    tags: ['cwe-1321', 'owasp-a08'],
    fixable: undefined,
    messages: {
      protoKey:
        'Writing to "__proto__"/"constructor.prototype" pollutes Object.prototype for every object; use Object.defineProperty or a Map. (no-prototype-pollution-syntax)'
    },
    docs: {
      description: '禁止通过字面量/计算键写 __proto__ 与 constructor.prototype',
      rationale:
        '对 __proto__ 或 constructor.prototype 的写入会污染全局对象原型，影响所有对象实例——原型污染攻击的语法面。合并函数的数据流面由 M2 taint 接管（◆）。',
      badExamples: [
        "obj['__proto__'] = payload",
        "ctor['constructor']['prototype'] = payload"
      ],
      goodExamples: [
        'Object.defineProperty(obj, key, { value })',
        'const bag = new Map()'
      ],
      falsePositives: [
        '与内置 no-proto 分工：内置管标识符访问（obj.__proto__），本条管字面量/计算键与合并面',
        '对象字面量 __proto__ 指向静态原型/null（如 __proto__: http.ServerResponse.prototype）仅设定新对象原型，不是污染（Express 30 例误报反哺）'
      ]
    }
  },
  create(context) {
    function report(node) {
      context.report({ node, messageId: 'protoKey' })
    }
    function isStaticPrototypeValue(value) {
      if (!value) return false
      if (value.type === 'Literal' && value.value === null) return true
      if (value.type === 'MemberExpression') {
        const prop =
          value.property?.type === 'Identifier'
            ? value.property.name
            : value.property?.value
        return prop === 'prototype'
      }
      return false
    }
    return {
      Property(node) {
        const key = node.key
        const isProtoKey =
          (key?.type === 'Literal' && key.value === '__proto__') ||
          (key?.type === 'Identifier' && key.name === '__proto__')
        if (
          isProtoKey &&
          node.kind === 'init' &&
          !isStaticPrototypeValue(node.value)
        ) {
          report(node)
        }
      },
      MemberExpression(node) {
        if (
          node.computed &&
          node.property?.type === 'Literal' &&
          node.property.value === '__proto__'
        ) {
          report(node)
          return
        }
        const propName =
          node.property?.type === 'Identifier'
            ? node.property.name
            : node.property?.value
        if (propName === 'prototype') {
          const obj = node.object
          if (obj?.type === 'MemberExpression') {
            const objProp =
              obj.property?.type === 'Identifier'
                ? obj.property.name
                : obj.property?.value
            if (objProp === 'constructor') report(node)
          }
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-child-process-nonliteral.js
var no_child_process_nonliteral_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-78', 'owasp-a03'],
    fixable: undefined,
    messages: {
      nonLiteralCommand:
        'child_process command is not a string literal: user-controlled input can enable command injection. (no-child-process-nonliteral)'
    },
    docs: {
      description:
        '禁止 child_process.exec/execSync 以及 shell:true 的 spawn/execFile 执行非字面量命令',
      rationale:
        '拼接用户输入进 shell 命令是命令注入的直接入口；固定命令 + 白名单参数校验，或用 execFile/spawn（不经 shell）。',
      badExamples: ['cp.exec(`ls ${userInput}`)', 'cp.exec(cmd)'],
      goodExamples: ["cp.exec('ls -la', cb)", 'cp.execFile("ls", ["-la"])'],
      falsePositives: [
        '命令确为白名单常量的场景可配 allow；标识符 exec 需来自 child_process 导入/require 绑定才报',
        'CJS 别名（const cp = require("child_process") / const { execSync: run } / const exec = require("child_process").exec）与 ESM 导入同等跟踪（SecBench 命令注入漏报反哺）',
        'spawn/spawnSync/execFile/execFileSync 未显式 shell:true 时不经过 shell（CVE 修复模式，不报）；显式 shell:true 且命令非字面量才报'
      ]
    }
  },
  create(context) {
    const EXEC_METHODS = new Set([
      'exec',
      'execSync',
      'spawn',
      'spawnSync',
      'execFile',
      'execFileSync'
    ])
    const CHILD_PROCESS_SOURCE = /^(?:node:)?child_process$/
    const moduleNames = new Set()
    const methodAliases = new Map()
    function unwrap(node) {
      let cur = node
      while (
        cur &&
        (cur.type === 'TSAsExpression' ||
          cur.type === 'TSTypeAssertion' ||
          cur.type === 'TSNonNullExpression' ||
          cur.type === 'ParenthesizedExpression' ||
          cur.type === 'ChainExpression')
      ) {
        cur = cur.expression
      }
      return cur
    }
    function propertyName(node) {
      if (node?.type === 'Identifier') return node.name
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return node.value
      return null
    }
    function isRequireChildProcess(node) {
      node = unwrap(node)
      return (
        node?.type === 'CallExpression' &&
        node.callee?.type === 'Identifier' &&
        node.callee.name === 'require' &&
        typeof node.arguments?.[0]?.value === 'string' &&
        CHILD_PROCESS_SOURCE.test(node.arguments[0].value)
      )
    }
    function isChildProcessObject(obj) {
      obj = unwrap(obj)
      if (!obj) return false
      if (obj.type === 'Identifier') {
        return moduleNames.has(obj.name) || /child_?process/i.test(obj.name)
      }
      if (obj.type === 'MemberExpression') {
        const prop = propertyName(obj.property)
        return prop !== null && /child_?process/i.test(prop)
      }
      if (obj.type === 'CallExpression') return isRequireChildProcess(obj)
      return false
    }
    function recordRequireBinding(id, init) {
      if (!id) return
      if (id.type === 'Identifier') {
        if (isRequireChildProcess(init)) {
          moduleNames.add(id.name)
          return
        }
        const initUnwrapped = unwrap(init)
        if (
          initUnwrapped?.type === 'Identifier' &&
          moduleNames.has(initUnwrapped.name)
        ) {
          moduleNames.add(id.name)
          return
        }
        if (initUnwrapped?.type === 'MemberExpression') {
          const method = propertyName(initUnwrapped.property)
          if (
            method &&
            EXEC_METHODS.has(method) &&
            (isChildProcessObject(initUnwrapped.object) ||
              isRequireChildProcess(initUnwrapped.object))
          ) {
            methodAliases.set(id.name, method)
          }
        }
        return
      }
      if (id.type === 'ObjectPattern' && isRequireChildProcess(init)) {
        for (const prop of id.properties ?? []) {
          const keyName = propertyName(prop.key) ?? propertyName(prop.value)
          const local =
            prop.value?.type === 'Identifier' ? prop.value.name : keyName
          if (keyName && local && EXEC_METHODS.has(keyName)) {
            methodAliases.set(local, keyName)
          }
        }
      }
    }
    function walk(node, visit) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) walk(child, visit)
        return
      }
      if (visit(node) === false) return
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        walk(node[key], visit)
      }
    }
    function isStaticString(node) {
      node = unwrap(node)
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return true
      if (node?.type === 'TemplateLiteral') return node.expressions.length === 0
      return false
    }
    function hasShellOption(args) {
      for (const arg of args.slice(1)) {
        if (arg?.type !== 'ObjectExpression') continue
        for (const prop of arg.properties ?? []) {
          if (prop.type !== 'Property') continue
          if (propertyName(prop.key) !== 'shell') continue
          const value = unwrap(prop.value)
          if (value?.type === 'Literal') {
            if (
              value.value === false ||
              value.value === null ||
              value.value === 0 ||
              value.value === ''
            ) {
              continue
            }
          }
          return true
        }
      }
      return false
    }
    function shouldReport(method, callNode) {
      if (method === 'exec' || method === 'execSync') return true
      return hasShellOption(callNode.arguments ?? [])
    }
    return {
      Program(node) {
        const text = context.sourceCode?.text
        if (typeof text === 'string' && !/child_?process/i.test(text)) {
          return
        }
        walk(node, (n) => {
          if (
            n.type === 'ImportDeclaration' &&
            typeof n.source?.value === 'string' &&
            CHILD_PROCESS_SOURCE.test(n.source.value)
          ) {
            for (const spec of n.specifiers ?? []) {
              const local = spec.local?.name
              if (!local) continue
              if (
                spec.type === 'ImportDefaultSpecifier' ||
                spec.type === 'ImportNamespaceSpecifier'
              ) {
                moduleNames.add(local)
              } else if (spec.type === 'ImportSpecifier') {
                const imported = propertyName(spec.imported)
                if (imported && EXEC_METHODS.has(imported)) {
                  methodAliases.set(local, imported)
                }
              }
            }
            return false
          }
          if (n.type === 'VariableDeclarator') {
            recordRequireBinding(n.id, n.init)
          }
          return true
        })
      },
      CallExpression(node) {
        const callee = node.callee
        if (!callee) return
        const arg0 = node.arguments?.[0]
        if (!arg0 || isStaticString(arg0)) return
        if (callee.type === 'MemberExpression') {
          const method = propertyName(callee.property)
          if (
            method &&
            EXEC_METHODS.has(method) &&
            isChildProcessObject(callee.object) &&
            shouldReport(method, node)
          ) {
            context.report({ node, messageId: 'nonLiteralCommand' })
          }
          return
        }
        if (callee.type === 'Identifier' && methodAliases.has(callee.name)) {
          const method = methodAliases.get(callee.name)
          if (method && shouldReport(method, node)) {
            context.report({ node, messageId: 'nonLiteralCommand' })
          }
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-non-literal-fs-filename.js
var no_non_literal_fs_filename_default = {
  meta: {
    category: 'security',
    severity: 'warning',
    confidence: 'low',
    typeRequirement: 'none',
    tags: ['cwe-22', 'owasp-a01'],
    fixable: undefined,
    messages: {
      nonLiteralPath:
        'fs path argument is non-literal: validate/normalize against a base directory to prevent path traversal. (no-non-literal-fs-filename)'
    },
    docs: {
      description: 'fs 文件 API 路径参数为非字面量时提示路径穿越风险',
      rationale:
        '用户可控路径未经规范化即可用 ../ 逃逸基目录。confidence=low：仅报告供复核，禁止进入 CI 门禁。',
      badExamples: [
        'fs.readFile(userPath, cb)',
        'fs.readFile(path.join(BASE, req.query.file), cb)',
        'fs.readFile(path.resolve(BASE, userInput), cb)'
      ],
      goodExamples: [
        'fs.readFile("config.json", cb)',
        'fs.readFile(path.join(BASE, path.basename(userInput)), cb)',
        'if (!target.startsWith(BASE + path.sep)) return; fs.readFile(target, cb)'
      ],
      falsePositives: [
        '命名启发（path/file/dir）与 fs 对象识别都很宽；low confidence 仅供人工复核',
        '未导出 helper 的路径参数不点名（如 readMdFile(filePath)）——参数来源在调用侧，语法级无法判定，跨模块审计归调用方/M2 taint（text-rpg 实测 11 条同型噪音，T1.19 #1 反哺转正）；ESM/CJS 导出函数的参数仍报',
        '仅认可可证安全的路径来源：纯静态字面量、path.basename 锚定、显式 containment 校验（startsWith(base + path.sep) / path.relative / isPathInside / allowPath / indexOf(root) 拒绝分支）、静态后缀 path.join/resolve；path.join/resolve(base, user)、单次 replace、process.cwd 拼接以及 safe*/cleanUrl 命名启发不再视为净化（SecBench path-traversal 19 例回归审计反哺）',
        '低置信度收窄（P0-1）：私有内部路径变量仅在请求/URL 来源、导出 API 或零参未知 helper 结果时报告，避免 BugsJS/语料内部配置路径噪音簇'
      ]
    }
  },
  create(context) {
    const FS_FUNCS = new Set([
      'readFile',
      'readFileSync',
      'writeFile',
      'writeFileSync',
      'appendFile',
      'appendFileSync',
      'unlink',
      'unlinkSync',
      'rm',
      'rmSync',
      'rmdir',
      'rmdirSync',
      'stat',
      'statSync',
      'lstat',
      'lstatSync',
      'readdir',
      'readdirSync',
      'access',
      'accessSync',
      'open',
      'openSync',
      'opendir',
      'opendirSync',
      'createReadStream',
      'createWriteStream',
      'copyFile',
      'copyFileSync',
      'cp',
      'cpSync',
      'rename',
      'renameSync',
      'mkdir',
      'mkdirSync',
      'mkdtemp',
      'mkdtempSync',
      'readlink',
      'readlinkSync',
      'realpath',
      'realpathSync',
      'truncate',
      'truncateSync',
      'chmod',
      'chmodSync',
      'chown',
      'chownSync',
      'utimes',
      'utimesSync',
      'watch',
      'watchFile'
    ])
    const fnStack = []
    const exportedNames = new Set()
    const varExprs = new Map()
    const collectParamNames = (params) => {
      const names = new Set()
      for (const p of params ?? []) {
        if (p?.type === 'Identifier') names.add(p.name)
        else if (
          p?.type === 'AssignmentPattern' &&
          p.left?.type === 'Identifier'
        )
          names.add(p.left.name)
        else if (p?.type === 'RestElement' && p.argument?.type === 'Identifier')
          names.add(p.argument.name)
      }
      return names
    }
    function unwrap(node) {
      let cur = node
      while (
        cur &&
        (cur.type === 'TSAsExpression' ||
          cur.type === 'TSTypeAssertion' ||
          cur.type === 'TSNonNullExpression' ||
          cur.type === 'ParenthesizedExpression' ||
          cur.type === 'ChainExpression')
      ) {
        cur = cur.expression
      }
      return cur
    }
    function propertyName(node) {
      if (node?.type === 'Identifier') return node.name
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return node.value
      return null
    }
    function isModuleExports(node) {
      node = unwrap(node)
      if (node?.type !== 'MemberExpression') return false
      return (
        node.object?.type === 'Identifier' &&
        node.object.name === 'module' &&
        propertyName(node.property) === 'exports'
      )
    }
    function isExportsObject(node) {
      return node?.type === 'Identifier' && node.name === 'exports'
    }
    function isCjsExportTarget(left) {
      left = unwrap(left)
      if (isModuleExports(left) || isExportsObject(left)) return true
      if (left?.type === 'MemberExpression') {
        return isModuleExports(left.object) || isExportsObject(left.object)
      }
      return false
    }
    function walk(node, visit) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) walk(child, visit)
        return
      }
      if (visit(node) === false) return
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        walk(node[key], visit)
      }
    }
    function containsIdentifier(node, name) {
      let found = false
      walk(node, (n) => {
        if (found) return false
        if (n.type === 'Identifier' && n.name === name) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    function containsNode(root, target) {
      let found = false
      walk(root, (n) => {
        if (found) return false
        if (n === target) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    function collectCjsExportedNames(programNode) {
      const visit = (node) => {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) {
          for (const child of node) visit(child)
          return
        }
        if (
          node.type === 'FunctionDeclaration' ||
          node.type === 'FunctionExpression' ||
          node.type === 'ArrowFunctionExpression'
        ) {
          return
        }
        if (
          node.type === 'AssignmentExpression' &&
          isCjsExportTarget(node.left)
        ) {
          const right = unwrap(node.right)
          if (right?.type === 'Identifier') {
            exportedNames.add(right.name)
          } else if (right?.type === 'ObjectExpression') {
            for (const prop of right.properties ?? []) {
              if (prop.type !== 'Property') continue
              const value = unwrap(prop.value)
              if (value?.type === 'Identifier') exportedNames.add(value.name)
            }
          }
          return
        }
        for (const key of Object.keys(node)) {
          if (key === 'parent' || key === 'range' || key === 'loc') continue
          visit(node[key])
        }
      }
      visit(programNode.body)
    }
    function isExported(node) {
      const ownName =
        node.id?.type === 'Identifier'
          ? node.id.name
          : node.parent?.type === 'VariableDeclarator' &&
              node.parent.id?.type === 'Identifier'
            ? node.parent.id.name
            : null
      if (ownName && exportedNames.has(ownName)) return true
      let cur = node.parent
      while (cur && cur.type !== 'Program') {
        if (
          cur.type === 'FunctionDeclaration' ||
          cur.type === 'FunctionExpression' ||
          cur.type === 'ArrowFunctionExpression'
        ) {
          return false
        }
        if (
          cur.type === 'ExportNamedDeclaration' ||
          cur.type === 'ExportDefaultDeclaration'
        ) {
          return true
        }
        if (
          cur.type === 'AssignmentExpression' &&
          isCjsExportTarget(cur.left)
        ) {
          return true
        }
        if (
          cur.type === 'VariableDeclarator' &&
          cur.id?.type === 'Identifier' &&
          exportedNames.has(cur.id.name)
        ) {
          return true
        }
        cur = cur.parent
      }
      return false
    }
    const enterFn = (node) => {
      fnStack.push({
        paramNames: collectParamNames(node.params),
        exported: isExported(node)
      })
    }
    const exitFn = () => fnStack.pop()
    const isParamOfPrivateFn = (arg0) => {
      if (arg0?.type !== 'Identifier') return false
      for (let i = fnStack.length - 1; i >= 0; i--) {
        const frame = fnStack[i]
        if (frame.paramNames.has(arg0.name)) return !frame.exported
      }
      return false
    }
    const REQUEST_TOKENS = new Set([
      'req',
      'request',
      'url',
      'uri',
      'pathname',
      'query',
      'params',
      'search',
      'href',
      'route',
      'argv'
    ])
    function isRequestLikeName(name) {
      if (typeof name !== 'string' || !name) return false
      const tokens = name
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
      return tokens.some((t) => REQUEST_TOKENS.has(t))
    }
    function isInsideExportedFunction() {
      return fnStack.some((f) => f.exported)
    }
    function hasOpaqueCallInitializer(arg0) {
      if (arg0?.type !== 'Identifier') return false
      let cur = varExprs.get(arg0.name)
      const seen = new Set()
      while (cur) {
        cur = unwrap(cur)
        if (cur?.type === 'AwaitExpression') {
          cur = unwrap(cur.argument)
        }
        if (cur?.type === 'Identifier') {
          if (seen.has(cur.name)) return false
          seen.add(cur.name)
          cur = varExprs.get(cur.name)
          continue
        }
        if (cur?.type !== 'CallExpression') return false
        if (
          cur.callee?.type === 'MemberExpression' &&
          isPathModuleObject(cur.callee.object)
        ) {
          return false
        }
        return (cur.arguments?.length ?? 0) === 0
      }
      return false
    }
    function expressionMentionsRequest(expr, seen = new Set()) {
      let found = false
      walk(expr, (n) => {
        if (found) return false
        if (n.type === 'Identifier') {
          if (isRequestLikeName(n.name)) {
            found = true
            return false
          }
          if (seen.has(n.name)) return false
          seen.add(n.name)
          const init = varExprs.get(n.name)
          if (init && expressionMentionsRequest(init, seen)) {
            found = true
            return false
          }
        }
        if (
          n.type === 'MemberExpression' &&
          n.property?.type === 'Identifier' &&
          isRequestLikeName(n.property.name)
        ) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    function isStaticStringExpr(expr) {
      expr = unwrap(expr)
      if (expr?.type === 'Literal' && typeof expr.value === 'string')
        return true
      if (expr?.type === 'TemplateLiteral' && expr.expressions.length === 0)
        return true
      return false
    }
    function isPathModuleObject(node) {
      return node?.type === 'Identifier' && /^path$/i.test(node.name)
    }
    function isPathMethodCall(expr, methods) {
      expr = unwrap(expr)
      if (expr?.type !== 'CallExpression') return false
      const callee = expr.callee
      if (callee?.type !== 'MemberExpression') return false
      if (!isPathModuleObject(callee.object)) return false
      const prop = propertyName(callee.property)
      return prop !== null && methods.test(prop)
    }
    function baseAllowsStaticSuffix(base, seen) {
      base = unwrap(base)
      if (!base) return false
      if (base.type === 'Identifier') {
        if (seen.has(base.name)) return false
        const init = varExprs.get(base.name)
        if (!init) return true
        const initUnwrapped = unwrap(init)
        if (
          initUnwrapped?.type === 'CallExpression' &&
          isPathMethodCall(initUnwrapped, /^(?:join|resolve|normalize)$/)
        ) {
          return isSafePathExpr(initUnwrapped, new Set(seen))
        }
        if (
          initUnwrapped?.type === 'BinaryExpression' ||
          initUnwrapped?.type === 'TemplateLiteral' ||
          initUnwrapped?.type === 'LogicalExpression' ||
          initUnwrapped?.type === 'ConditionalExpression'
        ) {
          return isSafePathExpr(initUnwrapped, new Set(seen))
        }
        return true
      }
      if (
        base.type === 'CallExpression' &&
        isPathMethodCall(base, /^(?:join|resolve|normalize)$/)
      ) {
        return isSafePathExpr(base, new Set(seen))
      }
      if (
        base.type === 'BinaryExpression' ||
        base.type === 'TemplateLiteral' ||
        base.type === 'LogicalExpression' ||
        base.type === 'ConditionalExpression'
      ) {
        return isSafePathExpr(base, new Set(seen))
      }
      return true
    }
    function isSafePathJoinOrResolve(expr, seen) {
      const args = expr.arguments ?? []
      if (args.length === 0) return false
      if (args.every((a) => isSafePathExpr(a, new Set(seen)))) return true
      if (args.length === 1) return false
      if (!baseAllowsStaticSuffix(args[0], seen)) return false
      return args
        .slice(1)
        .every((a) => isStaticStringExpr(a) || isSafePathExpr(a, new Set(seen)))
    }
    function isSafePathExpr(expr, seen = new Set()) {
      expr = unwrap(expr)
      if (!expr) return false
      if (expr.type === 'Literal' && typeof expr.value === 'string') return true
      if (expr.type === 'TemplateLiteral') {
        if (expr.expressions.length === 0) return true
        return expr.expressions.every((e) => isSafePathExpr(e, new Set(seen)))
      }
      if (expr.type === 'Identifier') {
        if (expr.name === '__dirname' || expr.name === '__filename') return true
        if (seen.has(expr.name)) return false
        seen.add(expr.name)
        const init = varExprs.get(expr.name)
        return init ? isSafePathExpr(init, seen) : false
      }
      if (expr.type === 'BinaryExpression' && expr.operator === '+') {
        return (
          isSafePathExpr(expr.left, new Set(seen)) &&
          isSafePathExpr(expr.right, new Set(seen))
        )
      }
      if (expr.type === 'LogicalExpression') {
        return (
          isSafePathExpr(expr.left, new Set(seen)) &&
          isSafePathExpr(expr.right, new Set(seen))
        )
      }
      if (expr.type === 'ConditionalExpression') {
        return (
          isSafePathExpr(expr.consequent, new Set(seen)) &&
          isSafePathExpr(expr.alternate, new Set(seen))
        )
      }
      if (expr.type === 'CallExpression') {
        const callee = expr.callee
        if (isPathMethodCall(expr, /^basename$/)) return true
        if (isPathMethodCall(expr, /^(?:join|resolve)$/)) {
          return isSafePathJoinOrResolve(expr, seen)
        }
        if (callee?.type === 'MemberExpression') {
          const prop = propertyName(callee.property)
          const objName =
            callee.object?.type === 'Identifier' ? callee.object.name : null
          if (objName === 'process' && prop === 'cwd') return true
          if (objName === 'os' && (prop === 'tmpdir' || prop === 'homedir'))
            return true
          if (objName === 'crypto' && prop === 'randomUUID') return true
          if (objName === 'Math' && prop === 'random') return true
          if (objName === 'Date' && prop === 'now') return true
          if (
            prop &&
            /^(?:slice|substring|substr|trim|replace|replaceAll|toLowerCase|toUpperCase)$/.test(
              prop
            )
          ) {
            return isSafePathExpr(callee.object, new Set(seen))
          }
        }
        return false
      }
      return false
    }
    function referencesPathName(expr, name, seen = new Set()) {
      expr = unwrap(expr)
      if (!expr) return false
      if (expr.type === 'Identifier') {
        if (expr.name === name) return true
        if (seen.has(expr.name)) return false
        seen.add(expr.name)
        const init = varExprs.get(expr.name)
        return init ? referencesPathName(init, name, seen) : false
      }
      if (expr.type === 'CallExpression') {
        if (
          expr.callee?.type === 'MemberExpression' &&
          /^(?:relative|resolve|join|normalize)$/.test(
            propertyName(expr.callee.property) ?? ''
          )
        ) {
          return (expr.arguments ?? []).some((a) =>
            referencesPathName(a, name, new Set(seen))
          )
        }
      }
      return false
    }
    function hasContainmentCheck(test, name) {
      let found = false
      walk(test, (n) => {
        if (found) return false
        if (
          n.type === 'CallExpression' &&
          n.callee?.type === 'MemberExpression' &&
          propertyName(n.callee.property) === 'startsWith' &&
          referencesPathName(n.callee.object, name)
        ) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    const GUARD_HELPER_NAME =
      /^(?:isPathInside|pathIsInside|isInside|isWithin|allowPath|isAllowed|isSafePath|containsPath|isContained|isPathSafe)$/i
    function hasGuardHelperCheck(test, name) {
      let found = false
      walk(test, (n) => {
        if (found) return false
        if (n.type !== 'CallExpression') return true
        let calleeName = null
        if (n.callee?.type === 'Identifier') calleeName = n.callee.name
        else if (
          n.callee?.type === 'MemberExpression' &&
          n.callee.property?.type === 'Identifier'
        ) {
          calleeName = n.callee.property.name
        }
        if (
          calleeName &&
          GUARD_HELPER_NAME.test(calleeName) &&
          (n.arguments ?? []).some((a) =>
            referencesPathName(a, name, new Set())
          )
        ) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    function hasEscapeStartsWithCheck(test, name) {
      let found = false
      walk(test, (n) => {
        if (found) return false
        if (
          n.type !== 'CallExpression' ||
          n.callee?.type !== 'MemberExpression' ||
          propertyName(n.callee.property) !== 'startsWith' ||
          !referencesPathName(n.callee.object, name)
        ) {
          return true
        }
        const arg = n.arguments?.[0]
        let hasDotDot = false
        walk(arg, (a) => {
          if (hasDotDot) return false
          if (
            a.type === 'Literal' &&
            typeof a.value === 'string' &&
            a.value.startsWith('..')
          ) {
            hasDotDot = true
            return false
          }
          return true
        })
        if (hasDotDot) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    function hasIndexPrefixGuard(test, name) {
      let found = false
      walk(test, (n) => {
        if (found) return false
        if (
          n.type !== 'BinaryExpression' ||
          !['!==', '!='].includes(n.operator)
        ) {
          return true
        }
        const isIndexCall = (e) =>
          e?.type === 'CallExpression' &&
          e.callee?.type === 'MemberExpression' &&
          propertyName(e.callee.property) === 'indexOf' &&
          referencesPathName(e.callee.object, name)
        const isZero = (e) => e?.type === 'Literal' && e.value === 0
        if (
          (isIndexCall(n.left) && isZero(n.right)) ||
          (isZero(n.left) && isIndexCall(n.right))
        ) {
          found = true
          return false
        }
        return true
      })
      return found
    }
    function isRejectStatement(stmt) {
      if (!stmt) return false
      if (
        stmt.type === 'ReturnStatement' ||
        stmt.type === 'ThrowStatement' ||
        stmt.type === 'ContinueStatement' ||
        stmt.type === 'BreakStatement'
      ) {
        return true
      }
      if (stmt.type === 'BlockStatement') {
        let found = false
        walk(stmt.body, (n) => {
          if (found) return false
          if (
            n.type === 'ReturnStatement' ||
            n.type === 'ThrowStatement' ||
            n.type === 'ContinueStatement' ||
            n.type === 'BreakStatement'
          ) {
            found = true
            return false
          }
          if (
            n.type === 'FunctionDeclaration' ||
            n.type === 'FunctionExpression' ||
            n.type === 'ArrowFunctionExpression'
          ) {
            return false
          }
          return true
        })
        return found
      }
      return false
    }
    function findEnclosingScopes(node) {
      const scopes = []
      let cur = node.parent
      while (cur) {
        if (
          cur.type === 'FunctionDeclaration' ||
          cur.type === 'FunctionExpression' ||
          cur.type === 'ArrowFunctionExpression' ||
          cur.type === 'Program'
        ) {
          scopes.push(cur)
        }
        cur = cur.parent
      }
      return scopes
    }
    function isGuardedPathVariable(name, callNode) {
      const scopes = findEnclosingScopes(callNode)
      if (scopes.length === 0) return false
      const bodies = scopes
        .map((scope) =>
          scope.type === 'Program'
            ? scope.body
            : scope.body?.type === 'BlockStatement'
              ? scope.body.body
              : null
        )
        .filter((b) => Array.isArray(b))
      if (bodies.length === 0) return false
      const names = new Set([name])
      let alias = varExprs.get(name)
      for (let depth = 0; alias && depth < 4; depth++) {
        alias = unwrap(alias)
        if (alias?.type !== 'Identifier') break
        if (names.has(alias.name)) break
        names.add(alias.name)
        alias = varExprs.get(alias.name)
      }
      let guarded = false
      const visit = (node, scope) => {
        if (guarded || !node || typeof node !== 'object') return
        if (Array.isArray(node)) {
          for (const child of node) visit(child, scope)
          return
        }
        if (
          node !== scope &&
          (node.type === 'FunctionDeclaration' ||
            node.type === 'FunctionExpression' ||
            node.type === 'ArrowFunctionExpression')
        ) {
          return
        }
        if (node.type === 'IfStatement') {
          if (
            Array.isArray(node.range) &&
            Array.isArray(callNode.range) &&
            node.range[0] > callNode.range[0]
          ) {
            return
          }
          const negated =
            node.test?.type === 'UnaryExpression' && node.test.operator === '!'
          const callInConsequent = containsNode(node.consequent, callNode)
          for (const gname of names) {
            const startsWithCheck = hasContainmentCheck(node.test, gname)
            const helperCheck = hasGuardHelperCheck(node.test, gname)
            if (
              !negated &&
              callInConsequent &&
              (startsWithCheck || helperCheck)
            ) {
              guarded = true
              return
            }
            if (!callInConsequent && isRejectStatement(node.consequent)) {
              if (negated && (startsWithCheck || helperCheck)) {
                guarded = true
                return
              }
              if (
                !negated &&
                (hasEscapeStartsWithCheck(node.test, gname) ||
                  hasIndexPrefixGuard(node.test, gname))
              ) {
                guarded = true
                return
              }
            }
          }
        }
        for (const key of Object.keys(node)) {
          if (key === 'parent' || key === 'range' || key === 'loc') continue
          visit(node[key], scope)
        }
      }
      for (let i = 0; i < scopes.length; i++) {
        if (guarded) break
        visit(bodies[i], scopes[i])
      }
      return guarded
    }
    function isDirectPathJoinResolve(expr) {
      return isPathMethodCall(expr, /^(?:join|resolve)$/)
    }
    return {
      Program(node) {
        const text = context.sourceCode?.text
        if (typeof text === 'string' && !text.includes('exports')) return
        collectCjsExportedNames(node)
      },
      VariableDeclarator(node) {
        if (node.id?.type === 'Identifier' && node.init) {
          varExprs.set(node.id.name, node.init)
        }
      },
      AssignmentExpression(node) {
        if (
          node.operator === '=' &&
          node.left?.type === 'Identifier' &&
          node.right
        ) {
          const right = node.right
          const selfRef = containsIdentifier(right, node.left.name)
          const isSelfTransformCall =
            right?.type === 'CallExpression' &&
            right.callee?.type === 'MemberExpression'
          if (selfRef && isSelfTransformCall) return
          varExprs.set(node.left.name, right)
        }
      },
      FunctionDeclaration: enterFn,
      'FunctionDeclaration:exit': exitFn,
      FunctionExpression: enterFn,
      'FunctionExpression:exit': exitFn,
      ArrowFunctionExpression: enterFn,
      'ArrowFunctionExpression:exit': exitFn,
      CallExpression(node) {
        const callee = node.callee
        if (callee?.type !== 'MemberExpression') return
        if (
          callee.property?.type !== 'Identifier' ||
          !FS_FUNCS.has(callee.property.name)
        )
          return
        const obj = callee.object
        const objName =
          obj?.type === 'Identifier'
            ? obj.name
            : obj?.object?.type === 'Identifier'
              ? obj.object.name
              : null
        if (!objName || !/^fs/i.test(objName)) return
        const arg0 = node.arguments?.[0]
        if (!arg0) return
        if (arg0.type === 'Literal' && typeof arg0.value === 'string') return
        if (arg0.type === 'TemplateLiteral' && arg0.expressions.length === 0)
          return
        if (arg0.type !== 'Identifier') {
          if (
            isDirectPathJoinResolve(arg0) &&
            !isSafePathExpr(arg0) &&
            (expressionMentionsRequest(arg0) || isInsideExportedFunction())
          ) {
            context.report({ node, messageId: 'nonLiteralPath' })
          }
          return
        }
        if (!/path|file|dir/i.test(arg0.name)) return
        if (isParamOfPrivateFn(arg0)) return
        if (isGuardedPathVariable(arg0.name, node)) return
        if (isSafePathExpr(arg0)) return
        if (
          !expressionMentionsRequest(arg0) &&
          !isInsideExportedFunction() &&
          !hasOpaqueCallInitializer(arg0)
        ) {
          return
        }
        context.report({ node, messageId: 'nonLiteralPath' })
      }
    }
  }
}

// packages/rules-core/src/rules/no-non-literal-require.js
var no_non_literal_require_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'high',
    typeRequirement: 'none',
    tags: ['cwe-94', 'owasp-a03'],
    fixable: undefined,
    messages: {
      nonLiteralRequire:
        'Module specifier is not a string literal: dynamic require/import can load arbitrary code. (no-non-literal-require)'
    },
    docs: {
      description: '禁止 require()/import() 的模块说明符为非字面量',
      rationale:
        '动态模块说明符让加载的代码不可审计，攻击者可借路径拼接加载恶意模块；动态装配场景应使用显式映射表。',
      badExamples: ['require(moduleName)', 'await import(specifier)'],
      goodExamples: ["require('node:fs')", "await import('./config.json')"],
      falsePositives: [
        '构建器统计的动态导入（如 import.meta.glob）属构建期面，不在此检测'
      ]
    }
  },
  create(context) {
    function isStatic(node) {
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return true
      if (node?.type === 'TemplateLiteral') return node.expressions.length === 0
      return false
    }
    return {
      CallExpression(node) {
        if (
          node.callee?.type !== 'Identifier' ||
          node.callee.name !== 'require'
        )
          return
        const arg0 = node.arguments?.[0]
        if (arg0 && !isStatic(arg0)) {
          context.report({ node, messageId: 'nonLiteralRequire' })
        }
      },
      ImportExpression(node) {
        if (node.source && !isStatic(node.source)) {
          context.report({ node, messageId: 'nonLiteralRequire' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-weak-hash.js
var no_weak_hash_default = {
  meta: {
    category: 'security',
    severity: 'warning',
    confidence: 'high',
    typeRequirement: 'none',
    tags: ['cwe-327', 'owasp-a02'],
    fixable: undefined,
    messages: {
      weakHash:
        '"{{algo}}" is a broken hash algorithm: use SHA-256+ or a password-specific KDF. (no-weak-hash)'
    },
    docs: {
      description: '禁止 MD5/SHA1 哈希（crypto.createHash 字面量参数）',
      rationale:
        'MD5/SHA1 已被证实存在碰撞攻击，用于完整性/签名场景不再安全；密码存储应用 bcrypt/argon2 等 KDF。',
      badExamples: ["crypto.createHash('md5')"],
      goodExamples: ["crypto.createHash('sha256')"],
      falsePositives: [
        '非安全场景（缓存键/分片）可配 allow；算法为变量时保守不报'
      ]
    }
  },
  create(context) {
    const WEAK = new Set(['md5', 'sha1'])
    return {
      CallExpression(node) {
        const callee = node.callee
        if (
          callee?.type !== 'MemberExpression' ||
          callee.property?.name !== 'createHash'
        )
          return
        const arg0 = node.arguments?.[0]
        if (arg0?.type !== 'Literal' || typeof arg0.value !== 'string') return
        const algo = arg0.value.toLowerCase()
        if (WEAK.has(algo)) {
          context.report({ node, messageId: 'weakHash', data: { algo } })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-math-random-secret.js
var no_math_random_secret_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-338', 'owasp-a02'],
    fixable: undefined,
    messages: {
      mathRandomUsage:
        '"{{name}}" is seeded with Math.random(): it is not cryptographically secure. Use crypto.randomUUID()/getRandomValues. (no-math-random-secret)'
    },
    docs: {
      description:
        '禁止 Math.random 赋值给敏感命名标识符（token/secret/otp/salt 等）',
      rationale:
        'Math.random 是可预测的伪随机数，用于凭证/令牌生成等于可猜测。限定同语句赋值以维持 none 检测层；跨语句追踪属 local（M2）。',
      badExamples: [
        'const token = Math.random()',
        'session.nonce = Math.random()'
      ],
      goodExamples: ['const token = crypto.randomUUID()'],
      falsePositives: [
        '命名启发会漏掉无关命名；确需随机浮点的非安全场景可行内 ignore'
      ]
    }
  },
  create(context) {
    const SECRET_NAME =
      /(token|secret|otp|salt|nonce|api[_-]?key|apikey|password|passwd)/i
    function isMathRandom(node) {
      return (
        node?.type === 'CallExpression' &&
        node.callee?.type === 'MemberExpression' &&
        node.callee.object?.type === 'Identifier' &&
        node.callee.object.name === 'Math' &&
        node.callee.property?.name === 'random'
      )
    }
    function containsMathRandom(node) {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node))
        return node.some((child) => containsMathRandom(child))
      if (isMathRandom(node)) return true
      for (const key of Object.keys(node)) {
        if (key === 'parent' || key === 'range' || key === 'loc') continue
        if (containsMathRandom(node[key])) return true
      }
      return false
    }
    return {
      VariableDeclarator(node) {
        if (
          node.id?.type === 'Identifier' &&
          SECRET_NAME.test(node.id.name) &&
          containsMathRandom(node.init)
        ) {
          context.report({
            node,
            messageId: 'mathRandomUsage',
            data: { name: node.id.name }
          })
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
        if (name && SECRET_NAME.test(name) && containsMathRandom(node.right)) {
          context.report({
            node,
            messageId: 'mathRandomUsage',
            data: { name }
          })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-sensitive-storage.js
var no_sensitive_storage_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-312', 'owasp-a02'],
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
      sensitiveStorage:
        'Storing sensitive data ("{{key}}") in Web Storage exposes it to XSS; use HttpOnly cookies. (no-sensitive-storage)'
    },
    docs: {
      description: '禁止向 localStorage/sessionStorage 写入凭证命名键',
      rationale:
        'Web Storage 可被任意同源脚本读取，XSS 一次即全丢；凭证应走 HttpOnly Cookie。',
      badExamples: ["localStorage.setItem('token', jwt)"],
      goodExamples: ['localStorage.setItem("ui-theme", theme)'],
      falsePositives: [
        '非凭证语义的同名键（如 tokenType）可改命名或行内 ignore',
        "测试文件（*.test.* / *.spec.* / test(s)/ / __tests__/）默认豁免，options 传 { testFiles: 'report' } 恢复报告"
      ]
    }
  },
  create(context) {
    const opts = Array.isArray(context.options)
      ? (context.options[0] ?? {})
      : (context.options ?? {})
    const policy = opts.testFiles ?? 'exempt'
    const testFile = isTestFile(context.filename)
    if (testFile && policy === 'exempt') return {}
    const SENSITIVE_KEY =
      /(token|secret|jwt|credential|password|passwd|refresh[_-]?token)/i
    return {
      CallExpression(node) {
        const callee = node.callee
        if (
          callee?.type !== 'MemberExpression' ||
          callee.property?.name !== 'setItem'
        )
          return
        const obj = callee.object
        if (
          obj?.type !== 'Identifier' ||
          !/^(local|session)Storage$/.test(obj.name)
        )
          return
        const keyArg = node.arguments?.[0]
        let keyName = null
        if (keyArg?.type === 'Literal' && typeof keyArg.value === 'string')
          keyName = keyArg.value
        else if (keyArg?.type === 'Identifier') keyName = keyArg.name
        if (keyName && SENSITIVE_KEY.test(keyName)) {
          context.report({
            node,
            messageId: 'sensitiveStorage',
            data: { key: keyName }
          })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-innerhtml-assignment.js
var no_innerhtml_assignment_default = {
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
    const SAFE_CALL =
      /(?:^|[_$])(?:sanitize|sanitizeHtml|escape|escapeHtml|purify|renderMarkdown|renderSafe|safeHtml|toSafeHtml)$/i
    const STATIC_CONST_NAME = /^[A-Z][A-Z0-9_]*$/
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

// packages/rules-core/src/rules/no-sql-concat.js
var no_sql_concat_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-89', 'owasp-a03'],
    fixable: undefined,
    messages: {
      sqlConcat:
        'SQL built by string interpolation/concatenation enables injection; use parameterized queries (?, $1, :name). (no-sql-concat)'
    },
    docs: {
      description: '禁止模板插值/字符串拼接构造 SQL 语句',
      rationale:
        'SQL 语句内插用户输入即注入面；应使用参数化查询。检测特征：模板串以 SELECT/INSERT/UPDATE/DELETE 开头且含插值，或 SQL 字面量与非字面量拼接。',
      badExamples: [
        '`SELECT * FROM users WHERE id = ${id}`',
        "'SELECT ... WHERE name = ' + name"
      ],
      goodExamples: ["db.query('SELECT * FROM users WHERE id = ?', [id])"],
      falsePositives: [
        '以 SQL 关键词开头但非 SQL 的文案拼接（命名避让）',
        '参数化查询构建器：模板只插值固定 SQL 片段/数值索引/$n 占位符（局部 map/join/辅助函数/常量推导且不插入外部字符串值）→ 不报（anzai buildKeywordQuery 误报反哺）'
      ]
    }
  },
  create(context) {
    const SQL_START = /^\s*(select|insert|update|delete)\b/i
    const MAX_DEPTH = 40
    const isFunctionNode = (n) =>
      n &&
      (n.type === 'FunctionDeclaration' ||
        n.type === 'FunctionExpression' ||
        n.type === 'ArrowFunctionExpression')
    const putDecl = (map, name, value) => {
      if (!name) return
      if (map.has(name)) map.set(name, null)
      else map.set(name, value)
    }
    const collectStmt = (stmt, map) => {
      if (!stmt) return
      switch (stmt.type) {
        case 'VariableDeclaration':
          for (const d of stmt.declarations ?? []) {
            if (d.id?.type === 'Identifier')
              putDecl(map, d.id.name, d.init ?? null)
          }
          break
        case 'FunctionDeclaration':
          if (stmt.id?.type === 'Identifier') putDecl(map, stmt.id.name, stmt)
          break
        case 'ExportNamedDeclaration':
        case 'ExportDefaultDeclaration':
          if (stmt.declaration) collectStmt(stmt.declaration, map)
          break
        case 'BlockStatement':
          for (const child of stmt.body ?? []) collectStmt(child, map)
          break
        case 'IfStatement':
          collectStmt(stmt.consequent, map)
          collectStmt(stmt.alternate, map)
          break
        case 'ForStatement':
          if (stmt.init?.type === 'VariableDeclaration')
            collectStmt(stmt.init, map)
          collectStmt(stmt.body, map)
          break
        case 'ForOfStatement':
        case 'ForInStatement':
          collectStmt(stmt.body, map)
          break
        case 'WhileStatement':
        case 'DoWhileStatement':
          collectStmt(stmt.body, map)
          break
        case 'TryStatement':
          collectStmt(stmt.block, map)
          if (stmt.handler) collectStmt(stmt.handler.body, map)
          collectStmt(stmt.finalizer, map)
          break
        case 'SwitchStatement':
          for (const c of stmt.cases ?? []) {
            for (const child of c.consequent ?? []) collectStmt(child, map)
          }
          break
        case 'LabeledStatement':
          collectStmt(stmt.body, map)
          break
        default:
          break
      }
    }
    const buildScopes = (node) => {
      const scopes = []
      let cur = node.parent
      while (cur) {
        if (cur.type === 'Program' || isFunctionNode(cur)) {
          const map = new Map()
          if (cur.type === 'Program') {
            for (const stmt of cur.body ?? []) collectStmt(stmt, map)
          } else if (cur.body?.type === 'BlockStatement') {
            for (const stmt of cur.body.body ?? []) collectStmt(stmt, map)
          }
          scopes.push(map)
        }
        cur = cur.parent
      }
      return scopes
    }
    const lookupIdentifier = (name, scopes) => {
      for (const scope of scopes) {
        if (scope.has(name)) return { found: true, value: scope.get(name) }
      }
      return { found: false, value: null }
    }
    const resolveCallable = (node, scopes) => {
      if (!node) return null
      if (isFunctionNode(node)) return node
      if (node.type === 'Identifier') {
        const found = lookupIdentifier(node.name, scopes)
        if (found.found && isFunctionNode(found.value)) return found.value
      }
      return null
    }
    const evalFunctionBody = (fn, scopes, bindings, depth) => {
      if (!fn || depth > MAX_DEPTH) return false
      const body = fn.body
      if (!body) return false
      if (body.type !== 'BlockStatement') {
        return isSafeExpression(body, scopes, bindings, depth + 1)
      }
      const stmts = body.body ?? []
      if (stmts.length !== 1 || stmts[0].type !== 'ReturnStatement')
        return false
      return stmts[0].argument
        ? isSafeExpression(stmts[0].argument, scopes, bindings, depth + 1)
        : false
    }
    const isSafeCall = (node, scopes, bindings, depth) => {
      const callee = node.callee
      if (!callee) return false
      if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property?.type === 'Identifier'
      ) {
        const prop = callee.property.name
        if (prop === 'map') {
          const fn = resolveCallable(node.arguments?.[0], scopes)
          if (!fn) return false
          const params = fn.params ?? []
          const cbBindings = new Map()
          for (let i = 0; i < params.length; i++) {
            const p = params[i]
            if (p?.type !== 'Identifier') return false
            cbBindings.set(p.name, i === 1)
          }
          return evalFunctionBody(fn, scopes, cbBindings, depth + 1)
        }
        if (prop === 'join') {
          if (!isSafeExpression(callee.object, scopes, bindings, depth + 1))
            return false
          const sep = node.arguments?.[0]
          return sep ? isSafeExpression(sep, scopes, bindings, depth + 1) : true
        }
        return false
      }
      if (callee.type === 'Identifier') {
        const fn = resolveCallable(callee, scopes)
        if (!fn) return false
        const args = node.arguments ?? []
        const params = fn.params ?? []
        if (params.length !== args.length) return false
        const fnBindings = new Map()
        for (let i = 0; i < params.length; i++) {
          const p = params[i]
          if (p?.type !== 'Identifier') return false
          fnBindings.set(
            p.name,
            isSafeExpression(args[i], scopes, bindings, depth + 1)
          )
        }
        return evalFunctionBody(fn, scopes, fnBindings, depth + 1)
      }
      return false
    }
    function isSafeExpression(expr, scopes, bindings, depth) {
      if (!expr || depth > MAX_DEPTH) return false
      switch (expr.type) {
        case 'Literal':
          return true
        case 'TemplateLiteral':
          return (expr.expressions ?? []).every((e) =>
            isSafeExpression(e, scopes, bindings, depth + 1)
          )
        case 'BinaryExpression':
          return (
            ['+', '-', '*', '/', '%', '**'].includes(expr.operator) &&
            isSafeExpression(expr.left, scopes, bindings, depth + 1) &&
            isSafeExpression(expr.right, scopes, bindings, depth + 1)
          )
        case 'UnaryExpression':
          return (
            ['+', '-', '~', '!', 'void'].includes(expr.operator) &&
            isSafeExpression(expr.argument, scopes, bindings, depth + 1)
          )
        case 'MemberExpression':
          return (
            !expr.computed &&
            expr.property?.type === 'Identifier' &&
            expr.property.name === 'length'
          )
        case 'ConditionalExpression':
          return (
            isSafeExpression(expr.consequent, scopes, bindings, depth + 1) &&
            isSafeExpression(expr.alternate, scopes, bindings, depth + 1)
          )
        case 'LogicalExpression':
          return (
            isSafeExpression(expr.left, scopes, bindings, depth + 1) &&
            isSafeExpression(expr.right, scopes, bindings, depth + 1)
          )
        case 'ChainExpression':
          return isSafeExpression(expr.expression, scopes, bindings, depth + 1)
        case 'Identifier': {
          if (expr.name === 'undefined') return true
          if (bindings?.has(expr.name)) return bindings.get(expr.name) === true
          const found = lookupIdentifier(expr.name, scopes)
          if (!found.found || !found.value) return false
          return isSafeExpression(found.value, scopes, bindings, depth + 1)
        }
        case 'CallExpression':
          return isSafeCall(expr, scopes, bindings, depth + 1)
        default:
          return false
      }
    }
    function isSafeSqlTemplate(node) {
      const scopes = buildScopes(node)
      return (node.expressions ?? []).every((e) =>
        isSafeExpression(e, scopes, new Map(), 0)
      )
    }
    return {
      TemplateLiteral(node) {
        if (node.expressions.length === 0) return
        const head = node.quasis?.[0]?.value?.raw ?? ''
        if (SQL_START.test(head) && !isSafeSqlTemplate(node)) {
          context.report({ node, messageId: 'sqlConcat' })
        }
      },
      BinaryExpression(node) {
        if (node.operator !== '+') return
        const left = node.left
        if (
          left?.type === 'Literal' &&
          typeof left.value === 'string' &&
          SQL_START.test(left.value)
        ) {
          if (node.right?.type !== 'Literal') {
            context.report({ node, messageId: 'sqlConcat' })
          }
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-cors-wildcard.js
var no_cors_wildcard_default = {
  meta: {
    category: 'security',
    severity: 'warning',
    confidence: 'high',
    typeRequirement: 'none',
    tags: ['cwe-942', 'owasp-a05'],
    fixable: undefined,
    messages: {
      corsWildcard:
        'CORS policy allows any origin ("*" / reflect-all): restrict to an explicit origin allowlist. (no-cors-wildcard)'
    },
    docs: {
      description:
        '禁止 CORS 通配来源（Access-Control-Allow-Origin: * 或 cors origin:true）',
      rationale:
        '通配/反射任意来源使跨站请求可携带凭证读取响应，扩大 XSS/CSRF 影响面；应配置显式白名单。',
      badExamples: [
        "res.setHeader('Access-Control-Allow-Origin', '*')",
        'cors({ origin: true })'
      ],
      goodExamples: [
        "res.setHeader('Access-Control-Allow-Origin', 'https://app.example.com')"
      ],
      falsePositives: ['纯公开只读 API 的通配可配 allow']
    }
  },
  create(context) {
    const HEADER = 'access-control-allow-origin'
    return {
      CallExpression(node) {
        const callee = node.callee
        if (
          callee?.type === 'MemberExpression' &&
          callee.property?.type === 'Identifier' &&
          callee.property.name === 'setHeader'
        ) {
          const name = node.arguments?.[0]
          const value = node.arguments?.[1]
          if (
            name?.type === 'Literal' &&
            typeof name.value === 'string' &&
            name.value.toLowerCase() === HEADER
          ) {
            if (value?.type === 'Literal' && value.value === '*') {
              context.report({ node, messageId: 'corsWildcard' })
            }
          }
          return
        }
        const corsName =
          callee?.type === 'Identifier'
            ? callee.name
            : callee?.type === 'MemberExpression'
              ? callee.property?.name
              : null
        if (corsName === 'cors') {
          const arg0 = node.arguments?.[0]
          if (arg0?.type === 'ObjectExpression') {
            for (const prop of arg0.properties ?? []) {
              const key =
                prop.key?.type === 'Identifier'
                  ? prop.key.name
                  : prop.key?.value
              if (key !== 'origin') continue
              const v = prop.value
              if (
                (v?.type === 'Literal' && v.value === '*') ||
                (v?.type === 'Literal' && v.value === true)
              ) {
                context.report({ node, messageId: 'corsWildcard' })
              }
            }
          }
        }
      },
      Property(node) {
        const key =
          node.key?.type === 'Literal' ? node.key.value : node.key?.name
        if (
          typeof key === 'string' &&
          key.toLowerCase() === HEADER &&
          node.value?.type === 'Literal' &&
          node.value.value === '*'
        ) {
          context.report({ node, messageId: 'corsWildcard' })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-vm-dynamic-code.js
var no_vm_dynamic_code_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-94', 'owasp-a03'],
    fixable: undefined,
    messages: {
      vmDynamicCode:
        '"{{name}}" executes a non-literal script: arbitrary code execution risk. (no-vm-dynamic-code)'
    },
    docs: {
      description: '禁止 vm.runInContext 系执行非字面量脚本',
      rationale:
        '动态脚本执行 = 任意代码执行；new Function 已由映射清单 no-new-func 覆盖，本条管 vm 模块的 run 系列。',
      badExamples: ['vm.runInContext(userCode, ctx)'],
      goodExamples: ["vm.runInContext('1 + 1', ctx)"],
      falsePositives: ['沙箱内运行可信静态脚本的场景可配 allow']
    }
  },
  create(context) {
    const RUN_METHODS = new Set([
      'runInContext',
      'runInNewContext',
      'runInThisContext'
    ])
    function isVmObject(obj) {
      if (obj?.type === 'Identifier')
        return /vm$/i.test(obj.name) || obj.name === 'nodeVm'
      if (
        obj?.type === 'CallExpression' &&
        obj.callee?.type === 'Identifier' &&
        obj.callee.name === 'require'
      ) {
        return /(^|[:/])vm$/.test(String(obj.arguments?.[0]?.value ?? ''))
      }
      return false
    }
    return {
      CallExpression(node) {
        const callee = node.callee
        if (callee?.type !== 'MemberExpression') return
        if (
          callee.property?.type !== 'Identifier' ||
          !RUN_METHODS.has(callee.property.name)
        )
          return
        if (!isVmObject(callee.object)) return
        const arg0 = node.arguments?.[0]
        if (arg0?.type === 'Literal' && typeof arg0.value === 'string') return
        if (arg0?.type === 'TemplateLiteral' && arg0.expressions.length === 0)
          return
        context.report({
          node,
          messageId: 'vmDynamicCode',
          data: { name: callee.property.name }
        })
      }
    }
  }
}

// packages/rules-core/src/rules/no-insecure-cookie.js
var no_insecure_cookie_default = {
  meta: {
    category: 'security',
    severity: 'warning',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-614', 'cwe-1004', 'owasp-a05'],
    fixable: undefined,
    messages: {
      insecureCookie:
        'Cookie is set without HttpOnly/Secure: it is readable by scripts and sent over plain HTTP. (no-insecure-cookie)'
    },
    docs: {
      description: 'Set-Cookie 缺少 HttpOnly/Secure 标志',
      rationale:
        '缺 HttpOnly 可被脚本读取（XSS 窃取会话），缺 Secure 会经明文传输。与内置 unicorn/no-document-cookie 分工：内置管 document.cookie 赋值，本条管 Set-Cookie 字符串与框架 cookie 选项。',
      badExamples: [
        "res.setHeader('Set-Cookie', 'sid=1; Path=/')",
        "res.cookie('sid', id)"
      ],
      goodExamples: [
        "res.setHeader('Set-Cookie', 'sid=1; HttpOnly; Secure')",
        "res.cookie('sid', id, { httpOnly: true, secure: true })"
      ],
      falsePositives: [
        '非会话类 cookie（统计）可配 allow；非 express 系框架选项面逐步扩展',
        '仅对 res/response/reply/ctx 等响应对象上的 .cookie(...) 生效：Express clearCookie 内部 this.cookie 与任意 store.cookie 不触发（BugsJS 16 例误报反哺）'
      ]
    }
  },
  create(context) {
    function isResponseLikeObject(obj) {
      if (obj?.type === 'ThisExpression') return false
      const name =
        obj?.type === 'Identifier'
          ? obj.name
          : obj?.type === 'MemberExpression' &&
              obj.property?.type === 'Identifier'
            ? obj.property.name
            : null
      if (!name) return false
      return (
        /^(?:res|response|reply|ctx|context)$/i.test(name) ||
        /(?:Res|Response)$/.test(name)
      )
    }
    return {
      CallExpression(node) {
        const callee = node.callee
        if (
          callee?.type !== 'MemberExpression' ||
          callee.property?.type !== 'Identifier'
        )
          return
        if (callee.property.name === 'setHeader') {
          const name = node.arguments?.[0]
          const value = node.arguments?.[1]
          if (
            name?.type === 'Literal' &&
            /set-cookie/i.test(String(name.value))
          ) {
            const cookie = String(value?.value ?? '')
            if (!/httponly/i.test(cookie) || !/secure/i.test(cookie)) {
              context.report({ node, messageId: 'insecureCookie' })
            }
          }
          return
        }
        if (callee.property.name === 'cookie') {
          if (!isResponseLikeObject(callee.object)) return
          const options = node.arguments?.[2]
          if (options?.type !== 'ObjectExpression') {
            context.report({ node, messageId: 'insecureCookie' })
            return
          }
          let httpOnly = false
          let secure = false
          for (const prop of options.properties ?? []) {
            const key =
              prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.value
            if (key === 'httpOnly' && prop.value?.value === true)
              httpOnly = true
            if (key === 'secure' && prop.value?.value === true) secure = true
          }
          if (!httpOnly || !secure) {
            context.report({ node, messageId: 'insecureCookie' })
          }
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-unsafe-trust-bypass.js
var no_unsafe_trust_bypass_default = {
  meta: {
    category: 'security',
    severity: 'error',
    confidence: 'medium',
    typeRequirement: 'none',
    tags: ['cwe-79', 'owasp-a03'],
    fixable: undefined,
    messages: {
      trustBypass:
        'Passing non-literal content to "{{sink}}" disables the framework XSS defense; sanitize instead of marking untrusted input as safe. (no-unsafe-trust-bypass)'
    },
    docs: {
      description:
        '禁止向 Angular bypassSecurityTrust* 传入非字面量内容（绕过 XSS 防护）',
      rationale:
        'bypassSecurityTrust* 把动态内容标记为可信，框架不再净化；与 no-innerhtml-assignment 互补——后者管 DOM sink，本条管「信任标记」入口。',
      badExamples: [
        'this.sanitizer.bypassSecurityTrustResourceUrl(queryParam)',
        'this.sanitizer.bypassSecurityTrustHtml(`<b>${userInput}</b>`)'
      ],
      goodExamples: [
        "this.sanitizer.bypassSecurityTrustHtml('<b>static</b>')",
        'this.sanitizer.sanitize(SecurityContext.HTML, dirty)'
      ],
      falsePositives: [
        '实参已过净化器（DOMPurify 等）的场景不可静态判定——保守报告，可配 allow 豁免',
        'Service Worker/富文本编辑器等有意信任边界处（安全评审后 allow）'
      ]
    }
  },
  create(context) {
    const TRUST_METHODS = new Set([
      'bypassSecurityTrustHtml',
      'bypassSecurityTrustScript',
      'bypassSecurityTrustStyle',
      'bypassSecurityTrustUrl',
      'bypassSecurityTrustResourceUrl'
    ])
    function isStaticContent(node) {
      if (!node) return true
      if (node.type === 'Literal') return true
      if (node.type === 'TemplateLiteral') return node.expressions.length === 0
      return false
    }
    return {
      CallExpression(node) {
        const callee = node.callee
        if (
          callee?.type !== 'MemberExpression' ||
          callee.property?.type !== 'Identifier' ||
          !TRUST_METHODS.has(callee.property.name)
        ) {
          return
        }
        const arg0 = node.arguments?.[0]
        if (!isStaticContent(arg0)) {
          context.report({
            node,
            messageId: 'trustBypass',
            data: { sink: callee.property.name }
          })
        }
      }
    }
  }
}

// packages/rules-core/src/rules/no-serve-index.js
var no_serve_index_default = {
  meta: {
    category: 'security',
    severity: 'warning',
    confidence: 'high',
    typeRequirement: 'none',
    tags: ['cwe-548', 'owasp-a05'],
    fixable: undefined,
    messages: {
      serveIndex:
        'Serving a directory listing with serveIndex exposes file names and metadata; serve only the needed files explicitly. (no-serve-index)'
    },
    docs: {
      description:
        '禁止用 serveIndex/serve-index 开启目录浏览（文件名/元数据暴露）',
      rationale:
        '目录浏览是信息暴露面（CWE-548）：暴露文件名、大小、修改时间供攻击者枚举；应仅按已知文件名提供下载（:file 路由）。',
      badExamples: [
        "app.use('/ftp', serveIndex('ftp'))",
        "app.use('/logs', serveIndex('logs', { icons: true }))"
      ],
      goodExamples: [
        "app.use('/ftp/:file', servePublicFiles())",
        "app.use('/assets', express.static('assets'))"
      ],
      falsePositives: [
        '内网管理后台有意开启目录浏览的场景（安全评审后可配 ignore）'
      ]
    }
  },
  create(context) {
    const serveIndexAliases = new Set()
    const isServeIndexRequire = (expr) =>
      expr?.type === 'CallExpression' &&
      expr.callee?.type === 'Identifier' &&
      expr.callee.name === 'require' &&
      expr.arguments?.length > 0 &&
      expr.arguments[0]?.type === 'Literal' &&
      expr.arguments[0].value === 'serve-index'
    return {
      VariableDeclarator(node) {
        if (node.id?.type === 'Identifier' && isServeIndexRequire(node.init)) {
          serveIndexAliases.add(node.id.name)
        }
      },
      CallExpression(node) {
        const callee = node.callee
        if (isServeIndexRequire(callee)) {
          context.report({ node, messageId: 'serveIndex' })
          return
        }
        const name =
          callee?.type === 'Identifier'
            ? callee.name
            : callee?.type === 'MemberExpression' &&
                callee.property?.type === 'Identifier'
              ? callee.property.name
              : null
        if (
          name === 'serveIndex' ||
          (callee?.type === 'Identifier' && serveIndexAliases.has(callee.name))
        ) {
          context.report({ node, messageId: 'serveIndex' })
        }
      }
    }
  }
}

// packages/rules-core/src/index.js
var src_default = {
  name: 'lintsight',
  meta: { name: 'lintsight' },
  rules: {
    'no-empty-catch': no_empty_catch_default,
    'no-async-array-method': no_async_array_method_default,
    'no-floating-promise': no_floating_promise_default,
    'no-swallowed-promise-error': no_swallowed_promise_error_default,
    'no-closure-loop-var': no_closure_loop_var_default,
    'no-array-map-side-effect': no_array_map_side_effect_default,
    'no-json-structured-clone': no_json_structured_clone_default,
    'no-ignored-reduce-result': no_ignored_reduce_result_default,
    'no-empty-promise-catch': no_empty_promise_catch_default,
    'no-async-constructor-call': no_async_constructor_call_default,
    'no-sync-io-in-async': no_sync_io_in_async_default,
    'no-hardcoded-credentials': no_hardcoded_credentials_default,
    'no-unsafe-regex': no_unsafe_regex_default,
    'no-prototype-pollution-syntax': no_prototype_pollution_syntax_default,
    'no-child-process-nonliteral': no_child_process_nonliteral_default,
    'no-non-literal-fs-filename': no_non_literal_fs_filename_default,
    'no-non-literal-require': no_non_literal_require_default,
    'no-weak-hash': no_weak_hash_default,
    'no-math-random-secret': no_math_random_secret_default,
    'no-sensitive-storage': no_sensitive_storage_default,
    'no-innerhtml-assignment': no_innerhtml_assignment_default,
    'no-sql-concat': no_sql_concat_default,
    'no-cors-wildcard': no_cors_wildcard_default,
    'no-vm-dynamic-code': no_vm_dynamic_code_default,
    'no-insecure-cookie': no_insecure_cookie_default,
    'no-unsafe-trust-bypass': no_unsafe_trust_bypass_default,
    'no-serve-index': no_serve_index_default
  }
}
export { src_default as default }
