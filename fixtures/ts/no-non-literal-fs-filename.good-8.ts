// @ts-nocheck valid-8：纯静态字面量拼接安全
import fs from 'node:fs'

export function loadStatic() {
  const dir = '/srv/app'
  const filePath = dir + '/config.json'
  return fs.readFileSync(filePath, 'utf8')
}
