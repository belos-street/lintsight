/** no-unsafe-regex —— P0 安全（v0.1① #2，CWE-1333 / OWASP A05）。 */
export default {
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
            // 组前缀 (?: / (?= / ?! / ?< 与惰性量词 +? 不是独立量词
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
          // 固定次数 {n} 无歧义；{m,} / {m,n} 变量重复才计入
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
      // 解析字符类内容（不含方括号）；返回 ch 是否可能匹配。无法确认时保守返回 true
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
            return { char: m ? null : '\0NO_MATCH', next: idx + 2, matched: m }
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

    // 判断 rest 是否可能匹配分隔字符 ch（返回 true = 可能，无法确认时不安全）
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

    // 分组以必选首/尾字面量分隔且其余部分无法匹配该字符 → 重复边界无歧义（线性，不报）
    function hasSafeDelimiter(content) {
      // 首部分隔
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
      // 尾部分隔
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
          // 尾部字面量本身不能被量词修饰（前一字符是量词则不是分隔符）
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
    // 组内相邻/可空间隔离量词重叠（如 [0-9]*\.*[0-9]+）造成多项式回溯
    function hasInternalQuantifierOverlap(content) {
      const tokens = []
      for (let i = 0; i < content.length;) {
        const atom = parseAtom(content, i)
        if (!atom) return false // 嵌套组/alternation 交给上层分支处理
        i = atom.next
        const q = parseQuantifier(content, i)
        if (q) {
          i = q.next
          if (content[i] === '?') i++ // lazy 修饰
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
            // 已有必选原子隔开，停止当前 i 的后续查找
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
          // 跳过字符类，避免类内括号/量词干扰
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
        // 仅无界外量词（* + {m,}）；有限次数 {m,n}/{n} 不会指数回溯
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
      // 字符类后接双重量词（无效/病态写法兜底）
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
