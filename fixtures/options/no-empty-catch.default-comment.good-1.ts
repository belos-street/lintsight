// @ts-nocheck 默认 allowComments=true：注释占位的有意忽略放行
export function cleanup(input: string): void {
  try {
    JSON.parse(input)
  } catch {
    // 有意忽略非法输入
  }
}
