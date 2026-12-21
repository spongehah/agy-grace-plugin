import { createHash, randomUUID } from "node:crypto"
import { constants as fs, open, rename, unlink } from "node:fs/promises"
import { isAbsolute, join } from "node:path"

const writable = new Set(["providers.json", "settings.json"])
const statusFiles = new Set(["quotas.json", "rests.json", "quota-misses.json", "limit-notices.json"])
const readable = new Set([...writable, "logins.json", "plugin-auth.json", "plugins.json",
  ...statusFiles])
const missing = "missing"
const failure = (message, status = 503) => Object.assign(new Error(message), { status })
const conflict = () => failure("配置已被修改或正在保存，请刷新后重试。", 409)
// Only mark revision mismatches known to precede any file exchange.
const staleSnapshot = () => Object.assign(conflict(), { staleSnapshot: true })
const unavailable = () => failure("配置文件不可用，请检查格式、文件类型和读写权限。")
const hash = bytes => bytes == null ? missing : createHash("sha256").update(bytes).digest("hex")
const record = v => v !== null && typeof v === "object" && !Array.isArray(v)

async function contents(path, attempt = 0) {
  let file
  try {
    file = await open(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
  } catch (err) {
    if (err.code === "ENOENT") return null
    throw err
  }
  try {
    const info = await file.stat()
    // A host rename can unlink the opened generation before fstat.
    // Allow a burst of completed logins to settle. Never read unlinked bytes.
    if (info.nlink === 0 && attempt < 3) {
      await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)))
      return contents(path, attempt + 1)
    }
    if (!info.isFile() || info.nlink !== 1) throw unavailable()
    return await file.readFile()
  } finally {
    await file.close()
  }
}

// Keep numbers which would be rounded or reformatted by a JS round trip.
// Count property names as well: JSON.parse would silently merge duplicate keys.
function decode(name, bytes, writing = false) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  if (!writable.has(name)) return JSON.parse(text)
  let count = 0
  const value = JSON.parse(text, (_, v, ctx) => {
    if (record(v)) count += Object.keys(v).length
    if (writing && typeof v === "number" && String(v) !== ctx.source) return JSON.rawJSON(ctx.source)
    return v
  })
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) {
    if (token[0] === ":") count--
  }
  if (!record(value) || count !== 0) throw unavailable()
  const rows = name === "providers.json" ? value.providers : value.proxies
  if (rows != null && (!Array.isArray(rows) || rows.some(row => !record(row) || typeof row.id !== "string"))) throw unavailable()
  return value
}

const NOREPLACE = 1, EXCHANGE = 2
let native
async function linux() {
  if (native) return native
  if (process.platform !== "linux" || !globalThis.Bun) throw failure("配置写入需要 Linux 上的 Bun。")
  const { dlopen } = await import("bun:ffi")
  const flock = { args: ["i32", "i32"], returns: "i32" }
  const args = ["i32", "ptr", "i32", "ptr", "u32"]
  const abi = { x64: ["x86_64", 316], arm64: ["aarch64", 276] }[process.arch]
  // Some musl builds expose renameat2 only through syscall(2).
  for (const path of ["libc.so.6", abi && "/lib/ld-musl-" + abi[0] + ".so.1"]) {
    if (!path) continue
    try {
      const { symbols } = dlopen(path, { flock, renameat2: { args, returns: "i32" } })
      return native = symbols
    } catch {
      if (!abi) continue
      try {
        const { symbols } = dlopen(path, { flock, syscall: { args: ["i32", ...args], returns: "i32" } })
        return native = { flock: symbols.flock, renameat2: (...a) => symbols.syscall(abi[1], ...a) }
      } catch { /* Try the other libc. */ }
    }
  }
  throw failure("当前运行环境不支持安全写入，已停用保存。")
}

async function stage(path, bytes) {
  const f = await open(path, fs.O_CREAT | fs.O_EXCL | fs.O_WRONLY | fs.O_NOFOLLOW, 0o600)
  try {
    await f.writeFile(bytes)
    await f.sync()
  } catch (err) {
    await unlink(path)
    throw err
  } finally {
    await f.close()
  }
}

// Magpie does not participate in our lock. Exchange keeps the exact file
// displaced by our write, even if Magpie renamed it after the last check.
// A later Magpie save can still supersede ours after the final verification.
async function install(dir, file, old, next, api, dependencies) {
  const base = ".agy-grace-" + file
  const pending = base + "-" + randomUUID() + ".pending"
  const at = name => "/proc/self/fd/" + dir.fd + "/" + name
  const renameToLive = flags => api.renameat2(dir.fd, Buffer.from(pending + "\0"), dir.fd, Buffer.from(file + "\0"), flags) === 0
  const expected = hash(old), wanted = hash(next)
  let cleanup = false
  try {
    await stage(at(pending), next)
    cleanup = true
    // A proxy selection also depends on the account slots and the named proxy list.
    for (const [name, revision] of Object.entries(dependencies)) {
      if (!readable.has(name)) throw conflict()
      if (hash(await contents(at(name))) !== revision) throw staleSnapshot()
    }
    if (hash(await contents(at(file))) !== expected) throw staleSnapshot()
    if (!renameToLive(old === null ? NOREPLACE : EXCHANGE)) {
      if (hash(await contents(at(file))) !== expected) throw conflict()
      throw failure("文件系统不支持安全替换，配置未保存。")
    }
    cleanup = false
    if (old !== null) {
      // Never delete a concurrent writer's generation. Roll it back only
      // while our candidate is still live, keeping either side on doubt.
      if (hash(await contents(at(pending))) !== expected) {
        if (hash(await contents(at(file))) === wanted && renameToLive(EXCHANGE)) {
          cleanup = hash(await contents(at(pending))) === wanted
        }
        await dir.sync()
        if (cleanup) throw conflict()
        throw failure("配置写入冲突，请核对当前文件和备份 " + pending + "。", 409)
      }
      const prior = await open(at(pending), fs.O_RDONLY | fs.O_NOFOLLOW)
      try {
        await prior.chmod(0o600)
        await prior.sync()
      } finally {
        await prior.close()
      }
      await rename(at(pending), at(base + ".bak"))
    }
    await dir.sync()
    if (hash(await contents(at(file))) !== wanted) throw conflict()
  } finally {
    if (cleanup) await unlink(at(pending))
  }
}

export function createStore(directory) {
  if (!isAbsolute(directory)) throw unavailable()
  // Only list readers opt into sharing immutable status objects. Always check
  // current bytes, including same-size rewrites, before reusing a parsed file.
  const snapshots = new Map()
  return {
    async read(name, fallback = {}, shared = false) {
      if (!readable.has(name)) throw unavailable()
      try {
        const bytes = await contents(join(directory, name))
        const revision = hash(bytes)
        const reuse = shared && statusFiles.has(name) && bytes !== null
        if (reuse && snapshots.get(name)?.revision === revision) return snapshots.get(name)
        const result = { value: bytes === null ? fallback : decode(name, bytes), revision }
        if (reuse) snapshots.set(name, result)
        if (bytes === null) snapshots.delete(name)
        return result
      } catch {
        snapshots.delete(name)
        throw unavailable()
      }
    },
    async update(name, revision, mutate, dependencies = {}) {
      if (!writable.has(name)) throw unavailable()
      let dir, mutating = false
      try {
        const api = await linux()
        dir = await open(directory, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW)
        // LOCK_EX | LOCK_NB. Closing this descriptor releases the lock.
        if (api.flock(dir.fd, 6) !== 0) throw conflict()
        const old = await contents("/proc/self/fd/" + dir.fd + "/" + name)
        if (hash(old) !== revision) throw staleSnapshot()
        const value = old === null ? {} : decode(name, old, true)
        const before = JSON.stringify(value)
        mutating = true
        const result = mutate(value)
        mutating = false
        if (result?.then) throw unavailable()
        if (JSON.stringify(value) !== before) {
          const next = Buffer.from(JSON.stringify(value, null, 2) + "\n")
          decode(name, next)
          await install(dir, name, old, next, api, dependencies)
        }
        return result
      } catch (err) {
        if (mutating || err?.status) throw err
        throw unavailable()
      } finally {
        await dir?.close()
      }
    },
  }
}
