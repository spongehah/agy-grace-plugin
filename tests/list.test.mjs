import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createManager } from "../modules/accounts/service.mjs"
import { accountPage, pageOf } from "../modules/accounts/list.mjs"

test("paging clamps the last page and rejects invalid values", () => {
  const rows = Array.from({ length: 1002 }, (_, i) => i)
  assert.equal(pageOf(rows, {}).items.length, 20)
  assert.deepEqual(pageOf(rows, {page:9,pageSize:1200}), {items:[1000,1001],page:2,pageSize:1000,total:1002})
  assert.equal(pageOf([], {page:2}).page, 1)
  for (const query of [{page:0},{pageSize:2.5},{page:"1e2"}]) assert.throws(() => pageOf(rows,query), {status:400})
})

// Count getters on the underlying snapshot, not just fields serialized in a response.
test("1000 logins materialize only 20 sets of details even for a global sort", async t => {
  const dir = await mkdtemp(join(tmpdir(), "grace-two-stage-"))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const hits = { window:[], proxy:[], limit:[], until:[], waiting:[], cost:[] }
  const logins = [], proxies = [], active = [], auth = {}, quotas = {}, lanes = {}
  const provider = { id:"agy-cli", accountProxies:{}, accountConcurrency:{} }
  for (let i=0; i<1000; i++) {
    const user = "u"+i+"@example.test", home = "agy-cli#"+i, id = "a"+i
    logins.push({ id, user, home, agent:"plugin:agy-cli", on:true, seen:new Date(1700000000000+i*1000).toISOString() })
    auth[home] = {}
    active.push({user, on:true, get until() { hits.until.push(i); return null }})
    proxies.push({id:"p"+i, name:"Tokyo "+i, get url() { hits.proxy.push(i); return "https://proxy.test:9000" }})
    provider.accountProxies[user] = "@p"+i
    Object.defineProperty(provider.accountConcurrency,user,{get() { hits.limit.push(i); return 4 }})
    quotas["agy-cli/"+user] = { quota:{ windows:[{
      pool:i%2 ? "Odd" : "Even", used:i===999 ? 100 : 10,
      get name() { hits.window.push(i); return "5h" },
    }] } }
    lanes["agy-cli@"+user] = {busy:i, get waiting() { hits.waiting.push(i); return 0 }}
  }
  const files = { "settings.json":{proxies}, "providers.json":{providers:[provider]}, "logins.json":logins,
    "plugin-auth.json":auth, "quotas.json":quotas }
  const store = { read:async name => ({value:files[name] ?? {}, revision:"snapshot"}) }
  const manager = createManager(store,{
    live:async () => ({account:{logins:active}}), lanes:async () => lanes,
    costs:async () => ({get(key) { const i = Number(key.slice(1).split("@")[0]); hits.cost.push(i); return {cost:i,unpriced:0} }}),
  },dir)
  const checkPage = (start, step) => {
    const expected = Array.from({ length:20 }, (_, i) => start+i*step)
    for (const key of ["window","limit","until","proxy"]) {
      assert.deepEqual(hits[key], expected, key)
      hits[key].length = 0
    }
    return expected
  }
  const second = await manager.state({page:2})
  assert.equal(second.metrics.quota,1)
  assert.equal(second.total,1000)
  assert.deepEqual(second.accounts.map(a => a.id),checkPage(979,-1).map(i => "a"+i))
  assert.deepEqual(hits.cost,[])
  assert.deepEqual(hits.waiting,[])
  const price = await manager.state({sort:"cost",pool:"Even",direction:"asc"})
  assert.equal(price.total,500)
  assert.equal(hits.cost.length,500)
  checkPage(0,2)
  const busy = await manager.state({sort:"busy"})
  assert.equal(busy.concurrency.active,499500)
  assert.deepEqual(hits.waiting,checkPage(999,-1))
  const selection = await manager.state({projection:"selection",pageSize:1000})
  assert.equal(selection.accounts.length,1000)
  for (const key of ["window","limit","until","proxy"]) assert.deepEqual(hits[key],[])
})

test("account filters precede ordering, unknown values remain last, ties preserve source order", async () => {
  const rows = ["a","b","c","d"].map(key => ({ key, user:key, on:key!=="d" }))
  const calls = []
  const access = {
    summary: l => ({ labels:["ok"], pools:["A"], quotaValue: l.key==="a" ? 10 : 20,
      resetValue:l.key==="a" ? Infinity : 1, resetSoon:l.key!=="a", rest:l.key==="b", nextMetricExpiry: 42 }),
    proxyMode: () => "direct", proxyUrl: () => "http://proxy.test", proxyName: () => "West",
    plan: () => "Pro", name: l => l.key==="a" ? "Rare" : "",
    busy: l => l.key==="d" ? 1 : 0,
    usage: (items, sort, period) => {
      calls.push([items.map(l => l.key),sort,period])
      return new Map([["a",{usage:[{calls:1,input:3,output:4}]}],["b",{usage:[{calls:2,input:1,output:0}]}]])
    },
    prices: () => new Map([["a",{cost:0,unpriced:1}],["b",{cost:2,unpriced:0}]]),
  }
  async function keys(query) {
    const result = await accountPage(rows, [], query, access)
    assert.equal(result.metrics.rest,1)
    assert.equal(result.nextMetricExpiry,42)
    return result.items.map(l => l.key).join("")
  }
  assert.equal(await keys({q:"RARE",pool:"A",plan:"Pro",proxy:"West",status:"ok"}),"a")
  assert.equal(await keys({q:"PROXY.test",sort:"quota"}),"bcda")
  assert.equal(await keys({sort:"reset",direction:"asc"}),"bcda")
  assert.equal(await keys({status:"reset-soon"}),"bcd")
  assert.equal(await keys({status:"in-flight"}),"d")
  assert.equal(await keys({sort:"busy"}),"dabc")
  assert.equal(await keys({metric:"off"}),"d")
  assert.deepEqual(calls,[])
  assert.equal(await keys({sort:"cost",metric:"on",period:"all"}),"bca")
  assert.deepEqual(calls,[[["a","b","c"],"cost","all"]])
  assert.equal(await keys({sort:"cost",direction:"asc"}),"cdba")
  assert.equal(await keys({sort:"tokens"}),"abcd")
  assert.equal(await keys({sort:"calls"}),"bacd")
  for (const query of [{metric:"constructor"},{view:"unknown"},{sort:"unknown"},{direction:"up"},{period:"7"}]) {
    await assert.rejects(accountPage(rows,[],query,access),{status:400})
  }
})
