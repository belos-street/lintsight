// @ts-nocheck invalid-6：正则变量定义与使用分离，报告使用行
export function checkInput(input: string) {
  const risky = /(a+)+$/
  return risky.test(input)
}
