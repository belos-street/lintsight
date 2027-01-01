// @ts-nocheck valid-3：非响应对象的 cookie 方法（Express clearCookie 内部 this.cookie 等）不触发
const helper = {
  cookie(_name: string, _value: string, _options: object) {
    return null
  },
  clear(name: string) {
    return this.cookie(name, '', { path: '/' })
  }
}

export function storeSession(store: { cookie(name: string, value: string): void }, id: string) {
  store.cookie('sid', id)
}

export { helper }
