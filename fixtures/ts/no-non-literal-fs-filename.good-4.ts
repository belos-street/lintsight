// @ts-nocheck valid-4：非导出的 CJS 私有 helper 参数仍豁免
const fs = require('node:fs')

function readMdFile(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8')
}

function listPosts(inputDir: string) {
  return () => fs.readdir(inputDir, () => {})
}
