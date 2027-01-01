// @ts-nocheck invalid-8：组内相邻重叠量词（rgb2hex 形态）([0-9]*\.*[0-9]+)
export function rgbPattern(input: string) {
  return /(.*?)rgb(a)*\((\d+),(\d+),(\d+)(,[0-9]*\.*[0-9]+)*\)/.exec(input)
}
