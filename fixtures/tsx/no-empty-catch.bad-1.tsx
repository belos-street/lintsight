// @ts-nocheck invalid-tsx-1：TSX + 类型标注 + JSX 元素 + 空 catch
type Props = { title: string }

export function Card({ title }: Props) {
  try {
    JSON.parse(title)
  } catch {
  }
  return <div className="card">{title}</div>
}
