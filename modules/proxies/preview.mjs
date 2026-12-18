import { problem } from "../../core/gateway.mjs"
import { previewRows } from "./service.mjs"

const eligible = row => row.action === "add" || row.action === "rename"

function exclusions(rows, indices) {
  if (!Array.isArray(indices) || indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= rows.length)) {
    throw problem("代理选择无效，请重新预览")
  }
  const skipped = new Set(indices)
  if (skipped.size !== indices.length) throw problem("代理选择重复，请重新预览")
  return skipped
}

// Duplicates and name conflicts are resolved across the entire file before slicing.
export function previewPage(index, { page = 1, pageSize = 20, excluded = [] }) {
  const { rows, revision } = index
  if (![page, pageSize].every(n => Number.isSafeInteger(n) && n > 0)) throw problem("页码和每页条数必须是正整数")
  pageSize = Math.min(pageSize, 1000)
  const skipped = exclusions(rows, excluded)
  const counts = index.counts ?? { add: 0, rename: 0, reuse: 0, skip: 0, error: 0 }
  if (!index.counts) for (const row of rows) counts[row.action]++
  let selected = counts.add + counts.rename
  for (const i of skipped) if (eligible(rows[i])) selected--
  const start = (page - 1) * pageSize
  const items = rows.slice(start, start + pageSize)
  return { rows: index.matches ? previewRows(index, items) : items, total: rows.length, page, pageSize, revision, counts, selected }
}

export function importIndices({ rows }, { indices, excluded }) {
  // Legacy clients send explicit indices. Never interpret an omitted selection as "all".
  if (indices !== undefined) {
    if (excluded !== undefined) throw problem("请只提交一种代理选择方式")
    return indices
  }
  const skipped = exclusions(rows, excluded)
  return rows.filter(row => eligible(row) && !skipped.has(row.index)).map(row => row.index)
}
