// @ts-nocheck invalid-2：catch 体内仅无关字面量表达式，无任何处理动作
export function load2(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (err) {
    'fallback'
  }
}
