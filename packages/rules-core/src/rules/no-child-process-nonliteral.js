/** no-child-process-nonliteral —— P0 安全（v0.1① #4，CWE-78 / OWASP A03）。 */
export default {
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
    // ⚠️ oxlint 嵌入式 runtime 的 context 是冻结对象——规则状态必须放 create 闭包，禁止挂到 context 上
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
        // this.child_process / module.child_process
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
        // 快路径：源码完全不含 child_process 引用时零遍历（bench 冷扫/多数普通文件）
        const text = context.sourceCode?.text
        if (typeof text === 'string' && !/child_?process/i.test(text)) {
          return
        }
        // 预扫描所有导入/require 绑定（ESM 默认/命名/命名空间 + CJS 模块/解构/链式方法别名）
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

        // 成员形式：cp.exec(...) / require('child_process').execSync(...) / this.child_process.spawn(...)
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
        // 解构/链式导入的标识符形式：exec(...) / runSync(...)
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
