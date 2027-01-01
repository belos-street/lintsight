// @ts-nocheck valid-9：path.relative + startsWith 校验 containment
import fs from 'node:fs'
import path from 'node:path'

export function loadRelative(base: string, userInput: string) {
  const filePath = path.join(base, userInput)
  const relative = path.relative(base, filePath)
  if (relative.startsWith('..' + path.sep) || relative === '..') return null
  return fs.readFileSync(filePath, 'utf8')
}
