/** no-sql-concat —— P0 安全（v0.1① #11，CWE-89 / OWASP A03）。 */
export default {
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
      // 同名重复声明视为歧义（按 unsafe 处理，避免错误推导）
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
            // map 回调：元素值可能来自外部 → unsafe；索引是数值 → safe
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
