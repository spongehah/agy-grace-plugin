import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createExternalAPI } from "../core/external-api.mjs"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"

const linux = process.platform === "linux" && globalThis.Bun ? test : test.skip
const proxy = { name: "Tokyo", protocol: "socks5h", host: "proxy.example", port: 1080,
  username: "private-login", password: "private-password" }
const saved = { id: "jp", name: proxy.name, url: "socks5h://proxy.example:1080",
  user: proxy.username, pass: proxy.password, extra: 7 }
const login = { id: "new-id", user: "New@example.com", home: "agy-cli#new", agent: "plugin:agy-cli" }
const file = { token: { refresh_token: "private-refresh" }, id_token_email: login.user }
const config = { enabled: true, web_url: "http://127.0.0.1:3430", web_key: "private-web", api_key: "A_".repeat(20) }

async function fixture(t, proxies = []) {
  const directory = await mkdtemp(join(tmpdir(), "grace-inline-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const save = (name, data) => writeFile(join(directory, name + ".json"), JSON.stringify(data))
  const load = async name => JSON.parse(await readFile(join(directory, name + ".json"), "utf8"))
  await save("settings", { proxies, unrelated: [7], proxyNames: { legacy: "Old" } })
  await save("providers", { providers: [{ id: "agy-cli", proxy: "direct",
    accountProxies: { "other@example.com": proxies.length ? "@jp" : "direct" } }] })

  // Simulate Web committing the login before Grace reads back the slot to bind.
  async function publish() {
    await save("plugin-auth", { [login.home]: { key: "private-handle", metadata: { email: login.user } } })
    await save("logins", [login])
  }
  const calls = []
  const flow = { id: "private-native", agent: "agy-cli", state: "waiting", url: "https://accounts.google.com/o/oauth2/auth" }
  const web = {
    async verify() {},
    async start(choice) {
      calls.push({ choice, stored: (await load("settings")).proxies })
      return { ...flow }
    },
    async status() { return { ...flow } },
    async callback() {
      await publish()
      Object.assign(flow, { state: "done", user: login.user })
    },
    async importFiles(...args) {
      calls.push(args)
      await publish()
      return [{ status: "added", user: login.user, auth: "private-auth" }]
    },
  }
  const store = createStore(directory)
  const manager = createManager(store, { live: async () => null }, directory)
  const api = createExternalAPI(manager.enrollment, { directory, webFactory: () => web })
  await api.configure(config)

  async function post(path, body, status = 200) {
    const response = await api.handle(new Request("http://127.0.0.1:3487/v1/agy/" + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + config.api_key, "content-type": "application/json" },
    }))
    const result = await response.json()
    assert.doesNotMatch(JSON.stringify([result, [...response.headers]]), /private-|(?:A_){20}|refresh_token/)
    assert.equal(response.status, status, path + " returned " + JSON.stringify(result))
    return result
  }
  async function snapshot() {
    return { files: (await readdir(directory)).sort(), settings: await load("settings"), providers: await load("providers") }
  }
  return { post, load, snapshot, calls, store, save, web }
}

linux("unlabelled proxy credentials, login tokens and keys are not copied into import errors", async t => {
  const { post, web } = await fixture(t, [saved])
  const error = ["magpie error：invalid_grant", saved.user, saved.pass, file.token.refresh_token, config.web_key].join(" ")
  web.importFiles = async () => [{ status: "failed", error }]
  for (const choice of [{ proxy_id: saved.id }, { proxy }]) {
    const { results } = await post("accounts/import", { ...choice, files: [file] })
    assert.match(results[0].error, /^error：invalid_grant/)
    assert.equal(results[0].proxy_bound, false)
  }
})

linux("OAuth saves the protocal alias as a named proxy before authorization and binds that ID", async t => {
  const { post, load, calls, snapshot } = await fixture(t)
  const { protocol, ...rest } = proxy
  const start = await post("oauth/start", { proxy: { ...rest, protocal: protocol } })
  const id = start.proxy_id
  assert.match(id, /^px[0-9a-f]{10}$/)
  const stored = { id, name: proxy.name, url: saved.url, user: proxy.username, pass: proxy.password }
  assert.deepEqual(calls, [{ choice: "@" + id, stored: [stored] }])
  const before = await snapshot()
  assert.deepEqual(before.settings.proxyNames, { legacy: "Old", [id]: proxy.name })
  await post("oauth/start", { proxy: { ...proxy, name: "Unexpected rename" } }, 409)
  assert.deepEqual(await snapshot(), before)
  const done = await post("oauth/" + start.session_id + "/callback", { code: "private-code" })
  assert.equal(done.proxy_id, id)
  assert.equal(done.proxy_bound, true)
  const [provider] = (await load("providers")).providers
  assert.equal(provider.accountProxies["new@example.com"], "@" + id)
  assert.equal(provider.accountProxies["other@example.com"], "direct")
})

linux("an endpoint changed under a newly saved ID blocks OAuth before Web starts", async t => {
  const { post, load, calls, store, save } = await fixture(t, [saved])
  const before = await load("providers")
  const update = store.update.bind(store)
  store.update = async (...args) => {
    const result = await update(...args)
    // Simulate another writer between the guarded save and the post-cache read.
    const settings = await load("settings")
    const added = settings.proxies.find(p => p.id === result.id)
    assert.notEqual(added.id, saved.id)
    added.url = "http://changed.example:8080"
    await save("settings", settings)
    return result
  }
  await post("oauth/start", { proxy: { ...proxy, name: "Osaka", host: "osaka.example" } }, 409)
  assert.deepEqual(calls, [])
  assert.deepEqual(await load("providers"), before)
  const { proxies } = await load("settings")
  assert.deepEqual(proxies[0], saved)
  assert.equal(proxies[1].url, "http://changed.example:8080")
})

linux("file import reuses and renames the same connection without replacing existing references", async t => {
  const { post, load, calls } = await fixture(t, [saved])
  for (const name of ["Tokyo", "Japan"]) {
    const result = await post("accounts/import", { proxy: { ...proxy, name }, files: [file] })
    assert.equal(result.proxy_id, "jp")
    assert.equal(result.verification_proxy, "provider_default")
    assert.equal(result.results[0].proxy_bound, true)
    assert.deepEqual(calls.at(-1), ["agy-cli", [JSON.stringify(file)]])
    assert.deepEqual((await load("settings")).proxies, [{ ...saved, name }])
  }
  const settings = await load("settings")
  assert.equal(settings.proxyNames.jp, "Japan")
  assert.deepEqual(settings.unrelated, [7])
  const [provider] = (await load("providers")).providers
  assert.equal(provider.proxy, "direct")
  assert.deepEqual(provider.accountProxies, { "other@example.com": "@jp", "new@example.com": "@jp" })
})

linux("same endpoint with different credentials adds a new proxy and binds only the imported login", async t => {
  const { post, load } = await fixture(t, [saved])
  const changed = { ...proxy, name: "Tokyo 2", password: "private-changed" }
  const result = await post("accounts/import", { proxy: changed, files: [file] })
  assert.match(result.proxy_id, /^px[0-9a-f]{10}$/)
  const settings = await load("settings")
  assert.equal(settings.proxies.length, 2)
  assert.deepEqual(settings.proxies[0], saved)
  assert.equal(settings.proxies[1].id, result.proxy_id)
  assert.equal(settings.proxies[1].pass, changed.password)
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "other@example.com": "@jp", "new@example.com": "@" + result.proxy_id })
})

linux("exclusive proxy selectors and invalid or conflicting connections fail before any mutation", async t => {
  const { post, snapshot, calls } = await fixture(t, [saved])
  const before = await snapshot()
  for (const path of ["oauth/start", "accounts/import"]) {
    const base = path === "accounts/import" ? { files: [file] } : {}
    await post(path, { ...base, proxy_id: "direct", proxy }, 400)
    await post(path, { ...base, proxy: null }, 400)
    await post(path, { ...base, proxy: { ...proxy, protocal: "https" } }, 400)
    await post(path, { ...base, proxy: { ...proxy, host: "private-login@proxy.example" } }, 400)
    await post(path, { ...base, proxy: { ...proxy, name: " TOKYO ", password: "private-other" } }, 400)
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(await snapshot(), before)
})

linux("multiple identical saved connections cannot silently select or rename one", async t => {
  const { post, snapshot, calls } = await fixture(t, [saved, { ...saved, id: "duplicate", name: "Two" }])
  const before = await snapshot()
  await post("accounts/import", { proxy: { ...proxy, name: "Japan" }, files: [file] }, 400)
  assert.deepEqual(calls, [])
  assert.deepEqual(await snapshot(), before)
})

linux("validate all account files before adding or renaming an inline proxy", async t => {
  const { post, snapshot, calls } = await fixture(t, [saved])
  const before = await snapshot()
  for (const files of [[], [file, {}], ["http://localhost/callback?code=private-code"], [Array(101).fill(file)]]) {
    for (const choice of [{ ...proxy, name: "Renamed" }, { ...proxy, name: "New", password: "private-new" }]) {
      await post("accounts/import", { proxy: choice, files }, 400)
    }
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(await snapshot(), before)
})
