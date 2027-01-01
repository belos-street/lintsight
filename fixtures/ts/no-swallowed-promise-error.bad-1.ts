// @ts-nocheck invalid-1：catch 体内仅局部声明，无任何错误处理动作
export function load(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (e) {
    const ignored = true
  }
}
