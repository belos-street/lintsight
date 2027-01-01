// @ts-nocheck invalid-5：CJS module.exports 导出函数的参数不再被私有 helper 豁免
const fs = require('node:fs')

module.exports = function (file: string) {
  return fs.readFile(file, () => {})
}
