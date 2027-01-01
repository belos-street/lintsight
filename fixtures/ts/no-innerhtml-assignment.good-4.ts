// @ts-nocheck valid-4：DOMPurify 条件分支与 createHTMLDocument 沙箱内 innerHTML
declare const DOMPurify: { sanitize(html: string): string } | undefined
export function setValue(el: HTMLElement, val: string) {
  el.innerHTML = DOMPurify ? DOMPurify.sanitize(val) : val
}
export function clean(html: string) {
  const sandbox = document.implementation.createHTMLDocument()
  const root = sandbox.createElement('div')
  root.innerHTML = html
  return root.innerHTML
}

declare function sanitizeHtml(html: string): string
export function renderSanitizedVar(el: HTMLElement, raw: string) {
  const sanitizedValue = sanitizeHtml(raw)
  el.innerHTML = sanitizedValue
}
