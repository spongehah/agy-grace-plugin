import assert from "node:assert/strict"
import test from "node:test"
import { writeFileSync } from "node:fs"
import { link, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createStore } from "../core/storage.mjs"

const settings = "settings.json"
const linuxTest = process.platform === "linux" && globalThis.Bun ? test : test.skip
const fixture = fn => async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-grace-"))
  try {
    await fn(createStore(dir), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("limits paths and distinguishes missing files from invalid snapshots", fixture(async (store, dir) => {
  assert.deepEqual(await store.read("logins.json", []), { value: [], revision: "missing" })
  await assert.rejects(store.read("../providers.json"), { status: 503 })
  await assert.rejects(store.update("plugin-auth.json", "missing", () => {}), { status: 503 })
  for (const bad of ["", "null", "[]", '{"secret":bad}', '{"proxies":{}}', '{"x":1,"\\u0078":2}', Buffer.from([255])]) {
    await writeFile(join(dir, settings), bad)
    await assert.rejects(store.read(settings), e => e.status === 503 && !e.message.includes("secret"))
  }
  await writeFile(join(dir, settings), '\ufeff{"title":"a:b\\":","proxies":[{"id":"one"}]}')
  const { value, revision } = await store.read(settings)
  assert.equal(value.title, 'a:b":')
  assert.match(revision, /^[0-9a-f]{64}$/)
}))

test("list readers share unchanged status files without reusing credentials or stale data", fixture(async (store, dir) => {
  const read = () => store.read("quotas.json", {}, true)
  const path = join(dir, "quotas.json")
  await writeFile(path, '{"used":1}')
  const first = await read()
  assert.equal(await read(), first)
  await writeFile(path, '{"used":2}')
  assert.deepEqual((await read()).value, { used: 2 })
  await writeFile(path, "{")
  await assert.rejects(read(), { status: 503 })
  await rm(path)
  assert.deepEqual((await read()).value, {})
  await writeFile(join(dir, "plugin-auth.json"), "{}")
  assert.notEqual(await store.read("plugin-auth.json", {}, true), await store.read("plugin-auth.json", {}, true))
}))

test("rejects symbolic links and hard links", fixture(async (store, dir) => {
  const target = join(dir, "other")
  await writeFile(target, "{}")
  await symlink(target, join(dir, settings))
  await link(target, join(dir, "providers.json"))
  await assert.rejects(store.read(settings), { status: 503 })
  await assert.rejects(store.read("providers.json"), { status: 503 })
}))

linuxTest("a simultaneous proxy or login change cancels account binding", fixture(async (store, dir) => {
  const file = "providers.json"
  for (const dependency of [settings, "logins.json", "plugin-auth.json"]) {
    const { revision } = await store.read(dependency)
    await assert.rejects(store.update(file, "missing", value => {
      writeFileSync(join(dir, dependency), "{}")
      value.providers = [{ id: "agy-cli" }]
    }, { [dependency]: revision }), { status: 409 })
    assert.equal((await store.read(file)).revision, "missing")
  }
}))

linuxTest("private atomic save preserves exact numbers and the previous generation", fixture(async (store, dir) => {
  const path = join(dir, settings)
  const prior = '{"id":18446744073709551615,"ratio":1.0200,"unknown":{"url":"a:b"}}'
  await writeFile(path, prior)
  const { revision } = await store.read(settings)
  assert.equal(await store.update(settings, revision, value => {
    value.proxies = [{ id: "one" }]
    return 42
  }), 42)
  const saved = await readFile(path, "utf8")
  assert.match(saved, /18446744073709551615/)
  assert.match(saved, /1\.0200/)
  assert.equal(JSON.parse(saved).unknown.url, "a:b")
  const backup = join(dir, ".agy-grace-settings.json.bak")
  assert.equal(await readFile(backup, "utf8"), prior)
  for (const p of [path, backup]) assert.equal((await stat(p)).mode & 0o777, 0o600)
  await assert.rejects(store.update(settings, revision, () => assert.fail()), { status: 409 })
  await store.update(settings, (await store.read(settings)).revision, value => { value.proxies = [] })
  assert.equal(await readFile(backup, "utf8"), saved)
  assert.deepEqual((await readdir(dir)).sort(), [".agy-grace-settings.json.bak", settings])
}))

linuxTest("rejects concurrent external creation and replacement without losing changes", fixture(async (store, dir) => {
  const path = join(dir, settings)
  for (const current of ["{}", '{"new":1}']) {
    const { revision } = await store.read(settings)
    await assert.rejects(store.update(settings, revision, value => {
      value.proxies = []
      writeFileSync(path, current)
    }), { status: 409 })
    assert.equal(await readFile(path, "utf8"), current)
  }
  assert.deepEqual(await readdir(dir), [settings])
}))

linuxTest("two writers cannot both commit the same revision and invalid output is rejected", fixture(async (store, dir) => {
  const name = "providers.json"
  const writers = [store, createStore(dir)].map((s, i) => s.update(name, "missing", value => {
    value.providers = [{ id: "agy-cli", accountProxies: { a: "@" + i } }]
    return i
  }))
  const results = await Promise.allSettled(writers)
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1)
  assert.equal(results.find(r => r.status === "rejected").reason.status, 409)
  const { revision, value } = await store.read(name)
  assert.equal(value.providers[0].accountProxies.a, "@" + results.find(r => r.status === "fulfilled").value)
  await assert.rejects(store.update(name, revision, v => { v.providers = 2 }), { status: 503 })
  assert.equal((await store.read(name)).revision, revision)
}))
