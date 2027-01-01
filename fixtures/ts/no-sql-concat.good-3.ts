// @ts-nocheck valid-3：参数化查询构建器（只插值 SQL 片段/数值索引/$n 占位符，anzai 误报反哺）
export function buildKeywordQuery(terms: string[], topK: number, lang?: string) {
  const termCond = (i: number) =>
    `(content ILIKE '%' || $${i + 1} || '%' OR metadata ILIKE '%' || $${i + 1} || '%')`
  const contentHit = (i: number) =>
    `(CASE WHEN content ILIKE '%' || $${i + 1} || '%' THEN 1 ELSE 0 END)`
  const titleHit = (i: number) =>
    `(CASE WHEN metadata ILIKE '%' || $${i + 1} || '%' THEN 1 ELSE 0 END)`
  const countExpr = terms
    .map((_, i) => `${contentHit(i)} + ${titleHit(i)}`)
    .join(' + ')
  const langParamIdx = terms.length + 2
  const pathCond = lang ? ` AND path LIKE $${langParamIdx} || '/%'` : ''
  const sql = `SELECT id, path, content, metadata,
  (${countExpr}) AS match_count
  FROM "DocumentChunk"
  WHERE (${terms.map((_, i) => termCond(i)).join(' OR ')})${pathCond}
  ORDER BY match_count DESC
  LIMIT $${terms.length + 1}`
  return {
    sql,
    params: lang ? [...terms, topK, lang] : [...terms, topK]
  }
}
