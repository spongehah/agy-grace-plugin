import test from "node:test"
import assert from "node:assert/strict"
import { createGateway } from "../core/gateway.mjs"
import { createManager } from "../modules/accounts/service.mjs"
import { handler } from "../server.mjs"

const model = "agy-cli/gemini"
const ids = ["A", "B", "C", "D", "E", "F"]
const batch = { ids, model, effort: "high", prompt: "Hi" }
const base = "http://127.0.0.1:4789/v1/"
const catalog = base + "magpie/accounts?provider=agy-cli&models=full"

function fixture({ holdCatalog = false } = {}) {
  const logins = ids.map(id => ({ id, user: id + "@x", agent: "plugin:agy-cli", home: "agy-cli#" + id, on: true }))
  const files = {
    "logins.json": logins,
    "plugin-auth.json": Object.fromEntries(logins.map(l => [l.home, {}])),
    "settings.json": {},
    "providers.json": { providers: [{ id: "agy-cli" }] },
  }
  const reads = [], calls = [], chats = [], aborted = []
  const store = { async read(name) { reads.push(name); return { value: files[name] } } }
  // Deliberately return gateway IDs, account order and casing unlike the saved logins.
  const accounts = ids.map(id => ({
    kind: "account", provider: "agy-cli", user: id.toLowerCase() + "@x", on: true,
    id: "pin-" + id, pin: "agy-cli/pin-" + id, models: [{ id: model, reasoning_levels: ["high"] }],
  })).reverse()
  const gateway = createGateway({
    address: "127.0.0.1:4789",
    request: async (url, options) => {
      calls.push([options.method, url])
      if (url === catalog) {
        if (!holdCatalog) return Response.json({ data: accounts })
        return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => {
            aborted.push("catalog")
            reject(options.signal.reason)
          }, { once: true })
        })
      }
      if (url !== base + "chat/completions") throw new Error("Unexpected request")
      const { signal, headers } = options
      const pin = new Headers(headers).get("X-Magpie-Account")
      // Hold every request until the test releases it or the real fetch signal aborts.
      return new Promise((resolve, reject) => {
        const cancel = () => { aborted.push(pin); reject(signal.reason) }
        if (signal.aborted) return cancel()
        signal.addEventListener("abort", cancel, { once: true })
        chats.push({ pin, finish(status = 200) {
          signal.removeEventListener("abort", cancel)
          resolve(status === 200
            ? Response.json({ model, choices: [{ message: { content: pin } }] })
            : Response.json({ error: "private-upstream-error" }, { status }))
        } })
      })
    },
  })
  return { manager: createManager(store, gateway, "/unused"), accounts, reads, calls, chats, aborted }
}

// All inputs and mock responses are in memory. Yield one event-loop turn to drain
// the ready tasks without assuming a real network speed or waiting on a held chat.
const drain = () => new Promise(resolve => setImmediate(resolve))

const socketTest = globalThis.Bun ? test : test.skip
socketTest("disconnecting the page's event stream aborts the remaining pinned chats", async () => {
  const { manager, chats, aborted } = fixture()
  const session = "c".repeat(64)
  let serve
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => serve(req) })
  serve = handler(manager, session, server.port, {})
  const client = new AbortController()
  const url = "http://127.0.0.1:" + server.port + "/api/testaccounts"
  const post = key => fetch(url, { method: "POST", body: JSON.stringify(batch), proxy: null,
    headers: { "X-Grace-Session": key, "Content-Type": "application/json" }, signal: client.signal })
  async function wait(check) {
    const end = Date.now() + 1800
    while (!check() && Date.now() < end) await Bun.sleep(10)
    assert.ok(check())
  }
  try {
    assert.equal((await post("0".repeat(64))).status, 403)
    assert.equal(chats.length, 0)
    const pending = post(session)
    await wait(() => chats.length === ids.length)
    chats[0].finish()
    const res = await pending
    assert.equal(res.headers.get("content-type"), "text/event-stream")
    const reader = res.body.getReader()
    let data = ""
    while (!data.includes("data: ")) {
      const part = await reader.read()
      assert.equal(part.done, false)
      data += new TextDecoder().decode(part.value)
    }
    assert.equal(JSON.parse(data.split("data: ")[1]).ok, true)
    client.abort()
    await reader.cancel().catch(() => {})
    await wait(() => aborted.length === ids.length - 1)
  } finally {
    client.abort()
    for (const chat of chats) chat.finish()
    await server.stop(true)
  }
})

test("a batch uses one fresh catalog and starts every selected pin before any reply", async () => {
  const { manager, reads, accounts, calls, chats } = fixture()
  await manager.testmodels({ ids })
  reads.length = calls.length = 0
  Object.assign(accounts[0], { id: "fresh", pin: "agy-cli/fresh" })
  const events = []
  const done = manager.testaccounts(batch, new AbortController().signal, item => events.push(item))
  await drain()
  assert.equal(reads.filter(name => name === "logins.json").length, 1)
  assert.deepEqual(calls.filter(([method]) => method === "GET"), [["GET", catalog]])
  assert.equal(chats.length, ids.length)
  assert.deepEqual(events, [])
  for (const chat of chats.reverse()) chat.finish()
  await done
  assert.equal(calls.length, 1 + ids.length)
  assert.equal(events.length, ids.length)
  for (const id of ids) {
    const event = events.find(item => item.id === id)
    assert.equal(event.ok, true)
    assert.equal(event.text, id === "F" ? "agy-cli%2Ffresh" : "agy-cli%2Fpin-" + id)
  }
})

test("abort preserves emitted successes and failures and cancels only outstanding chats", async () => {
  const { manager, chats, aborted } = fixture()
  const controller = new AbortController()
  const events = []
  const done = manager.testaccounts(batch, controller.signal, item => events.push(item))
  await drain()
  assert.equal(chats.length, ids.length)
  chats.find(c => c.pin === "agy-cli%2Fpin-C").finish()
  chats.find(c => c.pin === "agy-cli%2Fpin-B").finish(429)
  await drain()
  assert.equal(events.length, 2)
  assert.equal(events.find(e => e.id === "C").ok, true)
  assert.equal(events.find(e => e.id === "B").ok, false)
  const completed = structuredClone(events)
  controller.abort()
  await done
  assert.deepEqual(events.slice(0, 2), completed)
  const pending = ["A", "D", "E", "F"]
  assert.deepEqual(aborted.sort(), pending.map(id => "agy-cli%2Fpin-" + id))
  assert.equal(chats.length, ids.length)
  assert.deepEqual(events.map(e => e.id).sort(), ids)
  assert.deepEqual(events.filter(e => !e.ok && e.status === 499).map(e => e.id).sort(), pending)
  assert.doesNotMatch(JSON.stringify(events), /private-upstream-error/)
})

test("unsupported accounts fail locally while supported accounts complete once", async () => {
  const { manager, accounts, chats } = fixture()
  accounts[0].models = []
  const events = []
  const done = manager.testaccounts({ ...batch, ids: ["A", "F"] }, new AbortController().signal, item => events.push(item))
  await drain()
  assert.deepEqual(chats.map(chat => chat.pin), ["agy-cli%2Fpin-A"])
  chats[0].finish()
  await done
  assert.deepEqual(events.map(item => [item.id, item.ok]).sort(), [["A", true], ["F", false]])
})

test("a single test forwards cancellation to the pinned request", async () => {
  const { manager, chats, aborted } = fixture()
  const controller = new AbortController()
  const pending = assert.rejects(manager.testaccount({ id: "A", model }, controller.signal), { status: 499 })
  await drain()
  assert.equal(chats.length, 1)
  controller.abort()
  await drain()
  assert.deepEqual(aborted, ["agy-cli%2Fpin-A"])
  await pending
})

test("canceling during catalog lookup stops the fetch and never starts a billed chat", async () => {
  const { manager, calls, aborted } = fixture({ holdCatalog: true })
  const controller = new AbortController()
  const events = []
  const done = manager.testaccounts(batch, controller.signal, item => events.push(item))
  await drain()
  assert.deepEqual(calls, [["GET", catalog]])
  controller.abort()
  await drain()
  assert.deepEqual(aborted, ["catalog"])
  await done
  assert.deepEqual(calls, [["GET", catalog]])
  assert.deepEqual(events.map(e => e.id).sort(), ids)
  assert.ok(events.every(e => e.ok === false && e.status === 499))
})
