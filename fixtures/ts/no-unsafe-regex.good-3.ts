// @ts-nocheck valid-3：字符类内字面量 + / * 不等于嵌套量词（anzai markdown 误报反哺）
export function inlineMarkdown(line: string) {
  return line
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
}
