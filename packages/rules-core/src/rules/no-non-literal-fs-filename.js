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
      badExamples: ['fs.readFile(userPath, cb)'],
      goodExamples: [
        'fs.readFile("config.json", cb)',
        'fs.readFile(path.join(BASE, safeName), cb)'
      ],
      falsePositives: [
        '命名启发（path/file/dir）与 fs 对象识别都很宽；low confidence 仅供人工复核',
        '未导出 helper 的路径参数不点名（如 readMdFile(filePath)）——参数来源在调用侧，语法级无法判定，跨模块审计归调用方/M2 taint（text-rpg 实测 11 条同型噪音，T1.19 #1 反哺转正）；ESM/CJS 导出函数的参数仍报',
        '局部路径变量来自 path.join/resolve/normalize、replace/clean/sanitize 规范化、process.cwd() 拼接或 safe* 命名时不报（OSSF postPatch 误报反哺）；`path` 作为路径基址参数参与 `+` 拼接时视为可信基址'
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
    const SAFE_NAME = /^(?:safe|sanitized|normalized|clean)/i
    const BASE_NAME =
      /^(?:pathBase|base|root|dir|current|basePath|baseDir|rootDir|rootPath)$/i
    const SANITIZER_NAME = /(?:sanitize|normaliz|escape|clean|purify|safe)/i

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

    function isSafePathExpr(expr, seen = new Set(), inConcat = false) {
      expr = unwrap(expr)
      if (!expr) return false
      if (expr.type === 'Literal' && typeof expr.value === 'string') return true
      if (expr.type === 'TemplateLiteral') {
        if (expr.expressions.length === 0) return true
        return expr.expressions.every((e) =>
          isSafePathExpr(e, new Set(seen), inConcat)
        )
      }
      if (expr.type === 'Identifier') {
        if (seen.has(expr.name)) return false
        seen.add(expr.name)
        const init = varExprs.get(expr.name)
        if (init && isSafePathExpr(init, seen, inConcat)) return true
        return (
          SAFE_NAME.test(expr.name) ||
          BASE_NAME.test(expr.name) ||
          (inConcat && /^path$/i.test(expr.name))
        )
      }
      if (expr.type === 'BinaryExpression' && expr.operator === '+') {
        return (
          isSafePathExpr(expr.left, new Set(seen), true) &&
          isSafePathExpr(expr.right, new Set(seen), true)
        )
      }
      if (expr.type === 'LogicalExpression') {
        return (
          isSafePathExpr(expr.left, new Set(seen), inConcat) &&
          isSafePathExpr(expr.right, new Set(seen), inConcat)
        )
      }
      if (expr.type === 'ConditionalExpression') {
        return (
          isSafePathExpr(expr.consequent, new Set(seen), inConcat) &&
          isSafePathExpr(expr.alternate, new Set(seen), inConcat)
        )
      }
      if (expr.type === 'CallExpression') {
        const callee = expr.callee
        if (callee?.type === 'MemberExpression') {
          const prop = propertyName(callee.property)
          const objName =
            callee.object?.type === 'Identifier' ? callee.object.name : null
          // path.join / path.resolve / path.normalize 构造的路径
          if (
            objName &&
            /^path$/i.test(objName) &&
            prop &&
            /^(?:join|resolve|normalize)$/.test(prop)
          ) {
            return true
          }
          // process.cwd() 基目录
          if (objName === 'process' && prop === 'cwd') return true
          // replace 等规范化/切片方法（接收者为安全值）
          if (
            prop &&
            /^(?:replace|replaceAll|normalize|slice|substring|trim)$/.test(prop)
          ) {
            return prop === 'replace' ||
              prop === 'replaceAll' ||
              prop === 'normalize'
              ? true
              : isSafePathExpr(callee.object, new Set(seen))
          }
          // 其他对象上的 sanitize/clean/... 方法
          if (prop && SANITIZER_NAME.test(prop)) return true
        }
        if (callee?.type === 'Identifier' && SANITIZER_NAME.test(callee.name)) {
          return true
        }
        return false
      }
      return false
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
          // 自引用切片/裁剪（url = url.slice(...)）保留先前安全来源，避免流不敏感环
          const right = node.right
          const selfRef = containsIdentifier(right, node.left.name)
          const method =
            right?.type === 'CallExpression' &&
            right.callee?.type === 'MemberExpression'
              ? propertyName(right.callee.property)
              : null
          if (
            selfRef &&
            method &&
            /^(?:slice|substring|substr|trim)$/.test(method)
          ) {
            return
          }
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
        // 收窄启发：路径参数标识符名含 path/file/dir 才报
        const named =
          arg0.type === 'Identifier' && /path|file|dir/i.test(arg0.name)
        if (named) {
          if (isParamOfPrivateFn(arg0)) return // 未导出函数的参数 → 豁免（T1.19 #1）
          if (isSafePathExpr(arg0)) return
          context.report({ node, messageId: 'nonLiteralPath' })
        }
      }
    }
  }
}
