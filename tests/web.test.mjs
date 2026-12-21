import test from "node:test"
import assert from "node:assert/strict"
import { createWebClient, normalizeWebURL } from "../core/web.mjs"

const key = "fixture.secret-12345_~"
const root = "http://127.0.0.1:3430/panel"
const cookie = "magpie_web_3430=" + key
const flow = { id: "state_1-a", state: "waiting", pasteCode: true, url: "https://login.example" }
const login = () => new Response(null, { status: 303, headers: [
  ["Location", "/panel/"], ["Set-Cookie", "unrelated=other"], ["Set-Cookie", cookie + "; Path=/; HttpOnly; SameSite=Lax"],
] })
const empty = () => new Response(null, { status: 204 })
const reject = status => new Response("raw-secret " + key, { status })

// Every request uses an injected endpoint. Unexpected additional attempts
// are visible even when the client translates a network error.
function fixture(...replies) {
  const calls = []
  const web = createWebClient({
    web_url: "http://localhost:3430/panel/", web_key: key,
    request: async (url, options) => {
      calls.push({ url, ...options })
      const response = replies.shift()
      if (response instanceof Error) throw response
      if (!response) throw new Error("unexpected request")
      return response
    },
  })
  return { web, calls }
}

function safe(error) {
  assert.ok(error.status >= 400)
  assert.ok(!error.message.includes(key))
  assert.doesNotMatch(error.message, /raw-secret|private-code/)
  return true
}

test("Web URL normalization permits only explicit local listeners and clean mount paths", () => {
  assert.equal(normalizeWebURL("http://localhost:3430/panel/"), root)
  assert.equal(normalizeWebURL("https://127.0.0.1:443/"), "https://127.0.0.1:443")
  assert.equal(normalizeWebURL("http://127.0.0.1:80/a/b_1"), "http://127.0.0.1:80/a/b_1")
  for (const invalid of [
    null, 3430, "localhost:3430", "ftp://localhost:3430", "http://127.0.0.1", "http://localhost:65536",
    "http://localhost:0", "http://127.1:3425", "http://2130706433:3430", "http://[::1]:3430",
    "http://localhost.example:3430", "http://localhost:3430@host:3430", "http://raw-secret@localhost:3430",
    root + "?k=raw-secret", root + "#", root + "//other", root + "/../other", root + "/%2e%2e", root + "\\other",
  ]) assert.throws(() => normalizeWebURL(invalid), safe)
})

test("verification performs a fresh form login and reuses only Magpie's cookie for private routes", async () => {
  const state = () => Response.json({ providers: [], private: "raw-secret" })
  const results = [{ status: "added", user: "A" }, { status: "failed", user: "#2", error: "invalid" }]
  const files = ['{"token":"dummy"}']
  const { web, calls } = fixture(login(), state(), Response.json(flow), Response.json(flow), empty(), empty(),
    Response.json({ results, providers: { private: "raw-secret" } }), login(), state())
  assert.equal(await web.verify(), undefined)
  assert.deepEqual(await web.start("@jp"), flow)
  assert.deepEqual(await web.status(flow.id), flow)
  assert.equal(await web.callback(flow.id, "private-code"), undefined)
  assert.equal(await web.cancel(flow.id), undefined)
  assert.deepEqual(await web.importFiles("agy-cli-plugin", files, "@jp"), results)
  await web.verify()
  assert.deepEqual(calls.map(c => [c.method, c.url.slice(root.length)]), [
    ["POST", "/_magpie/sign-in"], ["GET", "/api/providers"],
    ["POST", "/api/plugin-signin"], ["GET", "/api/signin/state_1-a"],
    ["POST", "/api/signin/state_1-a/callback"], ["POST", "/api/signin/state_1-a/cancel"],
    ["POST", "/api/signin/import"], ["POST", "/_magpie/sign-in"], ["GET", "/api/providers"],
  ])
  for (const call of calls) {
    assert.ok(call.url.startsWith(root + "/"))
    assert.ok(!call.url.includes(key))
    assert.equal(call.redirect, "manual")
    assert.equal(call.proxy, null)
    assert.ok(call.signal)
    const headers = new Headers(call.headers)
    if (call.url.endsWith("/_magpie/sign-in")) {
      assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded")
      assert.equal(headers.has("cookie"), false)
      assert.deepEqual(Object.fromEntries(new URLSearchParams(call.body)), { key, back: "/" })
    } else assert.equal(headers.get("cookie"), cookie)
  }
  assert.deepEqual(JSON.parse(calls[2].body), { provider: "agy-cli", method: 1, inputs: {}, proxy: "@jp" })
  assert.deepEqual(JSON.parse(calls[4].body), { url: "private-code" })
  assert.deepEqual(JSON.parse(calls[6].body), { agent: "agy-cli-plugin", files, proxy: "@jp" })
})

test("file verification uses the requested route only in the JSON body and never retries without it", async () => {
  for (const proxy of ["direct", "socks5h://raw-secret:private-code@proxy.example:1080"]) {
    const { web, calls } = fixture(login(), Response.json({ error: "unsupported proxy " + proxy }, { status: 400 }))
    await assert.rejects(web.importFiles("agy-cli", ["{}"], proxy), safe)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].proxy, null)
    assert.equal(calls[1].url, root + "/api/signin/import")
    assert.deepEqual(JSON.parse(calls[1].body), { agent: "agy-cli", files: ["{}"], proxy })
  }
})

test("auth fails closed on bad credentials, redirects, missing cookies and malformed verification", async () => {
  for (const response of [reject(401), reject(403), reject(302), reject(303), reject(200),
    new Response(null, { status: 303, headers: { "Set-Cookie": "magpie_web_3430=raw-secret" } })]) {
    const { web, calls } = fixture(response)
    await assert.rejects(web.verify(), safe)
    assert.equal(calls.length, 1)
  }
  const { web } = fixture(login(), Response.json({ error: "raw-secret" }))
  await assert.rejects(web.verify(), safe)
})

test("Web cooldown lookup selects the agy plugin and distinguishes empty from unavailable", async () => {
  const provider = { id: "agy-cli-plugin", account: { builtin: "agy-cli" } }
  const accountRests = { "a@x": [{ why: "quota", by: "resets", status: 429 }] }
  const state = selected => Response.json({ providers: [
    { id: "agy-cli", accountRests: { "b@x": [] }, private: "raw-secret" }, selected,
  ] })
  const { web, calls } = fixture(login(), state({ ...provider, accountRests }), state(provider), state(provider))
  assert.deepEqual(await web.accountRests(provider.id), accountRests)
  assert.deepEqual(await web.accountRests(provider.id), {})
  assert.equal(await web.accountRests("agy-cli"), null)
  assert.ok(calls.slice(1).every(call => call.url === root + "/api/providers" && call.method === "GET"))
})

test("only a rejected session is refreshed once and a new sign-in omits an unselected proxy", async () => {
  const { web, calls } = fixture(login(), reject(401), login(), Response.json(flow))
  assert.deepEqual(await web.start(), flow)
  assert.equal(calls.length, 4)
  assert.equal(calls[1].body, calls[3].body)
  assert.equal("proxy" in JSON.parse(calls[1].body), false)
  const expired = fixture(login(), reject(401), login(), reject(401))
  await assert.rejects(expired.web.start(), safe)
  assert.equal(expired.calls.length, 4)
})

test("ambiguous mutations are never replayed, redirected or returned as raw errors", async () => {
  for (const response of [reject(400), reject(403), reject(500), reject(200),
    new Response(null, { status: 307, headers: { Location: "https://other.example/raw-secret" } }),
    new Error("raw-secret " + key), Object.assign(new Error("private-code"), { name: "TimeoutError" })]) {
    const { web, calls } = fixture(login(), response)
    await assert.rejects(web.callback(flow.id, "private-code"), safe)
    assert.equal(calls.length, 2)
  }
  const { web, calls } = fixture(login(), Response.json({ error: "raw-secret" }))
  await assert.rejects(web.importFiles("agy-cli", ["{}"], "direct"), safe)
  assert.equal(calls.length, 2)
})

test("a Web 400 keeps the specific message and punctuation without the host name", async () => {
  const { web, calls } = fixture(login(), Response.json({ error: "magpie error：xxxx" }, { status: 400 }))
  await assert.rejects(web.start("@jp"), { status: 400, message: "error：xxxx" })
  assert.equal(calls.length, 2)
})

test("a missing agy CLI diagnostic omits the host update and shell instructions", async () => {
  const message = "agy CLI not found. Update magpie and sign in again to have it installed, or install Antigravity CLI yourself: " +
    "curl -fsSL https://antigravity.google/cli/install.sh | bash"
  const { web } = fixture(login(), Response.json({ error: message }, { status: 400 }))
  await assert.rejects(web.start(), error => {
    assert.equal(error.status, 400)
    assert.match(error.message, /agy CLI not found/i)
    assert.doesNotMatch(error.message, /magpie|update|curl|https?:|antigravity\.google|bash/i)
    return true
  })
})

test("a Web 400 preserves the grant diagnostic without echoing tokens or session cookies", async () => {
  const error = "Cookie: " + cookie + "\n" + JSON.stringify({
    error: "invalid_grant", error_description: "Token has been expired or revoked.",
    access_token: "raw-secret-token", cookie, debug: "private-code",
  })
  const { web, calls } = fixture(login(), Response.json({ error, details: "untrusted-details" }, { status: 400 }))
  await assert.rejects(web.callback(flow.id, "private-code"), failure => {
    assert.equal(failure.status, 400)
    assert.match(failure.message, /invalid_grant/i)
    assert.match(failure.message, /token has been expired or revoked/i)
    assert.doesNotMatch(failure.message, /magpie_web_|untrusted-details/i)
    return safe(failure)
  })
  assert.equal(calls.length, 2)
})

test("a Web 400 never forwards an HTML page or arbitrary response fields", async () => {
  for (const response of [
    new Response("<html><body>raw-secret</body></html>", { status: 400, headers: { "Content-Type": "text/html" } }),
    Response.json({ error: "<html><body>raw-secret</body></html>" }, { status: 400 }),
    Response.json({ debug: "raw-secret", trace: "untrusted-details" }, { status: 400 }),
  ]) {
    const { web } = fixture(login(), response)
    await assert.rejects(web.importFiles("agy-cli", ["{}"], "direct"), error => {
      assert.equal(error.status, 400)
      assert.doesNotMatch(error.message, /<html|<body|untrusted-details/i)
      return safe(error)
    })
  }
})

test("untrusted session paths and other providers cannot dispatch requests", async () => {
  const { web, calls } = fixture()
  await assert.rejects(web.importFiles("agy-cli", ["{}"]), safe)
  await assert.rejects(web.importFiles("agy-tui", ["{}"], "direct"), safe)
  await assert.rejects(web.status("../providers"), safe)
  await assert.rejects(web.cancel("x?key=raw-secret"), safe)
  await assert.rejects(web.callback("abc/cancel", "private-code"), safe)
  assert.equal(calls.length, 0)
})

test("enrollment checks the active plugin's installed release once per Web client", async () => {
  const versions = (host, plugin, off = false) => [
    Response.json({ version: host, private: "raw-secret" }),
    Response.json({ plugins: [{ pid: "agy-cli", spec: "active" }] }),
    Response.json({ plugins: [
      { spec: "other", version: "9.0.0" },
      { spec: "active", version: plugin, latest: "9.0.0", off },
    ] }),
  ]
  for (const invalid of [
    versions("0.1.7014", "0.1.275"), versions("dev", "0.1.275"),
    versions("0.1.7015", "0.1.274"), versions("0.1.7015", undefined),
    versions("0.1.7015", "0.1.275", true),
  ]) {
    const { web, calls } = fixture(login(), ...invalid, ...versions("v0.1.7015", "0.1.275"))
    await assert.rejects(web.verifyEnrollment(), { status: 409 })
    await Promise.all([web.verifyEnrollment(), web.verifyEnrollment()])
    await web.verifyEnrollment()
    assert.equal(calls.length, 7)
    assert.ok(calls.slice(1).every(call => call.method === "GET"))
  }
  await fixture(login(), ...versions("0.2.0", "1.0.0")).web.verifyEnrollment()
})

test("simultaneous cold starts never replace a CLI installation", async () => {
  const { web, calls } = fixture(login(), Response.json({ ...flow, state: "installing" }))
  const first = web.start("direct")
  await assert.rejects(web.start("@jp"), { status: 409 })
  assert.equal((await first).state, "installing")
  assert.equal(calls.length, 2)
})
