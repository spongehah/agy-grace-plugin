import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { createExternalAPI } from "../core/external-api.mjs"
import { handler } from "../server.mjs"

// A wildcard bind is safe only inside the isolated Docker --network none suite.
const isolated = process.platform === "linux" && globalThis.Bun &&
  existsSync("/.dockerenv") && Object.values(networkInterfaces()).flat().every(address => address.internal)
const remote = isolated ? test : test.skip
const sessionKey = "d".repeat(64)
const config = {
  enabled: true, web_url: "http://127.0.0.1:3430",
  web_key: "W".repeat(32), api_key: "A_".repeat(20),
}
const auth = { authorization: "Bearer " + config.api_key }
const accounts = "/v1/agy/accounts"
const user = { id: "one", user: "a@example.test" }
const listing = { data: [user], total: 1, page: 1, pageSize: 100 }

function occupy(port = 0) {
  return Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("occupied") })
}

function get(port, path = accounts, headers = auth) {
  return fetch("http://127.0.0.1:" + port + path, {
    headers, proxy: null, redirect: "error", keepalive: false, signal: AbortSignal.timeout(1500),
  })
}

const fixture = run => async () => {
  const directory = await mkdtemp(join(tmpdir(), "grace-remote-"))
  const state = { current: true, reads: 0 }
  const enrollment = {
    async withPlansAndPins(provider, items) { return items.map(item => ({ ...item, pin: null })) },
    async accounts(query) { state.reads++; state.query = query; return listing },
    async prepare(proxyId) {
      return { provider: "agy-cli", proxyId, choice: proxyId === "direct" ? proxyId : "@" + proxyId, before: new Map() }
    },
  }
  const make = () => createExternalAPI(enrollment, {
    directory, port: 3487, sessionKey, isCurrent: async () => state.current,
    env: { AGY_CLI_IMPORT_CONCURRENCY: "2" },
    webFactory: () => ({ async verify() {}, async verifyEnrollment() {}, importFiles: state.importFiles }),
  })
  const api = make()
  const reserved = occupy()
  const port = reserved.port
  await reserved.stop(true)
  try {
    await run({ api, make, directory, state, port, options: { ...config, listen_host: "0.0.0.0", listen_port: port } })
  } finally {
    try { await api.configure({ enabled: false }) }
    finally { await rm(directory, { force: true, recursive: true }) }
  }
}

remote("remote API is opt-in and never serves private files, pairing routes or browser calls", fixture(async ({ api, options, port, state }) => {
  const initial = await api.configure()
  assert.equal(initial.listen_host, "127.0.0.1")
  assert.equal(initial.listen_port, 3488)
  await api.configure({ ...config, listen_host: "127.0.0.1", listen_port: port })
  await assert.rejects(get(port))
  await api.configure(options)
  const settings = await api.configure()
  assert.equal(settings.listen_host, "0.0.0.0")
  assert.equal(settings.listen_port, port)
  assert.doesNotMatch(JSON.stringify(settings), /W{32}|(?:A_){20}|d{64}/)
  for (const path of ["/", "/app.js", "/api/state", "/api/settings", "/api/capabilities"]) {
    const res = await get(port, path, { ...auth, host: "127.0.0.1:3487", "x-grace-session": sessionKey })
    assert.equal(res.status, 404)
    assert.equal(res.headers.get("x-grace-service"), null)
    assert.equal(res.headers.get("access-control-allow-origin"), null)
  }
  for (const key of ["", sessionKey, config.web_key]) {
    assert.equal((await get(port, accounts, key ? { authorization: "Bearer " + key } : {})).status, 401)
  }
  assert.equal((await get(port, accounts, { ...auth, origin: "null" })).status, 403)
  assert.equal(state.reads, 0)
  assert.deepEqual(await (await get(port)).json(), listing)
  assert.equal((await get(port, accounts + "?user=a%2Bb%40example.test&page=1&pageSize=1001")).status, 200)
  assert.deepEqual(state.query, { user: "a+b@example.test", page: 1, pageSize: 1000 })
  assert.equal((await get(port, accounts + "?user=a&account_id=b")).status, 400)
  await api.configure({ enabled: false })
  await assert.rejects(get(port))
}))

remote("both listeners share queue slots and a disconnected caller never reaches Web", fixture(async ({ api, options, port, state }) => {
  const seen = []
  let release, serve
  const gate = new Promise(resolve => { release = resolve })
  state.importFiles = async (_, [file], proxy) => {
    seen.push([JSON.parse(file).serial, proxy])
    await gate
    return []
  }
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 1, fetch: (req, server) => serve(req, server) })
  serve = handler({}, sessionKey, local.port, api)
  const send = (target, serial, signal) => fetch("http://127.0.0.1:" + target + "/v1/agy/accounts/import", {
    method: "POST", proxy: null, keepalive: false, signal: signal ?? AbortSignal.timeout(4500),
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ proxy_id: serial ? "px" + serial : "direct", files: [{ serial, token: { refresh_token: "synthetic" + serial } }] }),
  })
  async function wait(check) {
    const deadline = Date.now() + 1500
    while (!await check(await api.configure())) {
      if (Date.now() > deadline) assert.fail("queue did not reach expected state")
      await Bun.sleep(10)
    }
  }
  try {
    await api.configure(options)
    await api.configure({ section: "queue", queue_limit: 1 })
    const first = send(port, 0)
    await wait(() => seen.length === 1)
    const second = send(local.port, 4)
    await wait(() => seen.length === 2)
    const controller = new AbortController()
    const aborted = send(port, 1, controller.signal).catch(() => null)
    await wait(config => config.queue_waiting === 1)
    assert.equal((await send(local.port, 2)).status, 409)
    controller.abort()
    await aborted
    await wait(config => config.queue_waiting === 0)
    const next = send(local.port, 3)
    await wait(config => config.queue_waiting === 1)
    // Remain queued longer than the local listener's normal idle timeout.
    await Bun.sleep(1200)
    release()
    assert.equal((await first).status, 200)
    assert.equal((await second).status, 200)
    assert.equal((await next).status, 200)
    assert.deepEqual(seen, [[0, "direct"], [4, "@px4"], [3, "@px3"]])
  } finally {
    release()
    await local.stop(true)
  }
}))

remote("invalid addresses and busy ports do not replace a working listener or its key", fixture(async ({ api, options, port }) => {
  await api.configure(options)
  for (const listen_host of ["https://example.test", "example.test", "0.0.0.0:3488", "127.0.0.2", "0.1.2.3", "255.255.255.255"]) {
    await assert.rejects(api.configure({ ...options, listen_host }), { status: 400 })
  }
  for (const listen_port of [1023, 65536, 3487, 3430]) {
    await assert.rejects(api.configure({ ...options, listen_port }), { status: 400 })
  }
  const occupied = occupy()
  try {
    await assert.rejects(api.configure({ ...options, listen_port: occupied.port, api_key: "B".repeat(40) }), { status: 409 })
    assert.equal((await api.configure()).listen_port, port)
    assert.deepEqual(await (await get(port)).json(), listing)
    assert.equal(await (await get(occupied.port)).text(), "occupied")
  } finally {
    await occupied.stop(true)
  }
  await api.configure({ ...options, listen_host: "127.0.0.1" })
  await assert.rejects(get(port))
  assert.equal((await api.configure()).enabled, true)
}))

async function restart({ api, options, directory, make }) {
  await api.configure(options)
  // Save the synthetic installation, then release the old listener before boot.
  const file = join(directory, "onboarding.json")
  const saved = await readFile(file)
  await api.configure({ enabled: false })
  await writeFile(file, saved, { mode: 0o600 })
  return make()
}

remote("boot restores the listener and a retired host stops serving authenticated calls", fixture(async context => {
  const { port, state } = context
  const restarted = await restart(context)
  try {
    state.current = false
    await restarted.restore()
    await assert.rejects(get(port))
    state.current = true
    await restarted.restore()
    assert.deepEqual(await (await get(port)).json(), listing)
    state.current = false
    assert.equal((await get(port)).status, 403)
    assert.equal(state.reads, 1)
  } finally {
    state.current = true
    await restarted.configure({ enabled: false })
  }
}))

remote("a new host can acquire the remote port after the previous host drains", fixture(async context => {
  const { port } = context
  const restarted = await restart(context)
  const old = occupy(port)
  try {
    try {
      await restarted.restore()
      assert.ok((await restarted.configure()).listen_error)
    } finally {
      await old.stop(true)
    }
    const deadline = Date.now() + 3500
    while (Date.now() < deadline && (await restarted.configure()).listen_error) await Bun.sleep(100)
    assert.equal((await restarted.configure()).listen_error, undefined)
    assert.deepEqual(await (await get(port)).json(), listing)
  } finally {
    await restarted.configure({ enabled: false })
  }
}))
