// @ts-nocheck invalid-4：CJS 模块别名 const cp = require('child_process') + cp.exec
const cp = require('child_process')

export function run4(cmd: string) {
  return cp.exec(cmd)
}
