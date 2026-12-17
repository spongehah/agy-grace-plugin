import test from "node:test"
import assert from "node:assert/strict"
import { chmod, chown, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createGateway } from "../core/gateway.mjs"
import { createStore } from "../core/storage.mjs"
import { createManager } from "../modules/accounts/service.mjs"
import { handler } from "../server.mjs"

const session = "e".repeat(64)
const oldKey = "test-secret-old"
const newKey = "test-secret-new"
const provider = { id: "agy-cli", account: { builtin: "agy-cli", logins: [] } }

const fixture = run => async () => {
  const dir = await mkdtemp(join(tmpdir(), "grace-admin-"))
  try {
    const keyDirectory = join(dir, "keys")
    const path = join(keyDirectory, "admin.key")
    const calls = []
    const request = async (url, opts) => {
      const auth = opts.headers.Authorization
      calls.push({ url, auth, method: opts.method, redirect: opts.redirect })
      if (auth === "Bearer test-secret-down") throw new Error(auth)
      if (auth === "Bearer test-secret-bad-json") return new Response(auth)
      if (auth === "Bearer test-secret-bad-state") return Response.json({ providers: auth })
      if (![oldKey, newKey].some(key => auth === "Bearer " + key)) return new Response(auth, { status: 403 })
      return Response.json({ providers: [provider], extra: auth })
    }
    const gateway = createGateway({ address: "0.0.0.0:4789", keyDirectory, request })
    const serve = handler(createManager(createStore(dir), gateway, dir), session, 3487)
    async function api(route, data, status, token = session) {
      const host = "127.0.0.1:3487"
      const result = await serve(new Request("http://" + host + "/api/" + route, {
        method: data === undefined ? "GET" : "POST", body: JSON.stringify(data),
        headers: { host, origin: "null", "content-type": "application/json", "x-grace-session": token },
      }))
      assert.equal(result.status, status)
      assert.equal(result.headers.get("cache-control"), "no-store")
      const text = await result.text()
      assert.doesNotMatch(text, /test-secret|Bearer test-|grace-admin-/)
      return JSON.parse(text)
    }
    await run({ dir, keyDirectory, path, gateway, calls, api })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("only a paired POST validates and saves a key, and later reads use the replacement", fixture(async ({ api, path, keyDirectory, calls }) => {
  await api("capabilities", undefined, 403, "0".repeat(64))
  assert.deepEqual(await api("capabilities", undefined, 200), { admin: true })
  await api("admin", { key: oldKey }, 403, "0".repeat(64))
  await api("admin", undefined, 404)
  assert.equal((await api("state", undefined, 200)).admin, false)
  assert.equal(calls.length, 0)
  for (const key of [oldKey, newKey]) {
    assert.deepEqual(await api("admin", { key: " " + key + "\n" }, 200), { ok: true })
    assert.equal(await readFile(path, "utf8"), key + "\n")
    assert.equal((await stat(keyDirectory)).mode & 0o777, 0o700)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(keyDirectory), ["admin.key"])
    assert.equal((await api("state", undefined, 200)).admin, true)
    const expected = { url: "http://127.0.0.1:4789/v1/magpie/admin/providers", auth: "Bearer " + key, method: "GET", redirect: "error" }
    assert.deepEqual(calls.splice(0), [expected, expected])
  }
}))

test("missing or malformed input never reaches the gateway or creates a file", fixture(async ({ api, calls, keyDirectory }) => {
  for (const key of [undefined, null, 3, {}, "", "  ", "Bearer " + oldKey, "test-secret\nx", "a".repeat(4096)]) {
    await api("admin", { key }, 400)
  }
  assert.equal(calls.length, 0)
  await assert.rejects(stat(keyDirectory), { code: "ENOENT" })
}))

test("failed validation neither leaks credentials nor replaces the working key", fixture(async ({ api, path, gateway, calls }) => {
  await gateway.configure(oldKey)
  for (const [key, status] of [["test-secret-denied", 502], ["test-secret-down", 503], ["test-secret-bad-json", 502], ["test-secret-bad-state", 502]]) {
    await api("admin", { key }, status)
    assert.equal(calls.at(-1).auth, "Bearer " + key)
    assert.equal(await readFile(path, "utf8"), oldKey + "\n")
    assert.deepEqual(await gateway.live("agy-cli"), provider)
    assert.equal(calls.at(-1).auth, "Bearer " + oldKey)
  }
}))

test("missing, public, oversized or non-regular key files do not authorize admin requests", fixture(async ({ gateway, keyDirectory, path, calls }) => {
  const refused = () => assert.rejects(gateway.live("agy-cli"), { status: 403 })
  await refused()
  await mkdir(keyDirectory)
  await writeFile(path, oldKey)
  await chmod(path, 0o644)
  await refused()
  await chmod(path, 0o600)
  for (const bad of ["", " ", "x".repeat(4097), "test-secret key", "test-secret\nkey"]) {
    await writeFile(path, bad)
    await refused()
  }
  await rm(path)
  await mkdir(path)
  await refused()
  assert.equal(calls.length, 0)
  await assert.rejects(gateway.configure(oldKey), { status: 503 })
  assert.ok((await stat(path)).isDirectory())
}))

test("links and unsafe parent directories prevent admin reads and writes", fixture(async ({ dir, keyDirectory, path, gateway, api, calls }) => {
  const rejectBoth = async () => {
    const count = calls.length
    await assert.rejects(gateway.live("agy-cli"), { status: 403 })
    assert.equal(calls.length, count)
    await api("admin", { key: newKey }, 503)
    assert.equal(await readFile(path, "utf8"), oldKey)
  }
  const other = join(dir, "other")
  await writeFile(other, oldKey, { mode: 0o600 })
  await mkdir(keyDirectory)
  for (const makeLink of [symlink, link]) {
    await makeLink(other, path)
    await rejectBoth()
    await rm(path)
  }
  await writeFile(path, oldKey, { mode: 0o600 })
  for (const mode of [0o720, 0o702]) {
    await chmod(keyDirectory, mode)
    await rejectBoth()
  }
  await chmod(keyDirectory, 0o700)
  // Only root can deliberately create a directory owned by another user.
  if (process.getuid() === 0) {
    await chown(keyDirectory, 65534, process.getgid())
    await rejectBoth()
    await chown(keyDirectory, 0, process.getgid())
  }
  await rm(keyDirectory, { recursive: true })
  const elsewhere = join(dir, "elsewhere")
  await mkdir(elsewhere)
  await writeFile(join(elsewhere, "admin.key"), oldKey, { mode: 0o600 })
  await symlink(elsewhere, keyDirectory)
  await rejectBoth()
}))
