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
  const store = { async read(name) {
    assert.equal(name, "settings.json")
    return { value: settings }
  } }
  return { probe: createProbe(store, run), list: () => listProxies(settings, {}) }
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

test("three probes can run at once and duplicate clicks share a slot until completion", async () => {
  const proxies = ["a", "b", "c", "d"].map(id => ({ ...proxy, id }))
  const calls = []
  let release
  const pending = new Promise(resolve => { release = resolve })
  const { list, probe } = saved(proxies, async p => {
    calls.push(p.id)
    if (p.id !== "d") await pending
    return reachable
  })
  const [a, b, c, d] = list()
  const tasks = Promise.all([probe(a), probe(b), probe(c), probe(a)])
  try {
    await assert.rejects(probe(d), { status: 429 })
    assert.deepEqual(calls, ["a", "b", "c"])
  } finally {
    release()
  }
  const results = await tasks
  assert.deepEqual(results[0], results[3])
  assert.ok((await probe(d)).ok)
  assert.deepEqual(calls, ["a", "b", "c", "d"])
})

test("failover skips SSH and unavailable members and only latency mode prefers a later faster proxy", async () => {
  const members = ["ssh", "down", "down", "px1", "fast"]
  const proxies = [
    { ...proxy, id: "ssh", url: "ssh://ssh.test", key: "raw-secret" },
    { ...proxy, id: "down" }, proxy, { ...proxy, id: "fast", name: "Osaka" },
    { ...proxy, id: "group", members }, { ...proxy, id: "lowest", members, mode: "latency" },
  ]
  const calls = []
  const { list, probe } = saved(proxies, async p => {
    calls.push(p.id)
    if (p.id === "down") return { ok: false, error: "offline" }
    return { ...reachable, ms: p.id === "fast" ? 25 : 80 }
  })
  const rows = list()
  await assert.rejects(probe(rows[0]), { status: 400 })
  const ordered = await probe(rows[4])
  assert.equal(ordered.member, "Tokyo")
  assert.deepEqual(calls.splice(0), ["down", "px1"])
  const fastest = await probe(rows[5])
  assert.equal(fastest.member, "Osaka")
  assert.equal(fastest.ms, 25)
  assert.deepEqual(calls, ["down", "px1", "fast"])
  assert.doesNotMatch(JSON.stringify([rows, ordered, fastest]), /private-user|private-pass|raw-secret/)
})
