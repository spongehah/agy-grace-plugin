const list = value => Array.isArray(value) ? value : []
const text = value => typeof value === "string" ? value.trim() : ""
const restLabels = new Map([
  ["quota", "配额耗尽"], ["verify", "需验证"], ["auth", "认证失败"], ["restricted", "账号受限"],
])

function iso(value) {
  const ms = Date.parse(text(value))
  return ms > 0 ? new Date(ms).toISOString() : null
}

// quotas.json keeps routing metadata parallel to windows. Its durations are Go nanoseconds.
function quotaWindows(entry, now, includeModels = false) {
  const rows = list(entry?.quota?.windows)
  const spans = list(entry?.spans)
  const pools = new Set()
  for (const [i, row] of rows.entries()) {
    if (row?.pool && (row.aside || spans[i]?.aside)) pools.add(row.pool)
  }

  const windows = []
  for (const [i, row] of rows.entries()) {
    if (!row || typeof row !== "object") continue
    const meta = spans[i]
    // Model entries copy the tightest shared pool window. Keep each pool's own readings.
    if (pools.has(row.pool) && !row.aside && !meta?.aside) continue
    const model = text(meta?.model) || text(row.model)
    const resetsAt = iso(row.resetsAt)
    const stale = Boolean(row.notReadSince || (row.resetsAt && !(Date.parse(resetsAt) > now)))
    const known = !stale && !row.text && row.display !== "Limits not available" &&
      Number.isFinite(row.used) && row.used >= 0 && row.used <= 100
    const models = includeModels && list(meta?.models).map(text).filter(Boolean)
    windows.push({
      pool: text(row.pool), name: text(row.name), used: known ? row.used : null,
      span: Number.isFinite(meta?.span) && meta.span > 0 ? meta.span / 1e9 : null,
      resetsAt, stale,
      ...(!known && { display: stale ? "待更新" : "暂无读数" }),
      ...(model && { model }),
      ...(includeModels && { models: !models.length && model ? [model] : models }),
    })
  }
  return windows
}

// Keep diagnostics categorical. Raw messages may contain verification links or proxy credentials.
function failureTag(why, fallback) {
  if (/disabled in this account for violation of Terms of Service|Google has disabled this account's access to Antigravity/i.test(why)) {
    return { label: "Google 已停用", googleDisabled: true }
  }
  return { label: quotaFailure(why) || fallback }
}

function quotaFailure(why) {
  if (/#3501|valid license of this product/i.test(why)) return "无有效许可"
  if (/verification required|VALIDATION_REQUIRED|needs to be verified|verify your account/i.test(why)) return "需验证"
  if (/due to be renewed/i.test(why)) return "登录待续期"
  if (/sign in again|sign-in (?:has expired|no longer works)|invalid_grant/i.test(why)) return "需重新登录"
  if (/network|proxy|timed? ?out|deadline exceeded/i.test(why)) return "配额读取网络异常"
  if (/not eligible|eligibility check failed|unsupported (?:country|region)/i.test(why)) return "资格检查未通过"
}

function restTag(rest, now) {
  const until = iso(rest?.until)
  const model = text(rest?.model)
  const scope = { ...(model && { model }), ...(until && { until }) }
  const rate = rest?.why === "rate" || rest?.rate
  if (rest?.notice) {
    // Magpie retains a notice without a vendor deadline for up to 35 days.
    if (until ? Date.parse(until) <= now : !(Date.parse(rest.at) > now - 35 * 86400000)) return
    if (!rate && rest.why !== "quota") return
    return { label: rate ? "曾限流" : "曾耗尽配额", tone: "info", detail: "历史通知，当前冷却状态以网关为准",
      ...(!rate && until && { timing: "notice" }), ...scope }
  }
  if (!(Date.parse(until) > now)) return
  // Only live rests carry a cooldown category. A notice or a full quota
  // window may have a deadline without blocking any gateway request.
  scope.cooldown = rate ? "rate" : rest.why === "quota" ? "quota" : "other"
  if (rest.why === "restricted" && rest.by === "disabled" && rest.vendor === "Google") {
    return { label: "Google 已停用", googleDisabled: true, tone: "bad", detail: "Google 已停用此账号的 Antigravity 服务。时间为 Magpie 的重试期限。", ...scope }
  }
  const label = rate ? "限流" : restLabels.get(rest.why) || (model ? "模型冷却" : "冷却中")
  if (rest.why === "quota" && !rate) {
    return { label, tone: "warn", timing: "cooldown", detail: "网关冷却结束后可重试", ...scope }
  }
  return { label, tone: "warn", ...scope }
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

// Official readings and gateway cooldowns are independent. Never expose a
// raw error, verification link, login key or historical notice to a caller.
export function accountLimits(id, key, { quotas, live, rests }, now = Date.now()) {
  const entry = quotas?.[id + "/" + key]
  const quota_windows = quotaWindows(entry, now, true).map(w => ({
    pool: w.pool, name: w.name, span_seconds: w.span, models: w.models,
    used: w.used, remaining: w.used === null ? null : Number((100 - w.used).toFixed(6)),
    exhausted: w.used === null ? null : w.used === 100, resets_at: w.resetsAt, stale: w.stale,
  }))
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
  return { quota_updated_at: iso(entry?.at), quota_windows, cooldowns,
    cooldown_source: live ? "live" : rests ? "file" : "unavailable" }
}

export function accountStatus({ id, user, login, provider, rests, notices, quotas, misses, live, now = Date.now() }) {
  const key = user.toLowerCase()
  const entry = quotas?.[id + "/" + key]
  const asOf = iso(entry?.at)
  const windows = quotaWindows(entry, now)
  const tags = []

  // The live list includes current cooldowns and unexpired notices, including per-model ones.
  const rows = live ? list(live.accountRests?.[key]) : savedRests(id + "@" + key, rests, notices, now)
  for (const row of rows) {
    const tag = restTag(row, now)
    if (tag) tags.push(tag)
  }
  const current = list(live?.account?.logins).find(l => text(l?.user).toLowerCase() === key) ?? login
  const host = live ?? provider
  if (current?.lapsed) {
    const failure = failureTag(current.lapsed, "需重新登录")
    if (!tags.some(t => t.label === failure.label)) tags.push({ ...failure, tone: "bad" })
  }
  if (host?.off && (!host.offUntil || Date.parse(host.offUntil) > now)) {
    tags.push({ label: "提供商已停用", tone: "muted", ...(host.offUntil && { until: iso(host.offUntil) }) })
  }
  if (host?.switchOnly) tags.push({ label: "仅切换登录", tone: "info" })
  const timedOff = Date.parse(current?.offUntil) > now
  if (timedOff || (current?.paused && !current.offUntil)) {
    tags.push({ label: "已暂停", tone: "muted", ...(timedOff && { until: iso(current.offUntil) }) })
  } else if (current?.on === false && !current.offUntil) {
    tags.push({ label: "已停用", tone: "muted" })
  } else if (current?.on || current?.offUntil) {
    tags.push({ label: "已启用", tone: "ok", detail: "账号开关已开启" })
  }
  if (login?.first) tags.push({ label: "首选", tone: "info" })
  if (text(live?.account?.agyOn).toLowerCase() === key) tags.push({ label: "agy 当前登录", tone: "info" })

  // A newer failed read can coexist with the last good snapshot. A held reading is not an error.
  const miss = list(misses?.[id + "|" + key]).at(-1)
  if (text(miss?.why) && Date.parse(miss.to) > (asOf ? Date.parse(asOf) : 0)) {
    const failure = failureTag(miss.why, "配额读取失败")
    if (!tags.some(t => t.label === failure.label)) tags.push({ ...failure, tone: "warn", detail: "最近一次配额读取失败" })
  } else if (!windows.length) {
    tags.push({ label: "未读取配额", tone: "muted" })
  }
  // A pool needs every exhausted window to reset. If any deadline is
  // unknown, the first known reset would promise recovery too early.
  const exhausted = new Map()
  for (const w of windows) {
    if (w.used !== 100) continue
    const model = w.pool || w.model || ""
    const previous = exhausted.get(model)
    if (previous === null) continue
    if (!previous || !w.resetsAt || Date.parse(w.resetsAt) > Date.parse(previous)) exhausted.set(model, w.resetsAt)
  }
  for (const [model, until] of exhausted) {
    if (tags.some(t => t.timing === "cooldown" && (t.model || "") === model && t.until === until)) continue
    tags.push({ label: "配额耗尽", tone: "warn", timing: "reset", model, until, detail: "额度窗口已用尽" })
  }
  if (windows.some(w => w.stale)) tags.push({ label: "配额待更新", tone: "muted" })
  if (live && current?.on && windows.some(w => w.used != null) && tags.every(t => t.tone === "ok" || t.tone === "info")) {
    tags.push({ label: "正常", tone: "ok", detail: "已有有效额度读数，网关当前未报告限制" })
  }
  return { tags, windows, asOf }
}
