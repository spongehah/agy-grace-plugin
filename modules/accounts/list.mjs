import { problem } from "../../core/gateway.mjs"
import { periods } from "../../core/periods.mjs"

const sorts = ["", "joined", "quota", "reset", "last", "busy", "calls", "tokens", "cost"]
const metrics = ["on", "rest", "quota", "off", "google"]

function positive(value) {
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw problem("分页参数必须是正整数")
  return n
}

export function pageOf(rows, query) {
  const pageSize = Math.min(1000, positive(query.pageSize ?? 20))
  const requested = positive(query.page ?? 1)
  const total = rows.length
  const page = Math.min(requested, Math.ceil(total / pageSize) || 1)
  const items = rows.slice((page - 1) * pageSize, page * pageSize)
  return { items, total, page, pageSize }
}

function matchesStatus(login, summary, status, access) {
  if (!status) return true
  if (status === "in-flight") return access.busy(login) > 0
  if (status === "reset-soon") return summary.resetSoon
  return summary.labels.includes(status)
}

function usageValue(key, sort, totals, costs) {
  if (!totals) return null
  const reading = totals.get(key)
  if (sort === "last") return Date.parse(reading?.lastUsed)
  const u = reading?.usage[0]
  if (sort === "calls") return u?.calls ?? 0
  if (sort === "tokens") return u ? u.input + u.output : 0
  const row = costs?.get(key)
  if (!row) return costs && !u?.calls && !u?.input && !u?.output ? 0 : null
  return row.unpriced && row.cost === 0 ? null : row.cost
}

// Stage one retains login references and one scalar sort key, never display rows.
export async function accountPage(rows, proxies, query, access) {
  const { view = "accounts", pool, status, plan, proxy, sort = "joined", direction = "desc" } = query
  const metric = query.metric || "all"
  const period = periods.find(value => String(value) === String(query.period ?? 24))
  if (view !== "accounts" || (metric !== "all" && !metrics.includes(metric)) || !sorts.includes(sort) ||
      !["asc", "desc"].includes(direction) || !period) throw problem("列表筛选或排序参数无效")
  const q = (query.q ?? "").trim().toLowerCase()
  const selection = query.projection === "selection"
  const needStatus = !selection || ["rest","quota","google"].includes(metric) || pool ||
    (status && status !== "in-flight") || sort === "quota" || sort === "reset"
  const counts = { all: rows.length, on: 0, rest: 0, quota: 0, off: 0, google: 0 }
  const options = { status: new Set(), pool: new Set(), plan: new Set(), proxy: new Set(proxies.slice(0,20).map(p => p.name)) }
  const matches = [], values = new Map()
  let nextMetricExpiry = null
  for (const login of rows) {
    const summary = needStatus ? access.summary(login) : null
    const enabled = login.on ? "on" : "off"
    if (!selection) {
      counts[enabled]++
      if (summary.rest) counts.rest++
      if (summary.quota) counts.quota++
      if (summary.google) counts.google++
      options.plan.add(access.plan(login))
      const mode = access.proxyMode(login)
      if (mode) options.proxy.add(mode)
      for (const label of summary.labels) options.status.add(label)
      for (const pool of summary.pools) options.pool.add(pool)
      const at = summary.nextMetricExpiry
      if (at && (nextMetricExpiry === null || at < nextMetricExpiry)) nextMetricExpiry = at
    }
    if (metric !== "all" && metric !== enabled && !summary?.[metric]) continue
    if ((plan && access.plan(login) !== plan) || (proxy && access.proxyName(login) !== proxy) ||
        (pool && !summary.pools.includes(pool)) || !matchesStatus(login, summary, status, access)) continue
    if (q) {
      const names = [login.user, access.name(login), access.proxyName(login)].join(" ").toLowerCase()
      if (!names.includes(q) && !(names + " " + access.proxyUrl(login).toLowerCase()).includes(q)) continue
    }
    matches.push(login)
    if (sort === "joined") values.set(login, Date.parse(login.joinedAt))
    if (sort === "busy") values.set(login, access.busy(login))
    if (sort === "quota") values.set(login, summary.quotaValue)
    if (sort === "reset") values.set(login, summary.resetValue)
  }

  // A usage sort needs only the requested window for candidates surviving the filters.
  if (matches.length && ["calls", "tokens", "last", "cost"].includes(sort)) {
    const [totals, costs] = await Promise.all([
      access.usage(matches, sort, period),
      sort === "cost" ? access.prices(period) : null,
    ])
    for (const login of matches) values.set(login, usageValue(login.key, sort, totals, costs))
  }
  if (sort) matches.sort((a, b) => {
    const x = values.get(a), y = values.get(b)
    if (!Number.isFinite(x)) return Number.isFinite(y) ? 1 : 0
    if (!Number.isFinite(y)) return -1
    return direction === "asc" ? x - y : y - x
  })
  const result = pageOf(matches, query)
  if (selection) return result
  const filters = Object.fromEntries(Object.entries(options).map(([key, set]) => [key, [...set].filter(Boolean).sort()]))
  return { ...result, metrics: counts, filters, moreProxies: proxies.length > 20, nextMetricExpiry }
}
