import test from "node:test"
import assert from "node:assert/strict"
import { accountStatus, accountSummary } from "../modules/accounts/status.mjs"

const at = "2026-12-17T09:00:00.000Z"
const until = "2026-12-17T11:00:00.000Z"
const now = Date.parse("2026-12-17T10:00:00Z")
const user = "A@example.com"
const ref = "agy-cli@a@example.com"
const status = data => accountStatus({ id: "agy-cli", user, now, ...data })
const labels = data => status(data).tags.map(t => t.label)
const quotas = { "agy-cli/a@example.com": {
  at,
  quota: { windows: [
    { name: "Gemini 4", pool: "Gemini", used: 95 },
    { name: "5 hours", pool: "Gemini", aside: true, used: 0, resetsAt: until },
    { name: "7 days", pool: "Gemini", aside: true, used: 95, resetsAt: until },
    { name: "5 hours", pool: "Claude & GPT", aside: true, used: 100, resetsAt: at },
    { name: "7 days", pool: "Claude & GPT", aside: true, used: 0, display: "Limits not available", text: true },
    { name: "daily", used: 0, notReadSince: at },
    { name: "trial", used: 32 },
  ] },
  spans: [{ model: "gemini-4" }, { span: 18_000e9 }, { span: 604_800e9 }, {}, {}, {}, { model: "extra" }],
} }

test("pool windows replace copies and preserve measured zero, missing and elapsed readings", () => {
  const result = status({ quotas })
  assert.equal(result.asOf, at)
  assert.deepEqual(result.windows.map(w => [w.name, w.used, w.span, w.stale]), [
    ["5 hours", 0, 18000, false], ["7 days", 95, 604800, false],
    ["5 hours", null, null, true], ["7 days", null, null, false],
    ["daily", null, null, true], ["trial", 32, null, false],
  ])
  assert.equal(result.windows.at(-1).model, "extra")
  assert.equal(result.windows[0].resetsAt, until)
  assert.ok(labels({ quotas }).includes("配额待更新"))
})

test("only explicit Google disablement applies, and only while the rest lasts", () => {
  const rest = { why: "restricted", by: "disabled", vendor: "Google", status: 403, until, said: "private" }
  const rests = { [ref]: rest }
  assert.ok(labels({ rests }).includes("Google 已停用"))
  for (const change of [{ until: at }, { by: "restricted" }, { vendor: "" }, { why: "other" }]) {
    assert.ok(!labels({ rests: { [ref]: { ...rest, ...change } } }).includes("Google 已停用"))
  }
  assert.ok(!labels({ rests, live: { off: false } }).includes("Google 已停用"))
  assert.doesNotMatch(JSON.stringify(status({ rests })), /private/)
})

test("only current gateway rests carry cooldown categories, independently of labels and timestamps", () => {
  const live = { accountRests: { "a@example.com": [
    { why: "quota", until },
    { why: "rate", model: "brief", until },
    { why: "quota", rate: true, model: "rate-over-quota", until },
    { why: "verify", model: "blocked", until },
    { why: "other", model: "expired", until: new Date(now).toISOString() },
    { why: "quota", model: "past", notice: true, at, until },
  ] } }
  const data = structuredClone(quotas)
  data["agy-cli/a@example.com"].quota.windows[1].used = 100
  const { tags } = status({ live, quotas: data, login: { offUntil: until } })
  assert.deepEqual(tags.filter(t => Object.hasOwn(t, "cooldown")).map(t => [t.model, t.cooldown]), [
    [undefined, "quota"], ["brief", "rate"], ["rate-over-quota", "rate"], ["blocked", "other"],
  ])
  assert.ok(tags.some(t => t.timing === "reset"))
  assert.ok(tags.some(t => t.timing === "notice"))
  assert.ok(tags.some(t => t.label === "已暂停"))
})

test("Google disablement is explicit on active rests, lapsed logins and newer quota failures", () => {
  const reason = "Google has disabled this account's access to Antigravity"
  const rest = { why: "restricted", by: "disabled", vendor: "Google", until }
  const disabled = data => status({ quotas, ...data }).tags.filter(t => t.googleDisabled === true)
  const failure = to => ({ misses: { "agy-cli|a@example.com": [{ why: reason, to }] } })
  assert.deepEqual(disabled({ rests: { [ref]: rest } }).map(t => t.cooldown), ["other"])
  for (const data of [{ login: { lapsed: reason } }, failure("2026-12-17T09:30:00Z")]) {
    const tags = disabled(data)
    assert.equal(tags.length, 1)
    assert.equal(tags[0].label, "Google 已停用")
    assert.ok(!Object.hasOwn(tags[0], "cooldown"))
  }
  for (const data of [failure(at), { login: { lapsed: "HTTP 403" } },
    { rests: { [ref]: { ...rest, until: at } } }, { rests: { [ref]: { ...rest, vendor: "" } } }]) {
    assert.deepEqual(disabled(data), [])
  }
})

test("live model rests, notice-only limits and account state remain distinct", () => {
  const live = {
    account: { agyOn: user, logins: [{ user, on: true }] },
    accountRests: { "a@example.com": [
      { why: "quota", rate: true, until, model: "gemini", error: "private" },
      { why: "verify", until, link: "private" },
      { why: "quota", model: "claude", notice: true, at, until: "0001-01-01T00:00:00Z" },
    ] },
  }
  const result = status({ live, login: { on: false, lapsed: "private" } })
  assert.deepEqual(result.tags.map(t => t.label), ["限流", "需验证", "曾耗尽配额", "已启用", "agy 当前登录", "未读取配额"])
  assert.equal(result.tags.find(t => t.label === "限流").model, "gemini")
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test("disk fallback respects timed pauses, login failure and notice retention by model", () => {
  const notices = {
    [ref + "/gemini"]: { why: "rate", at },
    [ref + "/expired"]: { why: "quota", at, until: at },
    [ref + "/old"]: { why: "rate", at: "2025-01-01T00:00:00Z" },
    [ref + ".other"]: { why: "quota", at },
  }
  const data = { login: { on: false, offUntil: until, lapsed: "private" }, provider: { off: true }, notices }
  const result = status(data)
  assert.deepEqual(result.tags.map(t => t.label), ["曾限流", "需重新登录", "提供商已停用", "已暂停", "未读取配额"])
  assert.equal(result.tags[0].model, "gemini")
  assert.ok(labels({ login: { on: false, offUntil: at } }).includes("已启用"))
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test("a newer failed reading does not erase a good one or leak error text", () => {
  const read = miss => status({ quotas, misses: { "agy-cli|a@example.com": [miss] } })
  const why = "verification required. private"
  const result = read({ why, to: "2026-12-17T09:30:00Z" })
  assert.ok(result.tags.some(t => t.label === "需验证"))
  assert.equal(result.windows[1].used, 95)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.deepEqual(read({ why, to: at }), status({ quotas }))
  assert.deepEqual(read({ held: at, to: until }), status({ quotas }))
  for (const [why, label] of [["HTTP 403", "配额读取失败"], ["403 #3501", "无有效许可"], ["sign-in is due to be renewed", "登录待续期"]]) {
    assert.ok(read({ why, to: "2026-12-17T09:30:00Z" }).tags.some(t => t.label === label))
  }
})

test("unreadable or absent data never fabricates a measured quota or healthy login", () => {
  const missing = status({ rests: null, notices: null, quotas: null, misses: null })
  assert.equal(missing.asOf, null)
  assert.deepEqual(missing.windows, [])
  assert.deepEqual(missing.tags.map(t => t.label), ["未读取配额"])
  const bad = status({ quotas: { "agy-cli/a@example.com": {
    quota: { windows: [null, { used: -1 }, { used: "31" }, { used: 0, resetsAt: "unknown" }] },
  } } })
  assert.deepEqual(bad.windows.map(w => w.used), [null, null, null])
})

test("distinguishes vendor disablement and exhaustion of one shared pool", () => {
  const disabled = status({ login: { lapsed: "Google has disabled this account's access to Antigravity" } })
  assert.ok(disabled.tags.some(t => t.label === "Google 已停用"))
  const data = structuredClone(quotas)
  data["agy-cli/a@example.com"].quota.windows[1].used = 100
  const exhausted = status({ quotas: data }).tags.find(t => t.label === "配额耗尽")
  assert.equal(exhausted.model, "Gemini")
  assert.equal(exhausted.until, until)
})

test("only active quota cooldowns and dated quota notices have countdowns", () => {
  const live = { accountRests: { "a@example.com": [
    { why: "quota", model: "gemini", until: "2026-12-17T19:00:00+08:00" },
    { why: "quota", model: "claude", notice: true, at, until },
    { why: "quota", model: "unknown", notice: true, at },
    { why: "quota", model: "expired", until: at },
    { why: "quota", model: "expired-notice", notice: true, at, until: at },
    { why: "quota", rate: true, until },
    { why: "verify", until },
  ] } }
  const { tags } = status({ live })
  assert.deepEqual(tags.filter(t => t.timing).map(t => [t.label, t.model, t.timing, t.until]), [
    ["配额耗尽", "gemini", "cooldown", until], ["曾耗尽配额", "claude", "notice", until],
  ])
  assert.ok(tags.some(t => t.model === "unknown" && t.label === "曾耗尽配额"))
  assert.ok(!tags.some(t => t.model?.startsWith("expired")))
})

test("exhaustion lasts to the latest known reset per scope unless any exhausted window lacks a reset", () => {
  const later = "2026-12-20T10:00:00.000Z"
  const windows = [
    { pool: "Gemini", used: 100, resetsAt: until },
    { pool: "Gemini", used: 100, resetsAt: later },
    { pool: "Claude", used: 100, resetsAt: until },
    { pool: "Claude", used: 100 },
    { model: "other", used: 100, resetsAt: until },
    { model: "other", used: 95, resetsAt: later },
    { pool: "expired", used: 100, resetsAt: at },
  ]
  for (const rows of [windows, [...windows].reverse()]) {
    const { tags } = status({ quotas: { "agy-cli/a@example.com": { at, quota: { windows: rows } } } })
    const exhausted = tags.filter(t => t.label === "配额耗尽")
    assert.equal(exhausted.length, 3)
    assert.ok(exhausted.every(t => t.timing === "reset"))
    assert.deepEqual(Object.fromEntries(exhausted.map(t => [t.model, t.until])), { Gemini: later, Claude: null, other: until })
  }
})

test("first-pass labels, metrics and sort keys agree with row details across live and saved states", () => {
  const key = user.toLowerCase()
  const login = { key, user, on: true, first: true }
  const later = "2026-12-18T00:00:00Z"
  const exhausted = { ["agy-cli/" + key]: { at, quota: { windows: [
    { pool: "A", used: 100, resetsAt: until }, { pool: "A", used: 100, resetsAt: later },
    { pool: "B", used: 100, resetsAt: until }, { pool: "B", used: 100 },
  ] } } }
  const live = { byUser: new Map([[key, { on: true }]]), account: { agyOn: user } }
  const disabled = "Google has disabled this account's access to Antigravity"
  for (const data of [
    {}, { quotas }, { quotas: exhausted },
    { live, quotas: { ["agy-cli/" + key]: { quota: { windows: [{ used: 12 }] } } } },
    { live: { ...live, accountRests: { [key]: [
      { why: "quota", model: "A", until: later }, { why: "rate", until },
      { why: "restricted", by: "disabled", vendor: "Google", until: at },
    ] } }, quotas: exhausted },
    { rests: { [ref]: { why: "quota", rate: true, until } }, notices: { [ref + "/other"]: { why: "quota", until } } },
    { rests: { [ref]: { why: "restricted", by: "disabled", vendor: "Google", until } } },
    { live: { ...live, byUser: new Map([[key, { lapsed: disabled, offUntil: until }]]) } },
    { provider: { off: true }, quotas, misses: { ["agy-cli|" + key]: [{ why: disabled, to: until }] } },
  ]) {
    const context = { id: "agy-cli", now, ...data }
    const { tags, windows } = accountStatus({ ...context, login, user })
    const dates = tags.filter(t => t.cooldown || t.timing === "reset").map(t => Date.parse(t.until)).filter(t => t > now)
    const expected = {
      rest: tags.some(t => !!t.cooldown),
      quota: tags.some(t => t.cooldown === "quota") || windows.some(w => w.used === 100),
      google: tags.some(t => t.googleDisabled),
      labels: [...new Set(tags.map(t => t.label))],
      pools: [...new Set(windows.map(w => w.pool).filter(Boolean))],
      nextMetricExpiry: dates.length ? Math.min(...dates) : null,
    }
    assert.deepEqual(accountSummary(context, login), expected)
    for (const pool of ["", "A", "B", "Gemini", "missing"]) {
      const readings = windows.filter(w => w.used != null && (!pool || w.pool === pool))
      const resetValue = Math.min(...readings.filter(w => w.resetsAt).map(w => Date.parse(w.resetsAt)))
      const quotaValue = Math.min(...readings.map(w => 100 - w.used))
      assert.deepEqual(accountSummary(context, login, { pool, sort: "quota" }), { ...expected, quotaValue })
      assert.deepEqual(accountSummary(context, login, { pool, sort: "reset", status: "reset-soon" }),
        { ...expected, resetValue, resetSoon: resetValue <= now + 3_600_000 })
    }
  }
})

test("summary skips display-only window fields", () => {
  const row = { pool: "A", used: 10, get name() { assert.fail("read window name") } }
  const span = { get span() { assert.fail("read window duration") } }
  const quotas = { "agy-cli/a@example.com": { quota: { windows: [row] }, spans: [span] } }
  const summary = accountSummary({ id: "agy-cli", now, quotas }, { user }, { sort: "quota" })
  assert.equal(summary.quotaValue, 90)
})
