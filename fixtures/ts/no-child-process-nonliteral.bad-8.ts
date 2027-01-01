// @ts-nocheck invalid-8：execFile 显式 shell:true 时非字面量命令可注入
const cp = require('child_process')

export function run8(cmd: string) {
  return cp.execFile(cmd, [], { shell: true })
}
