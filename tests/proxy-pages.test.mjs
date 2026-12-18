import test from "node:test"
import assert from "node:assert/strict"
import { proxyLabel, proxyOptionsPage, proxyPage } from "../modules/proxies/service.mjs"

const row = i => ({ id: "p" + i, name: "Node " + i, url: "http://node" + i + ".test:8080" })

test("only the requested 20 of 1000 proxies need credentials or connection fingerprints", () => {
  const touched = new Set()
  const proxies = Array.from({ length: 1000 }, (_, i) => ({
    ...row(i),
    get pass() { touched.add(i); return "private-password" },
  }))
  proxies[999].url = "ssh://server.test:22"
  const page = proxyPage({ proxies }, {}, { page: "3" }, new Map([["Node 42", 7]]))
  assert.deepEqual([page.page, page.pageSize, page.total, page.probeCount], [3, 20, 1000, 999])
  assert.deepEqual(page.accounts, [])
  assert.equal(page.proxies.length, 20)
  assert.deepEqual([...touched], Array.from({ length: 20 }, (_, i) => i + 40))
  assert.equal(page.proxies[2].accountCount, 7)
  assert.equal(page.proxies[3].accountCount, 0)
  assert.equal(page.proxies[2].hasPass, true)
  assert.equal(page.proxies[2].editable, true)
  assert.ok(page.proxies.every(p => p.testKey))
  assert.doesNotMatch(JSON.stringify(page), /private-password/)
})

test("selection includes reference guards and fingerprints even for off-page groups and members", () => {
  const group = { ...row(2), name: "Pool", members: ["p0", "p1"] }
  const settings = { proxies: [row(0), row(1), group], modelProxies: { "provider/model": "@p0" } }
  const providers = { providers: [{ accountProxies: { a: "@p0", b: "@p0" } }] }
  const options = { pageSize: 1, projection: "selection" }
  const first = proxyPage(settings, providers, options)
  const member = first.proxies[0]
  assert.deepEqual(Object.keys(member).sort(), ["blockedBy", "id", "name", "testKey", "url", "uses"])
  assert.equal(member.uses, 2)
  assert.deepEqual(member.blockedBy, ["模型代理", "2 个账号或密钥", "代理组「Pool」"])
  assert.equal(first.probeCount, undefined)
  assert.equal(first.accounts, undefined)
  const last = () => proxyPage(settings, providers, { ...options, page: 3 }).proxies[0]
  const before = last()
  assert.equal(before.url, "代理组")
  settings.proxies[1].pass = "private-password"
  assert.notEqual(last().testKey, before.testKey)
  assert.doesNotMatch(JSON.stringify(last()), /private-password/)
})

test("proxy picker resolves visible URLs only, and searches names and sanitized addresses before slicing", () => {
  const touched = []
  const proxies = Array.from({ length: 1000 }, (_, i) => ({
    ...row(i),
    get url() { touched.push(i); return row(i).url },
    get pass() { throw new Error("picker inspected a credential") },
  }))
  const page = proxyOptionsPage({ proxies }, { page: 2 })
  assert.deepEqual(touched, Array.from({ length: 20 }, (_, i) => i + 20))
  assert.equal(page.total, 1000)
  assert.deepEqual(page.proxies[0], row(20))
  const named = { ...row(1), name: "West", url: "http://private-user:private-password@host.test:80/path?q=secret" }
  const settings = { proxies: [row(0), named, { ...row(2), url: "socks5://west.test:1080" }] }
  assert.deepEqual(proxyLabel(named), { id: "p1", name: "West", url: "http://host.test:80" })
  const query = { q: " WEST ", page: 2, pageSize: 1 }
  const picker = proxyOptionsPage(settings, query)
  assert.equal(picker.total, 2)
  assert.equal(picker.proxies[0].id, "p2")
  assert.equal(proxyPage(settings, {}, query).proxies[0].id, "p2")
  assert.deepEqual(proxyOptionsPage(settings, { q: "private-password" }).proxies, [])
  assert.deepEqual(proxyPage(settings, {}, { q: "secret" }).proxies, [])
})
