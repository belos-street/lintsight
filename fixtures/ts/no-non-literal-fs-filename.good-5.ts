// @ts-nocheck valid-5：静态字面量 + 已知基目录拼接不触发
import fs from 'node:fs'
import path from 'node:path'

export function read404() {
  const custom404Path = path.join(process.cwd(), '404.html')
  return fs.readFileSync(custom404Path, 'utf8')
}
