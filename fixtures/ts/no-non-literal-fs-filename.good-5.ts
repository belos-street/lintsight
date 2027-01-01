// @ts-nocheck valid-5：path.join 构造的局部路径变量不触发（CVE-2018-3712 修复后误报反哺）
import fs from 'node:fs'
import path from 'node:path'

export function read404(current: string) {
  const custom404Path = path.join(current, '/404.html')
  return fs.readFileSync(custom404Path, 'utf8')
}
