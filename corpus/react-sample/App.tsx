// O1b React/JSX 语料样本（合成，无外部依赖）：JSX + 请求源 → dangerouslySetInnerHTML
export function CommentView(req: any) {
  return <article dangerouslySetInnerHTML={{ __html: req.query.comment }} />
}
