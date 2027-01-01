// @ts-nocheck invalid-6：解构别名 const { execSync: runSync } = require('child_process')
const { execSync: runSync } = require('child_process')

export function run6(cmd: string) {
  return runSync(cmd)
}
