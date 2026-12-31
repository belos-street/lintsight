/**
 * O8 跨平台二进制解析辅助：Windows 下 node_modules/.bin 与 cargo 产物带扩展名
 * （.cmd/.exe），按候选顺序探测；POSIX 仅原路径。
 */
export function binaryCandidates(
  base: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (platform === 'win32') {
    return [`${base}.exe`, `${base}.cmd`, base]
  }
  return [base]
}
