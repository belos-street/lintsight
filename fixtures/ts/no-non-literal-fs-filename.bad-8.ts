// @ts-nocheck invalid-8：path.join 拼接用户输入不是净化
import fs from 'node:fs'
import path from 'node:path'

export function load(req: { query: { file: string } }) {
  return fs.readFileSync(path.join('/srv', req.query.file), 'utf8')
}
