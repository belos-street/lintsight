// @ts-nocheck invalid-5：CJS 链式方法别名 const execSync = require('child_process').execSync
const execSync = require('child_process').execSync

export function run5(cmd: string) {
  return execSync(cmd)
}
