import test from "node:test"
import assert from "node:assert/strict"
import { previewPage, importIndices } from "../modules/proxies/preview.mjs"
import { previewIndex, previewImport, applyImport } from "../modules/proxies/service.mjs"

function fixture() {
  const proxies = Array.from({ length: 47 }, (_, index) => ({
    name: "Proxy " + index, host: "node" + index + ".test", protocol: "http", port: 1080,
    username: "private-user", password: "private-password", proxy_key: "private-key",
  }))
  const settings = { proxies: [
    { id: "one", name: "Old", url: "http://node20.test:1080", user: "private-user", pass: "private-password" },
    { id: "two", name: "Proxy 21", url: "http://node21.test:1080", user: "private-user", pass: "private-password" },
  ] }
  proxies[44].host = proxies[0].host
  proxies[4].status = "disabled"
  proxies[18].port = 0
  const payload = { proxies }
  const plan = () => ({ ...previewImport(settings, {}, payload), revision: "reviewed" })
  return { settings, payload, plan }
}

test("proxy preview counts the full plan, resolves cross-page duplicates and exposes only the requested rows", () => {
  const { payload, plan } = fixture()
  const first = previewPage(plan(), { payload })
  assert.equal(first.page, 1)
  assert.equal(first.pageSize, 20)
  assert.equal(first.total, 47)
  assert.equal(first.selected, 43)
  assert.equal(first.rows.length, 20)
  assert.equal(first.rows[0].action, "skip")
  assert.deepEqual(first.counts, { add: 42, rename: 1, reuse: 1, skip: 2, error: 1 })
  const last = previewPage(plan(), { payload, page: 3, pageSize: 20 })
  assert.deepEqual(last.rows.map(row => row.index), [40, 41, 42, 43, 44, 45, 46])
  assert.deepEqual(last.counts, first.counts)
  assert.equal(last.revision, first.revision)
  assert.doesNotMatch(JSON.stringify(last), /private-|proxy_key|node20\.test|indices/)
  assert.deepEqual(previewPage(plan(), { page: 4 }).rows, [])
})

test("the preview index resolves usage and previous names for just the requested 20 of 1000 rows", () => {
  const items = Array.from({ length: 1000 }, (_, i) => ({
    name: "New " + i, host: "host" + i + ".test", protocol: "http", port: 1080, password: "private-secret",
  }))
  const settings = { proxies: items.map((p, i) => ({
    id: "p" + i, name: "Old " + i, url: "http://" + p.host + ":1080", pass: p.password,
  })) }
  const providers = { providers: [{ accountProxies: { a: "@p20", b: "http://private-user:private-secret@test" } }] }
  const index = previewIndex(settings, providers, { proxies: items })
  assert.doesNotMatch(JSON.stringify(index, (_, v) => v instanceof Map ? [...v] : v), /private-/)
  assert.equal(index.counts.rename, 1000)
  assert.equal(importIndices(index, { excluded: [59] }).length, 999)
  for (const key of ["uses", "previousNames"]) {
    const map = index[key]
    let reads = 0
    index[key] = { get(id) {
      assert.equal(id, "p" + (20 + reads++))
      return map.get(id)
    }, get reads() { return reads } }
  }
  const page = previewPage(index, { page: 2, excluded: [59] })
  assert.equal(index.uses.reads, 20)
  assert.equal(index.previousNames.reads, 20)
  assert.equal(page.selected, 999)
  assert.equal(page.rows[0].uses, 1)
  assert.equal(page.rows[1].reason, "原名称 Old 21")
  assert.equal(page.rows[19].uses, 0)
  assert.doesNotMatch(JSON.stringify(page), /private-|previousNames|matches|Old 40/)
})

test("manual exclusions survive name edits and import all other eligible pages", () => {
  const { payload, plan, settings } = fixture()
  const excluded = [3, 20, 42]
  assert.equal(previewPage(plan(), { page: 2, excluded }).selected, 40)
  payload.proxies[20].name = "Old" // The excluded rename now needs no change.
  payload.proxies[33].name = "Edited"
  const updated = plan()
  const page = previewPage(updated, { page: 2, excluded })
  assert.equal(page.selected, 40)
  assert.equal(page.rows[0].action, "reuse")
  assert.equal(page.rows[13].name, "Edited")
  const indices = importIndices(updated, { excluded })
  assert.equal(indices.length, page.selected)
  assert.deepEqual(applyImport(settings, {}, payload, indices), { count: 40 })
  const names = new Set(settings.proxies.map(p => p.name))
  assert.ok(names.has("Edited") && names.has("Proxy 46") && names.has("Old"))
  for (const index of [0, 3, 4, 18, 42]) assert.equal(names.has("Proxy " + index), false)
})

test("proxy import requires an explicit selection or a validated exclusion list", () => {
  const { plan } = fixture()
  const full = plan()
  const indices = [20, 23]
  assert.deepEqual(importIndices(full, { indices }), indices)
  assert.equal(importIndices(full, { excluded: [] }).length, 43)
  assert.throws(() => importIndices(full, { indices, excluded: [] }))
  for (const excluded of [undefined, null, "all", [0, 0], [-1], [47], [1.5], ["1"]]) {
    assert.throws(() => importIndices(full, { excluded }))
  }
  for (const query of [{ page: 0 }, { page: "1" }, { pageSize: -1 }, { pageSize: 1.5 }]) {
    assert.throws(() => previewPage(full, query))
  }
  assert.equal(previewPage(full, { pageSize: 1001 }).pageSize, 1000)
})
