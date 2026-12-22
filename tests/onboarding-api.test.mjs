import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createExternalAPI } from "../core/external-api.mjs"
import { createEnrollment } from "../modules/onboarding/enrollment.mjs"
import { handler } from "../server.mjs"

const config = {
  enabled: true, web_url: "http://127.0.0.1:3430",
  web_key: "W".repeat(32), api_key: "A_".repeat(20),
}
const authURL = "https://accounts.google.com/o/oauth2/v2/auth?state=test"
const choice = { proxy_id: "px1" }
const account = { id: "a", user: "a@x" }
const proxy = { id: "px1", name: "Tokyo" }
const file = JSON.stringify({ token: { refresh_token: "private-refresh" }, id_token_email: account.user })

function redacted(value) {
  assert.doesNotMatch(JSON.stringify(value), /private-|native\d+|magpie_web_|W{32}|(?:A_){20}|refresh_token|plugin-auth/)
}

const fixture = (run, env = {}) => async () => {
  const directory = await mkdtemp(join(tmpdir(), "grace-onboarding-"))
  try {
    const calls = { starts: [], callbacks: [], cancellations: [], imports: [], bindings: [], reads: 0 }
    // The upstream response deliberately carries data that must never cross the API boundary.
    const flow = { id: "native1", agent: "agy-cli", state: "waiting", url: authURL, pasteCode: true,
      proxy: "http://private-user:private-pass@proxy.test", cookie: "magpie_web_3430=private-cookie" }
    const flows = new Map()
    const web = {
      async verify() {},
      async verifyEnrollment() {},
      async start(value) {
        const n = calls.starts.push(value)
        const current = n === 1 ? flow : { ...flow, id: "native" + n, state: "waiting" }
        flows.set(current.id, current)
        return { ...current }
      },
      async status(id) {
        if (!flows.has(id)) throw Object.assign(new Error("session gone"), { status: 404 })
        return { ...flows.get(id) }
      },
      async callback(id, value) {
        calls.callbacks.push([id, value])
        Object.assign(flows.get(id), { state: "done", user: id === flow.id ? account.user : "b@x" })
      },
      async cancel(id) { calls.cancellations.push(id); flows.get(id).state = "canceled" },
      async importFiles(provider, files, proxy) {
        calls.imports.push([provider, files, proxy])
        return [
          { status: "added", user: account.user, auth: "private-auth" },
          { status: "failed", user: "b@x", error: "private-upstream" },
        ]
      },
    }
    const enrollment = {
      async withPlansAndPins(provider, items) { return items.map(item => ({ ...item, pin: null })) },
      async identities() { return [{ ...account, plan: "Pro", proxy_id: "direct", proxy_name: null }] },
      async accounts() { calls.reads++; return { data: [account], total: 1, page: 1, pageSize: 100 } },
      async proxies() { calls.reads++; return { data: [proxy], total: 1, page: 1, pageSize: 100 } },
      async prepare(id) {
        assert.match(id, /^(?:px[0-9]+|direct)$/)
        return { provider: "agy-cli", choice: id === "direct" ? id : "@" + id, proxyId: id, before: new Map() }
      },
      async check(ctx) { assert.equal(ctx.choice, ctx.proxyId === "direct" ? "direct" : "@" + ctx.proxyId) },
      async bind(ctx, users, oauth) {
        calls.bindings.push([ctx.choice, users, !!oauth])
        return new Map(users.map(user => [user, { id: user[0], user, plan: "Pro", proxy_id: ctx.proxyId,
          proxy_name: ctx.proxyId === proxy.id ? proxy.name : null, proxy_bound: true }]))
      },
    }
    function webFactory({ web_url, web_key }) {
      assert.equal(web_url, config.web_url)
      assert.equal(web_key, config.web_key)
      return web
    }
    const api = createExternalAPI(enrollment, { directory, webFactory, env })
    async function request(path, body, headers = {}, signal) {
      const host = "127.0.0.1:3487"
      const auth = { authorization: "Bearer " + config.api_key, ...headers }
      if (!auth.authorization) delete auth.authorization
      const req = new Request("http://" + host + "/v1/agy/" + path, {
        method: body === undefined ? "GET" : "POST", body: JSON.stringify(body), signal,
        headers: { host, "content-type": "application/json", ...auth },
      })
      const res = await api.handle(req)
      const raw = await res.text()
      assert.equal(res.headers.get("set-cookie"), null)
      redacted([raw, [...res.headers]])
      return { status: res.status, body: raw && JSON.parse(raw) }
    }
    async function ok(path, body) {
      const res = await request(path, body)
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return res.body
    }
    await run({ api, request, ok, calls, web, flow, flows, directory, enrollment })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("onboarding starts disabled, accepts only its own bearer and refuses browser requests", fixture(async ({ api, request, ok, calls }) => {
  assert.equal((await api.configure()).enabled, false)
  assert.equal((await request("accounts")).status, 401)
  redacted(await api.configure(config))
  const current = await api.configure()
  assert.equal(current.enabled, true)
  redacted(current)
  for (const authorization of ["", "Bearer " + config.web_key, "Bearer " + "X".repeat(40)]) {
    assert.equal((await request("accounts", undefined, { authorization })).status, 401)
  }
  for (const origin of ["null", "https://example.test"]) {
    assert.equal((await request("oauth/start", choice, { origin })).status, 403)
  }
  assert.equal(calls.reads, 0)
  assert.deepEqual(calls.starts, [])
  assert.deepEqual((await ok("accounts")).data, [account])
  assert.deepEqual((await ok("proxies")).data, [proxy])
  redacted(await api.configure({ enabled: false }))
  assert.equal((await request("proxies")).status, 401)
  assert.equal(calls.reads, 2)
}))

test("quota refresh accepts only one Grace account ID through the authenticated POST route", fixture(async ({ api, enrollment, request, ok }) => {
  const path = "accounts/refresh"
  const body = { account_id: account.id }
  const seen = []
  enrollment.refreshAccount = async id => {
    seen.push(id)
    return { account_id: id, outcome: "unchanged", quota_updated_at: null, quota_windows: [] }
  }
  assert.equal((await request(path, body)).status, 401)
  await api.configure(config)
  assert.equal((await request(path, body, { authorization: "Bearer " + config.web_key })).status, 401)
  assert.equal((await request(path, body, { origin: "null" })).status, 403)
  assert.equal((await request(path)).status, 404)
  assert.equal((await request(path, body, { "content-type": "text/plain" })).status, 415)
  for (const input of [{}, { account_id: " " }, { account_id: 1 }, { account_id: ["a"] }, { ...body, user: "b@x" }]) {
    assert.equal((await request(path, input)).status, 400)
  }
  assert.deepEqual(seen, [])
  assert.deepEqual(await ok(path, body), { ...body, outcome: "unchanged", quota_updated_at: null, quota_windows: [] })
  assert.deepEqual(seen, [account.id])
}))

test("proxy pages retain saved order, default to 100 and clamp at 1000", fixture(async ({ api, enrollment, ok }) => {
  await api.configure(config)
  const rows = Array.from({ length: 1003 }, (_, i) => ({ id: "px" + i, name: "Proxy " + i }))
  enrollment.proxies = createEnrollment(null, async () => ({ settings: { proxies: rows } })).proxies
  assert.deepEqual(await ok("proxies"), { data: rows.slice(0, 100), total: 1003, page: 1, pageSize: 100 })
  assert.deepEqual(await ok("proxies?pageSize=1001&page=2"), { data: rows.slice(1000), total: 1003, page: 2, pageSize: 1000 })
  assert.deepEqual(await ok("proxies?page=12"), { data: [], total: 1003, page: 12, pageSize: 100 })
}))

test("external proxy queries only project the selected page from a thousand saved proxies", fixture(async ({ api, enrollment, ok }) => {
  await api.configure(config)
  const reads = new Map()
  const proxies = Array.from({ length: 1000 }, (_, i) => ({
    id: "px" + i,
    get name() {
      reads.set(i, (reads.get(i) ?? 0) + 1)
      return "Proxy " + i
    },
    get url() { throw new Error("private-url") },
  }))
  enrollment.proxies = createEnrollment(null, async () => ({ settings: { proxies } })).proxies
  const result = await ok("proxies?page=500&pageSize=2")
  assert.deepEqual(result.data.map(p => p.id), ["px998", "px999"])
  // Validation may inspect each name once. No off-page name needs a second read.
  assert.ok([...reads].every(([i, n]) => i >= 998 || n <= 1))
}))

test("external account details and gateway pins are resolved only for selected rows", fixture(async ({ api, enrollment, ok }) => {
  await api.configure(config)
  const touched = new Set(), pins = new Set(), lookups = []
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: "a" + i, user: i + "@x", key: i + "@x", on: true,
    get plan() { touched.add(i); return "Pro" },
  }))
  const provider = { id: "agy-cli", accountProxies: {} }
  const quotas = {}, accountRests = {}
  const records = rows.map(({ user }, i) => {
    Object.defineProperty(provider.accountProxies, user, { get() { touched.add(i); return "@px" + i } })
    Object.defineProperty(quotas, "agy-cli/" + user, { get() { touched.add(i); return null } })
    Object.defineProperty(accountRests, user, { get() { touched.add(i); return [] } })
    return { provider: provider.id, kind: "account", user, id: "g" + i,
      get pin() { pins.add(i); return "agy-cli/g" + i } }
  })
  const gateway = {
    accounts: async (...args) => { lookups.push(args); return records },
    live: async () => ({ accountRests }),
  }
  const store = { read: async () => ({ value: quotas }) }
  const proxies = rows.map((_, i) => ({
    id: "px" + i, name: "Node " + i,
    get url() { throw new Error("private-url") },
  }))
  const snapshot = async () => ({ rows, provider, settings: { proxies } })
  enrollment.accounts = createEnrollment(snapshot, null, null, null, gateway, store).accounts
  for (const [query, indices] of [["page=500&pageSize=2", [998, 999]], ["account_id=a850", [850]],
    ["user=777%40x", [777]], ["pin=agy-cli%2Fg555", [555]]]) {
    touched.clear()
    pins.clear()
    const result = await ok("accounts?" + query)
    assert.deepEqual(result.data.map(r => r.pin), indices.map(i => "agy-cli/g" + i))
    assert.deepEqual(result.data.map(r => r.proxy_name), indices.map(i => "Node " + i))
    assert.deepEqual([...pins], indices)
    assert.deepEqual([...touched], indices)
    assert.deepEqual(lookups.splice(0), [["agy-cli", false]])
  }
  // An off-page duplicate owner or a second ID for the requested login still invalidates the pin.
  records.push({ ...records[0], user: rows[999].user })
  assert.equal((await ok("accounts?pageSize=1")).data[0].pin, null)
  assert.equal((await ok("accounts?pin=agy-cli%2Fg999")).total, 0)
}))

test("proxy filters run before slicing and expose only IDs and names", fixture(async ({ api, enrollment, ok }) => {
  await api.configure(config)
  const rows = [proxy, { id: "px2", name: "Osaka" }, { id: "px3", name: "West TOKYO + 大阪" }]
  const proxies = rows.map(row => ({ ...row, url: "http://private-proxy.test", user: "private-user", pass: "private-pass" }))
  enrollment.proxies = createEnrollment(null, async () => ({ settings: { proxies }, providers: {} })).proxies
  assert.deepEqual(await ok("proxies?q=%20okYo%20&page=2&pageSize=1"), { data: [rows[2]], total: 2, page: 2, pageSize: 1 })
  assert.deepEqual((await ok("proxies?q=%2B")).data, [rows[2]])
  assert.deepEqual((await ok("proxies?proxy_id=px1")).data, [proxy])
  for (const query of ["proxy_id=PX1", "proxy_id=px", "q=private-proxy", "q=px1"]) {
    assert.deepEqual(await ok("proxies?" + query), { data: [], total: 0, page: 1, pageSize: 100 })
  }
}))

test("invalid pagination and cross-list filters fail before reading the catalog", fixture(async ({ api, request, calls }) => {
  await api.configure(config)
  for (const query of ["q=", "proxy_id=%20", "q=a&q=b", "q=a&proxy_id=px1", "page=0", "pageSize=-1",
    "pageSize=1.5", "page=1&page=2", "user=a", "account_id=a", "pin=a", "unknown=private-query"]) {
    assert.equal((await request("proxies?" + query)).status, 400, query)
  }
  for (const query of ["q=tokyo", "proxy_id=px1"]) assert.equal((await request("accounts?" + query)).status, 400)
  assert.equal(calls.reads, 0)
}))

test("page credentials cannot call the external routes and the API key cannot configure them", fixture(async ({ api }) => {
  const session = "d".repeat(64)
  const host = "127.0.0.1:3487"
  const serve = handler({}, session, 3487, api)
  const send = (path, headers, body) => serve(new Request("http://" + host + path, {
    headers: { host, "content-type": "application/json", ...headers },
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
  }))
  const ui = { "X-Grace-Session": session, origin: "null" }
  const machine = { authorization: "Bearer " + config.api_key, "sec-fetch-mode": "cors" }
  assert.equal((await send("/api/onboarding", machine, config)).status, 403)
  const response = await send("/api/onboarding", ui, config)
  assert.equal(response.status, 200)
  redacted(await response.json())
  assert.equal((await send("/v1/agy/accounts", ui)).status, 403)
  const listing = await send("/v1/agy/accounts", machine)
  assert.equal(listing.headers.get("access-control-allow-origin"), null)
  assert.deepEqual(await listing.json(), { data: [account], total: 1, page: 1, pageSize: 100 })
  assert.equal((await send("/api/state", machine)).status, 403)
  assert.equal((await send("/v1/agy/admin", machine)).status, 404)
}))

test("a failed Web key verification leaves the previous configuration usable", fixture(async ({ api, web, ok }) => {
  await api.configure(config)
  web.verify = async () => { throw new Error("fixture rejected") }
  await assert.rejects(api.configure({ ...config, api_key: "x".repeat(32) }))
  assert.deepEqual(await ok("accounts"), { data: [account], total: 1, page: 1, pageSize: 100 })
}))

test("a mismatched OAuth flow never receives a code, and revocation cancels the pending flow", fixture(async ({ api, request, ok, web, calls, flow }) => {
  await api.configure(config)
  const start = await ok("oauth/start", choice)
  web.status = async () => ({ ...flow, agent: "wrong" })
  const result = await request("oauth/" + start.session_id + "/callback", { code: "private-code" })
  assert.equal(result.status, 502)
  assert.deepEqual(calls.callbacks, [])
  await api.configure({ enabled: false })
  assert.deepEqual(calls.cancellations, ["native1"])
}))

test("an account saved before a binding conflict is explicitly reported and never replayed", fixture(async ({ api, ok, enrollment, calls }) => {
  await api.configure(config)
  enrollment.bind = async () => { throw new Error("private-path") }
  const { session_id } = await ok("oauth/start", choice)
  const done = await ok("oauth/" + session_id + "/callback", { code: "private-code" })
  assert.equal(done.status, "done")
  assert.equal(done.proxy_bound, false)
  assert.equal(done.account_id, account.id)
  assert.equal(done.plan, "Pro")
  assert.equal(done.pin, null)
  assert.equal(done.proxy_id, "direct")
  assert.ok(done.error)
  assert.deepEqual(await ok("oauth/" + session_id), done)
  assert.equal(calls.callbacks.length, 1)
  const result = await ok("accounts/import", { ...choice, files: [JSON.parse(file)] })
  assert.equal(result.results[0].status, "added")
  assert.equal(result.results[0].proxy_bound, false)
  assert.equal(result.results[0].proxy_id, "direct")
  assert.equal(result.results[0].plan, "Pro")
  assert.ok(result.results[0].error)
  assert.equal(calls.imports.length, 1)
}))

test("the API key stays separate from Web credentials and is only stored as a digest", fixture(async ({ api, request, directory }) => {
  for (const api_key of [undefined, "short", config.web_key]) {
    await assert.rejects(api.configure({ ...config, api_key }), { status: 400 })
  }
  await api.configure(config)
  const file = join(directory, "onboarding.json")
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.ok(!(await readFile(file, "utf8")).includes(config.api_key))
  const replacement = "B".repeat(32)
  await api.configure({ enabled: true, web_url: config.web_url, api_key: replacement })
  assert.equal((await request("accounts")).status, 401)
  assert.equal((await request("accounts", undefined, { authorization: "Bearer " + replacement })).status, 200)
}))

const serialFixture = run => fixture(run, { AGY_CLI_IMPORT_CONCURRENCY: "1" })
const importBody = serial => ({ ...choice, files: [{
  token: { refresh_token: "private-" + serial }, id_token_email: serial + "@x", serial,
}] })

async function waitFor(check) {
  const deadline = Date.now() + 2000
  do {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  } while (Date.now() < deadline)
  assert.fail("import queue did not reach the expected state")
}

const waiting = (api, count) => waitFor(async () => (await api.configure()).queue_waiting === count)

// Hold independent Web requests open together. A queue-length assertion alone
// would also pass if one client silently serialized the actual Web calls.
for (const [label, env, imports, logins] of [
  ["default", {}, 4, 8],
  ["lower", { AGY_CLI_IMPORT_CONCURRENCY: "2", AGY_CLI_OAUTH_CONCURRENCY: "3" }, 2, 3],
  ["higher", { AGY_CLI_IMPORT_CONCURRENCY: "6", AGY_CLI_OAUTH_CONCURRENCY: "10" }, 6, 10],
  ["invalid", { AGY_CLI_IMPORT_CONCURRENCY: "0", AGY_CLI_OAUTH_CONCURRENCY: "1.5" }, 4, 8],
]) {
  test(label + " import and OAuth limits keep concurrent accounts on their own routes", fixture(async ({ api, web, request, ok, calls }) => {
    await api.configure(config)
    const seen = new Map()
    let release
    const gate = new Promise(resolve => { release = resolve })
    web.importFiles = async (_, [text], route) => {
      const { id_token_email: user } = JSON.parse(text)
      seen.set(user, route)
      await gate
      return [{ status: "added", user }]
    }
    const pending = []
    try {
      for (let i = 0; i < imports; i++) {
        pending.push(request("accounts/import", { ...importBody(i), proxy_id: "px" + i }))
      }
      await waitFor(() => seen.size === imports)
      pending.push(request("accounts/import", { ...importBody(imports), proxy_id: "direct" }))
      await waiting(api, 1)
      assert.equal(seen.size, imports)
      const flows = await Promise.all(Array.from({ length: logins }, () => ok("oauth/start", choice)))
      assert.equal((await request("oauth/start", choice)).status, 409)
      assert.equal(calls.starts.length, logins)
      await Promise.all(flows.map(f => ok("oauth/" + f.session_id + "/cancel", {})))
      assert.equal(api.inUse(), true)
      await assert.rejects(api.configure({ enabled: false }), { status: 409 })
    } finally {
      release()
      await Promise.allSettled(pending)
    }
    for (const [i, response] of (await Promise.all(pending)).entries()) {
      const user = i + "@x"
      const id = i === imports ? "direct" : "px" + i
      assert.equal(seen.get(user), id === "direct" ? id : "@" + id)
      assert.equal(response.status, 200)
      assert.equal(response.body.proxy_id, id)
      assert.equal(response.body.results[0].user, user)
      assert.equal(response.body.results[0].proxy_bound, true)
    }
    assert.equal(api.inUse(), false)
  }, env))
}

test("overlapping imports wait locally, release canceled waiters and recheck the saved email", fixture(async ({ api, web, enrollment, request }) => {
  await api.configure(config)
  const prepare = enrollment.prepare
  let saved = false, release
  const gate = new Promise(resolve => { release = resolve })
  const seen = []
  enrollment.prepare = async id => {
    const ctx = await prepare(id)
    if (saved) ctx.before.set(account.user, account)
    return ctx
  }
  web.importFiles = async (_, [text]) => {
    const user = JSON.parse(text).id_token_email
    seen.push(user)
    if (user === account.user) {
      await gate
      saved = true
    }
    return [{ status: "added", user }]
  }
  const send = (record, signal) => request("accounts/import", { ...choice, files: [record] }, {}, signal)
  const first = send(JSON.parse(file))
  let byEmail, byToken, other
  try {
    await waitFor(() => seen.length === 1)
    byEmail = send({ ...importBody(1).files[0], id_token_email: " A@X " })
    const abort = new AbortController()
    byToken = send({ ...JSON.parse(file), id_token_email: "other@x" }, abort.signal)
    await waiting(api, 2)
    other = request("accounts/import", importBody(2))
    await waitFor(() => seen.length === 2)
    assert.deepEqual(seen, [account.user, "2@x"])
    assert.equal((await other).status, 200)
    abort.abort()
    assert.equal((await byToken).status, 499)
    await waiting(api, 1)
  } finally {
    release()
    await Promise.allSettled([first, byEmail, byToken, other])
  }
  assert.equal((await first).status, 200)
  assert.equal((await byEmail).body.verification_proxy, "skipped")
  assert.deepEqual(seen, [account.user, "2@x"])
}))

// Hold the leading import until the queue has been inspected. Number the input
// files so duplicate deliveries or a change in ordering are observable.
async function heldImport({ web, request }, inspect, rejectId) {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const seen = [], pending = []
  let active = 0, peak = 0
  web.importFiles = async (_, [text]) => {
    const { serial } = JSON.parse(text)
    seen.push(serial)
    peak = Math.max(peak, ++active)
    try {
      if (serial === 0) await gate
      if (serial === rejectId) throw Object.assign(new Error("invalid_grant"), { status: 400 })
      return [{ status: "added", user: account.user }]
    } finally { active-- }
  }
  const submit = (id, signal) => pending.push(request("accounts/import", importBody(id), {}, signal))
  submit(0)
  try {
    await waitFor(() => seen.length === 1)
    await inspect(submit)
    assert.deepEqual(seen, [0])
  } finally {
    release()
    await Promise.allSettled(pending)
  }
  assert.equal(peak, 1)
  return { seen, responses: await Promise.all(pending) }
}

test("one import runs and forty wait FIFO; a rejected file does not stop or replay the queue", serialFixture(async context => {
  const { api, request, ok } = context
  await api.configure(config)
  assert.equal((await api.configure()).queue_limit, 40)
  const { seen, responses } = await heldImport(context, async submit => {
    for (let i = 1; i <= 40; i++) {
      submit(i)
      await waiting(api, i)
    }
    assert.equal((await request("accounts/import", importBody(41), { authorization: "" })).status, 401)
    const { status, body } = await request("accounts/import", importBody(41))
    assert.equal(status, 409)
    assert.ok(typeof body.error === "string" && body.error.length)
    assert.equal(body.code, "import_queue_full")
    assert.equal(body.queue_limit, 40)
    assert.equal(body.queue_waiting, 40)
    const { session_id } = await ok("oauth/start", choice)
    assert.equal((await ok("oauth/" + session_id + "/cancel", {})).status, "canceled")
    await assert.rejects(api.configure({ enabled: false }), { status: 409 })
    assert.deepEqual((await ok("accounts")).data, [account])
    assert.deepEqual((await ok("proxies")).data, [proxy])
  }, 3)
  assert.deepEqual(seen, Array.from({ length: 41 }, (_, i) => i))
  assert.deepEqual(responses.map(r => r.status), seen.map(id => id === 3 ? 400 : 200))
  assert.equal((await api.configure()).queue_waiting, 0)
}))

test("live queue limit changes retain accepted requests and zero allows only an idle import", serialFixture(async context => {
  const { api, request } = context
  const limit = queue_limit => api.configure({ section: "queue", queue_limit })
  await api.configure(config)
  for (const value of [-1, 0.5, "1"]) await assert.rejects(limit(value), { status: 400 })
  const { seen, responses } = await heldImport(context, async submit => {
    await limit(1)
    submit(1)
    await waiting(api, 1)
    assert.equal((await request("accounts/import", importBody(2))).status, 409)
    await limit(2)
    submit(2)
    await waiting(api, 2)
    await limit(0)
    assert.equal((await api.configure()).queue_limit, 0)
    const { status, body } = await request("accounts/import", importBody(3))
    assert.equal(status, 409)
    assert.equal(body.queue_limit, 0)
    assert.equal(body.queue_waiting, 2)
  })
  assert.deepEqual(seen, [0, 1, 2])
  assert.deepEqual(responses.map(r => r.status), [200, 200, 200])
  const idle = await heldImport(context, async () => {
    const { status, body } = await request("accounts/import", importBody(4))
    assert.equal(status, 409)
    assert.equal(body.queue_waiting, 0)
    assert.equal(body.code, "import_queue_full")
  })
  assert.equal(idle.responses[0].status, 200)
}))

test("a wait timeout removes the request while the first import is still running", serialFixture(async context => {
  const { api } = context
  await api.configure(config)
  await api.configure({ section: "queue", queue_limit: 1, queue_timeout_seconds: 1 })
  const { seen, responses } = await heldImport(context, async submit => {
    submit(1)
    await waiting(api, 1)
    await waiting(api, 0)
    submit(2)
    await waiting(api, 1)
  })
  assert.deepEqual(seen, [0, 2])
  assert.equal(responses[1].status, 504)
  assert.equal(responses[1].body.code, "import_queue_timeout")
  assert.equal(responses[1].body.queue_timeout_seconds, 1)
  assert.match(responses[1].body.error, /未执行导入/)
}))

test("revocation rejects queued imports before they can reach the upstream", serialFixture(async context => {
  const { api, directory } = context
  await api.configure(config)
  const { seen, responses } = await heldImport(context, async submit => {
    submit(1)
    await waiting(api, 1)
    // Another instance revoked the key while the current one was draining.
    await rm(join(directory, "onboarding.json"))
  })
  assert.equal(responses[1].status, 401)
  assert.equal((await api.configure()).queue_waiting, 0)
  assert.deepEqual(seen, [0])
}))

test("shortening the wait applies to time already spent behind another import", serialFixture(async context => {
  const { api } = context
  await api.configure(config)
  const { seen, responses } = await heldImport(context, async submit => {
    submit(1)
    await waiting(api, 1)
    await new Promise(resolve => setTimeout(resolve, 1050))
    const saved = await api.configure({ section: "queue", queue_limit: 2, queue_timeout_seconds: 1 })
    assert.equal(saved.queue_waiting, 0)
  })
  assert.equal(responses[1].status, 504)
  assert.deepEqual(seen, [0])
}))

test("aborting a waiting import frees its place without reaching Web", serialFixture(async context => {
  const { api } = context
  await api.configure(config)
  await api.configure({ section: "queue", queue_limit: 1 })
  const { seen, responses } = await heldImport(context, async submit => {
    const controller = new AbortController()
    submit(1, controller.signal)
    await waiting(api, 1)
    controller.abort()
    await waiting(api, 0)
    submit(2)
    await waiting(api, 1)
  })
  assert.deepEqual(seen, [0, 2])
  assert.equal(responses[1].status, 499)
  assert.equal(responses[2].status, 200)
}))

test("a waiting OAuth flow allows file imports and its callback finishes only once", fixture(async ({ api, request, ok, calls }) => {
  await api.configure(config)
  const start = await ok("oauth/start", choice)
  assert.equal(start.status, "waiting")
  assert.equal(api.inUse(), true)
  assert.equal(start.auth_url, authURL)
  assert.ok(start.session_id)
  const path = "oauth/" + start.session_id
  assert.equal((await ok(path)).status, "waiting")
  await ok("accounts/import", { ...choice, files: [file] })
  assert.equal((await ok(path)).status, "waiting")
  assert.deepEqual(calls.imports, [["agy-cli", [file], "@px1"]])
  assert.deepEqual(calls.starts, ["@px1"])
  const callback = () => request(path + "/callback", { code: "private-code" })
  const replies = await Promise.all([callback(), callback()])
  assert.ok(replies.some(r => r.status === 200))
  assert.ok(replies.every(r => r.status === 200 || r.status === 409))
  const done = await ok(path)
  assert.equal(done.status, "done")
  assert.equal(api.inUse(), false)
  assert.equal(done.user, account.user)
  assert.equal(done.proxy_bound, true)
  await callback()
  assert.deepEqual(calls.callbacks, [["native1", "private-code"]])
  assert.deepEqual(calls.bindings, [["@px1", [account.user], false], ["@px1", [account.user], true]])
}))

test("concurrent callbacks keep each code, proxy and final result with its own session", fixture(async ({ api, ok, web, calls }) => {
  await api.configure(config)
  const a = "oauth/" + (await ok("oauth/start", choice)).session_id
  const b = "oauth/" + (await ok("oauth/start", { proxy_id: "direct" })).session_id
  assert.notEqual(a, b)
  // Keep one callback inside Web while the other finishes.
  let release
  const gate = new Promise(resolve => { release = resolve })
  const callback = web.callback
  web.callback = async (id, value) => {
    await callback(id, value)
    if (id === "native1") await gate
  }
  const pending = ok(a + "/callback", { code: "private-first" })
  try {
    await waitFor(() => calls.callbacks.length === 1)
    await assert.rejects(api.configure({ enabled: false }), { status: 409 })
    const second = await ok(b + "/callback", { code: "private-second" })
    assert.equal(second.user, "b@x")
    assert.equal(second.proxy_id, "direct")
    assert.deepEqual(await ok(b + "/cancel", {}), second)
    assert.equal(api.inUse(), true)
  } finally { release() }
  const first = await pending
  assert.equal(first.user, account.user)
  assert.equal(first.proxy_id, "px1")
  assert.deepEqual(await ok(a), first)
  assert.equal(api.inUse(), false)
  assert.deepEqual(calls.callbacks, [["native1", "private-first"], ["native2", "private-second"]])
  assert.deepEqual(calls.bindings, [["direct", ["b@x"], true], ["@px1", [account.user], true]])
  assert.deepEqual(calls.cancellations, [])
}))

test("starts reserve eight slots before Web replies and revocation releases every pending flow", fixture(async ({ api, request, ok, calls, web }) => {
  await api.configure(config)
  let release
  const gate = new Promise(resolve => { release = resolve })
  const start = web.start
  web.start = async value => {
    const result = await start(value)
    if (calls.starts.length <= 8) await gate
    return result
  }
  const pending = Array.from({ length: 8 }, () => request("oauth/start", choice))
  try {
    await waitFor(() => calls.starts.length === 8)
    assert.equal((await request("oauth/start", choice)).status, 409)
    assert.equal(calls.starts.length, 8)
  } finally { release() }
  const starts = await Promise.all(pending)
  assert.ok(starts.every(r => r.status === 200))
  assert.equal(new Set(starts.map(r => r.body.session_id)).size, 8)
  const path = "oauth/" + starts[0].body.session_id
  assert.equal((await ok(path + "/cancel", {})).status, "canceled")
  await ok("oauth/start", choice)
  assert.equal((await ok(path)).status, "canceled")
  await api.configure({ enabled: false })
  assert.deepEqual(calls.cancellations.sort(), Array.from({ length: 9 }, (_, i) => "native" + (i + 1)))
  assert.equal(api.inUse(), false)
}))

test("a missing upstream login clears only that session", fixture(async ({ api, request, ok, calls, flows }) => {
  await api.configure(config)
  const a = await ok("oauth/start", choice)
  const b = await ok("oauth/start", choice)
  flows.delete("native1")
  assert.equal((await request("oauth/" + a.session_id)).status, 404)
  assert.equal((await ok("oauth/" + b.session_id)).status, "waiting")
  await api.configure({ enabled: false })
  assert.deepEqual(calls.cancellations, ["native2"])
}))

test("installing flows accept a redirect URL only after the login is waiting", fixture(async ({ api, request, ok, flow, calls }) => {
  await api.configure(config)
  Object.assign(flow, { state: "installing", url: "" })
  const start = await ok("oauth/start", choice)
  const path = "oauth/" + start.session_id
  assert.equal(start.status, "installing")
  assert.equal((await request("oauth/start", choice)).status, 409)
  assert.deepEqual(calls.starts, ["@px1"])
  const url = "https://accounts.google.com/callback?code=private-code&state=test"
  assert.equal((await request(path + "/callback", { url })).status, 409)
  assert.equal((await request("oauth/not-current/callback", { url })).status, 404)
  Object.assign(flow, { state: "waiting", url: authURL })
  assert.equal((await ok(path)).auth_url, authURL)
  assert.equal((await request(path + "/callback", { code: "private-a\nprivate-b" })).status, 400)
  assert.deepEqual(calls.callbacks, [])
  assert.equal((await ok(path + "/callback", { url })).status, "done")
  assert.deepEqual(calls.callbacks, [["native1", url]])
}))

test("a failed sign-in never discloses opaque upstream values or binds a proxy", fixture(async ({ api, ok, web, flow, calls }) => {
  await api.configure(config)
  const { session_id } = await ok("oauth/start", choice)
  web.callback = async () => {
    Object.assign(flow, { state: "failed", error: "private-details" })
    throw new Error("private-upstream")
  }
  const result = await ok("oauth/" + session_id + "/callback", { code: "private-bad-code" })
  assert.equal(result.status, "failed")
  assert.ok(result.error)
  assert.deepEqual(calls.bindings, [])
}))

test("cancellation stops the waiting Web sign-in and prevents callback replay", fixture(async ({ api, request, ok, calls }) => {
  await api.configure(config)
  const { session_id } = await ok("oauth/start", choice)
  const path = "oauth/" + session_id
  assert.equal((await ok(path + "/cancel", {})).status, "canceled")
  await request(path + "/callback", { code: "private-code" })
  assert.deepEqual(calls.cancellations, ["native1"])
  assert.deepEqual(calls.callbacks, [])
  assert.deepEqual(calls.bindings, [])
}))

test("file import binds only successful users and hides credentials and opaque errors", fixture(async ({ api, calls, ok }) => {
  await api.configure(config)
  const files = [file, JSON.stringify({ token: { refresh_token: "private-second" }, id_token_email: "b@x" })]
  const { results, verification_proxy } = await ok("accounts/import", { ...choice, files })
  assert.equal(verification_proxy, "requested")
  assert.equal(results.length, 2)
  assert.equal(results[0].status, "added")
  assert.equal(results[0].user, account.user)
  assert.equal(results[0].proxy_bound, true)
  assert.equal(results[0].plan, "Pro")
  assert.equal(results[0].proxy_id, choice.proxy_id)
  assert.equal(results[0].proxy_name, proxy.name)
  assert.equal(results[1].status, "failed")
  assert.equal(results[1].plan, "")
  assert.equal(results[1].proxy_id, null)
  assert.equal(results[1].proxy_name, null)
  assert.equal(results[1].pin, null)
  assert.notEqual(results[1].proxy_bound, true)
  assert.deepEqual(calls.imports, [["agy-cli", files, "@px1"]])
  assert.deepEqual(calls.bindings, [["@px1", [account.user], false]])
}))

const grantFailure = [
  "Magpie Web http://127.0.0.1:3430/api/signin/import",
  "https://proxy-user:proxy-password@edge.example.test:8443/check?code=private-code",
  "account=reader@example.test username=service-user password=service-password",
  "invalid_grant: Token has been expired or revoked.",
  "Authorization: Bearer private-bearer",
].join(" ")

test("the callback reason survives when the final state has no message", fixture(async ({ api, ok, web, flow }) => {
  await api.configure(config)
  const { session_id } = await ok("oauth/start", choice)
  web.callback = async (native, code) => {
    flow.state = "failed"
    throw Object.assign(new Error("Magpie error：invalid_grant " + native + " " + code), { status: 400 })
  }
  const path = "oauth/" + session_id
  const failed = await ok(path + "/callback", { code: "private-short" })
  assert.equal(failed.status, "failed")
  assert.match(failed.error, /^error：invalid_grant/)
  assert.equal((await ok(path)).error, failed.error)
}))

function assertGrantFailure(result) {
  assert.equal(result.status, "failed")
  assert.equal(typeof result.error, "string")
  assert.match(result.error, /invalid_grant/i)
  assert.match(result.error, /token has been expired or revoked/i)
  assert.doesNotMatch(JSON.stringify(result), /magpie|https?:|127\.0\.0\.1|3430|\/api\/signin|example\.test|8443|reader@|proxy-user|proxy-password|service-user|service-password/i)
}

test("failed OAuth status preserves a safe grant diagnostic without disclosing connection details", fixture(async ({ api, ok, flow, calls }) => {
  await api.configure(config)
  const { session_id } = await ok("oauth/start", choice)
  Object.assign(flow, { state: "failed", error: grantFailure, user: "reader@example.test" })
  assertGrantFailure(await ok("oauth/" + session_id))
  assert.deepEqual(calls.bindings, [])
}))

test("failed import rows preserve a safe grant diagnostic even when the HTTP request succeeds", fixture(async ({ api, ok, web, calls }) => {
  await api.configure(config)
  web.importFiles = async () => [{ status: "failed", user: "reader@example.test", error: grantFailure }]
  const { results } = await ok("accounts/import", { ...choice, files: [file] })
  assertGrantFailure(results[0])
  assert.equal(results[0].proxy_bound, false)
  assert.deepEqual(calls.bindings, [])
}))

test("an unexpected Web exception is not reflected to the caller", fixture(async ({ api, web, request, calls }) => {
  await api.configure(config)
  web.importFiles = async () => { throw new Error("private-failure magpie_web_3430=private-cookie") }
  const response = await request("accounts/import", { ...choice, files: [file] })
  assert.ok(response.status >= 500)
  assert.deepEqual(calls.bindings, [])
}))

test("the file endpoint rejects pasted callback URLs and oversized account lists before contacting Web", fixture(async ({ api, request, calls }) => {
  await api.configure(config)
  assert.equal((await request("accounts/import", { files: [file] })).status, 400)
  assert.equal((await request("oauth/start", {})).status, 400)
  const tooMany = Array.from({ length: 101 }, (_, i) => ({ token: { refresh_token: "private-" + i } }))
  for (const files of [["https://example.test/?code=private-code&state=test"], [JSON.stringify(tooMany)]]) {
    const { status } = await request("accounts/import", { ...choice, files })
    assert.ok(status >= 400 && status < 500)
  }
  assert.deepEqual(calls.imports, [])
  assert.deepEqual(calls.bindings, [])
}))

test("a failed version check blocks upstream enrollment, not queries or existing accounts", fixture(async ({ api, web, enrollment, ok, request, calls }) => {
  await api.configure(config)
  web.verifyEnrollment = async () => { throw Object.assign(new Error("需要升级"), { status: 409 }) }
  assert.equal((await request("oauth/start", choice)).status, 409)
  assert.equal((await request("accounts/import", importBody(1))).status, 409)
  assert.equal(api.inUse(), false)
  assert.deepEqual((await ok("accounts")).data, [account])
  const prepare = enrollment.prepare
  enrollment.prepare = async id => ({ ...await prepare(id), before: new Map([[account.user, account]]) })
  assert.equal((await ok("accounts/import", { ...choice, files: [file] })).verification_proxy, "skipped")
  assert.deepEqual(calls.starts, [])
  assert.deepEqual(calls.imports, [])
}))
