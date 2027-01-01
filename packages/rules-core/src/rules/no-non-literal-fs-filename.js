/** no-non-literal-fs-filename —— P0 安全（v0.1① #5，CWE-22 / OWASP A01，low 禁入门禁）。 */
export default {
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

    // 函数参数栈（T1.19 #1 反哺）：未导出函数的参数标识符豁免——
    // 参数来源在调用侧，私有 helper 内部点名只是噪音；导出函数（模块边界 API）仍报。
    // 栈式结构正确处理嵌套函数与参数遮蔽。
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
      // 仅扫描顶层/函数体外语句（CJS 导出赋值通常在模块顶层）；bench 冷扫避免全 AST 遍历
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
    // arg0 是某层函数的参数时，取定义它的最近一帧：私有 → 豁免，导出 → 仍报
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
        // 零参未知 helper（如 resolveUserPath()）报；带参内部工具（getCacheFile(opts)）不扩大噪音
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
        // 无初始化的函数/配置形参视为可信基址；有初始化则必须不是已知不安全的路径构造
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
      // 静态后缀：基址可信且后续参数全为静态字面量/安全表达式（如 path.basename）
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
          // 字符串裁剪/替换方法只保持原值安全性，不能把 unsafe 变成 safe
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
          // 自引用转换（url = url.slice(...) / filePath = path.join(filePath, ...)）保留先前来源，
          // 避免流不敏感环丢失 request 来源或把 unsafe 洗成 safe
          const right = node.right
          const selfRef = containsIdentifier(right, node.left.name)
          const isSelfTransformCall =
            right?.type === 'CallExpression' &&
            right.callee?.type === 'MemberExpression'
          if (selfRef && isSelfTransformCall) return
          varExprs.set(node.left.name, right)
        }
      },
      // ⚠️ oxlint 嵌入式 runtime 实测不支持 { enter, exit } 对象形态 visitor，
      // 只认函数值 / ':exit' 后缀键——ESLint 标准的兼容缺口（1.83.0 实测）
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
        // 对象需形如 fs / fsp / fsPromises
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
        // 参数非标识符：仅对未净化的 path.join/resolve 直接实参报告（如 path.join(BASE, req.query.file)）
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
        // 收窄启发：路径参数标识符名含 path/file/dir 才报
        if (!/path|file|dir/i.test(arg0.name)) return
        if (isParamOfPrivateFn(arg0)) return // 未导出函数的参数 → 豁免（T1.19 #1）
        if (isGuardedPathVariable(arg0.name, node)) return
        if (isSafePathExpr(arg0)) return
        // 低置信度收窄（P0-1）：私有内部路径变量仅在请求/URL 来源或未知调用结果时报告，
        // 避免 BugsJS/语料内部配置路径噪音簇（bad-4 未知 helper 结果仍报）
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
