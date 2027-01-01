// @ts-nocheck valid-7：replace 规范化后的局部路径变量不触发（CVE-2017-16029 修复后误报反哺）
import fs from 'node:fs'

export function statPath(rawPath: string) {
  const resourcePathname = rawPath.replace(/\/\.\./, '').replace(/\.\.\//, '')
  const filePath = process.cwd() + resourcePathname
  return fs.statSync(filePath)
}
