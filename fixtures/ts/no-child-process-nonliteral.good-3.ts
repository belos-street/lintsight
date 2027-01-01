// @ts-nocheck valid-3：spawn 无 shell 选项不经过 shell（修复模式：exec → spawn）
const cp = require('child_process')

export function runSpawn(cmd: string) {
  return cp.spawn(cmd, [])
}
