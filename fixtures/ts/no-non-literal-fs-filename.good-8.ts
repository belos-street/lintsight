// @ts-nocheck valid-8：cleanUrl + 字符串规范化后的路径变量不触发（CVE-2018-3733 修复后误报反哺）
import fs from 'node:fs'

declare function cleanUrl(url: string): string

export function statUrl(path: string, reqUrl: string) {
  let url = cleanUrl(reqUrl)
  url = url.slice(0)
  const relativePath = path + url
  return fs.statSync(relativePath)
}
