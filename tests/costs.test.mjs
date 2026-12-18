import test from "node:test"
import assert from "node:assert/strict"
import { createGateway } from "../core/gateway.mjs"

const provider = "agy-cli-plugin"

test("shared cost index only aggregates requested account keys", async () => {
  const seen = []
  const accounts = Array.from({ length: 1000 }, (_, i) => ({
    provider, account: "user" + i, get cost() { seen.push(i); return i }, unpriced: 0,
  }))
  const gateway = createGateway({ request: async () => ({ ok: true, json: async () => ({ accounts }) }) })
  const index = await gateway.costs(provider, 24, true)
  assert.deepEqual(seen, [])
  for (let i = 20; i < 40; i++) assert.equal(index.get("user" + i).cost, i)
  assert.equal(index.get("user20").cost, 20)
  assert.deepEqual(seen, Array.from({ length: 20 }, (_, i) => 20 + i))
})

test("costs requests rolling and all-time periods and exposes only that provider's account totals", async () => {
  const calls = []
  const gateway = createGateway({
    address: "0.0.0.0:4789",
    getKey: () => { throw new Error("usage must not read the admin key") },
    request: async (url, options) => {
      calls.push([options.method, url])
      return Response.json({
        sessions: [{ id: "secret-session" }],
        accounts: [
          { provider, account: " A@EXAMPLE.com ", name: "secret-label", cost: 1.25, unpriced: 1 },
          { provider, account: "a@example.COM", cost: 0.5, unpriced: 2 },
          { provider, account: "Free", cost: 0, unpriced: 0 },
          { provider, account: "Unknown", cost: 0, unpriced: 4 },
          { provider: "agy-cli", account: "a@example.com", cost: 50, unpriced: 1 },
          { provider: "agy-tui", account: "secret-account", cost: 20, unpriced: 0 },
          { provider, account: " ", cost: 19, unpriced: 0 },
          { provider, name: "secret-name", cost: 10, unpriced: 0 },
        ],
      })
    },
  })
  for (const hours of [5, 24, 168, 720, "all"]) {
    const result = await gateway.costs(provider, hours)
    assert.deepEqual(result, new Map([
      ["a@example.com", { cost: 1.75, unpriced: 3 }],
      ["free", { cost: 0, unpriced: 0 }],
      ["unknown", { cost: 0, unpriced: 4 }],
    ]))
  }
  assert.deepEqual(calls, ["last:5h", "last:24h", "last:168h", "last:720h", "all"].map(period =>
    ["GET", "http://127.0.0.1:4789/v1/magpie/usage?period=" + period]))
})

test("malformed costs and unpriced counts never overwrite valid account amounts", async () => {
  const row = { provider, account: "user", cost: 0.001, unpriced: 1 }
  const accounts = [
    row,
    ...[-1, "3", null].map(cost => ({ ...row, cost })),
    ...[-1, 1.5, "2", null].map(unpriced => ({ ...row, unpriced })),
  ]
  const gateway = createGateway({ request: async () => Response.json({ accounts }) })
  assert.deepEqual(await gateway.costs(provider, 24), new Map([["user", { cost: 0.001, unpriced: 1 }]]))
})

test("unsupported periods are rejected before a gateway request", async () => {
  let calls = 0
  const gateway = createGateway({ request: async () => { calls++; return Response.json({ accounts: [] }) } })
  for (const hours of [0, 1, 7, 169, 721, "5", "720", "ALL", "all&provider=other", "24h&provider=other", null]) {
    await assert.rejects(gateway.costs(provider, hours))
  }
  assert.equal(calls, 0)
})

test("costs does not leak a rejected gateway response", async () => {
  const gateway = createGateway({ request: async () => new Response("secret-response", { status: 403 }) })
  await assert.rejects(gateway.costs(provider, 5), error => error.status === 502 && !String(error).includes("secret-response"))
})
