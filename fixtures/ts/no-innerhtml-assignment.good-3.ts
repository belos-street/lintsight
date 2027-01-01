// @ts-nocheck valid-3：净化器调用（DOMPurify.sanitize / escapeHtml）与静态模板常量不触发
declare const DOMPurify: { sanitize(html: string): string }
declare const escapeHtml: (s: string) => string
const STYLE = 'color: red'
const AVATAR = 'data:image/png;base64,AAA'

export function renderSanitized(el: HTMLElement, userInput: string) {
  el.innerHTML = DOMPurify.sanitize(userInput)
  document.write(escapeHtml(userInput))
  el.innerHTML = `<style>${STYLE}</style><img src="${AVATAR}">`
}
