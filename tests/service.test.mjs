import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createExternalAPI } from "../core/external-api.mjs"
import { createGateway } from "../core/gateway.mjs"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"
import { quotaRefresh } from "../modules/accounts/refresh.mjs"
import { handler } from "../server.mjs"

const linux = process.platform === "linux" && globalThis.Bun ? test : test.skip
const provider = { id: "agy-cli", proxy: "@jp", maxConcurrency: 5, accountConcurrency: { "a@x": 0 },
  models: ["test"], accountNames: { "a@x": "alpha" }, accountProxies: { "b@x": "http://name:hidden@proxy.test:8080" } }
const settings = { proxies: [{ id: "jp", name: "日本", url: "socks5://proxy.test:3128", pass: "hidden" }] }

async function fixture(run, size = 2) {
  const dir = await mkdtemp(join(tmpdir(), "grace-"))
  const save = (name, data) => writeFile(join(dir, name + ".json"), JSON.stringify(data))
  const load = async name => JSON.parse(await readFile(join(dir, name + ".json"), "utf8"))
  const calls = []
  const gateway = {
    live: async () => null,
    toggle: async (...args) => calls.push(args),
    refresh: async (...args) => calls.push(args),
    lanes: async () => ({ "agy-cli@a@x": { busy: 1, waiting: 2, limit: 0 }, secret: { busy: 4 } }),
  }
  try {
    const rows = Array.from({ length: size }, (_, i) => ({
      agent: "plugin:agy-cli", home: "agy-cli#" + i, id: String(i),
      user: (["A","B"][i] || i) + "@x", auth: "hidden", on: i > 0,
    }))
    await save("plugin-auth", Object.fromEntries(rows.map(l => [l.home, { refresh: "hidden" }])))
    await save("logins", [...rows, { agent: "plugin:agy-tui", user: "hidden" }, { agent: "plugin:agy-cli", user: "orphan", home: "agy-cli#missing" }])
    await save("providers", { providers: [provider], unrelated: [3] })
    await save("settings", settings)
    await run({ manager: createManager(createStore(dir), gateway, dir), gateway, dir, calls, load, save })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

for (const size of [10, 100, 500]) test("redacted snapshot with " + size + " accounts and live lanes", () => fixture(async ({ manager }) => {
  const state = await manager.state({ pageSize: 1000 })
  assert.equal(state.accounts.length, size)
  const [a, b] = state.accounts
  assert.equal(a.name, "alpha")
  assert.equal(a.first && a.on, true)
  assert.equal(a.limit, 0)
  assert.equal(a.proxy.name, "日本")
  assert.equal(b.proxy.url, "http://proxy.test:8080")
  assert.equal(b.limit, 5)
  assert.doesNotMatch(JSON.stringify(state), /hidden|orphan|plugin:agy/)
  assert.equal((await manager.lanes()).lanes["0"].waiting, 2)
  assert.deepEqual(Object.keys((await manager.lanes()).lanes), ["0"])
  assert.deepEqual(a.usage.map(row => row.hours), [5, 24, 168, 720, "all"])
  assert.deepEqual((await manager.usage()).stats["0"].usage, a.usage)
}, size))

test("usage costs are scoped to visible accounts and share one query per window", () => fixture(async ({ manager, gateway }) => {
  const calls = []
  gateway.costs = async (id, hours) => {
    calls.push([id, hours])
    const cost = hours === "all" ? 80 : hours / 10
    return new Map([["a@x", { cost, unpriced: 1 }], ["hidden", { cost: 99, unpriced: 0 }]])
  }
  await manager.state()
  const [a, b] = await Promise.all([manager.costs(24), manager.costs(24)])
  assert.deepEqual(a, b)
  assert.deepEqual(Object.keys(a.costs), ["0"])
  assert.deepEqual(a.costs["0"], { cost: 2.4, unpriced: 1 })
  assert.equal((await manager.costs(5)).costs["0"].cost, 0.5)
  const key = "f".repeat(64)
  const serve = handler(manager, key, 3487)
  const get = hours => serve(new Request("http://127.0.0.1:3487/api/costs?hours=" + hours, {
    headers: { host: "127.0.0.1:3487", "X-Grace-Session": key },
  }))
  for (const [hours, cost] of [[720, 72], ["all", 80], [720, 72], ["all", 80]]) {
    const response = await get(hours)
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).costs, { 0: { cost, unpriced: 1 } })
  }
  assert.equal((await get("allh")).status, 400)
  await assert.rejects(manager.costs(1), { status: 400 })
  assert.deepEqual(calls, [["agy-cli", 24], ["agy-cli", 5], ["agy-cli", 720], ["agy-cli", "all"]])
}))

test("account joinedAt normalizes login seen without changing Magpie's primary account", () => fixture(async ({ manager, load, save }) => {
  const logins = await load("logins")
  logins[0].seen = "2026-12-17T17:30:00.123456789+08:00"
  logins[1].seen = "2026-12-01T02:00:00Z"
  logins[1].first = true
  logins[2].seen = "not-a-timestamp"
  logins[3].seen = "0001-01-01T00:00:00Z"
  // The last login has no seen field.
  await save("logins", logins)
  const { accounts } = await manager.state()
  assert.deepEqual(Object.fromEntries(accounts.map(a => [a.id, a.joinedAt])), {
    0: "2026-12-17T09:30:00.123Z", 1: "2026-12-01T02:00:00.000Z", 2: null, 3: null, 4: null,
  })
  assert.deepEqual(accounts.filter(a => a.first).map(a => a.id), ["1"])
}, 5))

linux("batch proxy changes preserve unrelated fields and reject stale edits", () => fixture(async ({ manager, load, save }) => {
  const { revision } = await manager.state()
  const args = { revision, ids: ["0", "1"], choice: "@jp" }
  await manager.proxy(args)
  let data = await load("providers")
  assert.deepEqual(data.providers[0].accountProxies, { "a@x": "@jp", "b@x": "@jp" })
  assert.deepEqual(data.providers[0].models, ["test"])
  assert.deepEqual(data.unrelated, [3])
  await assert.rejects(manager.proxy(args), { status: 409 })
  await manager.proxy({ ...args, revision: (await manager.state()).revision, ids: ["1"], choice: "" })
  data = await load("providers")
  assert.deepEqual(data.providers[0].accountProxies, { "a@x": "@jp" })
  args.revision = (await manager.state()).revision
  await save("settings", { proxies: [] })
  await assert.rejects(manager.proxy(args), { status: 409 })
  assert.deepEqual(await load("providers"), data)
}))

linux("a user endpoint with the same name is never a subscription", () => fixture(async ({ manager, load, save }) => {
  const custom = { id: "agy-cli", chat: "https://example.org" }
  await save("providers", { providers: [custom] })
  await manager.proxy({ revision: (await manager.state()).revision, ids: ["0"], choice: "direct" })
  const data = await load("providers")
  assert.deepEqual(data.providers, [custom, { id: "agy-cli-plugin", accountProxies: { "a@x": "direct" }, edited: data.providers[1].edited }])
}))

linux("proxy import is bound to both file versions and previewed data", () => fixture(async ({ manager, load, save }) => {
  const payload = { proxies: [{ name: "Tokyo", protocol: "socks5", host: "proxy.test", port: 3128, password: "hidden" }] }
  const preview = await manager.preview({ payload })
  assert.doesNotMatch(JSON.stringify(preview), /hidden/)
  const args = { revision: preview.revision, payload, indices: [0] }
  await assert.rejects(manager.import({ ...args, payload: { proxies: [] } }), { status: 409 })
  await save("providers", { providers: [] })
  await assert.rejects(manager.import(args), { status: 409 })
  args.revision = (await manager.preview({ payload })).revision
  assert.deepEqual(await manager.import(args), { count: 1 })
  const data = await load("settings")
  assert.equal(data.proxyNames.jp, "Tokyo")
  assert.deepEqual(data.proxies, [{ ...settings.proxies[0], name: "Tokyo" }])
}))

test("first load sees accounts reconciled during the native provider listing", () => fixture(async ({ manager, gateway, load, save }) => {
  const logins = await load("logins")
  await save("logins", [])
  gateway.live = async () => {
    await save("logins", logins)
    return { account: { logins }, pluginConcurrency: 16 }
  }
  const data = await manager.state()
  assert.equal(data.admin, true)
  assert.equal(data.accounts.length, 2)
}))

test("Web account plans prefer live, saved login, auth metadata and then quota in that order", () => fixture(async ({ manager, gateway, load, save }) => {
  const rows = await load("logins")
  rows[0].plan = rows[1].plan = "Saved"
  await save("logins", rows)
  const auth = await load("plugin-auth")
  for (const [i, plan] of ["Older", "Older", "Google AI Pro · Trial", " ", { key: "hidden" }].entries()) {
    auth[rows[i].home].metadata = { email: rows[i].user, plan }
  }
  await save("plugin-auth", auth)
  await save("quotas", {
    "agy-cli/2@x": { quota: { plan: "Older" } },
    "agy-cli/3@x": { quota: { plan: "Google AI Ultra" } },
  })
  gateway.live = async () => ({ account: { logins: [{ user: "a@x", plan: "Live" }] } })
  const state = await manager.state()
  assert.deepEqual(Object.fromEntries(state.accounts.map(row => [row.id, row.plan])), {
    0: "Live", 1: "Saved", 2: "Google AI Pro · Trial", 3: "Google AI Ultra", 4: "",
  })
  assert.doesNotMatch(JSON.stringify(state), /hidden/)
  const filtered = await manager.state({ plan: "Google AI Pro · Trial", pageSize: 1 })
  assert.deepEqual(filtered.accounts.map(row => row.id), ["2"])
}, 5))

test("account operations are scoped and keep the last active login", () => fixture(async ({ manager, calls }) => {
  const { revision } = await manager.state()
  await assert.rejects(manager.toggle({ revision, ids: ["0", "1"], on: false }), { status: 400 })
  await assert.rejects(manager.refresh({ id: "unknown" }), { status: 409 })
  await manager.refresh({ id: "1" })
  await manager.toggle({ revision, ids: ["0"], on: false })
  assert.deepEqual(calls, [["agy-cli", "B@x"], ["agy-cli", "A@x", false]])
}))

test("removing an account requires the confirmed login and a fresh revision", () => fixture(async ({ manager, gateway, calls, load, save }) => {
  gateway.live = async id => ({ id, account: { builtin: "agy-cli", logins: await load("logins") } })
  gateway.forget = async (...args) => calls.push(args)
  const { revision } = await manager.state()
  for (const id of ["", ["0"], 0]) await assert.rejects(manager.removeaccount({ id, revision }), { status: 400 })
  await assert.rejects(manager.removeaccount({ id: "missing", revision }), { status: 409 })
  const logins = await load("logins")
  logins[0].user = "replacement@x"
  await save("logins", logins)
  await assert.rejects(manager.removeaccount({ id: "0", revision }), { status: 409 })
  assert.deepEqual(calls, [])

  // A successful Admin reply alone cannot confirm that the login disappeared.
  await assert.rejects(manager.removeaccount({ id: "0", revision: (await manager.state()).revision }), { status: 502 })
  assert.deepEqual(calls, [["agy-cli", "replacement@x"]])
  const current = (await manager.state()).revision
  gateway.live = async () => ({ account: { logins: [{ user: "other@x" }] } })
  await assert.rejects(manager.removeaccount({ id: "0", revision: current }), { status: 409 })
  gateway.live = async () => null
  await assert.rejects(manager.removeaccount({ id: "0", revision: current }), { status: 403 })
  assert.equal(calls.length, 1)
}))

test("only a paired POST can remove the sole account through its resolved Admin provider", () => fixture(async ({ dir, load, save }) => {
  const agent = "agy-cli-plugin", session = "a".repeat(64), host = "127.0.0.1:3487"
  await save("providers", { providers: [{ id: "agy-cli", chat: "https://custom.example" }, { ...provider, id: agent }] })
  const calls = []
  let fail = true
  const gateway = createGateway({ address: "0.0.0.0:4789", getKey: async () => "hidden-admin", async request(url, opts) {
    if (opts.method === "GET") return Response.json({ providers: [{ id: agent, account: { builtin: "agy-cli", logins: [{ user: "A@x" }] } }] })
    calls.push([url, opts.method, opts.headers.Authorization, JSON.parse(opts.body)])
    if (fail) throw new Error("hidden-admin")
    // Simulate Magpie hiding the agent's own login and omitting the empty provider.
    const logins = await load("logins")
    logins[0].hidden = "hidden-mark"
    await save("logins", logins)
    return Response.json({ providers: [], extra: "hidden-reply" })
  } })
  const manager = createManager(createStore(dir), gateway, dir)
  const { revision, accounts: [row] } = await manager.state()
  assert.equal(row.name, "alpha")
  const serve = handler(manager, session, 3487)
  const post = token => serve(new Request("http://" + host + "/api/removeaccount", {
    method: "POST", body: JSON.stringify({ id: row.id, revision }),
    headers: { host, "content-type": "application/json", "X-Grace-Session": token },
  }))
  assert.equal((await post("b".repeat(64))).status, 403)
  assert.deepEqual(calls, [])
  const error = await post(session)
  assert.equal(error.status, 503)
  assert.doesNotMatch(await error.text(), /hidden/)
  const expected = ["http://127.0.0.1:4789/v1/magpie/admin/login/forget", "POST", "Bearer hidden-admin", { agent, user: "A@x" }]
  assert.deepEqual(calls, [expected])
  fail = false
  assert.deepEqual(await (await post(session)).json(), { ok: true })
  assert.deepEqual(calls, [expected, expected])
}, 1))

test("toggles run together while primary promotion waits for the other changes", () => fixture(async ({ manager, gateway }) => {
  const { revision } = await manager.state()
  const seen = []
  let release
  const held = new Promise(resolve => { release = resolve })
  gateway.toggle = async (_, user) => {
    seen.push(user)
    await held
  }
  const result = manager.toggle({ revision, ids: ["0", "1", "2", "3"], on: false })
  const deadline = Date.now() + 1000
  while (seen.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  const concurrent = seen.slice()
  release()
  assert.ok((await result).results.every(r => r.ok))
  assert.deepEqual(concurrent, ["B@x", "2@x", "3@x"])
  assert.equal(seen.at(-1), "A@x")
}, 5))

test("quota refresh reports only the selected account's newer reading", () => fixture(async ({ manager, gateway, save }) => {
  const reading = at => ({ at, quota: { windows: [{ name: "5 hours", used: 0 }] } })
  const old = reading("2026-12-17T09:00:00Z")
  const newer = reading("2026-12-17T09:01:00Z")
  const quotas = { "agy-cli/a@x": old, "agy-cli/b@x": old }
  await save("quotas", quotas)

  gateway.refresh = async (provider, user) => {
    assert.deepEqual([provider, user], ["agy-cli", "A@x"])
    quotas["agy-cli/b@x"] = newer
    await save("quotas", quotas)
    return { failed: false }
  }
  assert.equal((await manager.refresh({ id: "0" })).outcome, "unchanged")
  gateway.refresh = async () => {
    quotas["agy-cli/a@x"] = newer
    await save("quotas", quotas)
    return { failed: false }
  }
  assert.equal((await manager.refresh({ id: "0" })).outcome, "updated")
  assert.equal((await manager.refresh({ id: "0" })).outcome, "unchanged")
  gateway.refresh = async () => {
    await save("quota-misses", { "agy-cli|a@x": [{ to: "2026-12-17T09:03:00Z", why: "private" }] })
  }
  assert.deepEqual(await manager.refresh({ id: "0" }), { ok: false, outcome: "failed" })
  assert.equal((await manager.refresh({ id: "0" })).outcome, "unchanged")
  gateway.refresh = async () => ({ failed: true })
  assert.equal((await manager.refresh({ id: "1" })).outcome, "failed")
}))

const batchIDs = size => Array.from({ length: size }, (_, i) => String(i))

async function waitForBatch(manager, ready) {
  const deadline = Date.now() + 3000
  do {
    const { job } = await manager.refreshbatch()
    if (ready(job)) return job
    await new Promise(resolve => setTimeout(resolve, 5))
  } while (Date.now() < deadline)
  assert.fail("quota batch did not reach the expected state")
}

// Hold the first gateway calls until the test has observed the queue. Always
// drain the background workers before the fixture removes the login files.
async function heldBatch({ manager, gateway, calls }, options, inspect, answer = () => ({})) {
  let release
  const hold = new Promise(resolve => { release = resolve })
  gateway.refresh = async (_, user) => {
    calls.push(user)
    await hold
    return answer(user)
  }
  const { job } = await manager.refreshbatch(options)
  let finished
  try {
    assert.equal(typeof job.id, "string")
    assert.ok(job.id && job.running && !job.stopping)
    assert.equal(job.concurrency, Math.min(options.concurrency ?? options.ids.length, options.ids.length))
    const active = await waitForBatch(manager, () => calls.length >= job.concurrency)
    assert.equal(active.id, job.id)
    assert.equal(calls.length, job.concurrency)
    assert.equal(active.counts.running, job.concurrency)
    assert.equal(active.counts.queued, options.ids.length - job.concurrency)
    assert.equal(active.items.length, Math.min(20, options.ids.length))
    await inspect?.(active)
  } finally {
    release()
    finished = await waitForBatch(manager, current => !current.running)
  }
  return finished
}

test("external quota refresh shares UI reservations and returns only the selected account's safe snapshot", () => fixture(async context => {
  const { manager, gateway, dir, save } = context
  const api = createExternalAPI(manager.enrollment, { directory: dir, webFactory: () => ({ async verify() {} }) })
  const key = "A_".repeat(20)
  await api.configure({ enabled: true, web_url: "http://127.0.0.1:3430", web_key: "hidden-web", api_key: key })
  async function refresh(account_id, status = 200) {
    const response = await api.handle(new Request("http://127.0.0.1:3487/v1/agy/accounts/refresh", {
      method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ account_id }),
    }))
    assert.equal(response.status, status)
    const body = await response.json()
    assert.doesNotMatch(JSON.stringify(body), /hidden|@x|(?:A_){20}/)
    return body
  }

  await refresh("missing", 409)
  await heldBatch(context, { ids: ["0"] }, async () => {
    gateway.refresh = async () => assert.fail("a reserved login cannot start a second refresh")
    await refresh("0", 409)
  })

  const at = new Date().toISOString()
  const old = new Date(Date.now() - 60_000).toISOString()
  const quotas = {
    "agy-cli/a@x": { at: old, quota: { windows: [{ name: "old", used: 80 }] } },
    "agy-cli/b@x": { at, quota: { windows: [{ name: "hidden", used: 99 }] } },
  }
  await save("quotas", quotas)
  const calls = []
  gateway.refresh = async (...args) => {
    calls.push(args)
    if (calls.length === 1) {
      quotas["agy-cli/a@x"] = { at, quota: { error: "hidden", windows: [
        { pool: "Gemini", name: "5 hours", used: 25 },
        { pool: "Claude", name: "7 days", used: 100, resetsAt: old },
      ] },
        spans: [{ span: 18_000e9, models: ["gemini-pro"] }] }
      await save("quotas", quotas)
    }
    return { failed: calls.length === 3, error: "hidden" }
  }
  // An unchanged or failed attempt must retain the last successful reading.
  for (const outcome of ["updated", "unchanged", "failed"]) {
    const result = await refresh("0")
    assert.deepEqual(result, { account_id: "0", outcome, quota_updated_at: at, quota_windows: [
      { pool: "Gemini", name: "5 hours", used: 25, remaining: 75, exhausted: false, span_seconds: 18_000,
        models: ["gemini-pro"], resets_at: null, stale: false },
      { pool: "Claude", name: "7 days", used: null, remaining: null, exhausted: null, span_seconds: null,
        models: [], resets_at: old, stale: true },
    ] })
    const listing = await api.handle(new Request("http://127.0.0.1:3487/v1/agy/accounts?account_id=0", {
      headers: { authorization: "Bearer " + key },
    }))
    const { data: [account] } = await listing.json()
    assert.equal(result.quota_updated_at, account.quota_updated_at)
    assert.deepEqual(result.quota_windows, account.quota_windows)
  }
  assert.deepEqual(calls, Array(3).fill(["agy-cli", "A@x"]))
}))

test("quota batches reject competing refreshes and stop only work still queued", () => fixture(async context => {
  const { manager, calls } = context
  assert.deepEqual(await manager.refreshbatch(), { job: null })
  const ids = batchIDs(8)
  const finished = await heldBatch(context, { ids, concurrency: 2 }, async active => {
    const item = active.items.find(row => row.outcome === "running")
    await assert.rejects(manager.refreshbatch({ ids }), { status: 409 })
    await assert.rejects(manager.refresh({ id: item.id }), { status: 409 })
    await assert.rejects(manager.stoprefresh({ id: active.id + "-stale" }), { status: 409 })
    const { job } = await manager.stoprefresh({ id: active.id })
    assert.ok(job.running && job.stopping)
  })
  assert.equal(calls.length, 2)
  for (const item of finished.items) {
    assert.equal(item.outcome, calls.includes(item.user) ? "unchanged" : "skipped")
  }
  const { job } = await manager.refreshbatch()
  assert.equal(job.id, finished.id)
  assert.deepEqual(job.items, finished.items)
}, 8))

const resolveLogin = async () => ({ provider: "agy-cli", logins: [{ id: "a", user: "a@x" }] })

test("quota progress, stop and dismissal keep pages separate from global counts and visible buttons", async () => {
  const resolve = async ids => ({ provider: "agy-cli", logins: ids.map(id => ({ id, user: id + "@x" })) })
  let release
  const hold = new Promise(resolve => { release = resolve })
  const manager = quotaRefresh(resolve, () => hold)
  const ids = batchIDs(51)
  const query = { page: "2", pageSize: "20", visible: "0,50,unknown" }
  const { job } = await manager.refreshbatch({ ids, concurrency: 2 }, query)
  try {
    assert.deepEqual(job.items.map(i => i.id), ids.slice(20, 40))
    assert.deepEqual([job.total, job.page, job.pageSize], [51, 2, 20])
    assert.deepEqual(job.counts, { updated: 0, unchanged: 0, failed: 0, skipped: 0, queued: 49, running: 2 })
    assert.deepEqual(job.outcomes, { 0: "running", 50: "queued" })
    assert.ok(!JSON.stringify(job).includes("50@x"))
    const stopped = (await manager.stoprefresh({ id: job.id }, { ...query, page: "100" })).job
    assert.equal(stopped.page, 3)
    assert.equal(stopped.items.length, 11)
    assert.equal(stopped.counts.skipped, 49)
    assert.deepEqual(stopped.outcomes, { 0: "running", 50: "skipped" })
    assert.equal(job.counts.skipped, 0)
  } finally {
    release({ outcome: "updated" })
  }
  await waitForBatch(manager, job => !job.running)
  const result = (await manager.refreshbatch(undefined, {})).job
  assert.equal(result.items.length, 20)
  assert.equal(result.counts.updated, 2)
  assert.deepEqual(result.outcomes, {})
  assert.deepEqual(await manager.dismissrefresh({ id: job.id }, query), { job: null })
})

test("updated quota pages reconcile successful IDs only, without exposing the whole batch", async () => {
  const ids = batchIDs(1016)
  const resolve = async ids => ({ provider: "agy-cli", logins: ids.map(id => ({ id, user: id + "@x" })) })
  const manager = quotaRefresh(resolve, async (_, row) => {
    if (row.id === "4") throw new Error("hidden")
    return { outcome: row.id === "2" ? "unchanged" : "updated" }
  })
  const start = (await manager.refreshbatch({ ids }, {})).job
  assert.equal(start.items.length, 20)
  await waitForBatch(manager, job => !job.running)
  const query = { updated: "1", pageSize: "10000" }
  const first = (await manager.refreshbatch(undefined, query)).job
  const last = (await manager.refreshbatch(undefined, { ...query, page: "2" })).job
  assert.equal(first.pageSize, 1000)
  assert.equal(first.total, 1014)
  assert.equal(first.items.length, 1000)
  assert.equal(last.items.length, 14)
  assert.equal(last.counts.unchanged, 1)
  assert.equal(last.counts.failed, 1)
  assert.deepEqual(first.items.concat(last.items).map(i => i.id), ids.filter(id => id !== "2" && id !== "4"))
})

test("the five-minute quota result lifetime starts at completion and polling does not extend it", async () => {
  let now = 1000, finish
  const pending = new Promise(resolve => { finish = resolve })
  const manager = quotaRefresh(resolveLogin, () => pending, () => now)
  const { job } = await manager.refreshbatch({ ids: ["a"] })
  now += 600_000
  assert.equal((await manager.refreshbatch()).job.running, true)
  await assert.rejects(manager.dismissrefresh({ id: job.id }), { status: 409 })
  finish({ outcome: "updated" })
  const completed = await waitForBatch(manager, current => !current.running)
  assert.equal(completed.hideInMs, 300_000)
  now += 299_999
  assert.equal((await manager.refreshbatch()).job.hideInMs, 1)
  now++
  assert.deepEqual(await manager.refreshbatch(), { job: null })
})

test("only the matching completed quota batch can be dismissed", async () => {
  const manager = quotaRefresh(resolveLogin, async () => ({ outcome: "unchanged" }), () => 1000)
  await manager.refreshbatch({ ids: ["a"] })
  const completed = await waitForBatch(manager, current => !current.running)
  await assert.rejects(manager.dismissrefresh({ id: "stale" }), { status: 409 })
  assert.equal((await manager.refreshbatch()).job.id, completed.id)
  assert.deepEqual(await manager.dismissrefresh({ id: completed.id }), { job: null })
  assert.deepEqual(await manager.refreshbatch(), { job: null })
})

test("quota workers recheck the queued identity and isolate and redact failures", () => fixture(async context => {
  const { calls, load, save } = context
  let replaced
  const finished = await heldBatch(context, { ids: batchIDs(8), concurrency: 2 }, async active => {
    replaced = active.items.find(item => item.outcome === "queued")
    const logins = await load("logins")
    logins.find(row => row.id === replaced.id).user = "replacement@x"
    await save("logins", logins)
    await save("quotas", { ["agy-cli/" + calls[1].toLowerCase()]: {
      at: "2026-12-17T09:01:00Z", quota: { windows: [{ name: "5 hours", used: 10 }] },
    } })
  }, user => {
    if (user === calls[0]) throw new Error("private-upstream-error")
  })
  assert.equal(calls.length, 7)
  assert.equal(new Set(calls).size, 7)
  assert.ok(!calls.includes("replacement@x") && !calls.includes(replaced.user))
  const byUser = new Map(finished.items.map(item => [item.user, item.outcome]))
  assert.equal(byUser.get(replaced.user), "failed")
  assert.equal(byUser.get(calls[0]), "failed")
  assert.equal(byUser.get(calls[1]), "updated")
  assert.ok(calls.slice(2).every(user => byUser.get(user) === "unchanged"))
  assert.doesNotMatch(JSON.stringify(finished), /private-|hidden|replacement@x/)
}, 8))

test("quota concurrency defaults to all selected and never creates surplus workers", () => fixture(async context => {
  const { manager, calls } = context
  const ids = batchIDs(40)
  for (const concurrency of [0, -1, 1.5, "2"]) {
    await assert.rejects(manager.refreshbatch({ ids, concurrency }), { status: 400 })
  }
  assert.equal(calls.length, 0)
  for (const options of [{ ids: ids.slice(0, 2) }, { ids }, { ids, concurrency: 1000 }]) {
    calls.length = 0
    const finished = await heldBatch(context, options)
    assert.equal(new Set(calls).size, options.ids.length)
    assert.equal(finished.counts.unchanged, options.ids.length)
    assert.ok(finished.items.every(item => item.outcome === "unchanged"))
  }
}, 40))

test("only a paired frame can call explicit service routes", async () => {
  const key = "f".repeat(64)
  const serve = handler({ state: () => ({ accounts: [] }) }, key, 3487)
  const get = (op, token, origin = "null", host = "127.0.0.1:3487") => serve(new Request("http://127.0.0.1:3487/api/" + op, {
    headers: { host, origin, "X-Grace-Session": token },
  }))
  for (const result of [get("state", ""), get("state", key, "https://other.test"), get("state", key, "null", "example.org")]) {
    assert.equal((await result).status, 403)
  }
  assert.equal((await get("toggle", key)).status, 404)
  assert.equal((await get("removeaccount", key)).status, 404)
  assert.equal((await get("constructor", key)).status, 404)
  assert.deepEqual(await (await get("state", key)).json(), { accounts: [] })
})

test("gateway pins privileged calls to loopback and never forwards raw errors", async () => {
  const request = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:4789/v1/magpie/admin/providers")
    assert.equal(options.headers.Authorization, "Bearer fixture")
    assert.equal(options.redirect, "error")
    return new Response("hidden", { status: 403 })
  }
  const gateway = createGateway({ address: "0.0.0.0:4789", request, getKey: async () => "fixture" })
  await assert.rejects(gateway.live("agy-cli"), e => e.status === 502 && !e.message.includes("hidden"))
})

test("overlapping writes receive conflict until the pending change finishes", async () => {
  const key = "5".repeat(64)
  let finish, started
  const ready = new Promise(resolve => { started = resolve })
  const serve = handler({
    toggle: () => new Promise(resolve => { finish = resolve; started() }),
    proxy: () => ({ count: 1 }),
  }, key, 3487)
  function post(route) {
    return serve(new Request("http://127.0.0.1:3487/api/" + route, {
      method: "POST", body: "{}", headers: { host: "127.0.0.1:3487", origin: "null", "content-type": "application/json", "x-grace-session": key },
    }))
  }
  const pending = post("toggle")
  await ready
  assert.equal((await post("proxy")).status, 409)
  assert.equal((await post("removeaccount")).status, 409)
  finish({ results: [] })
  assert.equal((await pending).status, 200)
  assert.equal((await post("proxy")).status, 200)
})
