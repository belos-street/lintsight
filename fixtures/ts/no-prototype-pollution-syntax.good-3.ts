// @ts-nocheck valid-3：对象字面量 __proto__ 设定原型（等价 Object.create，仅改变新对象自身原型）
export function inherit() {
  return {
    __proto__: Array.prototype,
    items: []
  }
}

export const bare = { __proto__: null }
