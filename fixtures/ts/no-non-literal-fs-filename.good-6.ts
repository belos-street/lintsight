// @ts-nocheck valid-6：显式 startsWith(base + path.sep) containment 校验后安全
import fs from 'node:fs'
import path from 'node:path'

export function loadGuarded(base: string, userInput: string) {
  const filePath = path.resolve(base, userInput)
  if (!filePath.startsWith(base + path.sep)) return null
  return fs.readFileSync(filePath, 'utf8')
}
