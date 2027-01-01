// @ts-nocheck valid-7：path.basename 锚定文件名后与安全基目录拼接
import fs from 'node:fs'
import path from 'node:path'

const BASE = '/srv/public'

export function loadBase(userFile: string) {
  const filePath = path.join(BASE, path.basename(userFile))
  return fs.readFileSync(filePath, 'utf8')
}

export function loadDirect(userFile: string) {
  return fs.readFileSync(path.join(BASE, path.basename(userFile)), 'utf8')
}
