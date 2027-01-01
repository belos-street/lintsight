// @ts-nocheck valid-5：回退状态赋值是显式恢复动作（Shields/ESLint 误报反哺）
let fileStats: unknown = null
export function statFile(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (ex) {
    fileStats = null
  }
}
