import assert from "node:assert/strict"
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createUsageReader } from "../modules/accounts/usage.mjs"

const id = "agy-cli-plugin"
const now = Date.parse("2026-01-15T12:00:00Z")
const hour = 3_600_000
const time = hours => new Date(now - hours * hour).toISOString()

function line(hours, fields = {}) {
  return JSON.stringify({
    t: time(hours), provider: id, providerAccount: " A@EXAMPLE.COM ", model: "model-a",
    status: 200, in: 1, out: 2, cache_read: 3, ...fields,
  }) + "\n"
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "agy-usage-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { path: join(directory, "usage.jsonl"), read: createUsageReader(directory) }
}

test("gateway totals count final outcomes and include token spend from handed-on attempts", async t => {
  const { path, read } = await fixture(t)
  await writeFile(path, [
    line(1, { status: 503, handed_on: true, route_id: 42 }),
    line(1, { route_id: 42, tries: 2 }),
    line(5, { status: 429 }),
    line(24, { err: "stream failed" }),
    line(168, { status: 499, err_type: "agent_canceled" }),
    line(169, { providerAccount: "old" }),
    line(0, { source: "probe" }), line(0, { source: "reported" }),
    line(0, { rejected: true }), line(0, { provider: "agy-tui" }),
    line(0, { providerAccount: "", session_account: "wrong" }),
    line(0, { providerAccount: "", host: "old host as B" }),
    line(0, { t: "bad" }), "not JSON\n",
  ].join(""))
  const rows = await read(id, {}, now)
  assert.equal(rows.size, 3)
  assert.deepEqual(rows.get("a@example.com"), {
    lastUsed: time(1),
    usage: [
      { hours: 5, calls: 2, success: 1, errors: 1, input: 3, output: 6, cacheRead: 9 },
      { hours: 24, calls: 3, success: 1, errors: 2, input: 4, output: 8, cacheRead: 12 },
      { hours: 168, calls: 4, success: 1, errors: 2, input: 5, output: 10, cacheRead: 15 },
      { hours: 720, calls: 4, success: 1, errors: 2, input: 5, output: 10, cacheRead: 15 },
      { hours: "all", calls: 4, success: 1, errors: 2, input: 5, output: 10, cacheRead: 15 },
    ],
  })
  assert.equal(rows.get("old").lastUsed, time(169))
  assert.deepEqual(rows.get("old").usage.map(bucket => bucket.calls), [0, 0, 0, 1, 1])
  assert.equal(rows.get("b").usage[0].calls, 1)
})

test("30 days roll off while retained history and late appends count once", async t => {
  const { path, read } = await fixture(t)
  const row = async at => (await read(id, {}, at)).get("a@example.com")
  const calls = async at => (await row(at)).usage.map(bucket => bucket.calls)
  await writeFile(path, line(721) + line(720) + line(-1))
  const initial = await row(now)
  assert.equal(initial.lastUsed, time(720))
  assert.deepEqual(await calls(now), [0, 0, 0, 1, 2])
  assert.deepEqual(await calls(now + 1), [0, 0, 0, 0, 2])
  await appendFile(path, line(200) + line(1000, { in: 20 }) + line(4))
  assert.deepEqual(await calls(now + 1), [1, 1, 1, 2, 5])
  const due = await row(now + hour)
  assert.equal(due.lastUsed, time(-1))
  assert.deepEqual(await calls(now + hour), [2, 2, 2, 3, 6])
  assert.equal(due.usage.at(-1).input, 25)
  assert.deepEqual(await calls(now + 722 * hour), [0, 0, 0, 0, 6])
  assert.equal(initial.usage.at(-1).calls, 2)
})

test("only complete lines count, even across UTF-8 boundaries and overlapping refreshes", async t => {
  const { path, read } = await fixture(t)
  assert.equal((await read(id, {}, now)).size, 0)
  const long = Buffer.from(line(1, { providerAccount: "甲", padding: "x".repeat(300_000) }))
  const split = long.indexOf("甲") + 1
  await writeFile(path, long.subarray(0, split))
  assert.equal((await read(id, {}, now)).size, 0)
  await appendFile(path, long.subarray(split, -1))
  assert.equal((await read(id, {}, now)).size, 0)
  await appendFile(path, "\n" + line(2, { providerAccount: "甲" }))
  const pages = await Promise.all([read(id, {}, now), read(id, {}, now)])
  for (const rows of pages) assert.equal(rows.get("甲").usage[0].calls, 2)
  await appendFile(path, line(0, { providerAccount: "甲" }))
  const next = await read(id, {}, now)
  assert.equal(next.get("甲").usage[0].calls, 3)
  assert.equal(next.get("甲").lastUsed, time(0))
  assert.equal(pages[0].get("甲").lastUsed, time(1))
})

test("windows expire without appends and respect model and global clear markers", async t => {
  const { path, read } = await fixture(t)
  await writeFile(path, line(5) + line(6, { model: "model-b" }) + line(4, { provider: "agy-cli" }) +
    line(900) + line(901, { model: "model-b" }))
  assert.equal((await read(id, {}, now)).get("a@example.com").usage[0].calls, 1)
  assert.equal((await read(id, {}, now + 1)).get("a@example.com").usage[0].calls, 0)
  const settings = { usageCleared: [{ provider: id, model: "model-a", at: now - 5 * hour }] }
  const afterClear = (await read(id, settings, now + 1)).get("a@example.com")
  assert.equal(afterClear.lastUsed, time(6))
  assert.deepEqual(afterClear.usage.map(bucket => bucket.calls), [0, 1, 1, 1, 2])
  settings.usageCleared.push({ at: now })
  assert.equal((await read(id, settings, now + 1)).size, 0)
  assert.equal((await read("agy-cli", {}, now)).get("a@example.com").lastUsed, time(4))
})

test("replacement, truncate, rewrite beyond the old cursor and deletion reset cached records", async t => {
  const { path, read } = await fixture(t)
  await writeFile(path, line(1))
  await read(id, {}, now)
  await writeFile(path, line(2) + line(3))
  assert.equal((await read(id, {}, now)).get("a@example.com").lastUsed, time(2))
  await writeFile(path + ".tmp", line(4) + line(5))
  await rename(path + ".tmp", path)
  assert.equal((await read(id, {}, now)).get("a@example.com").lastUsed, time(4))
  await writeFile(path, "")
  assert.equal((await read(id, {}, now)).size, 0)
  await appendFile(path, line(1))
  assert.equal((await read(id, {}, now)).size, 1)
  await rm(path)
  assert.equal((await read(id, {}, now)).size, 0)
})

test("usage sorting over 1000 accounts and concurrent 20-row pages request different detail levels", async t => {
  const { path, read } = await fixture(t)
  const keys = Array.from({ length: 1000 }, (_, i) => "account-" + i)
  await writeFile(path, keys.map((providerAccount, i) => line(800, { providerAccount }) +
    line(3, { providerAccount, in: i }) + line(12, { providerAccount, status: 429 })).join(""))
  const page = keys.slice(400, 420)
  const [ordered, details, latest] = await Promise.all([
    read(id, {}, now, { keys, sort: "tokens", period: 5 }),
    read(id, {}, now, { keys: page }),
    read(id, {}, now, { keys: keys.slice(-20), sort: "last" }),
  ])
  assert.equal(ordered.size, 1000)
  assert.ok([...ordered.values()].every(row => row.usage.length === 1 && row.usage[0].hours === 5))
  assert.equal(ordered.get("account-999").usage[0].input, 999)
  assert.deepEqual([...details.keys()], page)
  assert.deepEqual(details.get("account-400").usage.map(row => row.calls), [1, 2, 2, 2, 3])
  assert.equal(latest.size, 20)
  assert.deepEqual(latest.get("account-999"), { lastUsed: time(3), usage: [] })
  assert.equal((await read(id, {}, now, { keys: [] })).size, 0)
  const costs = await read(id, {}, now, { keys: page, sort: "cost", period: "all" })
  assert.deepEqual(costs.get(page[0]).usage, [details.get(page[0]).usage.at(-1)])
})

test("hidden users retain appends, expiry, future timestamps and clears across scopes", async t => {
  const { path, read } = await fixture(t)
  const keys = ["b"]
  const hidden = { keys: ["a@example.com"] }
  await writeFile(path, line(5, { providerAccount: "B" }) + line(-1, { providerAccount: "B" }))
  const original = await read(id, {}, now, { keys, sort: "calls", period: 5 })
  assert.equal(original.get("b").usage[0].calls, 1)
  await appendFile(path, line(10, { providerAccount: "b" }) + line(730, { providerAccount: "b" }))
  assert.equal((await read(id, {}, now + hour, hidden)).size, 0)
  assert.equal((await read(id, {}, now + hour, { keys, sort: "last" })).get("b").lastUsed, time(-1))
  const counts = async (at, settings) => (await read(id, settings, at, { keys })).get("b").usage.map(b => b.calls)
  assert.deepEqual(await counts(now + hour), [1, 3, 3, 3, 4])
  assert.deepEqual(await counts(now + 721 * hour), [0, 0, 0, 1, 4])
  assert.deepEqual(await counts(now + 722 * hour, { usageCleared: [{ at: now }] }), [0, 0, 0, 0, 1])
  assert.equal(original.get("b").usage[0].calls, 1)
})
