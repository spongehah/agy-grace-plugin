import { createHash } from "node:crypto"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { periods, rollingHours } from "../../core/periods.mjs"

const hour = 3_600_000
const retention = rollingHours.at(-1) * hour

function emptyBucket(hours) {
  return { hours, calls: 0, success: 0, errors: 0, input: 0, output: 0, cacheRead: 0 }
}

export function emptyUsage() {
  return periods.map(emptyBucket)
}

function add(bucket, row) {
  bucket.calls += row.calls
  bucket.success += row.success
  bucket.errors += row.errors
  bucket.input += row.input
  bucket.output += row.output
  bucket.cacheRead += row.cacheRead
}

// Once a call leaves the longest rolling window keep only the account totals.
function archive(state, row) {
  if (!state.history.has(row.user)) state.history.set(row.user, emptyBucket("all"))
  add(state.history.get(row.user), row)
}

function tokens(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function record(state, line, clears, now) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return // A damaged line must not hide later requests.
  }
  if (row?.provider !== state.id || row.rejected || row.source) return
  const at = Date.parse(row.t)
  if (!Number.isFinite(at) || clears.some(mark => at <= mark.at && (!mark.model || mark.model === row.model))) return

  // Older logs put the account after " as " in host. A session's owner
  // need not be the account that answered a routed request.
  const host = typeof row.host === "string" ? row.host : ""
  const split = host.lastIndexOf(" as ")
  const name = row.providerAccount || (split < 0 ? "" : host.slice(split + 4))
  if (typeof name !== "string" || !name.trim()) return
  const user = name.trim().toLowerCase()
  if (at <= now && at > (state.last.get(user) ?? -Infinity)) state.last.set(user, at)

  // A failed attempt handed to a fallback can still incur token charges.
  const canceled = row.status === 499 && (row.err_type === "agent_canceled" || row.err === "the agent canceled the request")
  const failed = row.status >= 400 || !!row.err
  const entry = {
    user, at, calls: row.handed_on ? 0 : 1,
    success: !row.handed_on && !failed ? 1 : 0,
    errors: !row.handed_on && failed && !canceled ? 1 : 0,
    input: tokens(row.in), output: tokens(row.out), cacheRead: tokens(row.cache_read),
  }
  if (at < now - retention) archive(state, entry)
  else state.recent.push(entry)
}

function summarize(state, now) {
  const result = new Map()
  // With no writes, a new snapshot is needed only when a window boundary passes.
  let nextChange = Infinity
  state.recent = state.recent.filter(row => {
    const { user, at } = row
    if (at <= now && at > (state.last.get(user) ?? -Infinity)) state.last.set(user, at)
    if (at >= now - retention) return true
    archive(state, row)
    return false
  })
  for (const [user, last] of state.last) {
    const usage = emptyUsage()
    if (state.history.has(user)) add(usage.at(-1), state.history.get(user))
    result.set(user, { lastUsed: new Date(last).toISOString(), usage })
  }
  for (const row of state.recent) {
    if (row.at > now) {
      nextChange = Math.min(nextChange, row.at)
      continue
    }
    for (const bucket of result.get(row.user).usage) {
      if (bucket.hours !== "all") {
        const end = row.at + bucket.hours * hour
        if (end < now) continue
        nextChange = Math.min(nextChange, end + 1)
      }
      add(bucket, row)
    }
  }
  state.nextChange = nextChange
  return result
}

// An in-place truncation may already have grown past the previous file
// size. Check the bytes before the cursor without keeping raw log data.
async function checkpoint(file, offset) {
  const bytes = Buffer.alloc(Math.min(offset, 256))
  await file.read(bytes, 0, bytes.length, offset - bytes.length)
  return createHash("sha256").update(bytes).digest("hex")
}

async function appendRows(file, state, size, clears, now) {
  const chunk = Buffer.allocUnsafe(128 * 1024)
  let pending = []
  let position = state.offset
  while (position < size) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - position), position)
    if (!bytesRead) throw new Error("Usage log changed while reading")
    const data = chunk.subarray(0, bytesRead)
    let start = 0
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
      const part = data.subarray(start, end)
      const line = pending.length ? Buffer.concat([...pending, part]) : part
      record(state, line.toString("utf8"), clears, now)
      pending = []
      start = end + 1
      state.offset = position + start
    }
    // Only advance the saved cursor through newlines. An unfinished UTF-8
    // sequence or JSON record is read again after the next append.
    if (start < bytesRead) pending.push(Buffer.from(data.subarray(start)))
    position += bytesRead
  }
  state.checkpoint = await checkpoint(file, state.offset)
}

export function createUsageReader(directory) {
  const path = join(directory, "usage.jsonl")
  let state
  let previous = Promise.resolve()

  async function read(id, settings, now) {
    const clears = (settings?.usageCleared ?? []).filter(mark => mark && (mark.provider === id && mark.model || !mark.provider && !mark.model))
    const filter = JSON.stringify(clears)
    let file
    try {
      file = await open(path, "r")
      const { dev, ino, size, mtimeMs } = await file.stat()
      if (!state || state.id !== id || state.filter !== filter || state.now > now ||
          state.dev !== dev || state.ino !== ino || size < state.size ||
          (size === state.size && mtimeMs !== state.mtimeMs) ||
          (size > state.size && await checkpoint(file, state.offset) !== state.checkpoint)) {
        state = { id, filter, dev, ino, offset: 0, last: new Map(), history: new Map(), recent: [] }
      }
      const changed = state.size !== size
      if (changed) await appendRows(file, state, size, clears, now)
      Object.assign(state, { size, mtimeMs, now })
      if (changed || now >= state.nextChange) state.summary = summarize(state, now)
      return state.summary
    } catch (error) {
      state = undefined
      if (error.code === "ENOENT") return new Map()
      throw error
    } finally {
      await file?.close()
    }
  }

  // Concurrent page refreshes must not consume the same bytes twice.
  return (id, settings, now = Date.now()) => {
    const result = previous.then(() => read(id, settings, now))
    previous = result.catch(() => {})
    return result
  }
}
