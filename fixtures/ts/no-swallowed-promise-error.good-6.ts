// @ts-nocheck valid-6：无错误参数的日志记录也是显式处理动作（console.error 视为处理）
export function logFailure(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (e) {
    console.error('parse failed')
  }
}
