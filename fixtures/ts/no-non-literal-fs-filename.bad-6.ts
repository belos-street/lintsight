// @ts-nocheck invalid-6：CJS exports.<name> 导出函数参数
const fs = require('node:fs')

exports.load = function (filePath: string) {
  return fs.readFileSync(filePath, 'utf8')
}
