/**
 * O8 Windows 兼容纯函数测试：二进制候选扩展名探测、Windows 盘符/反斜杠路径归一。
 * （实际 Windows runner 行为由 .github/workflows/ci.yml windows-latest 覆盖）
 */
import { describe, expect, test } from 'bun:test'
import { normalizeFilePath } from '@lintsight/diagnostic'
import { binaryCandidates } from '../src/platform'

describe('O8 Windows 路径与二进制解析辅助', () => {
  test('binaryCandidates：win32 依次 .exe/.cmd/原路径；POSIX 仅原路径', () => {
    expect(binaryCandidates('/proj/node_modules/.bin/oxlint', 'win32')).toEqual(
      [
        '/proj/node_modules/.bin/oxlint.exe',
        '/proj/node_modules/.bin/oxlint.cmd',
        '/proj/node_modules/.bin/oxlint'
      ]
    )
    expect(binaryCandidates('/proj/node_modules/.bin/oxlint', 'linux')).toEqual(
      ['/proj/node_modules/.bin/oxlint']
    )
    expect(
      binaryCandidates(
        'C:\\proj\\node_modules\\.bin\\lintsight-engine',
        'win32'
      )
    ).toEqual([
      'C:\\proj\\node_modules\\.bin\\lintsight-engine.exe',
      'C:\\proj\\node_modules\\.bin\\lintsight-engine.cmd',
      'C:\\proj\\node_modules\\.bin\\lintsight-engine'
    ])
  })

  test('normalizeFilePath：Windows 反斜杠/盘符/大小写/项目根外', () => {
    expect(normalizeFilePath('C:\\repo\\src\\a.ts', 'C:\\repo')).toBe(
      'src/a.ts'
    )
    expect(normalizeFilePath('c:\\Repo\\src\\a.ts', 'C:\\repo')).toBe(
      'src/a.ts'
    )
    expect(normalizeFilePath('src\\a.ts', 'C:\\repo')).toBe('src/a.ts')
    expect(normalizeFilePath('.\\src\\a.ts', 'C:\\repo')).toBe('src/a.ts')
    expect(normalizeFilePath('D:\\other\\a.ts', 'C:\\repo')).toBe(
      'D:/other/a.ts'
    )
    // POSIX 行为保持
    expect(normalizeFilePath('/repo/src/a.ts', '/repo/')).toBe('src/a.ts')
    expect(normalizeFilePath('/elsewhere/a.ts', '/repo')).toBe(
      '/elsewhere/a.ts'
    )
  })
})
