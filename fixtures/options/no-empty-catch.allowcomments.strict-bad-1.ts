// @ts-nocheck allowComments:false 严格模式：即使有注释占位仍报（零语句）
export function cleanupStrict(input: string): void {
  try {
    JSON.parse(input)
  } catch {
    // 有意忽略
  }
}
