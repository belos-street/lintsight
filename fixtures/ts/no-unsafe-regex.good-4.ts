// @ts-nocheck valid-4：互斥前缀分组（\.）分隔重复，非指数回溯（CVE-2018-3738 修复后误报反哺）
export const typeRefRe = /^(?:\.[a-zA-Z_][a-zA-Z_0-9]*)+$/
export const safeSeq = /^(?:ab+)+$/
