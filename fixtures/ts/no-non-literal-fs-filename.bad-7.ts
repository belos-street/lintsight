// @ts-nocheck invalid-7：createReadStream 非字面量路径
import fs from 'node:fs'

export function stream(filePath: string) {
  return fs.createReadStream(filePath)
}
