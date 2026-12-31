import { describe, expect, test } from 'bun:test'
import { releaseAssetName, releasePlatformName } from './release-artifacts'

describe('O8 release artifact naming', () => {
  test('CLI/engine 命名矩阵（os-arch + Windows .exe）', () => {
    expect(releasePlatformName('linux')).toBe('linux')
    expect(releasePlatformName('darwin')).toBe('darwin')
    expect(releasePlatformName('win32')).toBe('windows')
    expect(releaseAssetName('cli', 'linux', 'x64')).toBe(
      'lintsight-linux-x64'
    )
    expect(releaseAssetName('engine', 'darwin', 'arm64')).toBe(
      'lintsight-engine-darwin-arm64'
    )
    expect(releaseAssetName('cli', 'win32', 'x64')).toBe(
      'lintsight-windows-x64.exe'
    )
    expect(releaseAssetName('engine', 'win32', 'arm64')).toBe(
      'lintsight-engine-windows-arm64.exe'
    )
  })
})
