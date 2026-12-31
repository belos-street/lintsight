/**
 * O7 `.gitignore` 语义子集单测：注释/空白、取反、目录规则、锚定、`*`/`?`/`**`、
 * 转义、最后匹配胜出、嵌套 .gitignore 基目录、父目录忽略不穿透。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createGitignoreMatcher,
  loadGitignoreRules,
  matchesGitignore,
  parseGitignore
} from '../src/index'

const TMP = await mkdtemp(path.join(tmpdir(), 'lintsight-gitignore-'))
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

describe('O7 parseGitignore / matchesGitignore', () => {
  test('注释/空白/取反/目录规则/锚定/通配/转义', () => {
    const rules = parseGitignore(
      `# comment
     
*.log
!important.log
build/
/root-only.ts
docs/**
**/foo.txt
a/**/b.ts
\\#literal.txt
\\!bang.txt
?ingle.ts
[ab].txt
trail\\ 
`
    )
    expect(matchesGitignore(rules, 'app.log')).toBe(true)
    expect(matchesGitignore(rules, 'sub/app.log')).toBe(true)
    expect(matchesGitignore(rules, 'important.log')).toBe(false)
    expect(matchesGitignore(rules, 'sub/important.log')).toBe(false)
    // 目录规则：目录与其子文件都忽略；同名文件不因 dirOnly 被忽略
    expect(matchesGitignore(rules, 'build', true)).toBe(true)
    expect(matchesGitignore(rules, 'build/a.ts', false)).toBe(true)
    expect(matchesGitignore(rules, 'sub/build', true)).toBe(true)
    expect(matchesGitignore(rules, 'build', false)).toBe(false)
    // 前导 / 锚定根
    expect(matchesGitignore(rules, 'root-only.ts')).toBe(true)
    expect(matchesGitignore(rules, 'src/root-only.ts')).toBe(false)
    // docs/**
    expect(matchesGitignore(rules, 'docs/a.md')).toBe(true)
    expect(matchesGitignore(rules, 'docs/sub/a.md')).toBe(true)
    expect(matchesGitignore(rules, 'docs2/a.md')).toBe(false)
    // **/foo.txt
    expect(matchesGitignore(rules, 'foo.txt')).toBe(true)
    expect(matchesGitignore(rules, 'x/y/foo.txt')).toBe(true)
    // a/**/b.ts
    expect(matchesGitignore(rules, 'a/b.ts')).toBe(true)
    expect(matchesGitignore(rules, 'a/x/y/b.ts')).toBe(true)
    expect(matchesGitignore(rules, 'x/a/b.ts')).toBe(false)
    // 转义 # / !
    expect(matchesGitignore(rules, '#literal.txt')).toBe(true)
    expect(matchesGitignore(rules, '!bang.txt')).toBe(true)
    // ?/[ab]
    expect(matchesGitignore(rules, 'aingle.ts')).toBe(true)
    expect(matchesGitignore(rules, 'ingle.ts')).toBe(false)
    expect(matchesGitignore(rules, 'a.txt')).toBe(true)
    expect(matchesGitignore(rules, 'c.txt')).toBe(false)
    // 转义尾随空格：模式是 "trail "（文件 trail 后带空格）
    expect(matchesGitignore(rules, 'trail ')).toBe(true)
    expect(matchesGitignore(rules, 'trail')).toBe(false)
  })

  test('最后匹配规则胜出；父目录被忽略时负向规则不能穿透', () => {
    const rules = parseGitignore(
      `*.tmp
!keep.tmp
sub/ignored/
!sub/ignored/keep.ts
`
    )
    expect(matchesGitignore(rules, 'a.tmp')).toBe(true)
    expect(matchesGitignore(rules, 'keep.tmp')).toBe(false)
    expect(matchesGitignore(rules, 'sub/ignored/keep.ts')).toBe(true)
  })

  test('嵌套 .gitignore 相对所在目录匹配（loader 与 baseDir）', async () => {
    const dir = path.join(TMP, 'nested')
    await mkdir(path.join(dir, 'sub'), { recursive: true })
    await writeFile(path.join(dir, '.gitignore'), '*.root.ts\n')
    await writeFile(
      path.join(dir, 'sub/.gitignore'),
      '*.sub.ts\n!keep.sub.ts\n'
    )
    const rules = loadGitignoreRules(dir)
    expect(matchesGitignore(rules, 'a.root.ts')).toBe(true)
    expect(matchesGitignore(rules, 'sub/a.sub.ts')).toBe(true)
    expect(matchesGitignore(rules, 'sub/keep.sub.ts')).toBe(false)
    expect(matchesGitignore(rules, 'a.sub.ts')).toBe(false)
    expect(matchesGitignore(rules, 'sub/a.root.ts')).toBe(true)
    const matcher = createGitignoreMatcher(dir)
    expect(matcher.isIgnored('sub/x.sub.ts')).toBe(true)
    expect(matcher.rules.length).toBeGreaterThanOrEqual(3)
  })

  test('CRLF 与空文件容错', () => {
    expect(parseGitignore('')).toEqual([])
    const rules = parseGitignore('*.ts\r\n!a.ts\r\n')
    expect(matchesGitignore(rules, 'b.ts')).toBe(true)
    expect(matchesGitignore(rules, 'a.ts')).toBe(false)
  })
})
