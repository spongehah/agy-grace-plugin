import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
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

function ipify(body = "203.0.113.42", status = 200) {
  const info = { response_code: status, http_connect: 200, proxy_used: 1, time_starttransfer: 0.2 }
  return { code: 0, stdout: body + "\n" + JSON.stringify(info) }
}

async function fixture(t, proxies = [], listAccounts = () => [], runCurl = async () => ipify()) {
  const directory = await mkdtemp(join(tmpdir(), "grace-inline-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const save = (name, data) => writeFile(join(directory, name + ".json"), JSON.stringify(data))
  const load = async name => JSON.parse(await readFile(join(directory, name + ".json"), "utf8"))
  await save("settings", { proxies, unrelated: [7], proxyNames: { legacy: "Old" } })
  await save("providers", { providers: [{ id: "agy-cli", proxy: "direct",
    accountProxies: { "other@example.com": proxies.length ? "@jp" : "direct" } }] })

  // Simulate Web committing the login before Grace reads back the slot to bind.
  async function publish(rows = [login]) {
    await save("plugin-auth", Object.fromEntries(rows.map(row => [row.home, {
      key: "private-handle-" + row.id, metadata: { email: row.user },
    }])))
    await save("logins", rows)
  }
  const calls = []
  const flow = { id: "private-native", agent: "agy-cli", state: "waiting", url: "https://accounts.google.com/o/oauth2/auth" }
  const web = {
    async verify() {},
    async verifyEnrollment() {},
    async start(choice) {
      calls.push({ choice, stored: (await load("settings")).proxies })
      return { ...flow }
    },
    async status() { return { ...flow } },
    async cancel() { flow.state = "canceled" },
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
  const lookups = []
  const manager = createManager(store, {
    live: async () => null,
    async accounts(...args) {
      lookups.push(args)
      return listAccounts()
    },
  }, directory)
  const api = createExternalAPI(manager.enrollment, { directory, webFactory: () => web, runCurl })
  await api.configure(config)

  async function post(path, body, status = 200, signal) {
    const response = await api.handle(new Request("http://127.0.0.1:3487/v1/agy/" + path, {
      method: "POST", body: JSON.stringify(body), signal,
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
  async function accountResponse(query = "", status = 200, headers = { authorization: "Bearer " + config.api_key }) {
    const response = await api.handle(new Request("http://127.0.0.1:3487/v1/agy/accounts" + query, { headers }))
    assert.equal(response.status, status)
    const body = await response.json()
    assert.doesNotMatch(JSON.stringify(body), /private-|refresh_token/)
    return body
  }
  const getAccounts = async () => (await accountResponse()).data
  return { post, load, snapshot, calls, store, save, web, publish, api, directory, getAccounts, accountResponse, lookups }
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
    assert.equal(start.proxy_name, null)
    assert.equal(calls.length, 1)
    const raw = saved.url.replace("://", "://" + encodeURIComponent(choice.username) + ":" + encodeURIComponent(choice.password) + "@")
    assert.ok(calls[0].choice === raw, "authorization needs the encoded inline proxy")
    assert.deepEqual(calls[0].stored, [])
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
    assert.equal(done.proxy_name, choice.name)
    assert.equal(done.proxy_bound, true)
    assert.equal(done.pin, null)
    assert.equal(done.plan, "")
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
  assert.equal(start.proxy_name, saved.name)
  assert.ok(calls[0].choice === "@jp")
  assert.deepEqual(await snapshot(), before)
  const done = await post("oauth/" + start.session_id + "/callback", { code: "private-code" })
  assert.equal(done.proxy_id, saved.id)
  assert.equal(done.proxy_name, "Japan")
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

linux("OAuth holds its suffix across requests and releases it after a failed start or cancellation", async t => {
  const { post, publish, web } = await fixture(t, [saved])
  await publish([login, otherLogin])
  const start = web.start
  web.start = async () => { throw Object.assign(new Error("unavailable"), { status: 503 }) }
  await post("oauth/start", { proxy: { ...proxy, host: "failed.example" } }, 503)
  web.start = start
  const { session_id } = await post("oauth/start", { proxy: { ...proxy, host: "waiting.example" } })
  // A failed import sharing the connection must release only its own claim.
  web.importFiles = async () => [{ status: "failed", error: "invalid_grant" }]
  const failed = await post("accounts/import", { proxy: { ...proxy, host: "waiting.example" }, files: [{ token: file.token }] })
  assert.equal(failed.results[0].status, "failed")
  const send = (host, record) => post("accounts/import", { proxy: { ...proxy, host }, files: [record] })
  const during = await send("during.example", file)
  assert.equal((await post("oauth/" + session_id + "/cancel", {})).status, "canceled")
  assert.equal(during.proxy_name, "Tokyo (2)")
  assert.equal((await send("after.example", otherFile)).proxy_name, "Tokyo (1)")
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
        assert.equal(result.proxy_name, action === "add" ? null : saved.name)
        assert.equal(result.results[0].proxy_name, null)
        assert.equal(result.results[0].status, "failed")
        assert.equal(result.results[0].proxy_bound, false)
      }
      assert.deepEqual(during, before)
      assert.deepEqual(await snapshot(), before)
    }
  })
}

linux("a partial import verifies through the new proxy and saves it only after Web accepts an account", async t => {
  const { post, web, load, snapshot, calls } = await fixture(t, [saved])
  const before = await snapshot()
  const importFiles = web.importFiles
  let during
  web.importFiles = async (...args) => {
    during = await snapshot()
    const accepted = await importFiles(...args)
    return [...accepted, { status: "failed", user: "other@example.com", error: "invalid_grant" }]
  }
  const choice = { ...proxy, name: "Osaka", host: "osaka.example", username: "private-user@org", password: "private-pass:/?#" }
  const other = { token: { refresh_token: "private-other" }, id_token_email: "other@example.com" }
  const { results, proxy_id, proxy_name, verification_proxy } = await post("accounts/import", { proxy: choice, files: [file, other] })
  assert.equal(proxy_name, choice.name)
  assert.deepEqual(results.map(row => row.proxy_name), [choice.name, null])
  assert.equal(verification_proxy, "requested")
  assert.equal(calls.length, 1)
  assert.ok(calls[0][2] === "socks5h://private-user%40org:private-pass%3A%2F%3F%23@osaka.example:1080", "expected the encoded proxy URL")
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
    assert.equal(results[0].user, login.user)
    assert.equal(results[0].account_id, login.id)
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
  for (const [name, status, verification] of [["Tokyo", "added", "requested"], ["Japan", "exists", "skipped"]]) {
    const result = await post("accounts/import", { proxy: { ...proxy, name }, files: [file] })
    assert.equal(result.proxy_id, "jp")
    assert.equal(result.proxy_name, name)
    assert.equal(result.results[0].proxy_name, name)
    assert.equal(result.verification_proxy, verification)
    assert.equal(result.results[0].status, status)
    assert.equal(result.results[0].proxy_bound, true)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], ["agy-cli", [JSON.stringify(file)], "@jp"])
    assert.deepEqual((await load("settings")).proxies, [{ ...saved, name }])
  }
  const settings = await load("settings")
  assert.equal(settings.proxyNames.jp, "Japan")
  assert.deepEqual(settings.unrelated, [7])
  const [provider] = (await load("providers")).providers
  assert.equal(provider.proxy, "direct")
  assert.deepEqual(provider.accountProxies, { "other@example.com": "@jp", "new@example.com": "@jp" })
})

linux("a known email changes only the explicit account proxy, and repeating it writes nothing", async t => {
  const { post, publish, calls, load, directory } = await fixture(t, [saved])
  await publish()
  const body = { proxy_id: "jp", files: [{ ...file, id_token_email: "  NEW@Example.COM " }] }
  const inodes = () => Promise.all(["providers", "settings", "logins", "plugin-auth"].map(async name =>
    (await stat(join(directory, name + ".json"))).ino))
  const before = await inodes()
  const result = await post("accounts/import", body)
  assert.equal(result.verification_proxy, "skipped")
  assert.equal(result.proxy_id, "jp")
  assert.equal(result.results[0].status, "exists")
  assert.equal(result.results[0].user, login.user)
  assert.equal(result.results[0].account_id, login.id)
  assert.equal(result.results[0].proxy_bound, true)
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "other@example.com": "@jp", "new@example.com": "@jp" })
  // The store replaces written files atomically. A no-op must preserve the inode.
  const changed = await inodes()
  assert.notEqual(changed[0], before[0])
  assert.deepEqual(changed.slice(1), before.slice(1))
  assert.deepEqual(await post("accounts/import", body), result)
  assert.deepEqual(await inodes(), changed)
  assert.deepEqual(calls, [])
})

linux("a known email cannot bypass validation of the required refresh token", async t => {
  const { publish, post, calls, snapshot } = await fixture(t, [saved])
  await publish()
  const before = await snapshot()
  for (const token of [{}, { refresh_token: "  " }, { refresh_token: 1 }]) {
    await post("accounts/import", { proxy_id: "jp", files: [{ token, id_token_email: login.user }] }, 400)
  }
  assert.deepEqual(await snapshot(), before)
  assert.deepEqual(calls, [])
})

linux("neither a legacy accountId nor an email-shaped display alias bypasses validation", async t => {
  const { publish, post, web, calls, load, save } = await fixture(t, [saved])
  await publish()
  const providers = await load("providers")
  providers.providers[0].accountNames = { "new@example.com": "alias@example.com" }
  await save("providers", providers)
  const legacy = { type: "oauth", refresh: "private-legacy|project", accountId: login.user }
  web.importFiles = async (...args) => {
    calls.push(args)
    return [{ status: "failed", error: "invalid_grant" }]
  }
  for (const record of [legacy, { ...file, id_token_email: "alias@example.com" }]) {
    const result = await post("accounts/import", { proxy_id: "jp", files: [record] })
    assert.equal(result.verification_proxy, "requested")
    assert.equal(result.results[0].status, "failed")
  }
  assert.equal(calls.length, 2)
  assert.deepEqual(await load("providers"), providers)
})

const otherLogin = { ...login, id: "other-id", user: "other@example.com", home: "agy-cli#other" }
const otherFile = { token: { refresh_token: "private-other" }, id_token_email: otherLogin.user }
const gatewayRow = (user, id, provider = "agy-cli") => ({
  user, id, provider, kind: "account", pin: provider + "/" + id, label: "private-label",
})
const firstPin = gatewayRow(" new@EXAMPLE.COM ", "abcdef0123456789")
const otherPin = gatewayRow(otherLogin.user, "0123456789abcdef")

linux("import and account listing resolve plans by auth slot and provider-scoped quota", async t => {
  const { post, save, load, publish, web, getAccounts, store } = await fixture(t)
  const read = store.read.bind(store)
  let quotaReads = 0
  store.read = (name, ...args) => {
    if (name === "quotas.json") quotaReads++
    return read(name, ...args)
  }
  // A custom endpoint owns agy-cli, so its quota must never supply a plugin plan.
  await save("providers", { providers: [{ id: "agy-cli", chat: "https://custom.example" }] })
  web.importFiles = async () => {
    await publish([otherLogin, login])
    const auth = await load("plugin-auth")
    auth[otherLogin.home].metadata.plan = "Google AI Pro · Trial"
    auth[login.home].metadata.plan = ""
    await save("plugin-auth", auth)
    await save("quotas", {
      "agy-cli/new@example.com": { quota: { plan: "private-unrelated" } },
      "agy-cli-plugin/new@example.com": { quota: { plan: "Google AI Ultra" } },
      "agy-cli-plugin/other@example.com": { quota: { plan: "Older" } },
    })
    return [login, otherLogin].map(({ user }) => ({ status: "added", user }))
  }
  const send = () => post("accounts/import", { proxy_id: "direct", files: [file, otherFile] })
  for (const status of ["added", "exists"]) {
    const { results } = await send()
    assert.deepEqual(results.map(r => [r.status, r.account_id, r.plan]), [
      [status, login.id, "Google AI Ultra"], [status, otherLogin.id, "Google AI Pro · Trial"],
    ])
  }
  assert.deepEqual((await getAccounts()).map(r => [r.id, r.plan]), [
    [otherLogin.id, "Google AI Pro · Trial"], [login.id, "Google AI Ultra"],
  ])
  assert.equal(quotaReads, 3) // One per batch and one shared with the list's quota windows.
  const auth = await load("plugin-auth")
  auth[login.home].metadata.plan = "Google AI Pro"
  await save("plugin-auth", auth)
  assert.equal((await send()).results[0].plan, "Google AI Pro")
  assert.equal(quotaReads, 3)
})

linux("OAuth completion reads the new auth slot before falling back to quota", async t => {
  for (const plan of ["Google AI Pro", ""]) {
    const { post, web, load, save } = await fixture(t)
    const callback = web.callback
    web.callback = async () => {
      await callback()
      const auth = await load("plugin-auth")
      auth[login.home].metadata.plan = plan
      await save("plugin-auth", auth)
      await save("quotas", { "agy-cli/new@example.com": { quota: { plan: "Google AI Ultra" } } })
    }
    const { session_id } = await post("oauth/start", { proxy_id: "direct" })
    const done = await post("oauth/" + session_id + "/callback", { code: "private-code" })
    assert.equal(done.plan, plan || "Google AI Ultra")
  }
})

linux("OAuth caches the completed login's plan, gateway pin and assigned proxy", async t => {
  const { post, web, publish, lookups } = await fixture(t, [saved], () => [firstPin, otherPin])
  const { session_id } = await post("oauth/start", { proxy_id: saved.id })
  const callback = web.callback
  web.callback = async () => {
    await callback()
    await publish([otherLogin, { ...login, plan: "Pro" }])
  }
  const finish = () => post("oauth/" + session_id + "/callback", { code: "private-code" })
  const done = await finish()
  assert.deepEqual(done, { session_id, status: "done", user: login.user, account_id: login.id,
    plan: "Pro", pin: firstPin.pin, proxy_id: saved.id, proxy_name: saved.name, proxy_bound: true })
  await publish()
  assert.deepEqual(await finish(), done)
  assert.deepEqual(lookups, [["agy-cli", false]])
})

linux("OAuth reports the effective proxy when the requested binding fails", async t => {
  const { post, store, getAccounts } = await fixture(t, [saved], () => [firstPin])
  const { session_id } = await post("oauth/start", { proxy_id: saved.id })
  store.update = async () => { throw new Error("private-write-failure") }
  const { error, ...done } = await post("oauth/" + session_id + "/callback", { code: "private-code" })
  assert.ok(error)
  assert.deepEqual(done, { session_id, status: "done", user: login.user, account_id: login.id,
    plan: "", pin: firstPin.pin, proxy_id: "direct", proxy_name: null, proxy_bound: false })
  assert.equal(done.proxy_id, (await getAccounts())[0].proxy_id)
})

linux("account pages keep snapshot order, count before slicing and cap the page size at 1000", async t => {
  const { publish, accountResponse, lookups, web } = await fixture(t)
  const rows = Array.from({ length: 1005 }, (_, i) => ({
    ...login, id: "id-" + i, home: "agy-cli#" + i, user: i + "@example.com",
  }))
  await publish(rows)
  let reads = 0
  web.accountRests = async () => { reads++; return {} }
  for (const [query, page, pageSize] of [
    ["", 1, 100], ["?page=2", 2, 100], ["?pageSize=3&page=4", 4, 3],
    ["?pageSize=1001", 1, 1000], ["?page=2&pageSize=2000", 2, 1000],
  ]) {
    const { data, ...meta } = await accountResponse(query)
    assert.deepEqual(meta, { total: rows.length, page, pageSize })
    const expected = rows.slice((page - 1) * pageSize, page * pageSize)
    assert.deepEqual(data.map(r => r.id), expected.map(r => r.id))
    assert.deepEqual(lookups.splice(0), [["agy-cli", false]])
  }
  assert.equal(reads, 5)
  assert.deepEqual(await accountResponse("?page=12"), { data: [], total: rows.length, page: 12, pageSize: 100 })
  assert.deepEqual(await accountResponse("?page=2&account_id=id-1004&pageSize=1"),
    { data: [], total: 1, page: 2, pageSize: 1 })
  assert.deepEqual(lookups, [])
  assert.equal(reads, 5)
  // An identity past the default first page must be found before pagination.
  const last = await accountResponse("?user=1004%40example.com&pageSize=1")
  assert.equal(last.total, 1)
  assert.deepEqual(last.data.map(row => row.id), ["id-1004"])
})

linux("an unconfirmed import binding still identifies an account past the default page", async t => {
  const { publish, post, store, calls } = await fixture(t, [saved])
  const earlier = Array.from({ length: 100 }, (_, i) => ({
    ...login, id: "id-" + i, home: "agy-cli#" + i, user: i + "@example.com",
  }))
  await publish([...earlier, login])
  store.update = async () => { throw new Error("private-write-conflict") }
  const { results } = await post("accounts/import", { proxy_id: "jp", files: [file] })
  assert.equal(results[0].status, "exists")
  assert.equal(results[0].proxy_bound, false)
  assert.equal(results[0].account_id, login.id)
  assert.equal(results[0].user, login.user)
  assert.deepEqual(calls, [])
})

linux("exact account queries retain the full row, including an encoded plus address and scoped gateway pin", async t => {
  const target = { ...login, user: "New+Tag@example.com", plan: "Pro", on: false }
  const pin = gatewayRow(target.user, firstPin.id)
  const { publish, save, accountResponse, lookups } = await fixture(t, [saved], () => [pin, otherPin])
  await save("providers", { providers: [{ id: "agy-cli", proxy: "@jp",
    accountNames: { "new+tag@example.com": "work@example.com" } }] })
  await save("quotas", { "agy-cli/new+tag@example.com": {
    at: new Date().toISOString(), quota: { windows: [{ name: "5 hours", pool: "Gemini", used: 25 }] },
  } })
  await save("rests", { "agy-cli@new+tag@example.com": {
    why: "quota", by: "resets", status: 429, until: new Date(Date.now() + 3_600_000).toISOString(),
  } })
  await publish([otherLogin, target])
  const { data } = await accountResponse()
  assert.equal(data.length, 2)
  const row = data.find(item => item.id === target.id)
  assert.equal(row.name, "work@example.com")
  assert.equal(row.proxy_id, saved.id)
  assert.equal(row.proxy_name, saved.name)
  assert.equal(row.on, false)
  assert.equal(row.pin, pin.pin)
  assert.equal(row.quota_windows[0].remaining, 75)
  assert.equal(row.cooldowns[0].status, 429)
  assert.deepEqual(lookups.splice(0), [["agy-cli", false]])
  for (const query of ["?user=%20NEW%2Btag%40EXAMPLE.com%20", "?account_id=" + target.id,
    "?pin=" + pin.pin, "?pin=" + encodeURIComponent(pin.pin)]) {
    assert.deepEqual(await accountResponse(query), { data: [row], total: 1, page: 1, pageSize: 100 })
    assert.deepEqual(lookups.splice(0), [["agy-cli", false]])
  }
  assert.deepEqual(await accountResponse("?pageSize=2&pin=" + encodeURIComponent(pin.pin) + "&page=1"),
    { data: [row], total: 1, page: 1, pageSize: 2 })
  assert.deepEqual(lookups.splice(0), [["agy-cli", false]])
  for (const query of ["?user=work@example.com", "?user=new", "?user=missing@example.com",
    "?account_id=" + target.id.toUpperCase(), "?account_id=" + pin.id, "?pin=" + pin.id,
    "?pin=agy-cli/" + pin.id.toUpperCase(), "?pin=agy-tui/" + pin.id]) {
    assert.deepEqual(await accountResponse(query), { data: [], total: 0, page: 1, pageSize: 100 })
  }
})

linux("pin filters never fall back to an unfiltered list for an ambiguous or unavailable gateway", async t => {
  let matches
  const { publish, accountResponse, lookups } = await fixture(t, [], () => {
    if (!matches) throw new Error("private-gateway-error")
    return matches
  })
  await publish([login, otherLogin])
  for (const rows of [[], [firstPin, { ...firstPin, user: otherLogin.user }], [firstPin, firstPin], null]) {
    matches = rows
    assert.deepEqual(await accountResponse("?pin=" + firstPin.pin), { data: [], total: 0, page: 1, pageSize: 100 })
    assert.deepEqual(lookups.splice(0), [["agy-cli", false]])
  }
})

linux("account filters require authentication and reject ambiguous or empty requests without echoing input", async t => {
  const { publish, accountResponse, lookups } = await fixture(t, [], () => [firstPin])
  await publish()
  await accountResponse("?user=private-input", 401, {})
  await accountResponse("?private-param=private-input", 401, { authorization: "Bearer " + config.web_key })
  for (const query of ["?user=", "?account_id=%20", "?pin", "?private-param=private-input",
    "?user=private-input&user=private-input", "?account_id=private-input&pin=private-pin",
    "?user=private-input&extra=1", "?pin=private-pin&pin=private-input",
    "?page=", "?page=0", "?page=-1", "?page=1.5", "?page=1&page=1", "?page=private-input",
    "?pageSize=0", "?pageSize=-1", "?pageSize=2.5", "?pageSize=1&pageSize=2", "?page_size=2"]) {
    const body = await accountResponse(query, 400)
    assert.equal(typeof body.error, "string")
    assert.equal(body.data, undefined)
  }
  assert.deepEqual(lookups, [])
})

linux("GET accounts exposes measured pool windows and active live cooldowns without leaking them into imports", async t => {
  const { publish, save, web, getAccounts, post } = await fixture(t, [saved], () => [firstPin, otherPin])
  await publish([login, otherLogin])
  const at = new Date(Date.now() - 60_000).toISOString()
  const until = new Date(Date.now() + 3_600_000).toISOString()
  const models = ["gemini-pro", "gemini-flash"]
  await save("quotas", { "agy-cli/new@example.com": {
    at, quota: { error: "private-error", windows: [
      { name: "Gemini Pro", pool: "Gemini", used: 100, resetsAt: until },
      { name: "5 hours", pool: "Gemini", used: 37.25, resetsAt: until },
      { name: "7 days", pool: "Gemini", used: 100, resetsAt: until },
      { name: "5 hours", pool: "Claude", used: 100, resetsAt: at },
      { name: "7 days", pool: "Claude", used: 0, display: "Limits not available", text: true },
    ] },
    spans: [{ model: "gemini-pro" }, { aside: true, models, span: 18_000e9 },
      { aside: true, models, span: 604_800e9 }, { aside: true }, { aside: true }],
  } })
  // A live result supersedes the whole file, including accounts with no live rest.
  await save("rests", { "agy-cli@other@example.com": { why: "quota", by: "resets", until } })
  const lookups = []
  web.accountRests = async provider => {
    lookups.push(provider)
    return { "new@example.com": [
      { why: "quota", by: "resets", model: "gemini-pro", until, status: 429, error: "private-error" },
      { why: "verify", by: "cooldown", until, link: "https://private-verify.test" },
      { why: "rate", by: "retry-after", until: at },
      { why: "quota", by: "resets", until, notice: true },
    ] }
  }
  const rows = await getAccounts()
  const user = rows.find(r => r.id === login.id)
  assert.equal(user.pin, firstPin.pin)
  assert.equal(user.quota_updated_at, at)
  assert.equal(user.quota_windows.length, 4)
  assert.deepEqual(user.quota_windows.slice(0, 2), [
    { pool: "Gemini", name: "5 hours", span_seconds: 18_000, models, used: 37.25, remaining: 62.75,
      exhausted: false, resets_at: until, stale: false },
    { pool: "Gemini", name: "7 days", span_seconds: 604_800, models, used: 100, remaining: 0,
      exhausted: true, resets_at: until, stale: false },
  ])
  assert.deepEqual(user.quota_windows.slice(2).map(w => [w.stale, w.resets_at, w.used, w.remaining, w.exhausted]),
    [[true, at, null, null, null], [false, null, null, null, null]])
  assert.deepEqual(user.quota_windows[3].models, [])
  assert.equal(user.quota_windows[3].span_seconds, null)
  assert.equal(user.cooldown_source, "live")
  assert.deepEqual(user.cooldowns, [
    { reason: "quota", by: "resets", model: "gemini-pro", until, status: 429 },
    { reason: "verify", by: "cooldown", model: null, until, status: null },
  ])
  const other = rows.find(r => r.id === otherLogin.id)
  assert.equal(other.quota_updated_at, null)
  assert.deepEqual(other.quota_windows, [])
  assert.equal(other.cooldown_source, "live")
  assert.deepEqual(other.cooldowns, [])
  const { results } = await post("accounts/import", { proxy_id: "jp", files: [file] })
  assert.deepEqual(results, [{ status: "exists", account_id: login.id, user: login.user,
    plan: "", pin: firstPin.pin, proxy_id: "jp", proxy_name: saved.name, proxy_bound: true }])
  assert.deepEqual(lookups, ["agy-cli"])
})

linux("GET accounts distinguishes active disk cooldowns from notices and unreadable state", async t => {
  const { publish, save, web, getAccounts, directory } = await fixture(t, [], () => [firstPin])
  await publish()
  const key = "agy-cli@new@example.com"
  const until = new Date(Date.now() + 3_600_000).toISOString()
  web.accountRests = async () => { throw new Error("private-web-error") }
  assert.equal((await getAccounts())[0].cooldown_source, "unavailable")
  await save("rests", {
    [key]: { why: "restricted", by: "disabled", until, status: 403, said: "private-reason" },
    [key + "/expired"]: { why: "quota", until: "2020-01-01T00:00:00Z" },
    [key + ".other"]: { why: "quota", until },
  })
  await save("limit-notices", { [key + "/notice"]: { why: "quota", until } })
  const [cached] = await getAccounts()
  assert.equal(cached.cooldown_source, "file")
  assert.deepEqual(cached.cooldowns, [{ reason: "restricted", by: "disabled", until, model: null, status: 403 }])
  await writeFile(join(directory, "rests.json"), "{bad-json")
  await writeFile(join(directory, "quotas.json"), "{bad-json")
  const [unavailable] = await getAccounts()
  assert.equal(unavailable.cooldown_source, "unavailable")
  assert.deepEqual(unavailable.cooldowns, [])
  assert.equal(unavailable.quota_updated_at, null)
  assert.deepEqual(unavailable.quota_windows, [])
  assert.equal(unavailable.pin, firstPin.pin)
})

linux("account pins use the gateway's provider and raw login, including disabled accounts", async t => {
  const provider = "agy-cli-plugin"
  const target = { ...gatewayRow(firstPin.user, firstPin.id, provider), on: false }
  const second = gatewayRow(otherLogin.user, otherPin.id, provider)
  const { publish, save, getAccounts, lookups } = await fixture(t, [saved], () => [
    target, second, firstPin, gatewayRow("Work", "alias", provider),
    { ...gatewayRow(login.user, "not-an-account", provider), kind: "key" },
  ])
  await save("providers", { providers: [
    { id: "agy-cli", chat: "https://custom.example", key: "private-custom" },
    { id: provider, accountNames: { "new@example.com": "Work" } },
  ] })
  await publish([otherLogin, { ...login, on: false }])
  const rows = await getAccounts()
  const disabled = rows.find(row => row.id === login.id)
  assert.equal(disabled.name, "Work")
  assert.equal(disabled.on, false)
  assert.equal(disabled.pin, target.pin)
  assert.equal(rows.find(row => row.id === otherLogin.id).pin, second.pin)
  assert.deepEqual(lookups, [[provider, false]])
})

linux("ambiguous, mismatched and unavailable pins leave account listing and local imports usable", async t => {
  let matches
  const { publish, getAccounts, post, calls, lookups } = await fixture(t, [saved], () => {
    if (!matches) throw new Error("private-gateway-error")
    return matches
  })
  await publish()
  for (const rows of [[firstPin, gatewayRow(login.user, otherPin.id)], [{ ...firstPin, pin: otherPin.pin }], null]) {
    matches = rows
    assert.equal((await getAccounts())[0].pin, null)
    const result = await post("accounts/import", { proxy_id: "jp", files: [file] })
    assert.equal(result.verification_proxy, "skipped")
    assert.deepEqual(result.results, [
      { status: "exists", user: login.user, account_id: login.id, proxy_id: "jp", proxy_name: saved.name, proxy_bound: true, plan: "", pin: null },
    ])
  }
  assert.deepEqual(calls, [])
  assert.equal(lookups.length, 6)
})

linux("a slow gateway pin lookup does not hold the Web import slot", async t => {
  let release, started
  const gate = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { started = resolve })
  const { post, api, web } = await fixture(t, [saved], async () => {
    started()
    await gate
    return [firstPin]
  })
  await api.configure({ section: "queue", queue_limit: 0 })
  const pending = post("accounts/import", { proxy_id: "jp", files: [file] })
  try {
    await ready
    assert.equal(api.inUse(), false)
    web.importFiles = async () => [{ status: "failed", error: "invalid_grant" }]
    const second = await post("accounts/import", { proxy_id: "jp", files: [otherFile] })
    assert.equal(second.results[0].pin, null)
    assert.equal(second.results[0].status, "failed")
  } finally { release() }
  assert.equal((await pending).results[0].pin, firstPin.pin)
})

linux("a local match returns the same account identity fields as an upstream import", async t => {
  const { publish, post, web, save, load, lookups } = await fixture(t, [saved], () => [firstPin, otherPin])
  const providers = await load("providers")
  providers.providers[0].accountNames = { "new@example.com": "Work" }
  await save("providers", providers)
  let imports = 0
  web.importFiles = async () => {
    imports++
    await publish([otherLogin, { ...login, on: false, plan: "Pro" }])
    return [{ status: "added", user: login.user }]
  }
  const send = async () => (await post("accounts/import", { proxy_id: "jp", files: [file] })).results[0]
  const added = await send()
  assert.deepEqual(added, { status: "added", user: login.user, account_id: login.id,
    proxy_id: "jp", proxy_name: saved.name, proxy_bound: true, plan: "Pro", pin: firstPin.pin })
  assert.deepEqual(await send(), { ...added, status: "exists" })
  assert.equal(imports, 1)
  assert.deepEqual(lookups, [["agy-cli", false], ["agy-cli", false]])
})

linux("a confirmed existing login keeps its identity when its proxy binding fails", async t => {
  const { publish, post, store, load, calls } = await fixture(t, [saved])
  await publish([otherLogin, { ...login, on: false, plan: "Pro" }])
  const before = await load("providers")
  store.update = async () => { throw new Error("private-write-failure") }
  const { results } = await post("accounts/import", { proxy_id: "jp", files: [file] })
  const { error, ...row } = results[0]
  assert.ok(error)
  assert.deepEqual(row, { status: "exists", user: login.user, account_id: login.id,
    proxy_id: "direct", proxy_name: null, proxy_bound: false, plan: "Pro", pin: null })
  assert.deepEqual(await load("providers"), before)
  assert.deepEqual(calls, [])
})

linux("a confirmed upstream update keeps its quota plan and pin even when the local binding fails", async t => {
  const { publish, post, store, web, lookups, save } = await fixture(t, [saved], () => [firstPin])
  await publish()
  await save("quotas", { "agy-cli/new@example.com": { quota: { plan: "Google AI Ultra" } } })
  web.importFiles = async () => [{ status: "updated", user: login.user }]
  store.update = async () => { throw new Error("private-write-failure") }
  const { results } = await post("accounts/import", { proxy_id: "jp", files: [{ token: file.token }] })
  assert.equal(results[0].status, "updated")
  assert.equal(results[0].proxy_bound, false)
  assert.equal(results[0].plan, "Google AI Ultra")
  assert.equal(results[0].account_id, login.id)
  assert.equal(results[0].pin, firstPin.pin)
  assert.deepEqual(lookups, [["agy-cli", false]])
})

linux("a new OAuth login replaced during binding cannot supply another account's plan or pin", async t => {
  const { post, publish, store, lookups } = await fixture(t, [saved], () => [firstPin])
  const { session_id } = await post("oauth/start", { proxy_id: saved.id })
  store.update = async () => {
    await publish([{ ...login, id: "replacement", plan: "Pro" }])
    throw new Error("simulated write conflict")
  }
  const { error, ...done } = await post("oauth/" + session_id + "/callback", { code: "private-code" })
  assert.ok(error)
  assert.deepEqual(done, { session_id, status: "done", plan: "", pin: null, proxy_id: null, proxy_name: null, proxy_bound: false })
  assert.deepEqual(lookups, [])
})

linux("a replacement login is not reported as the original after a binding conflict", async t => {
  const { publish, post, store, calls } = await fixture(t, [saved])
  await publish()
  store.update = async () => {
    await publish([{ ...login, id: "replacement", plan: "Pro" }])
    throw new Error("simulated write conflict")
  }
  const { results } = await post("accounts/import", { proxy_id: "jp", files: [file] })
  assert.equal(results[0].status, "exists")
  assert.equal(results[0].proxy_bound, false)
  assert.equal(results[0].account_id, undefined)
  assert.equal(results[0].user, undefined)
  assert.equal(results[0].plan, "")
  assert.equal(results[0].proxy_id, null)
  assert.equal(results[0].proxy_name, null)
  assert.equal(results[0].pin, null)
  assert.deepEqual(calls, [])
})

async function waitFor(ready) {
  const deadline = Date.now() + 2000
  do {
    if (await ready()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  } while (Date.now() < deadline)
  assert.fail("import did not reach the expected queue state")
}

// A waiting authorization no longer occupies the import slot. Hold a real
// Web import until the queued operation has been inspected.
async function duringImport({ web, post, calls }, inspect) {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const prior = calls.length
  web.importFiles = async (...args) => {
    calls.push(args)
    await hold
    return [{ status: "failed", error: "invalid_grant" }]
  }
  const pending = post("accounts/import", { proxy_id: "direct", files: [otherFile] })
  try {
    await waitFor(() => calls.length > prior)
    await inspect()
  } finally {
    release()
    await pending
  }
}

linux("an unavailable inline proxy fails before a full queue and releases its reserved name", async t => {
  const probes = []
  const context = await fixture(t, [saved], undefined, async (args, stdin) => {
    probes.push({ args, stdin })
    return { code: 28, stdout: "private-timeout" }
  })
  const { post, api, publish, snapshot, calls } = context
  await publish()
  await api.configure({ section: "queue", queue_limit: 0 })
  await duringImport(context, async () => {
    const before = await snapshot()
    // The same token would have to wait behind the active direct import.
    const body = { proxy: { ...proxy, host: "down.example" }, files: [{ token: otherFile.token }] }
    assert.deepEqual(await post("accounts/import", body, 400), { error: "代理Tokyo (1)不可用" })
    assert.equal(probes.length, 3)
    for (const { args, stdin } of probes) {
      assert.ok(args.includes("https://api64.ipify.org"))
      assert.doesNotMatch(JSON.stringify(args), /private-/)
      assert.equal(stdin, 'proxy = "socks5h://private-login:private-password@down.example:1080"\n')
    }
    assert.equal(calls.length, 1)
    assert.deepEqual(await snapshot(), before)
    const local = await post("accounts/import", { proxy: { ...proxy, host: "next.example" }, files: [file] })
    assert.equal(local.proxy_name, "Tokyo (1)")
    assert.equal(probes.length, 3)
  })
})

linux("token-only imports retry the saved proxy twice and stop after a valid ipify reply", async t => {
  const probes = []
  const replies = [ipify("203.0.113.42", 503), ipify("private-error"), ipify("2001:db8::1\n")]
  const { post, calls } = await fixture(t, [saved], undefined, async (_, stdin) => {
    probes.push(stdin)
    return replies.shift()
  })
  const result = await post("accounts/import", { proxy_id: saved.id, files: [{ token: file.token }] })
  assert.deepEqual(probes, Array(3).fill('proxy = "socks5h://private-login:private-password@proxy.example:1080"\n'))
  assert.equal(calls.length, 1)
  assert.equal(result.results[0].proxy_bound, true)
})

linux("disconnecting during the proxy check stops retries and import", async t => {
  const controller = new AbortController()
  let attempts = 0
  const { post, calls } = await fixture(t, [saved], undefined, async () => {
    attempts++
    controller.abort()
    return { code: 28, stdout: "" }
  })
  await post("accounts/import", { proxy_id: saved.id, files: [file] }, 499, controller.signal)
  assert.equal(attempts, 1)
  assert.deepEqual(calls, [])
})

linux("a queued import cannot use a saved proxy changed after its check", async t => {
  let attempts = 0
  const context = await fixture(t, [saved], undefined, async () => {
    attempts++
    return ipify()
  })
  const { post, api, calls, load, save } = context
  let pending
  await duringImport(context, async () => {
    pending = post("accounts/import", { proxy_id: saved.id, files: [otherFile, file] }, 409)
    await waitFor(async () => (await api.configure()).queue_waiting === 1)
    assert.equal(attempts, 1)
    const settings = await load("settings")
    settings.proxies[0].url = "http://replacement.example:8080"
    await save("settings", settings)
  })
  assert.match((await pending).error, /代理已变更/)
  assert.equal(attempts, 1)
  assert.equal(calls.length, 1)
})

linux("queue rejection, abort and timeout release the suffix without staging a proxy", async t => {
  const context = await fixture(t, [saved])
  const { post, api, snapshot, calls, web, publish } = context
  await publish()
  await api.configure({ section: "queue", queue_limit: 0 })
  // Matching the active token forces even an otherwise idle worker to wait.
  const files = [{ token: otherFile.token }]
  await duringImport(context, async () => {
    const before = await snapshot()
    web.verifyEnrollment = async () => assert.fail("queued import reached Web")
    const full = await post("accounts/import", { proxy: { ...proxy, name: " TOKYO ", host: "other.example" }, files }, 409)
    assert.equal(full.code, "import_queue_full")
    await api.configure({ section: "queue", queue_limit: 1 })
    const controller = new AbortController()
    const pending = post("accounts/import", { proxy: { ...proxy, host: "abort.example" }, files }, 499, controller.signal)
    await waitFor(async () => (await api.configure()).queue_waiting === 1)
    controller.abort()
    await pending
    await api.configure({ section: "queue", queue_limit: 1, queue_timeout_seconds: 1 })
    const timeout = await post("accounts/import", { proxy: { ...proxy, host: "timeout.example" }, files }, 504)
    assert.equal(timeout.code, "import_queue_timeout")
    assert.equal(calls.length, 1)
    assert.deepEqual(await snapshot(), before)
    const next = await post("accounts/import", { proxy: { ...proxy, host: "next.example" }, files: [file] })
    assert.equal(next.proxy_name, "Tokyo (1)")
  })
})

linux("a queued token reserves its suffix before a later local import finishes", async t => {
  const context = await fixture(t, [saved])
  const { post, api, publish, web, load } = context
  await publish()
  let queued, local, names
  await duringImport(context, async () => {
    web.importFiles = async () => {
      await publish([login, otherLogin])
      return [{ status: "added", user: otherLogin.user }]
    }
    queued = post("accounts/import", { proxy: { ...proxy, host: "queued.example" }, files: [{ token: otherFile.token }] })
    await waitFor(async () => (await api.configure()).queue_waiting === 1)
    // This local match can bind immediately but must leave the queued name free on disk.
    local = await post("accounts/import", { proxy: { ...proxy, host: "local.example" }, files: [file] })
    names = (await load("settings")).proxies.map(p => p.name)
  })
  const first = await queued
  assert.equal(first.results[0].proxy_name, "Tokyo (1)")
  assert.equal(local.results[0].proxy_name, "Tokyo (2)")
  assert.deepEqual(names, ["Tokyo", "Tokyo (2)"])
})

linux("a queued import keeps its chosen suffix even if the original name becomes free", async t => {
  const context = await fixture(t, [saved])
  const { post, api, snapshot, save, web } = context
  const submit = web.importFiles
  let pending
  await duringImport(context, async () => {
    const before = await snapshot()
    web.importFiles = submit
    pending = post("accounts/import", { proxy: { ...proxy, host: "other.example" }, files: [{ token: otherFile.token }] })
    await waitFor(async () => (await api.configure()).queue_waiting === 1)
    assert.deepEqual(await snapshot(), before)
    // A separate edit frees Tokyo after this request has already chosen Tokyo (1).
    await save("settings", { ...before.settings, proxies: [{ ...saved, name: "Kyoto" }] })
  })
  const result = await pending
  assert.equal(result.proxy_name, "Tokyo (1)")
  assert.equal(result.results[0].proxy_bound, true)
})

linux("file verification runs during OAuth and only a full file queue rejects a mixed request", async t => {
  const context = await fixture(t, [saved])
  const { publish, post, api, snapshot, calls } = context
  await publish()
  await api.configure({ section: "queue", queue_limit: 0 })
  const { session_id } = await post("oauth/start", { proxy_id: "direct" })
  const before = await snapshot()
  const send = (files, status) => post("accounts/import", { proxy_id: "jp", files }, status)
  await send([file, {}], 400)
  await duringImport(context, async () => {
    const full = await send([file, otherFile], 409)
    assert.equal(full.code, "import_queue_full")
  })
  assert.deepEqual(await snapshot(), before)
  const encoded = "go-keyring-base64:" + Buffer.from(JSON.stringify(file)).toString("base64")
  const local = await send([encoded, { ...otherFile, token: file.token }], 200)
  assert.equal(local.verification_proxy, "skipped")
  assert.equal(local.results.length, 1)
  assert.equal(local.results[0].account_id, login.id)
  assert.equal(calls.length, 2)
  assert.equal((await post("oauth/" + session_id + "/cancel", {})).status, "canceled")
})

linux("queued mixed imports do not send a replaced local login to Web", async t => {
  const context = await fixture(t, [saved])
  const { publish, post, api, snapshot, calls } = context
  await publish()
  const before = await snapshot()
  let pending
  await duringImport(context, async () => {
    pending = post("accounts/import", { proxy_id: "jp", files: [file, otherFile] }, 409)
    await waitFor(async () => (await api.configure()).queue_waiting === 1)
    await publish([{ ...login, id: "replacement" }])
  })
  assert.match((await pending).error, /账号发生变化/)
  assert.equal(calls.length, 1)
  assert.deepEqual(await snapshot(), before)
})

linux("mixed nested files send only unknown and unnamed logins and merge results in deduplicated order", async t => {
  const { publish, post, web, load, calls, lookups } = await fixture(t, [saved], () => [firstPin, otherPin])
  await publish()
  const unnamed = { token: { refresh_token: "private-unnamed" } }
  web.importFiles = async (provider, texts, choice) => {
    calls.push({ provider, texts, choice })
    await publish([login, otherLogin])
    return [{ status: "added", user: otherLogin.user }, { status: "failed", error: "invalid_grant" }]
  }
  const files = [{ nested: [otherFile, file, unnamed] }, JSON.stringify([file, otherFile])]
  const result = await post("accounts/import", { proxy_id: "direct", files })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, "agy-cli")
  assert.equal(calls[0].choice, "direct")
  const sent = calls[0].texts.join("")
  assert.deepEqual(sent.match(/private-[a-z]+/g), [otherFile.token.refresh_token, unnamed.token.refresh_token])
  assert.equal(result.verification_proxy, "requested")
  assert.deepEqual(result.results.map(row => [row.status, row.account_id, row.proxy_bound]), [
    ["added", otherLogin.id, true], ["exists", login.id, true], ["failed", undefined, false],
  ])
  assert.deepEqual(result.results.map(row => row.pin), [otherPin.pin, firstPin.pin, null])
  assert.deepEqual(result.results.map(row => row.proxy_id), ["direct", "direct", null])
  assert.deepEqual(result.results.map(row => row.proxy_name), [null, null, null])
  assert.deepEqual(result.results.map(row => row.plan), ["", "", ""])
  assert.deepEqual(lookups, [["agy-cli", false]])
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "other@example.com": "direct", "new@example.com": "direct" })
})

linux("known logins bypass a full queue, and a queued duplicate rechecks after the first import", async t => {
  const { publish, post, api, web, calls } = await fixture(t, [saved])
  await publish([otherLogin])
  await api.configure({ section: "queue", queue_limit: 1 })
  let release
  const hold = new Promise(resolve => { release = resolve })
  web.importFiles = async (...args) => {
    calls.push(args)
    await hold
    await publish([login, otherLogin])
    return [{ status: "added", user: login.user }]
  }
  const send = record => post("accounts/import", { proxy_id: "jp", files: [record] })
  const pending = [send(file)]
  try {
    await waitFor(() => calls.length === 1)
    pending.push(send(file))
    await waitFor(async () => (await api.configure()).queue_waiting === 1)
    const existing = await send(otherFile)
    assert.equal(existing.verification_proxy, "skipped")
    assert.equal(existing.results[0].account_id, otherLogin.id)
    assert.equal((await api.configure()).queue_waiting, 1)
  } finally {
    release()
    await Promise.allSettled(pending)
  }
  const [first, second] = await Promise.all(pending)
  assert.equal(first.results[0].status, "added")
  assert.equal(second.results[0].status, "exists")
  assert.equal(second.verification_proxy, "skipped")
  assert.equal(second.results[0].proxy_bound, true)
  assert.equal(calls.length, 1)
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

linux("exclusive proxy selectors and invalid connections fail before any mutation", async t => {
  const { post, snapshot, calls } = await fixture(t, [saved])
  const before = await snapshot()
  for (const path of ["oauth/start", "accounts/import"]) {
    const base = path === "accounts/import" ? { files: [file] } : {}
    await post(path, { ...base, proxy_id: "direct", proxy }, 400)
    await post(path, { ...base, proxy: null }, 400)
    await post(path, { ...base, proxy: { ...proxy, protocal: "https" } }, 400)
    await post(path, { ...base, proxy: { ...proxy, host: "private-login@proxy.example" } }, 400)
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(await snapshot(), before)
})

linux("token-only imports pick the first free suffix and reuse it for the same connection", async t => {
  const earlier = [saved, { id: "one", name: " TOKYO (1) ", url: "http://one.example:3128" },
    { id: "three", name: "Tokyo (3)", url: "http://three.example:3128" }]
  const { post, snapshot, load, web } = await fixture(t, earlier)
  const before = await snapshot()
  const submit = web.importFiles
  web.importFiles = async (...args) => {
    assert.deepEqual(await snapshot(), before)
    return submit(...args)
  }
  const body = { proxy: { ...proxy, name: " Tokyo ", password: "private-other" }, files: [{ token: file.token }] }
  const added = await post("accounts/import", body)
  assert.equal(added.proxy_name, "Tokyo (2)")
  assert.equal(added.results[0].proxy_name, added.proxy_name)
  assert.equal(added.results[0].proxy_bound, true)
  web.importFiles = submit
  const reused = await post("accounts/import", body)
  assert.equal(reused.proxy_id, added.proxy_id)
  assert.equal(reused.proxy_name, added.proxy_name)
  const settings = await load("settings")
  assert.deepEqual(settings.proxies.slice(0, -1), earlier)
  assert.equal(settings.proxies.at(-1).name, added.proxy_name)
  assert.equal(settings.proxyNames[added.proxy_id], added.proxy_name)
})

linux("OAuth renames a matching connection with a shared name only after success", async t => {
  const other = { id: "other", name: " TOKYO ", url: "http://other.example:3128" }
  const { post, snapshot, load } = await fixture(t, [saved, other])
  const before = await snapshot()
  const start = await post("oauth/start", { proxy })
  assert.equal(start.proxy_name, saved.name)
  assert.deepEqual(await snapshot(), before)
  const done = await post("oauth/" + start.session_id + "/callback", { code: "private-code" })
  assert.equal(done.proxy_bound, true)
  assert.equal(done.proxy_id, saved.id)
  assert.equal(done.proxy_name, "Tokyo (1)")
  assert.deepEqual((await load("settings")).proxies, [{ ...saved, name: done.proxy_name }, other])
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

async function overlappingImports(t, initial, choices) {
  const { post, web, publish, load } = await fixture(t, initial)
  const seen = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  web.importFiles = async (_, [text], route) => {
    seen.push(route)
    await gate
    return [{ status: "added", user: JSON.parse(text).id_token_email }]
  }
  const jobs = [file, otherFile].map((record, i) => post("accounts/import", { proxy: choices[i], files: [record] }))
  try {
    await waitFor(() => seen.length === 2)
    assert.deepEqual((await load("settings")).proxies, initial)
    await publish([login, otherLogin])
  } finally { release() }
  const [a, b] = await Promise.all(jobs)
  assert.equal(a.results[0].proxy_bound, true)
  assert.equal(b.results[0].proxy_bound, true)
  return { a, b, load, seen }
}

linux("overlapping requests share a newly created proxy only when its name and connection match", async t => {
  const { a, b, load, seen } = await overlappingImports(t, [], [proxy, proxy])
  assert.ok(seen[0] === seen[1] && seen[0].includes("proxy.example"))
  assert.equal(a.proxy_id, b.proxy_id)
  assert.equal((await load("settings")).proxies.length, 1)
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "new@example.com": "@" + a.proxy_id, "other@example.com": "@" + a.proxy_id })
})

linux("overlapping connections with the same name advance the suffix before binding", async t => {
  const choices = ["first.example", "second.example"].map(host => ({ ...proxy, host }))
  const { a, b, load } = await overlappingImports(t, [saved], choices)
  assert.notEqual(a.proxy_id, b.proxy_id)
  assert.deepEqual([a.proxy_name, b.proxy_name].sort(), ["Tokyo (1)", "Tokyo (2)"])
  const { proxies } = await load("settings")
  assert.equal(proxies.length, 3)
  for (const [i, result] of [a, b].entries()) {
    const stored = proxies.find(p => p.id === result.proxy_id)
    assert.equal(stored.url, "socks5h://" + choices[i].host + ":1080")
    assert.equal(stored.name, result.proxy_name)
    assert.equal(result.results[0].proxy_name, stored.name)
  }
})

linux("a concurrent login can change both files without replaying Web or losing either binding", async t => {
  const { post, calls, load, store, publish, save } = await fixture(t)
  const update = store.update.bind(store)
  const counts = new Map()
  store.update = async (name, ...args) => {
    counts.set(name, (counts.get(name) ?? 0) + 1)
    if (counts.get(name) === 1) {
      if (name === "settings.json") await publish([login, otherLogin])
      else {
        const data = await load("providers")
        data.providers[0].accountProxies["other@example.com"] = "http://other.example:3128"
        await save("providers", data)
      }
    }
    return update(name, ...args)
  }
  const result = await post("accounts/import", { proxy, files: [file] })
  assert.equal(result.results[0].proxy_bound, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(Object.fromEntries(counts), { "settings.json": 2, "providers.json": 2 })
  assert.deepEqual((await load("providers")).providers[0].accountProxies,
    { "new@example.com": "@" + result.proxy_id, "other@example.com": "http://other.example:3128" })
})

linux("a different proxy selected for the target account during binding always wins", async t => {
  const other = { id: "osaka", name: "Osaka", url: "http://other.example:3128" }
  const { post, load, store, save, calls } = await fixture(t, [saved, other])
  const update = store.update.bind(store)
  let attempts = 0
  store.update = async (...args) => {
    attempts++
    const data = await load("providers")
    data.providers[0].accountProxies["new@example.com"] = "@osaka"
    await save("providers", data)
    return update(...args)
  }
  const result = await post("accounts/import", { proxy_id: "jp", files: [file] })
  assert.equal(result.results[0].proxy_bound, false)
  assert.equal(result.proxy_id, "jp")
  assert.equal(result.proxy_name, saved.name)
  assert.equal(result.results[0].proxy_id, other.id)
  assert.equal(result.results[0].proxy_name, other.name)
  assert.equal(calls.length, 1)
  assert.equal(attempts, 1)
  assert.equal((await load("providers")).providers[0].accountProxies["new@example.com"], "@osaka")
})
