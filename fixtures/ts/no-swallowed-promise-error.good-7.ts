// @ts-nocheck valid-7：空 catch 由 no-empty-catch 覆盖，本条不重复报告
export function emptyCatch(raw: string) {
  try {
    return JSON.parse(raw)
  } catch (e) {}
}
