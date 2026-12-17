import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createGateway } from "../core/gateway.mjs"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"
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
  const state = await manager.state()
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

test("account operations are scoped and keep the last active login", () => fixture(async ({ manager, calls }) => {
  const { revision } = await manager.state()
  await assert.rejects(manager.toggle({ revision, ids: ["0", "1"], on: false }), { status: 400 })
  await assert.rejects(manager.refresh({ id: "unknown" }), { status: 409 })
  await manager.refresh({ id: "1" })
  await manager.toggle({ revision, ids: ["0"], on: false })
  assert.deepEqual(calls, [["agy-cli", "B@x"], ["agy-cli", "A@x", false]])
}))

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
  finish({ results: [] })
  assert.equal((await pending).status, 200)
  assert.equal((await post("proxy")).status, 200)
})
