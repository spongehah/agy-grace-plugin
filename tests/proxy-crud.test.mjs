import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"

const linux = process.platform === "linux" && globalThis.Bun ? test : test.skip
const plain = id => ({ id, name: id, url: "http://" + id + ".example:8080" })
const login = { user: "hidden-user", pass: "hidden-password" }
const edit = { id: "one", name: "Renamed", protocol: "http", host: "one.example", port: 8080 }

async function fixture(t, settings, providers = []) {
  const dir = await mkdtemp(join(tmpdir(), "grace-proxy-crud-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const save = (file, contents) => writeFile(join(dir, file), JSON.stringify(contents))
  const load = async (file = "settings.json") => JSON.parse(await readFile(join(dir, file), "utf8"))
  await save("settings.json", settings)
  await save("providers.json", { providers })
  const store = createStore(dir)
  const manager = createManager(store, { live: async () => null }, dir)
  async function state() {
    const snapshot = await manager.state({ view: "proxies" })
    assert.doesNotMatch(JSON.stringify(snapshot), /hidden-/)
    assert.ok(snapshot.proxyRevision)
    return snapshot
  }
  return { manager, state, save, load, store }
}

linux("creating and renaming a proxy keeps its ID, blank credentials and unrelated data", async t => {
  const { manager, state, load } = await fixture(t, { unrelated: true, proxyNames: { old: "Previous" } })
  const revision = (await state()).proxyRevision
  const add = { name: "One", protocol: "http", host: "one.example", port: 8080,
    username: login.user, password: login.pass }
  assert.deepEqual(await manager.saveproxy({ revision, ...add }), { count: 1 })
  const created = await state()
  const [row] = created.proxies
  assert.match(row.id, /^px[0-9a-f]{10}$/)
  assert.equal(row.editable && row.hasUser && row.hasPass, true)
  assert.deepEqual(row.blockedBy, [])
  await assert.rejects(manager.saveproxy({ ...add, name: "Another", revision }), { status: 409 })
  await assert.rejects(manager.saveproxy({ ...add, name: " one ", revision: created.proxyRevision }))
  assert.deepEqual(await manager.saveproxy({ ...edit, id: row.id, revision: created.proxyRevision,
    username: "", password: "" }), { count: 1 })
  const saved = await load()
  assert.deepEqual(saved.proxies, [{ id: row.id, name: edit.name, url: plain("one").url, ...login }])
  assert.equal(saved.unrelated, true)
  assert.deepEqual(saved.proxyNames, { old: "Previous", [row.id]: edit.name })
  await state()
})

linux("a new destination requires fresh credentials or explicit clearing, including group mirrors", async t => {
  const first = { ...plain("one"), ...login, extra: 7 }
  const group = { ...plain("group"), ...login, url: first.url, members: ["one", "two"], mode: "latency" }
  const settings = { proxies: [first, plain("two"), group] }
  const providers = [{ id: "agy-cli", accountProxies: { "a@example.com": "@one" } }]
  const { manager, state, load } = await fixture(t, settings, providers)
  const { proxyRevision: revision, proxies } = await state()
  assert.equal(proxies.find(p => p.id === "group").editable, false)
  for (const change of [{ host: "new.example" }, { port: 8000 }, { protocol: "https" }]) {
    for (const auth of [{}, { username: "hidden-new" }, { password: "hidden-new" }]) {
      await assert.rejects(manager.saveproxy({ revision, ...edit, ...change, ...auth }),
        error => error.status === 400 && !error.message.includes("hidden-"))
    }
  }
  assert.deepEqual(await load(), settings)
  const next = { ...edit, host: "new.example", username: "hidden-new", password: "hidden-new-pass" }
  assert.deepEqual(await manager.saveproxy({ ...next, revision }), { count: 1 })
  const updated = await load()
  for (const row of [updated.proxies[0], updated.proxies[2]]) {
    assert.equal(row.url, "http://new.example:8080")
    assert.equal(row.user, next.username)
    assert.equal(row.pass, next.password)
  }
  assert.equal(updated.proxies[0].extra, 7)
  assert.deepEqual(updated.proxies[2].members, group.members)
  assert.equal(updated.proxies[2].mode, group.mode)
  assert.deepEqual(await load("providers.json"), { providers })
  const snapshot = await state()
  assert.notEqual(snapshot.proxies[2].testKey, proxies[2].testKey)
  assert.deepEqual(await manager.saveproxy({ ...edit, revision: snapshot.proxyRevision, clearAuth: true }), { count: 1 })
  const cleared = await load()
  for (const row of [cleared.proxies[0], cleared.proxies[2]]) {
    assert.equal(row.url, first.url)
    assert.ok(!row.user && !row.pass)
  }
  const row = (await state()).proxies[0]
  assert.equal(row.hasUser || row.hasPass, false)
})

linux("every kind of active reference blocks the entire deletion, including other providers", async t => {
  const used = ["global", "plugin", "update", "sync", "model", "provider", "account", "member"]
  const settings = {
    proxy: "@global", pluginProxy: "@plugin", updateProxy: "@update", syncProxy: "@sync",
    modelProxies: { "other/model": "@model" },
    proxies: [...used.map(plain), plain("free"), { ...plain("group"), members: ["global", "member"] }],
  }
  const providers = [{ id: "other", proxy: "@provider", accountProxies: { "other-account": " @account " } }]
  const { manager, state, load } = await fixture(t, settings, providers)
  const { proxyRevision: revision, proxies } = await state()
  for (const id of used) {
    const row = proxies.find(p => p.id === id)
    assert.ok(row.blockedBy.length > 0, id)
    await assert.rejects(manager.deleteproxies({ revision, ids: ["free", id] }), { status: 409 })
  }
  assert.deepEqual(await load(), settings)
  assert.deepEqual(await load("providers.json"), { providers })
})

linux("single and bulk deletes check both file revisions and leave a recoverable snapshot", async t => {
  const settings = { proxies: ["one", "two", "three"].map(plain), extra: [7] }
  const { manager, state, load, save } = await fixture(t, settings)
  const revision = (await state()).proxyRevision
  await save("providers.json", { providers: [{ id: "other", proxy: "@three" }] })
  await assert.rejects(manager.deleteproxies({ revision, ids: ["one", "two"] }), { status: 409 })
  const next = (await state()).proxyRevision
  await save("settings.json", { ...settings, extra: [8] })
  await assert.rejects(manager.deleteproxies({ revision: next, ids: ["one"] }), { status: 409 })
  const latest = (await state()).proxyRevision
  for (const ids of [[], ["one", "one"], ["one", "missing"]]) {
    await assert.rejects(manager.deleteproxies({ revision: latest, ids }))
  }
  const before = await load()
  assert.deepEqual(before, { ...settings, extra: [8] })
  assert.deepEqual(await manager.deleteproxies({ revision: latest, ids: ["one", "two"] }), { count: 2 })
  assert.deepEqual(await load(".agy-grace-settings.json.bak"), before)
  assert.deepEqual((await load()).proxies, [plain("three")])
  await save("providers.json", { providers: [] })
  assert.deepEqual(await manager.deleteproxies({ revision: (await state()).proxyRevision, ids: ["three"] }), { count: 1 })
  assert.deepEqual((await load()).proxies ?? [], [])
})

linux("a reference added after validation still prevents the settings exchange", async t => {
  const settings = { proxies: [plain("one"), plain("two")] }
  const { manager, state, save, load, store } = await fixture(t, settings)
  const revision = (await state()).proxyRevision
  const update = store.update.bind(store)
  // Simulate the host binding an account between the snapshot and the locked write.
  store.update = async (...args) => {
    await save("providers.json", { providers: [{ id: "agy-cli", accountProxies: { a: "@two" } }] })
    return update(...args)
  }
  await assert.rejects(manager.deleteproxies({ revision, ids: ["one", "two"] }), { status: 409 })
  assert.deepEqual(await load(), settings)
})
