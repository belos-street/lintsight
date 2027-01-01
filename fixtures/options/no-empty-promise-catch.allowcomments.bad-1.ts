// @ts-nocheck bad-comment：allowComments:false 严格模式仍报
declare function fetchData(url: string): Promise<string>

export function loadStrict(url: string) {
  return fetchData(url).catch(() => {
    // 有意忽略
  })
}
