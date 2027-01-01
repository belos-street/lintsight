// @ts-nocheck valid-4：catch 内注释说明有意忽略（Optionator fallback 误报反哺）
export function parseFallback(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (ex) {
    // ignore to parse by fallback
  }
  return null
}
