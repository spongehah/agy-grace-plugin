import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"

const linux = process.platform === "linux" && globalThis.Bun ? test : test.skip
const first = { id: "tokyo", name: "Tokyo", url: "http://tokyo.example:8080", user: "private-login", pass: "private-password" }
const second = { id: "osaka", name: "Osaka", url: "socks5://osaka.example:1080" }
const group = { ...first, id: "japan", name: "Japan", members: [first.id, second.id] }
const settings = { proxies: [first, second, group] }
const account = { id: "new-id", user: "New@Example.com", home: "agy-cli#new" }
const other = { id: "other-id", user: "Other@example.com", home: "agy-cli#other" }
const key = "new@example.com"
const redacted = value => assert.doesNotMatch(JSON.stringify(value), /private-/)

async function fixture(t, providers = []) {
  const directory = await mkdtemp(join(tmpdir(), "grace-enrollment-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const save = (name, value) => writeFile(join(directory, name + ".json"), JSON.stringify(value))
  const load = async name => JSON.parse(await readFile(join(directory, name + ".json"), "utf8"))
  const gateway = { live: async () => null, accounts: async () => [] }
  // Model Magpie publishing its auth slots and reconciling the login list.
  async function publish(...rows) {
    await save("plugin-auth", Object.fromEntries(rows.map(r => [r.home, {
      type: "api", key: "private-handle", metadata: { email: r.user, agyHome: "private-home" },
    }])))
    await save("logins", rows.map(row => ({ ...row, agent: "plugin:agy-cli", on: true, auth: "private-login" })))
  }
  await save("settings", settings)
  await save("providers", { providers, unrelated: [7] })
  await publish()
  const store = createStore(directory)
  const { enrollment } = createManager(store, gateway, directory)
  return { enrollment, save, load, publish, store, gateway }
}

linux("list prefers current gateway cooldowns and reads quota windows from the resolved provider", async t => {
  const { enrollment, publish, save, gateway } = await fixture(t, [{ id: "agy-cli", chat: "https://custom.example" }])
  await publish(account, other)
  const until = new Date(Date.now() + 3600_000).toISOString()
  await save("quotas", {
    ["agy-cli/" + key]: { quota: { windows: [{ used: 100 }] } },
    ["agy-cli-plugin/" + key]: {
      quota: { windows: [{ used: 0, resetsAt: until }, { used: 31.1 }] },
      spans: [{ model: "gemini" }],
    },
  })
  const calls = []
  gateway.live = async id => {
    calls.push(id)
    return { accountRests: { [key]: [{ why: "quota", rate: true, by: "retry-after", until, error: "private-text" }] } }
  }
  const web = { async accountRests() { calls.push("web") } }
  const { data: [row] } = await enrollment.accounts({}, web)
  assert.deepEqual(calls, ["agy-cli-plugin"])
  assert.equal(row.cooldown_source, "live")
  assert.deepEqual(row.cooldowns, [{ reason: "rate", by: "retry-after", until, model: null, status: null }])
  assert.deepEqual(row.quota_windows[0].models, ["gemini"])
  assert.deepEqual(row.quota_windows.map(w => [w.used, w.remaining, w.exhausted, w.resets_at]),
    [[0, 100, false, until], [31.1, 68.9, false, null]])
  redacted(row)
})

linux("bind only confirmed new users to the selected saved ID, preserving other providers", async t => {
  const custom = { id: "agy-cli", chat: "https://custom.example", key: "private-custom" }
  const { enrollment, load, publish } = await fixture(t, [custom])
  const ctx = await enrollment.prepare("tokyo")
  assert.equal(ctx.choice, "@tokyo")
  await publish(account, other)
  const result = await enrollment.bind(ctx, [" NEW@example.com ", key])
  assert.equal(result.size, 1)
  assert.equal(result.get(key).id, account.id)
  assert.equal(result.get(key).proxy_bound, true)
  const saved = await load("providers")
  assert.deepEqual(saved.unrelated, [7])
  assert.deepEqual(saved.providers[0], custom)
  assert.deepEqual(saved.providers.find(p => p.id === "agy-cli-plugin").accountProxies, { [key]: "@tokyo" })
  const { data: users } = await enrollment.accounts()
  const { data: proxies } = await enrollment.proxies()
  assert.ok(Array.isArray(users) && users.length === 2)
  assert.ok(Array.isArray(proxies) && proxies.length > 0)
  redacted([users, proxies, [...result]])
})

linux("direct binding uses the raw login and never treats a display alias as an account", async t => {
  const provider = { id: "agy-cli", proxy: "@tokyo", accountNames: { [key]: "work" },
    accountProxies: { [key]: "@osaka" } }
  const { enrollment, load, publish } = await fixture(t, [provider])
  const ctx = await enrollment.prepare("direct")
  await publish(account, other)
  const result = await enrollment.bind(ctx, ["work", other.user])
  assert.notEqual(result.get("work")?.proxy_bound, true)
  assert.equal(result.get("other@example.com").proxy_bound, true)
  const [saved] = (await load("providers")).providers
  assert.equal(saved.proxy, "@tokyo")
  assert.deepEqual(saved.accountProxies, { [key]: "@osaka", "other@example.com": "direct" })
})

linux("a changed group member invalidates the selected proxy even when the group ID stays the same", async t => {
  const { enrollment, publish, save, load } = await fixture(t)
  const ctx = await enrollment.prepare("japan")
  await publish(account)
  await save("settings", { proxies: [first, { ...second, pass: "private-rotated" }, group] })
  await assert.rejects(enrollment.bind(ctx, [account.user]), error => {
    assert.equal(error.status, 409)
    redacted(error.message)
    return true
  })
  assert.deepEqual((await load("providers")).providers, [])
})

linux("a concurrent account proxy edit wins over an in-flight import", async t => {
  const provider = { id: "agy-cli", accountProxies: { [key]: "direct" } }
  const { enrollment, publish, save, load } = await fixture(t, [provider])
  await publish(account)
  const ctx = await enrollment.prepare("tokyo")
  const concurrent = { providers: [{ ...provider, accountProxies: { [key]: "@osaka" } }], unrelated: [8] }
  await save("providers", concurrent)
  try {
    const result = await enrollment.bind(ctx, [account.user])
    assert.notEqual(result.get(key)?.proxy_bound, true)
  } catch (error) {
    assert.equal(error.status, 409)
  }
  assert.deepEqual(await load("providers"), concurrent)
})

linux("a login replaced after matching cannot receive the stale proxy binding", async t => {
  const { enrollment, publish, load, store } = await fixture(t)
  const ctx = await enrollment.prepare("tokyo")
  await publish(account)
  const update = store.update.bind(store)
  store.update = async (...args) => {
    await publish({ ...other, home: account.home })
    return update(...args)
  }
  await assert.rejects(enrollment.bind(ctx, [account.user]), { status: 409 })
  assert.deepEqual((await load("providers")).providers, [])
})

linux("the first OAuth login may have saved the selected proxy as the provider default", async t => {
  const { enrollment, publish, save, load } = await fixture(t)
  const ctx = await enrollment.prepare("tokyo")
  await publish(account)
  await save("providers", { providers: [{ id: "agy-cli", proxy: "@tokyo" }], unrelated: [9] })
  const result = await enrollment.bind(ctx, [account.user], true)
  assert.equal(result.get(key).proxy_bound, true)
  const saved = await load("providers")
  const [provider] = saved.providers
  assert.equal(provider.accountProxies?.[key] || provider.proxy, "@tokyo")
  assert.deepEqual(saved.unrelated, [9])
})
