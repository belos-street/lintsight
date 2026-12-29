// @ts-nocheck valid-tsx-1：TSX 类型标注 + JSX + 已处理 catch
type Props = { title: string }

export function Card({ title }: Props) {
  try {
    JSON.parse(title)
  } catch (e) {
    console.error('parse failed', e)
    return null
  }
  return <section>{title}</section>
}
