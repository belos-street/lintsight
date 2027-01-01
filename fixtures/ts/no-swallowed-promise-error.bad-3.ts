// @ts-nocheck invalid-3：catch 体内仅局部 let 声明，无任何处理动作
export function track(raw: string) {
  try {
    JSON.parse(raw)
  } catch (error) {
    let pending
  }
}
