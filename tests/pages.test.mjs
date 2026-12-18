import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"
import { handler } from "../server.mjs"

const session = "b".repeat(64)
const host = "127.0.0.1:3487"
const ids = rows => rows.map(row => row.id)

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "grace-pages-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const save = (name, value) => writeFile(join(dir, name + ".json"), JSON.stringify(value))
  const rows = Array.from({ length: 25 }, (_, i) => ({
    agent: "plugin:agy-cli", id: "a" + i, user: "u" + i + "@example.test", home: "agy-cli#" + i,
    on: i % 2 === 0, plan: i === 0 ? "Pro" : "Ultra", auth: "private-login",
    seen: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }))
  const proxies = Array.from({ length: 27 }, (_, i) => ({
    id: "p" + i, name: (i % 2 ? "West " : "East ") + i,
    url: "http://node" + i + ".test:1080", user: "private-user", pass: "private-password",
  }))
  await save("settings", { proxies })
  await save("providers", { providers: [{ id: "agy-cli", accountNames: { [rows[3].user]: "Rare" },
    accountProxies: Object.fromEntries(rows.map(({ user }, i) => [user, "@p" + i])) }] })
  await save("logins", [...rows, { agent: "plugin:agy-tui", user: "private-other" }])
  await save("plugin-auth", Object.fromEntries(rows.map(row => [row.home, { refresh: "private-token" }])))
  await save("quotas", { ["agy-cli/" + rows[0].user]: {
    at: rows[0].seen, quota: { windows: [{ name: "5 hours", pool: "Gemini", used: 100 }] },
  } })
  await writeFile(join(dir, "usage.jsonl"), rows.map((row, i) => JSON.stringify({
    provider: "agy-cli", providerAccount: row.user, t: row.seen, status: 200, in: i + 1, session: "private-session",
  }) + "\n").join(""))

  const lanes = Object.fromEntries(rows.map(({ user }, i) => [
    "agy-cli@" + user, { busy: i === 22 ? 5 : i === 3 ? 2 : 0, waiting: i, limit: 8, extra: "private-lane" },
  ]))
  lanes["agy-tui@private-other"] = { busy: 20 }
  const costs = new Map(rows.map(({ user }, i) => [user, { cost: i === 4 ? 100 : i, unpriced: 0 }]))
  costs.set("private-other", { cost: 999, unpriced: 0 })
  const gateway = { live: async () => null, lanes: async () => lanes, costs: async () => costs }
  // Use real private routes without initializing the external listener or its key store.
  const serve = handler(createManager(createStore(dir), gateway, dir), session, 3487, {})
  async function get(path, status = 200, headers = {}) {
    const req = new Request("http://" + host + "/api/" + path, {
      headers: { host, origin: "null", "x-grace-session": session, ...headers },
    })
    const res = await serve(req)
    const text = await res.text()
    assert.doesNotMatch(text, /private-|agy-cli#|plugin-auth|refresh_token/)
    assert.equal(res.status, status, path)
    assert.equal(res.headers.get("cache-control"), "no-store")
    return JSON.parse(text)
  }
  async function preview(body, status = 200) {
    const request = new Request("http://" + host + "/api/preview", {
      method: "POST", headers: { host, "x-grace-session": session, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const response = await serve(request)
    assert.equal(response.status, status)
    const text = await response.text()
    assert.doesNotMatch(text, /private-/)
    return JSON.parse(text)
  }
  return { get, rows, preview, save }
}

test("proxy preview pages use redacted plans without retransmitting secrets or accepting a stale revision", async t => {
  const { preview, save } = await fixture(t)
  const proxies = Array.from({ length: 22 }, (_, i) => ({
    name: "Test " + i, host: "test" + i + ".test", protocol: "http", port: 1080, password: "private-pass",
  }))
  const first = await preview({ payload: { proxies } })
  assert.equal(first.rows.length, 20)
  const { revision } = first
  const second = await preview({ revision, page: 2, excluded: [1] })
  assert.equal(second.selected, 21)
  assert.deepEqual(second.rows.map(r => r.index), [20, 21])
  await save("settings", { proxies: [] })
  await preview({ revision, page: 1 }, 409)
})

test("private pages preserve ordering and revisions across tabs with global metrics and filters", async t => {
  const { get, rows } = await fixture(t)
  const first = await get("state")
  const other = await get("state?view=proxies&page=2&pageSize=20")
  const last = await get("state?view=accounts&page=2&pageSize=20&sort=joined&direction=desc")
  assert.deepEqual([first.page, first.pageSize, first.total], [1, 20, rows.length])
  assert.equal(first.accounts.length, 20)
  assert.deepEqual(ids([...first.accounts, ...last.accounts]), ids(rows).reverse())
  assert.deepEqual(first.proxies, [])
  assert.deepEqual(other.accounts, [])
  assert.deepEqual([other.total, other.proxies.length, other.probeCount], [27, 7, 27])
  assert.equal(other.proxies[0].accountCount, 1)
  assert.equal(other.proxies.at(-1).accountCount, 0)
  assert.ok(first.revision && first.proxyRevision)
  assert.equal(first.revision, last.revision)
  assert.equal(other.proxyRevision, first.proxyRevision)
  assert.equal(first.metrics.all, 25)
  assert.equal(first.metrics.on, 13)
  assert.equal(first.metrics.quota, 1)
  assert.ok(first.filters.plan.includes("Pro"))
  assert.equal(first.filters.proxy.length, 20)
  assert.equal(first.moreProxies, true)
  assert.deepEqual(ids((await get("state?proxy=East%2024")).accounts), ["a24"])
  assert.deepEqual(first.filters.pool, ["Gemini"])
  assert.doesNotMatch(JSON.stringify(first), /u0@example\.test|u3@example\.test/)
})

test("private filters and live sorts apply to every account before pagination", async t => {
  const { get } = await fixture(t)
  const subset = await get("state?metric=off&q=west&sort=joined&direction=asc&pageSize=2&page=2")
  assert.equal(subset.total, 12)
  assert.equal(subset.metrics.all, 25)
  assert.deepEqual(ids(subset.accounts), ["a5", "a7"])
  assert.deepEqual(ids((await get("state?q=RARE")).accounts), ["a3"])
  const busy = await get("state?status=in-flight&sort=busy&direction=desc&pageSize=1&page=2")
  assert.equal(busy.total, 2)
  assert.deepEqual(ids(busy.accounts), ["a3"])
  const priced = await get("state?period=24&sort=cost&direction=desc&pageSize=2")
  assert.deepEqual(ids(priced.accounts), ["a4", "a24"])
})

test("proxy options paginate independently and omit editor-only metadata", async t => {
  const { get } = await fixture(t)
  const options = await get("proxyoptions?q=wEST&page=2&pageSize=2")
  assert.deepEqual([options.total, options.page, options.pageSize], [13, 2, 2])
  assert.deepEqual(options.proxies, [
    { id: "p5", name: "West 5", url: "http://node5.test:1080" },
    { id: "p7", name: "West 7", url: "http://node7.test:1080" },
  ])
  const empty = await get("proxyoptions?q=private-password")
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.proxies, [])
})

test("selection pages preserve the filtered order without loading account details", async t => {
  const { get } = await fixture(t)
  for (const [view, filter] of [["accounts", "metric=off&sort=joined&direction=asc"], ["proxies", "q=east"]]) {
    const base = "state?view=" + view + "&" + filter
    const expected = await get(base + "&pageSize=20")
    const selected = []
    for (let page = 1; page <= Math.ceil(expected.total / 5); page++) {
      const batch = await get(base + "&projection=selection&page=" + page + "&pageSize=5")
      assert.equal(batch.total, expected.total)
      assert.equal(batch.page, page)
      assert.ok(batch[view].length <= 5)
      assert.doesNotMatch(JSON.stringify(batch[view]), /"usage"|"windows"|"tags"|"joinedAt"/)
      selected.push(...batch[view])
    }
    assert.deepEqual(ids(selected), ids(expected[view]))
  }
})

test("usage, lanes and costs stay scoped to the requesting tab even after another view loads", async t => {
  const { get, rows } = await fixture(t)
  await get("state?view=accounts&pageSize=2&sort=busy")
  await get("state?view=proxies&page=2&q=West&pageSize=3")
  for (const [route, field] of [["usage", "stats"], ["lanes", "lanes"], ["costs", "costs"]]) {
    const path = route + "?hours=24"
    const first = await get(path)
    const last = await get(path + "&page=2")
    assert.deepEqual(Object.keys(first[field]), ids(rows.slice(0, 20)))
    assert.deepEqual(Object.keys(last[field]), ids(rows.slice(20)))
    const [one, two] = await Promise.all([
      get(path + "&ids=a22,a4&pageSize=2"), get(path + "&ids=a3&pageSize=1"),
    ])
    assert.deepEqual(Object.keys(one[field]).sort(), ["a22", "a4"])
    assert.deepEqual(Object.keys(two[field]), ["a3"])
    if (route === "lanes") {
      assert.equal(one.active, 7)
      assert.equal(two.active, 7)
      assert.equal(two.lanes.a3.busy, 2)
    }
    if (route === "costs") assert.equal(one.costs.a4.cost, 100)
    if (route === "usage") assert.equal(one.stats.a22.usage.find(u => u.hours === "all").input, 23)
  }
})

test("private list routes require the paired host and session even with an API bearer", async t => {
  const { get } = await fixture(t)
  for (const path of ["state", "state?projection=selection", "proxyoptions", "usage", "costs?hours=24", "lanes"]) {
    await get(path, 403, { "x-grace-session": "", authorization: "Bearer " + session })
    await get(path, 403, { origin: "https://example.test" })
    await get(path, 403, { host: "example.test" })
  }
  for (const query of ["page=0", "pageSize=-1", "sort=unknown", "view=unknown"]) {
    await get("state?" + query, 400)
  }
})
