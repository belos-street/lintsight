/**
 * O7 `.gitignore` 语义子集（零新依赖，纯函数可测）：
 * - 空白行 / `#` 注释 / `!` 取反 / 尾 `/` 仅目录 / 前导 `/` 锚定 / `*` `?` `**` / `\` 转义；
 * - 无斜杠模式匹配任意路径段 basename，有斜杠/前导 `/` 相对 `.gitignore` 所在目录；
 * - 最后匹配规则胜出；目录被忽略后其子树不再遍历（与 git 一致，不反向穿透父目录忽略）。
 *
 * 文件遍历由 pipeline 自己按目录增量加载 `.gitignore`（支持目录剪枝）；本文件同时提供
 * `loadGitignoreRules`/`createGitignoreMatcher` 供独立调用与单测。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

export interface GitignoreRule {
  /** `.gitignore` 所在目录（相对扫描根 POSIX，根为 ""） */
  baseDir: string
  /** 原始规则行（人读/调试） */
  source: string
  negated: boolean
  dirOnly: boolean
  /** 含斜杠/前导斜杠（相对 baseDir 锚定） */
  anchored: boolean
  regex: RegExp
}

function normalizeBaseDir(baseDir: string): string {
  return baseDir
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
}

function normalizeRelPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function stripTrailingSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    let bs = 0
    let k = end - 2
    while (k >= 0 && line[k] === '\\') {
      bs++
      k--
    }
    if (bs % 2 === 1) break // 被转义的空格属于模式
    end--
  }
  return line.slice(0, end)
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch
}

function globToRegexSource(glob: string): string {
  let out = ''
  let i = 0
  while (i < glob.length) {
    const ch = glob[i]
    if (ch === '\\') {
      const next = glob[i + 1]
      if (next !== undefined) {
        out += escapeRegexChar(next)
        i += 2
      } else {
        out += '\\\\'
        i++
      }
      continue
    }
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        let j = i
        while (glob[j] === '*') j++
        const atSegmentStart = i === 0 || glob[i - 1] === '/'
        const nextIsSlash = glob[j] === '/'
        if (atSegmentStart && nextIsSlash) {
          out += '(?:.*/)?'
          i = j + 1 // 连同后面的 / 一起吞掉
        } else {
          out += '.*'
          i = j
        }
        continue
      }
      out += '[^/]*'
      i++
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i++
      continue
    }
    if (ch === '[') {
      // 简单字符类：[abc] [a-z] [!abc]/[^abc]
      let j = i + 1
      let content = ''
      if (glob[j] === '!' || glob[j] === '^') {
        content += '^'
        j++
      }
      if (glob[j] === ']') {
        content += '\\]'
        j++
      }
      while (j < glob.length && glob[j] !== ']') {
        const c = glob[j]
        if (c === '\\' && j + 1 < glob.length) {
          content += `\\${glob[j + 1]}`
          j += 2
          continue
        }
        // 字符类内 '-' 仅作范围保留；其他 regex 特殊字符转义
        content +=
          c === '\\' || c === '[' || c === ']' || c === '^' ? `\\${c}` : c
        j++
      }
      if (j < glob.length && glob[j] === ']' && content.length > 0) {
        out += `[${content}]`
        i = j + 1
        continue
      }
      out += '\\['
      i++
      continue
    }
    out += escapeRegexChar(ch)
    i++
  }
  return out
}

export function parseGitignore(text: string, baseDir = ''): GitignoreRule[] {
  const base = normalizeBaseDir(baseDir)
  const rules: GitignoreRule[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    let line = stripTrailingSpaces(rawLine)
    if (!line) continue
    if (line.startsWith('#')) continue
    if (line.startsWith('\\#')) line = line.slice(1)
    let negated = false
    if (line.startsWith('!')) {
      negated = true
      line = line.slice(1)
    } else if (line.startsWith('\\!')) {
      line = line.slice(1)
    }
    if (!line) continue
    let dirOnly = false
    if (line.endsWith('/') && !line.endsWith('\\/')) {
      dirOnly = true
      line = line.slice(0, -1)
    }
    if (!line) continue
    let anchored = false
    if (line.startsWith('/')) {
      anchored = true
      line = line.slice(1)
    }
    if (!line) continue
    const hasSlash = line.includes('/')
    anchored = anchored || hasSlash
    const regex = new RegExp(
      anchored ? `^${globToRegexSource(line)}$` : `^${globToRegexSource(line)}$`
    )
    rules.push({
      baseDir: base,
      source: rawLine,
      negated,
      dirOnly,
      anchored,
      regex
    })
  }
  return rules
}

function relativeToBase(relPath: string, base: string): string | null {
  if (!base) return relPath
  if (!relPath.startsWith(`${base}/`)) return null
  return relPath.slice(base.length + 1)
}

function ruleMatches(
  rule: GitignoreRule,
  relFromBase: string,
  isDir: boolean
): boolean {
  if (rule.dirOnly && !isDir) return false
  if (rule.anchored) return rule.regex.test(relFromBase)
  const idx = relFromBase.lastIndexOf('/')
  const basename = idx >= 0 ? relFromBase.slice(idx + 1) : relFromBase
  return rule.regex.test(basename)
}

function evalPathState(
  rules: readonly GitignoreRule[],
  relPath: string,
  isDir: boolean
): boolean {
  let ignored = false
  for (const rule of rules) {
    const rel = relativeToBase(relPath, rule.baseDir)
    if (rel === null) continue
    if (ruleMatches(rule, rel, isDir)) ignored = !rule.negated
  }
  return ignored
}

/** 判断 relPath（相对扫描根 POSIX）是否被规则集忽略；目录被忽略时其子路径同样忽略 */
export function matchesGitignore(
  rules: readonly GitignoreRule[],
  relPath: string,
  isDir = false
): boolean {
  const norm = normalizeRelPath(relPath)
  if (!norm) return false
  const parts = norm.split('/')
  // 祖先目录被忽略 → 子树不可达（与 git 一致；负向规则不能穿透被忽略的父目录）
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/')
    if (evalPathState(rules, ancestor, true)) return true
  }
  return evalPathState(rules, norm, isDir)
}

const GITIGNORE_DISCOVERY_SKIP = new Set([
  'node_modules',
  '.git',
  '.lintsight-cache'
])

export function loadGitignoreRules(rootDir: string): GitignoreRule[] {
  const rules: GitignoreRule[] = []
  const walk = (absDir: string, relDir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const giEntry = entries.find((e) => e.name === '.gitignore')
    if (giEntry && giEntry.isFile()) {
      try {
        const text = readFileSync(path.join(absDir, '.gitignore'), 'utf8')
        rules.push(...parseGitignore(text, relDir))
      } catch (e) {
        // fail-open：不可读 .gitignore 跳过
        void e
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (GITIGNORE_DISCOVERY_SKIP.has(entry.name)) continue
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (matchesGitignore(rules, childRel, true)) continue
      walk(path.join(absDir, entry.name), childRel)
    }
  }
  walk(rootDir, '')
  return rules
}

export function createGitignoreMatcher(rootDir: string): {
  rules: GitignoreRule[]
  isIgnored: (relPath: string, isDir?: boolean) => boolean
} {
  const rules = loadGitignoreRules(rootDir)
  return {
    rules,
    isIgnored: (relPath, isDir = false) =>
      matchesGitignore(rules, relPath, isDir)
  }
}
