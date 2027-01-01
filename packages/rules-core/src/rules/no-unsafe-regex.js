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
        '互斥前缀分隔的重复分组（如 (?:\\.[a-z][a-z0-9]*)+、(?:ab+)+）不构成歧义回溯（CVE-2018-3738 修复后误报反哺）'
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
            alts.every((a) => !hasInnerQuantifier(a) || hasSafeDelimiter(a))
          ) {
            continue
          }
          return true
        }
        if (!hasInnerQuantifier(content)) continue
        if (hasSafeDelimiter(content)) continue
        return true
      }
      // 字符类后接双重量词（无效/病态写法兜底）
      return /\[[^\]\\]*\][+*]\s*[+*{]/.test(pattern)
    }

    function checkPattern(node, pattern) {
      if (typeof pattern === 'string' && hasNestedQuantifier(pattern)) {
        context.report({ node, messageId: 'unsafeRegex' })
      }
    }

    function literalPattern(node) {
      if (node?.type === 'Literal' && typeof node.value === 'string')
        return node.value
      if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
        return node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw
      return null
    }

    return {
      Literal(node) {
        if (node.regex) checkPattern(node, node.regex.pattern)
      },
      NewExpression(node) {
        if (node.callee?.type !== 'Identifier' || node.callee.name !== 'RegExp')
          return
        const pattern = literalPattern(node.arguments?.[0])
        if (pattern !== null) checkPattern(node, pattern)
      },
      CallExpression(node) {
        if (node.callee?.type !== 'Identifier' || node.callee.name !== 'RegExp')
          return
        const pattern = literalPattern(node.arguments?.[0])
        if (pattern !== null) checkPattern(node, pattern)
      }
    }
  }
}
