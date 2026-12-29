// @ts-nocheck valid-jsx-1：合法 JSX（无 TS 类型注解）+ 已处理 catch
export function Card(props) {
  try {
    JSON.parse(props.title)
  } catch (e) {
    console.error(e)
    return null
  }
  return <section>{props.title}</section>
}
