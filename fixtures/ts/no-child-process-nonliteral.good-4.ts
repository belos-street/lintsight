// @ts-nocheck valid-4：非 child_process 对象上的 exec 方法不触发
const runner = {
  exec(cmd: string) {
    return cmd
  }
}

export function runLocal(cmd: string) {
  return runner.exec(cmd)
}
