// @ts-nocheck invalid-10：safe* 命名 + 单次 replace 不能证明路径安全
import fs from 'node:fs'

export function readReplaced(rawPath: string) {
  const safePath = rawPath.replace(/\.\./g, '')
  return fs.readFileSync(safePath, 'utf8')
}
