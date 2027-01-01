// @ts-nocheck invalid-4：RegExp(...) 函数调用形态的嵌套量词
export function buildCall() {
  return RegExp('(a+)+')
}
