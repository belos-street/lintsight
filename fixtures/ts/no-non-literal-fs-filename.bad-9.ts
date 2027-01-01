// @ts-nocheck invalid-9：path.resolve 拼接用户输入不是净化
import fs from 'node:fs'
import path from 'node:path'

export function readUser(userInput: string) {
  return fs.readFileSync(path.resolve('/srv', userInput), 'utf8')
}
