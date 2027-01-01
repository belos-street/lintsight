// @ts-nocheck invalid-5：重叠 alternation 重复（a|aa）+ ReDoS 特征
export function overlap(input: string) {
  return /(a|aa)+$/.test(input)
}
