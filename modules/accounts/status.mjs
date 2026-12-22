const list = value => Array.isArray(value) ? value : []
const text = value => typeof value === "string" ? value.trim() : ""
export const planOf = record => text(record?.plan)
const restLabels = new Map([
  ["quota", "配额耗尽"], ["verify", "需验证"], ["auth", "认证失败"], ["restricted", "账号受限"],
])

function epoch(value) {
  const ms = Date.parse(text(value))
  return ms > 0 ? ms : null
}
const timestamp = ms => ms ? new Date(ms).toISOString() : null
const iso = value => timestamp(epoch(value))

// Visit the same readings for list filters, row details and the external API.
// quotas.json keeps routing metadata parallel to windows.
function visitWindows(entry, now, visit) {
  const rows = list(entry?.quota?.windows)
  const spans = list(entry?.spans)
  const pools = new Set()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row?.pool && (row.aside || spans[i]?.aside)) pools.add(row.pool)
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row || typeof row !== "object") continue
    const meta = spans[i]
    // Model entries copy the tightest shared pool window. Keep each pool's own readings.
    if (pools.has(row.pool) && !row.aside && !meta?.aside) continue
    const reset = epoch(row.resetsAt)
    const stale = Boolean(row.notReadSince || (row.resetsAt && !(reset > now)))
    const known = !stale && !row.text && row.display !== "Limits not available" &&
      Number.isFinite(row.used) && row.used >= 0 && row.used <= 100
    visit(row, meta, text(row.pool), known ? row.used : null, reset, stale)
  }
}

const windowModel = (row, meta) => text(meta?.model) || text(row.model)
// Go records durations in nanoseconds.
const windowSpan = meta => Number.isFinite(meta?.span) && meta.span > 0 ? meta.span / 1e9 : null

function quotaFailure(why) {
  if (/#3501|valid license of this product/i.test(why)) return "无有效许可"
  if (/verification required|VALIDATION_REQUIRED|needs to be verified|verify your account/i.test(why)) return "需验证"
  if (/due to be renewed/i.test(why)) return "登录待续期"
  if (/sign in again|sign-in (?:has expired|no longer works)|invalid_grant/i.test(why)) return "需重新登录"
  if (/network|proxy|timed? ?out|deadline exceeded/i.test(why)) return "配额读取网络异常"
  if (/not eligible|eligibility check failed|unsupported (?:country|region)/i.test(why)) return "资格检查未通过"
}

// One immutable file snapshot serves every row in the table. Group once by account.
const indexed = new WeakMap()
function byAccount(source, key) {
  if (!source || typeof source !== "object") return []
  let groups = indexed.get(source)
  if (!groups) {
    groups = new Map()
    for (const k of Object.keys(source)) {
      const account = k.split("/", 1)[0]
      if (!groups.has(account)) groups.set(account, [])
      groups.get(account).push(k)
    }
    indexed.set(source, groups)
  }
  return groups.get(key) ?? []
}

function savedRests(key, rests, notices, now) {
  const active = []
  for (const [source, notice] of [[rests, false], [notices, true]]) {
    for (const k of byAccount(source, key)) {
      const row = source[k]
      if (notice && Date.parse(rests?.[k]?.until) > now) continue
      active.push({ ...row, notice, model: text(row?.model) || k.slice(key.length + 1) })
    }
  }
  return active
}

// Listing and refresh share the same public fields, never raw quota errors or links.
export function quotaDetails(entry, now = Date.now()) {
  const quota_windows = []
  visitWindows(entry, now, (row, meta, pool, used, reset, stale) => {
    const model = windowModel(row, meta)
    const models = list(meta?.models).map(text).filter(Boolean)
    quota_windows.push({
      pool, name: text(row.name), span_seconds: windowSpan(meta), models: !models.length && model ? [model] : models,
      used, remaining: used === null ? null : Number((100 - used).toFixed(6)),
      exhausted: used === null ? null : used === 100, resets_at: timestamp(reset), stale,
    })
  })
  return { quota_updated_at: iso(entry?.at), quota_windows }
}

// Official readings and gateway cooldowns are independent.
export function accountLimits(id, key, { quotas, live, rests }, now = Date.now()) {
  const rows = live ? list(live[key]) : savedRests(id + "@" + key, rests, null, now)
  const cooldowns = []
  for (const row of rows) {
    const until = iso(row?.until)
    if (!until || Date.parse(until) <= now || row.notice) continue
    cooldowns.push({
      reason: row.rate ? "rate" : text(row.why) || "other",
      by: text(row.by) || null, model: text(row.model) || null, until,
      status: Number.isInteger(row.status) && row.status >= 100 && row.status <= 599 ? row.status : null,
    })
  }
  return { ...quotaDetails(quotas?.[id + "/" + key], now), cooldowns,
    cooldown_source: live ? "live" : rests ? "file" : "unavailable" }
}

export function accountStatus(context) {
  return readStatus(context, context.user.toLowerCase(), context.login)
}

export function accountSummary(context, login, query = {}) {
  return readStatus(context, login.key ?? login.user.toLowerCase(), login, query)
}

// The list pass collects labels and numeric keys only. Allocate display tags,
// window objects and ISO timestamps only for the requested page.
function readStatus({ id, provider, rests, notices, quotas, misses, live, now = Date.now() }, key, login, query) {
  const entry = quotas?.[id + "/" + key]
  const asOf = epoch(entry?.at)
  const tags = query ? null : []
  const windows = query ? null : []
  const labels = []
  const summary = query && { rest: false, quota: false, google: false, labels, pools: [], nextMetricExpiry: null }
  if (query?.status === "reset-soon") summary.resetSoon = false
  if (query?.sort === "quota") summary.quotaValue = Infinity
  if (query?.sort === "reset") summary.resetValue = Infinity
  let healthy = true
  function add(label, tone, fields) {
    if (!labels.includes(label)) labels.push(label)
    if (tone !== "ok" && tone !== "info") healthy = false
    if (tags) tags.push({ label, tone, ...fields })
  }
  function expiry(ms) {
    if (summary && ms > now && (summary.nextMetricExpiry === null || ms < summary.nextMetricExpiry)) summary.nextMetricExpiry = ms
  }
  // Keep diagnostics categorical. Raw messages can contain verification links or credentials.
  function failure(why, fallback, tone, detail) {
    const disabled = /disabled in this account for violation of Terms of Service|Google has disabled this account's access to Antigravity/i.test(why)
    const label = disabled ? "Google 已停用" : quotaFailure(why) || fallback
    if (summary && disabled) summary.google = true
    if (!labels.includes(label)) add(label, tone, tags && { ...(disabled && { googleDisabled: true }), ...(detail && { detail }) })
  }

  // The live list includes current cooldowns and unexpired notices, including per-model ones.
  const rows = live ? list(live.accountRests?.[key]) : savedRests(id + "@" + key, rests, notices, now)
  for (const row of rows) {
    const until = epoch(row?.until)
    const model = text(row?.model)
    const rate = row?.why === "rate" || row?.rate
    const scope = tags && { ...(model && { model }), ...(until && { until: timestamp(until) }) }
    if (row?.notice) {
      // Magpie retains a notice without a vendor deadline for up to 35 days.
      if (until ? until <= now : !(Date.parse(row.at) > now - 35 * 86400000)) continue
      if (!rate && row.why !== "quota") continue
      add(rate ? "曾限流" : "曾耗尽配额", "info", tags && { detail: "历史通知，当前冷却状态以网关为准",
        ...(!rate && until && { timing: "notice" }), ...scope })
      continue
    }
    if (!(until > now)) continue
    const cooldown = rate ? "rate" : row.why === "quota" ? "quota" : "other"
    if (summary) {
      summary.rest = true
      if (cooldown === "quota") summary.quota = true
      expiry(until)
    } else scope.cooldown = cooldown
    if (row.why === "restricted" && row.by === "disabled" && row.vendor === "Google") {
      if (summary) summary.google = true
      add("Google 已停用", "bad", tags && { googleDisabled: true, detail: "Google 已停用此账号的 Antigravity 服务。时间为 Magpie 的重试期限。", ...scope })
    } else {
      const label = rate ? "限流" : restLabels.get(row.why) || (model ? "模型冷却" : "冷却中")
      add(label, "warn", tags && cooldown === "quota" ? { timing: "cooldown", detail: "网关冷却结束后可重试", ...scope } : scope)
    }
  }

  const current = (live?.byUser ? live.byUser.get(key) : list(live?.account?.logins).find(l => text(l?.user).toLowerCase() === key)) ?? login
  const host = live ?? provider
  if (current?.lapsed) failure(current.lapsed, "需重新登录", "bad")
  if (host?.off && (!host.offUntil || Date.parse(host.offUntil) > now)) {
    add("提供商已停用", "muted", tags && host.offUntil && { until: iso(host.offUntil) })
  }
  if (host?.switchOnly) add("仅切换登录", "info")
  const timedOff = Date.parse(current?.offUntil) > now
  if (timedOff || (current?.paused && !current.offUntil)) {
    add("已暂停", "muted", tags && timedOff && { until: iso(current.offUntil) })
  } else if (current?.on === false && !current.offUntil) {
    add("已停用", "muted")
  } else if (current?.on || current?.offUntil) {
    add("已启用", "ok", tags && { detail: "账号开关已开启" })
  }
  if (login?.first) add("首选", "info")
  if (text(live?.account?.agyOn).toLowerCase() === key) add("agy 当前登录", "info")

  let hasWindows = false, hasReading = false, hasStale = false
  const exhausted = new Map()
  visitWindows(entry, now, (row, meta, pool, used, reset, stale) => {
    hasWindows = true
    if (stale) hasStale = true
    if (used !== null) hasReading = true
    if (summary) {
      if (pool && !summary.pools.includes(pool)) summary.pools.push(pool)
      if (used !== null && (!query.pool || query.pool === pool)) {
        if (query.status === "reset-soon" && reset && reset <= now + 3_600_000) summary.resetSoon = true
        if (query.sort === "quota") summary.quotaValue = Math.min(summary.quotaValue, 100 - used)
        if (query.sort === "reset" && reset) summary.resetValue = Math.min(summary.resetValue, reset)
      }
    } else {
      const model = windowModel(row, meta)
      windows.push({ pool, name: text(row.name), used, span: windowSpan(meta), resetsAt: timestamp(reset), stale,
        ...(used === null && { display: stale ? "待更新" : "暂无读数" }), ...(model && { model }) })
    }
    // All exhausted windows in a pool must reset. Any unknown deadline wins.
    if (used !== 100) return
    const model = pool || windowModel(row, meta)
    const previous = exhausted.get(model)
    if (previous !== null && (!previous || !reset || reset > previous)) exhausted.set(model, reset)
  })

  // A newer failed read can coexist with the last good snapshot. A held reading is not an error.
  const miss = list(misses?.[id + "|" + key]).at(-1)
  if (text(miss?.why) && Date.parse(miss.to) > (asOf ?? 0)) {
    failure(miss.why, "配额读取失败", "warn", "最近一次配额读取失败")
  } else if (!hasWindows) {
    add("未读取配额", "muted")
  }
  for (const [model, reset] of exhausted) {
    if (summary) {
      summary.quota = true
      expiry(reset)
    }
    const until = tags && timestamp(reset)
    if (tags?.some(t => t.timing === "cooldown" && (t.model || "") === model && t.until === until)) continue
    add("配额耗尽", "warn", tags && { timing: "reset", model, until, detail: "额度窗口已用尽" })
  }
  if (hasStale) add("配额待更新", "muted")
  if (live && current?.on && hasReading && healthy) {
    add("正常", "ok", tags && { detail: "已有有效额度读数，网关当前未报告限制" })
  }
  return summary ?? { tags, windows, asOf: timestamp(asOf) }
}
