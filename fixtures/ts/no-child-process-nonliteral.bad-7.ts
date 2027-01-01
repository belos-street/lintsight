// @ts-nocheck invalid-7：spawn 显式 shell:true 时非字面量命令可注入
const cp = require('child_process')

export function run7(cmd: string) {
  return cp.spawn(cmd, [], { shell: true })
}
