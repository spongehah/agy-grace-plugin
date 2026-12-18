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

for (const first of [true, false]) {
  linux("OAuth replaces the native inline " + (first ? "provider" : "account") + " proxy only after success", async t => {
    const { post, load, calls, snapshot, save, web } = await fixture(t)
    const { protocol, ...rest } = proxy
    const choice = { ...rest, protocal: protocol, username: "private-user@org", password: "private-pass:/?#" }
    const before = await snapshot()
    const start = await post("oauth/start", { proxy: choice })
    assert.equal(start.proxy_id, null)
    assert.equal(calls.length, 1)
    const raw = saved.url.replace("://", "://" + encodeURIComponent(choice.username) + ":" + encodeURIComponent(choice.password) + "@")
    assert.ok(calls[0].choice === raw, "authorization needs the encoded inline proxy")
    assert.deepEqual(calls[0].stored, [])
    await post("oauth/start", { proxy: { ...proxy, name: "Unexpected rename" } }, 409)
    assert.deepEqual(await snapshot(), before)

    // Native sign-in saves its choice on the subscription for the first
    // login and on the individual account for subsequent logins.
    const callback = web.callback
    web.callback = async () => {
      await callback()
      const data = await load("providers")
      const [provider] = data.providers
      provider.extra = 12
      if (first) provider.proxy = calls[0].choice
      else provider.accountProxies["new@example.com"] = calls[0].choice
      await save("providers", data)
    }
    const done = await post("oauth/" + start.session_id + "/callback", { code: "private-code" })
    const id = done.proxy_id
    assert.match(id, /^px[0-9a-f]{10}$/)
    assert.equal(done.proxy_bound, true)
    const settings = await load("settings")
    assert.deepEqual(settings.proxyNames, { legacy: "Old", [id]: proxy.name })
    assert.deepEqual(settings.unrelated, [7])
    assert.equal(settings.proxies.length, 1)
    const [created] = settings.proxies
    assert.equal(created.id, id)
    assert.equal(created.url, saved.url)
    assert.ok(created.user === choice.username && created.pass === choice.password)
    const [provider] = (await load("providers")).providers
    assert.equal(provider.extra, 12)
    assert.ok(provider.proxy === (first ? "@" + id : "direct"))
    assert.ok(provider.accountProxies["new@example.com"] === "@" + id)
    assert.equal(provider.accountProxies["other@example.com"], "direct")
  })
}

linux("OAuth uses the matching proxy ID immediately but defers renaming until success", async t => {
  const { post, calls, load, snapshot } = await fixture(t, [saved])
  const before = await snapshot()
  const start = await post("oauth/start", { proxy: { ...proxy, name: "Japan" } })
  assert.equal(start.proxy_id, saved.id)
  assert.ok(calls[0].choice === "@jp")
  assert.deepEqual(await snapshot(), before)
  const done = await post("oauth/" + start.session_id + "/callback", { code: "private-code" })
  assert.equal(done.proxy_id, saved.id)
  assert.equal(done.proxy_bound, true)
  assert.deepEqual((await load("settings")).proxies, [{ ...saved, name: "Japan" }])
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "other@example.com": "@jp", "new@example.com": "@jp" })
})

linux("OAuth cancellation, failed authorization and start errors never add or rename a proxy", async t => {
  for (const existing of [false, true]) {
    const { post, web, snapshot } = await fixture(t, existing ? [saved] : [])
    const choice = { proxy: { ...proxy, name: "Japan" } }
    const before = await snapshot()
    web.cancel = async () => {}
    const canceled = await post("oauth/start", choice)
    web.status = async () => ({ id: "private-native", state: "canceled" })
    assert.equal((await post("oauth/" + canceled.session_id + "/cancel", {})).status, "canceled")
    assert.deepEqual(await snapshot(), before)
    const failed = await post("oauth/start", choice)
    web.status = async () => ({ id: "private-native", state: "failed", error: "invalid_grant " + proxy.password })
    assert.equal((await post("oauth/" + failed.session_id + "/callback", { code: "private-code" })).status, "failed")
    assert.deepEqual(await snapshot(), before)
    web.start = async () => { throw Object.assign(new Error("connection refused " + proxy.username), { status: 400 }) }
    await post("oauth/start", choice, 400)
    assert.deepEqual(await snapshot(), before)
  }
})

linux("an endpoint changed under the same ID blocks OAuth before Web receives the callback", async t => {
  const { post, snapshot, save, web } = await fixture(t, [saved])
  const start = await post("oauth/start", { proxy: { ...proxy, name: "Japan" } })
  const { settings } = await snapshot()
  settings.proxies[0].url = "http://changed.example:8080"
  await save("settings", settings)
  const edited = await snapshot()
  let callbacks = 0
  web.callback = async () => { callbacks++ }
  await post("oauth/" + start.session_id + "/callback", { code: "private-code" }, 409)
  assert.equal(callbacks, 0)
  assert.deepEqual(await snapshot(), edited)
})

for (const [action, choice] of [
  ["add", { ...proxy, name: "Osaka", host: "osaka.example" }],
  ["rename", { ...proxy, name: "Japan" }],
]) {
  linux("a failed file import never stages a proxy " + action + " on disk, even during validation", async t => {
    const { post, snapshot, web } = await fixture(t, [saved])
    const before = await snapshot()
    for (const status of [200, 400]) {
      let during
      web.importFiles = async () => {
        during = await snapshot()
        if (status === 400) throw Object.assign(new Error("invalid_grant"), { status })
        return [{ status: "failed", user: login.user, error: "invalid_grant" }]
      }
      const result = await post("accounts/import", { proxy: choice, files: [file] }, status)
      if (status === 200) {
        assert.equal(result.proxy_id, action === "add" ? null : saved.id)
        assert.equal(result.results[0].status, "failed")
        assert.equal(result.results[0].proxy_bound, false)
      }
      assert.deepEqual(during, before)
      assert.deepEqual(await snapshot(), before)
    }
  })
}

linux("a partial import persists the new proxy only after Web accepts an account", async t => {
  const { post, web, load, snapshot } = await fixture(t, [saved])
  const before = await snapshot()
  const importFiles = web.importFiles
  let during
  web.importFiles = async (...args) => {
    during = await snapshot()
    const accepted = await importFiles(...args)
    return [...accepted, { status: "failed", user: "other@example.com", error: "invalid_grant" }]
  }
  const choice = { ...proxy, name: "Osaka", host: "osaka.example" }
  const other = { token: { refresh_token: "private-other" }, id_token_email: "other@example.com" }
  const { results, proxy_id } = await post("accounts/import", { proxy: choice, files: [file, other] })
  assert.deepEqual(during, before)
  assert.deepEqual(results.map(row => [row.status, row.proxy_bound]), [["added", true], ["failed", false]])
  const settings = await load("settings")
  assert.equal(settings.proxies.length, 2)
  assert.equal(settings.proxies[1].id, proxy_id)
  assert.equal(settings.proxyNames[proxy_id], choice.name)
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "other@example.com": "@jp", "new@example.com": "@" + proxy_id })
})

linux("a concurrent edit during file validation wins over a pending proxy rename", async t => {
  const { post, web, save, load, snapshot, calls } = await fixture(t, [saved])
  const before = await snapshot()
  const edited = { ...before.settings, proxies: [{ ...saved, name: "Concurrent" }],
    proxyNames: { ...before.settings.proxyNames, jp: "Concurrent" } }
  const importFiles = web.importFiles
  web.importFiles = async (...args) => {
    await save("settings", edited)
    return importFiles(...args)
  }
  const { results } = await post("accounts/import", { proxy: { ...proxy, name: "Japan" }, files: [file] })
  assert.equal(calls.length, 1)
  assert.equal(results[0].status, "added")
  assert.equal(results[0].proxy_bound, false)
  assert.deepEqual(await load("logins"), [login])
  assert.deepEqual(await load("settings"), edited)
  assert.deepEqual(await load("providers"), before.providers)
})

linux("a failed account binding undoes only this import's proxy changes", async t => {
  for (const existing of [false, true]) {
    const { post, load, store } = await fixture(t, existing ? [saved] : [])
    const before = await load("settings")
    const update = store.update.bind(store)
    store.update = async (name, ...args) => {
      if (name === "providers.json") throw new Error("simulated write failure")
      return update(name, ...args)
    }
    const { results } = await post("accounts/import", { proxy: { ...proxy, name: "Japan" }, files: [file] })
    assert.equal(results[0].status, "added")
    assert.equal(results[0].proxy_bound, false)
    assert.deepEqual(await load("settings"), before)
    assert.deepEqual(await load("logins"), [login])
  }
})

linux("a binding conflict cannot roll back a proxy another account has adopted", async t => {
  const { post, load, save, store } = await fixture(t)
  const update = store.update.bind(store)
  store.update = async (name, ...args) => {
    if (name === "providers.json") {
      const providers = await load("providers")
      providers.providers[0].accountProxies["other@example.com"] = "@" + (await load("settings")).proxies[0].id
      await save("providers", providers)
    }
    return update(name, ...args)
  }
  const { results } = await post("accounts/import", { proxy, files: [file] })
  assert.equal(results[0].proxy_bound, false)
  const [adopted] = (await load("settings")).proxies
  assert.equal((await load("providers")).providers[0].accountProxies["other@example.com"], "@" + adopted.id)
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
