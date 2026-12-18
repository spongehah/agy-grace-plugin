import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createExternalAPI } from "../core/external-api.mjs"
import { createGateway } from "../core/gateway.mjs"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"
import { handler } from "../server.mjs"

const session = "e".repeat(64)
const admin = "admin-secret-".repeat(3)
const external = {
  section: "external", enabled: true, web_url: "http://127.0.0.1:4567",
  web_key: "web-secret-".repeat(4), api_key: "external-secret-".repeat(3),
}
const ui = { origin: "null", "x-grace-session": session }

const fixture = run => async () => {
  const dir = await mkdtemp(join(tmpdir(), "grace-settings-"))
  try {
    const directory = join(dir, "private")
    const admins = [], verified = []
    const request = async (url, options) => {
      assert.equal(url, "http://127.0.0.1:4789/v1/magpie/admin/providers")
      admins.push(options.headers.Authorization)
      return Response.json({ providers: [], private: "upstream-secret" })
    }
    const webFactory = config => ({
      async verify() { verified.push([config.web_url, config.web_key]) },
    })
    function service(port, sessionKey = session) {
      const gateway = createGateway({ address: "127.0.0.1:4789", keyDirectory: directory, request })
      const manager = createManager(createStore(dir), gateway, dir)
      const api = createExternalAPI(manager.enrollment, { directory, port, webFactory, sessionKey })
      const serve = handler(manager, sessionKey, port, api)
      const host = "127.0.0.1:" + port
      return async (path, body, status = 200, headers = ui) => {
        const res = await serve(new Request("http://" + host + path, {
          method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
          headers: { host, "content-type": "application/json", ...headers },
        }))
        assert.equal(res.status, status)
        assert.equal(res.headers.get("cache-control"), "no-store")
        if (path === "/") return res.headers.get("X-Grace-Service")
        const text = await res.text()
        assert.doesNotMatch(text + JSON.stringify([...res.headers]), /-secret|e{64}|grace-settings-/)
        return JSON.parse(text)
      }
    }
    await run({ service, admins, verified })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("settings sections save independently and credentials survive a service port change", fixture(async ({ service, admins, verified }) => {
  const send = service(3487)
  const initial = await send("/api/settings")
  assert.equal(initial.port, 3487)
  assert.equal(initial.enabled, false)
  assert.equal(initial.admin_configured, false)
  await send("/api/settings", external)
  assert.deepEqual(verified, [[external.web_url, external.web_key]])
  assert.deepEqual(admins, [])
  assert.equal((await send("/api/settings")).admin_configured, false)

  await send("/api/settings", { section: "admin", key: admin })
  assert.deepEqual(admins, ["Bearer " + admin])
  assert.equal(verified.length, 1)
  const moved = service(4568)
  const current = await moved("/api/settings")
  assert.equal(current.port, 4568)
  assert.equal(current.endpoint, "http://127.0.0.1:4568/v1")
  assert.equal(current.web_url, external.web_url)
  assert.equal(current.enabled, true)
  assert.equal(current.admin_configured, true)
  await moved("/v1/agy/accounts", undefined, 200, { authorization: "Bearer " + external.api_key })
  await moved("/api/settings", { section: "external", enabled: false })
  const disabled = await moved("/api/settings")
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.admin_configured, true)
  await moved("/v1/agy/accounts", undefined, 401, { authorization: "Bearer " + external.api_key })
}))

test("queue settings persist independently across restarts without changing API credentials", fixture(async ({ service, verified }) => {
  const send = service(3487)
  const defaults = await send("/api/settings")
  assert.equal(defaults.queue_limit, 10)
  assert.equal(defaults.queue_timeout_seconds, 300)
  const body = { section: "queue", queue_limit: 3, queue_timeout_seconds: 90 }
  await send("/api/settings", body, 403, { authorization: "Bearer " + external.api_key })
  for (const queue_timeout_seconds of [0, -1, 86401, "1", null, 2.5]) {
    await send("/api/settings", { ...body, queue_timeout_seconds }, 400)
  }
  await send("/api/settings", body)
  assert.deepEqual(verified, [])
  await send("/api/settings", external)
  const restored = await service(3488)("/api/settings")
  assert.equal(restored.enabled, true)
  assert.equal(restored.queue_limit, 3)
  assert.equal(restored.queue_timeout_seconds, 90)
  assert.equal(restored.queue_waiting, 0)
}))

test("session, Admin, Web and external keys cannot substitute for one another", fixture(async ({ service, admins, verified }) => {
  const send = service(3487)
  const machine = { authorization: "Bearer " + external.api_key }
  await send("/api/settings", undefined, 403, machine)
  await send("/api/settings", external, 403, machine)
  await send("/api/checkport", { port: 4568 }, 403, machine)
  await send("/api/settings", { section: "other" }, 400)
  assert.deepEqual(admins, [])
  await send("/api/settings", { section: "admin", key: admin })
  for (const api_key of [admin, session, external.web_key]) {
    await send("/api/settings", { ...external, api_key }, 400)
  }
  assert.deepEqual(verified, [])
  await send("/api/settings", external)
  for (const key of [session, external.web_key, external.api_key]) {
    await send("/api/settings", { section: "admin", key }, 400)
  }
  assert.deepEqual(admins, ["Bearer " + admin])
  for (const key of [admin, session, external.web_key]) {
    await send("/v1/agy/accounts", undefined, 401, { authorization: "Bearer " + key })
  }
}))

test("port check rejects invalid or occupied ports and identifies only the new paired service", fixture(async ({ service }) => {
  const send = service(3487)
  for (const port of ["4568", 1023, 65536, 3456.5]) await send("/api/checkport", { port }, 400)
  // Let the OS choose a loopback port. Release it before testing the same port as free.
  const listener = createServer()
  let port
  try {
    await new Promise((resolve, reject) => {
      listener.once("error", reject)
      listener.listen(0, "127.0.0.1", resolve)
    })
    port = listener.address().port
    await send("/api/checkport", { port }, 409)
  } finally {
    await new Promise(resolve => listener.close(resolve))
  }
  const checked = await send("/api/checkport", { port })
  assert.equal(checked.port, port)
  assert.equal(typeof checked.proof, "string")
  assert.ok(checked.proof.length > 0)
  assert.equal(await send("/", undefined, 200, {}), checked.previousProof)
  assert.equal(await service(port)("/", undefined, 200, {}), checked.proof)
  assert.notEqual(await send("/", undefined, 200, {}), checked.proof)
  assert.notEqual(await service(port, "f".repeat(64))("/", undefined, 200, {}), checked.proof)
}))
