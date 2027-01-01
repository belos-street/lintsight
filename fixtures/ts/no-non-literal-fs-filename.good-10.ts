// @ts-nocheck valid-10：isPathInside helper 校验 containment
import fs from 'node:fs'
import path from 'node:path'

declare function isPathInside(child: string, parent: string): boolean

export function loadInside(base: string, userInput: string) {
  const filePath = path.join(base, userInput)
  if (!isPathInside(filePath, base)) return null
  return fs.readFileSync(filePath, 'utf8')
}
