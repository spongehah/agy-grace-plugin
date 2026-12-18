import test from "node:test"
import assert from "node:assert/strict"
import { testProxy } from "../modules/proxies/probe.mjs"
import { createProbe, listProxies } from "../modules/proxies/service.mjs"

const proxy = { id: "px1", name: "Tokyo", url: "http://proxy.test:8080", user: "private-user", pass: "private-pass" }
const trace = "ip=203.0.113.42\nloc=JP\n"
function reply(fields = {}, body = trace, code = 0) {
  const info = { response_code: 200, http_connect: 200, proxy_used: 1,
    time_starttransfer: 0.2, time_pretransfer: 0.09, time_posttransfer: 0.1, ...fields }
  return { code, stdout: body + "\n" + JSON.stringify(info) }
}

function failed(result) {
  assert.equal(result.ok, false)
  assert.ok(result.error)
  assert.doesNotMatch(JSON.stringify(result), /private-user|private-pass|raw-secret|proxy\.test/)
}

test("saved proxy credentials stay off argv and the trace cannot bypass the proxy", async () => {
  let call
  const result = await testProxy(proxy, 3600, async (args, config, timeout) => {
    call = { args, config, timeout }
    return reply()
  })
  assert.deepEqual(result, { ok: true, ms: 100, ip: "203.0.113.42", loc: "JP" })
  const { args, config, timeout } = call
  assert.equal(timeout, 3600)
  assert.doesNotMatch(JSON.stringify(args), /private-user|private-pass/)
  assert.equal(config, 'proxy = "http://private-user:private-pass@proxy.test:8080"\n')
  assert.ok(["--disable", "-q"].includes(args[0]))
  assert.ok(args.includes("--noproxy") && args[args.indexOf("--noproxy") + 1] === "")
  assert.ok(args.includes("https://www.cloudflare.com/cdn-cgi/trace"))
  assert.ok(!args.some(arg => ["--location", "-L", "-k", "--insecure"].includes(arg)))
})

test("latency excludes connection setup and falls back to pretransfer on older curl", async () => {
  const fields = { time_starttransfer: 0.2559 }
  const recent = await testProxy(proxy, 10000, async () => reply(fields))
  assert.equal(recent.ms, 155)
  const legacy = await testProxy({ ...proxy, url: "socks5h://proxy.test:1080" }, 10000, async () =>
    reply({ ...fields, time_posttransfer: undefined, http_connect: 0 }, "loc=DE\nip=2001:db8::4\n"))
  assert.deepEqual(legacy, { ok: true, ms: 165, ip: "2001:db8::4", loc: "DE" })
})

test("invalid proxy addresses and injected config directives cannot start an unsafe request", async () => {
  let calls = 0
  for (const url of ["", "file:///tmp/non-proxy", "http://", "http://proxy.test:70000", "http://private-user:private-pass@proxy.test"]) {
    failed(await testProxy({ ...proxy, url }, 10000, async () => { calls++; return reply() }))
  }
  for (const field of ["url", "user", "pass"]) {
    const value = proxy[field] + '"\r\nurl = "https://raw-secret.test/"\n'
    failed(await testProxy({ ...proxy, [field]: value }, 10000, async () => { calls++; return reply() }))
  }
  assert.equal(calls, 0)
})

test("bypass, HTTP errors, authentication, timeout and bad trace responses fail without leaking details", async () => {
  for (const response of [
    reply({ proxy_used: 0 }), reply({ http_connect: 0 }), reply({ response_code: 503 }),
    reply({ response_code: 0, http_connect: 407, errormsg: "raw-secret" }, "", 56),
    reply({ response_code: 0, errormsg: "raw-secret" }, "", 28),
    reply({}, "loc=JP\nraw-secret"), reply({}, "ip=raw-secret\nloc=US"),
    reply({}, trace + "x".repeat(16384)),
    { code: 0, stdout: trace + '\n{"raw-secret":' },
  ]) {
    failed(await testProxy(proxy, 10000, async () => response))
  }
  failed(await testProxy(proxy, 10000, async () => { throw new Error("private-user:private-pass@proxy.test") }))
})

test("an unexpected country value is never echoed", async () => {
  const result = await testProxy(proxy, 10000, async () => reply({}, "ip=203.0.113.42\nloc=raw-secret\n"))
  assert.deepEqual(result, { ok: true, ms: 100, ip: "203.0.113.42", loc: "" })
})

function saved(proxies, run) {
  const settings = { proxies }
  const reads = []
  const store = { async read(name) {
    assert.equal(name, "settings.json")
    reads.push(name)
    return { value: settings }
  } }
  return { probe: createProbe(store, run), list: () => listProxies(settings, {}), reads }
}

const reachable = { ok: true, ms: 80, ip: "203.0.113.42", loc: "JP" }

test("only saved targets are probed and credential edits invalidate member and group checks", async () => {
  const member = { ...proxy }
  const group = { id: "group", name: "Group", members: [member.id] }
  const calls = []
  const { list, probe } = saved([member, group], async p => { calls.push({ ...p }); return reachable })
  const [row, parent] = list()
  assert.ok(row.testKey && parent.testKey && row.testKey !== parent.testKey)
  const result = await probe({ ...row, url: "http://untrusted.test", pass: "raw-secret" })
  assert.deepEqual(calls, [proxy])
  assert.ok(result.ok && result.at > 0)
  assert.doesNotMatch(JSON.stringify([row, parent, result]), /private-user|private-pass|raw-secret/)
  member.pass = "changed"
  for (const stale of [row, parent, { id: "missing", testKey: row.testKey }]) {
    await assert.rejects(probe(stale), { status: 409 })
  }
  assert.equal(calls.length, 1)
  assert.ok((await probe(list()[1])).ok)
  assert.equal(calls[1].pass, "changed")
})

const drain = () => new Promise(resolve => setImmediate(resolve))

test("batch probes start together from one snapshot and report in completion order", async () => {
  const proxies = Array.from({ length: 12 }, (_, i) => ({ ...proxy, id: String(i) }))
  const pending = new Map(), events = []
  const { list, probe, reads } = saved(proxies, p => new Promise(resolve => pending.set(p.id, resolve)))
  const items = list()
  const done = probe.batch({ items }, undefined, result => events.push(result))
  await drain()
  assert.equal(reads.length, 1)
  assert.equal(pending.size, items.length)
  for (const { id } of items.reverse()) {
    pending.get(id)(reachable)
    await drain()
    assert.equal(events.at(-1).id, id)
  }
  await done
  assert.equal(events.length, items.length)
  assert.ok(events.every(event => event.ok && event.at > 0))
  assert.doesNotMatch(JSON.stringify(events), /private-|proxy\.test/)
})

test("a canceled batch stops only unshared curl jobs and emits no late results", async () => {
  const calls = [], events = []
  const { list, probe } = saved([proxy, { ...proxy, id: "other" }], (p, timeout, signal) =>
    new Promise((resolve, reject) => {
      calls.push({ signal, resolve })
      signal.addEventListener("abort", () => reject(new Error("raw-secret")), { once: true })
    }))
  const items = list()
  const controller = new AbortController()
  const batch = probe.batch({ items }, controller.signal, row => events.push(row))
  const single = probe(items[0])
  await drain()
  assert.equal(calls.length, 2)
  controller.abort()
  assert.deepEqual(calls.map(call => call.signal.aborted), [false, true])
  await batch
  calls[0].resolve(reachable)
  assert.ok((await single).ok)
  assert.deepEqual(events, [])
})

test("curl receives the cancellation signal and does not start for an aborted request", async () => {
  const controller = new AbortController()
  let count = 0, seen
  const run = async (_, config, timeout, signal) => {
    count++
    seen = signal
    controller.abort()
    return reply()
  }
  failed(await testProxy(proxy, 10000, run, controller.signal))
  failed(await testProxy(proxy, 10000, run, controller.signal))
  assert.equal(seen, controller.signal)
  assert.equal(count, 1)
})

test("stale and unsupported probes fail independently and raw exceptions stay private", async () => {
  const rows = [proxy, { ...proxy, id: "ssh", url: "ssh://host" }, { ...proxy, id: "bad" }, { ...proxy, id: "ok" }]
  const calls = [], events = []
  const { list, probe } = saved(rows, async p => {
    calls.push(p.id)
    if (p.id === "bad") throw new Error("raw-secret")
    return reachable
  })
  const items = list()
  items[0].testKey = "stale"
  for (const invalid of [[], [null], [items[3], items[3]]]) {
    await assert.rejects(probe.batch({ items: invalid }, undefined, () => {}), { status: 400 })
  }
  await probe.batch({ items }, undefined, event => events.push(event))
  assert.deepEqual(calls, ["bad", "ok"])
  assert.equal(events.length, 4)
  for (const event of events) {
    if (event.id === "ok") assert.ok(event.ok)
    else failed(event)
  }
})

test("failover skips SSH and unavailable members and only latency mode prefers a later faster proxy", async () => {
  const members = ["ssh", "down", "down", "px1", "fast"]
  const proxies = [
    { ...proxy, id: "ssh", url: "ssh://ssh.test", key: "raw-secret" },
    { ...proxy, id: "down" }, proxy, { ...proxy, id: "fast", name: "Osaka" },
    { ...proxy, id: "group", members }, { ...proxy, id: "lowest", members, mode: "latency" },
  ]
  const calls = []
  let release, testingLatency = false
  const hold = new Promise(resolve => { release = resolve })
  const { list, probe } = saved(proxies, async p => {
    calls.push(p.id)
    if (p.id === "down" && testingLatency) await hold
    if (p.id === "down") return { ok: false, error: "offline" }
    return { ...reachable, ms: p.id === "fast" ? 25 : 80 }
  })
  const rows = list()
  await assert.rejects(probe(rows[0]), { status: 400 })
  const ordered = await probe(rows[4])
  assert.equal(ordered.member, "Tokyo")
  assert.deepEqual(calls.splice(0), ["down", "px1"])
  testingLatency = true
  const pending = probe(rows[5])
  await drain()
  assert.deepEqual(calls, ["down", "px1", "fast"])
  release()
  const fastest = await pending
  assert.equal(fastest.member, "Osaka")
  assert.equal(fastest.ms, 25)
  assert.doesNotMatch(JSON.stringify([rows, ordered, fastest]), /private-user|private-pass|raw-secret/)
})
