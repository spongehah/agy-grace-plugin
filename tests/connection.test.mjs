import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGateway } from "../core/gateway.mjs"
import { connectionTests } from "../modules/accounts/connection.mjs"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"

const provider = "agy-cli"
const model = "agy-cli/gemini"
const shared = { id: model, display_name: "Gemini", reasoning_levels: ["low", "high"] }
const extra = { id: "agy-cli/opus", display_name: "Opus", reasoning_levels: ["high"] }
const base = "http://127.0.0.1:4789/v1/"

function completion(headers = {}) {
  return Response.json({
    model, choices: [{ message: { role: "assistant", content: "Hello", reasoning_content: "secret-thinking" } }],
    usage: { prompt_tokens: 7, completion_tokens: 3 }, private: "secret-upstream",
  }, { headers: { "X-Magpie-Provider": provider, "X-Magpie-Model": model, ...headers } })
}

const fixture = run => async () => {
  const dir = await mkdtemp(join(tmpdir(), "grace-connection-"))
  const save = (name, data) => writeFile(join(dir, name + ".json"), JSON.stringify(data))
  try {
    const logins = ["A", "B"].map(id => ({ id, user: id + "@x", home: provider + "#" + id, agent: "plugin:agy-cli", on: true }))
    await save("logins", logins)
    await save("plugin-auth", Object.fromEntries(logins.map(row => [row.home, { refresh: "secret-login" }])))
    await save("providers", { providers: [{ id: provider }] })
    await save("settings", {})
    // The gateway's IDs differ from the saved login IDs, and its order differs too.
    const accounts = [
      { kind: "account", provider, user: "b@x", id: "y", pin: "agy-cli/y", on: true, models: [shared] },
      { kind: "account", provider, user: "a@x", id: "x", pin: "agy-cli/x", on: true, models: [shared, extra] },
    ]
    const calls = [], chats = []
    const mock = { answer: () => completion() }
    const gateway = createGateway({
      address: "0.0.0.0:4789",
      getKey: () => { throw new Error("admin key must not be read") },
      request: async (url, options) => {
        calls.push([options.method, url])
        if (url === base + "magpie/accounts?provider=agy-cli" || url === base + "magpie/accounts?provider=agy-cli&models=full") {
          return Response.json({ object: "list", data: accounts })
        }
        if (url !== base + "chat/completions" || options.method !== "POST") throw new Error("unexpected request")
        chats.push({ pin: new Headers(options.headers).get("X-Magpie-Account"), body: JSON.parse(options.body), redirect: options.redirect })
        return mock.answer()
      },
    })
    await run({ manager: createManager(createStore(dir), gateway, dir), accounts, calls, chats, mock })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("account listing fetches pins without requesting models and rejects unsafe or shared pins", fixture(async ({ manager, accounts, calls }) => {
  const list = async () => (await manager.enrollment.accounts()).data
  const items = await list()
  assert.deepEqual(items.map(a => [a.id, a.pin]), [["A", "agy-cli/x"], ["B", "agy-cli/y"]])
  assert.deepEqual(calls, [["GET", base + "magpie/accounts?provider=agy-cli"]])
  assert.doesNotMatch(JSON.stringify(items), /secret-|models|gemini/)
  Object.assign(accounts[0], { id: "x", pin: "agy-cli/x" })
  assert.deepEqual((await list()).map(a => a.pin), [null, null])
  Object.assign(accounts[0], { id: "y\r\nOther: unsafe", pin: "agy-cli/y\r\nOther: unsafe" })
  assert.deepEqual((await list()).map(a => a.pin), ["agy-cli/x", null])
}))

test("model choices and counts use the selected accounts' advertised models", fixture(async ({ manager, calls }) => {
  const { models } = await manager.testmodels({ ids: ["A", "B"] })
  assert.deepEqual(models.find(m => m.id === model), { id: model, name: "Gemini", efforts: ["low", "high"], count: 2 })
  assert.deepEqual(models.find(m => m.id === extra.id), { id: extra.id, name: "Opus", efforts: ["high"], count: 1 })
  assert.deepEqual(calls, [["GET", base + "magpie/accounts?provider=agy-cli&models=full"]])
  const one = await manager.testmodels({ ids: ["B"] })
  assert.deepEqual(one.models.map(m => m.id), [model])
}))

test("model pages search the whole catalog, count distinct accounts and locate a retry", fixture(async ({ manager, accounts, chats }) => {
  accounts[1].models.push(extra, ...Array.from({ length: 22 }, (_, i) => ({
    id: "agy-cli/x-" + i, display_name: "Synthetic " + String(i).padStart(2, "0"),
  })))
  const list = query => manager.testmodels({ ids: ["A", "B"] }, query)
  const all = await list({ pageSize: 100 })
  assert.equal(all.models.length, 24)
  assert.equal(all.models.find(m => m.id === extra.id).count, 1)
  const first = await list()
  assert.equal(first.total, 24)
  assert.deepEqual(first.models, all.models.slice(0, 20))
  assert.deepEqual((await list({ page: "2" })).models, all.models.slice(20))
  const found = await list({ q: "  SYNTHETIC 2 ", pageSize: "1", page: "2" })
  assert.equal(found.total, 2)
  assert.equal(found.models[0].id, "agy-cli/x-21")
  assert.equal((await list({ q: "AGY-CLI/X-21" })).total, 1)
  assert.equal((await list({ q: "none" })).total, 0)
  assert.equal((await list({ model: "agy-cli/x-21" })).page, 2)
  assert.equal((await list({ pageSize: "2000" })).pageSize, 1000)
  await assert.rejects(list({ page: "0" }), e => e.status === 400)
  await assert.rejects(list({ pageSize: "1.5" }), e => e.status === 400)
  assert.equal(chats.length, 0)
}))

test("model picker only reads reasoning levels for the requested page", async () => {
  const seen = []
  const models = Array.from({ length: 45 }, (_, i) => ({
    id: "agy-cli/model-" + String(i).padStart(2, "0"),
    get reasoning_levels() {
      assert.ok(i >= 20 && i < 40, "off-page model " + i)
      seen.push(i)
      return ["high"]
    },
  }))
  const gateway = {
    accounts: async () => [{ kind: "account", provider, user: "u", id: "x", pin: "agy-cli/x", models }],
    chat: async () => ({ ok: true }),
  }
  const tests = connectionTests(gateway, async () => ({ provider, logins: [{ key: "u", id: "x" }] }))
  const page = await tests.testmodels({ ids: ["x"] }, { page: "2" })
  assert.equal(page.total, 45)
  assert.equal(page.models.length, 20)
  assert.deepEqual(seen, Array.from({ length: 20 }, (_, i) => i + 20))
  assert.deepEqual(page.models[0], { id: "agy-cli/model-20", name: "agy-cli/model-20", count: 1, efforts: ["high"] })
  seen.length = 0
  await tests.testaccount({ id: "x", model: page.models[0].id, effort: "high" })
  assert.deepEqual(seen, [20])
})

test("chat uses the gateway pin, requested effort and prompt, and returns only reply and usage", fixture(async ({ manager, chats, calls }) => {
  const result = await manager.testaccount({ id: "A", model, effort: "high", prompt: "请回复 Hello", pin: "agy-cli/y" })
  assert.deepEqual(result, { ok: true, model, text: "Hello", input: 7, output: 3, ms: result.ms })
  assert.ok(Number.isFinite(result.ms) && result.ms >= 0)
  assert.equal(chats[0].pin, "agy-cli%2Fx")
  assert.equal(chats[0].redirect, "error")
  assert.equal(chats[0].body.model, model)
  assert.equal(chats[0].body.stream, false)
  assert.equal(chats[0].body.reasoning_effort, "high")
  assert.deepEqual(chats[0].body.messages, [{ role: "user", content: "请回复 Hello" }])
  await manager.testaccount({ id: "B", model })
  assert.equal(chats[1].pin, "agy-cli%2Fy")
  assert.deepEqual(chats[1].body.messages, [{ role: "user", content: "Hi" }])
  assert.equal(chats[1].body.reasoning_effort, undefined)
  assert.doesNotMatch(JSON.stringify([calls, chats, result]), /secret-|\/admin\//)
}))

test("unavailable models, invalid efforts and missing or mismatched pins never send a chat", fixture(async ({ manager, chats, accounts }) => {
  await assert.rejects(manager.testaccount({ id: "B", model: extra.id }))
  await assert.rejects(manager.testaccount({ id: "A", model: extra.id, effort: "low" }))
  await assert.rejects(manager.testaccount({ id: "A", model: "agy-tui/gemini" }))
  await assert.rejects(manager.testaccount({ id: "missing", model }))
  for (const pin of ["", "agy-cli/y", "agy-tui/x"]) {
    accounts[1].pin = pin
    await assert.rejects(manager.testaccount({ id: "A", model }))
  }
  accounts[1].pin = "agy-cli/x"
  accounts[1].kind = "key"
  await assert.rejects(manager.testaccount({ id: "A", model }))
  accounts[1].kind = "account"
  accounts[1].provider = "agy-tui"
  await assert.rejects(manager.testaccount({ id: "A", model }))
  assert.equal(chats.length, 0)
}))

test("mismatched replies and failed requests never retry unpinned or relay private errors", fixture(async ({ manager, mock, chats }) => {
  for (const answer of [
    () => completion({ "X-Magpie-Provider": "agy-tui" }),
    () => completion({ "X-Magpie-Model": extra.id }),
    () => Response.json({ model, choices: [], private: "secret-upstream" }),
    () => Response.json({ error: { message: "secret-upstream" } }, { status: 429 }),
    () => { throw new Error("secret-network") },
  ]) {
    mock.answer = answer
    await assert.rejects(manager.testaccount({ id: "A", model }), error => {
      assert.doesNotMatch(error.message, /secret-/)
      return true
    })
    assert.deepEqual(chats.splice(0).map(c => c.pin), ["agy-cli%2Fx"])
  }
}))
