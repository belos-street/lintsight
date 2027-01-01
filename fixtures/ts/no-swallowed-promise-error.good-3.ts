// @ts-nocheck valid-3：return 回退值是显式恢复分支（ESLint fuzzer 误报反哺）
export function loadFallback(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (err) {
    return null
  }
}
