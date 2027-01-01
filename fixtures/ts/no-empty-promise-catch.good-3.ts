// @ts-nocheck valid-3：显式 void / catch 块内回报 / finally 清理（anzai 误报反哺）
declare function fetchData(url: string): Promise<string>
declare function cleanup(): Promise<void>
declare function reportFailure(err: unknown): Promise<void>

export function ping(url: string) {
  void fetchData(url).catch(() => {})
}

export async function run(url: string) {
  try {
    return await fetchData(url)
  } catch (err) {
    await reportFailure(err).catch(() => {})
  } finally {
    await cleanup().catch(() => {})
  }
}
