import { describe, expect, test } from 'bun:test'
import {
  normalizeReleaseVersion,
  releaseAssetName,
  releasePlatformName
} from './release-artifacts'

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

  test('normalizeReleaseVersion：tag/裸版本/预发布 + 非法拒绝', () => {
    expect(normalizeReleaseVersion('v1.0.0')).toBe('1.0.0')
    expect(normalizeReleaseVersion('1.0.0')).toBe('1.0.0')
    expect(normalizeReleaseVersion('v1.2.3-rc.1')).toBe('1.2.3-rc.1')
    expect(normalizeReleaseVersion('v1.2.3+build.4')).toBe('1.2.3+build.4')
    expect(() => normalizeReleaseVersion('v1.0')).toThrow(
      /invalid release version/
    )
    expect(() => normalizeReleaseVersion('main')).toThrow(
      /invalid release version/
    )
  })
})
