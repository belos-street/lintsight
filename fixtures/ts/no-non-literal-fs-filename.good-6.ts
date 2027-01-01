// @ts-nocheck valid-6：safe* 命名且经 helper 规范化的路径变量不触发（CVE-2018-3713 修复后误报反哺）
import fs from 'node:fs'

declare function getFileNameFromUrl(url: string, basePath: string): string

export function statFile(url: string, basePath: string) {
  const safeFullFileName = getFileNameFromUrl(url, basePath)
  return fs.statSync(safeFullFileName)
}
