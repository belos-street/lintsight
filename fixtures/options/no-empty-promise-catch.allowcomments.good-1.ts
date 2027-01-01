// @ts-nocheck valid-comment：回调内注释占位默认放行
declare function fetchData(url: string): Promise<string>

export function loadWithComment(url: string) {
  return fetchData(url).catch(() => {
    // best-effort：失败不阻塞主流程
  })
}
