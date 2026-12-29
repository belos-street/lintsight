// @ts-nocheck invalid-jsx-1：合法 JSX（无 TS 类型注解）+ 空 catch
export function Card(props) {
  try {
    JSON.parse(props.title)
  } catch {
  }
  return <div className="card">{props.title}</div>
}
