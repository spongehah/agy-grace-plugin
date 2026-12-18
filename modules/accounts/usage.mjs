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
function archive(account, row) {
  account.history ??= emptyBucket("all")
  add(account.history, row)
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
  let account = state.accounts.get(user)
  if (!account) {
    account = { last: -Infinity, recent: [], nextChange: Infinity }
    state.accounts.set(user, account)
  }
  // Bound the recent history of busy accounts even if their page stays hidden.
  if (now >= account.nextChange) advance(account, now)
  account.buckets = undefined
  if (at <= now) account.last = Math.max(account.last, at)

  // A failed attempt handed to a fallback can still incur token charges.
  const canceled = row.status === 499 && (row.err_type === "agent_canceled" || row.err === "the agent canceled the request")
  const failed = row.status >= 400 || !!row.err
  const entry = {
    at, calls: row.handed_on ? 0 : 1,
    success: !row.handed_on && !failed ? 1 : 0,
    errors: !row.handed_on && failed && !canceled ? 1 : 0,
    input: tokens(row.in), output: tokens(row.out), cacheRead: tokens(row.cache_read),
  }
  if (at < now - retention) archive(account, entry)
  else {
    account.recent.push(entry)
    account.nextChange = Math.min(account.nextChange, at > now ? at : at + retention + 1)
  }
}

// The reader can switch from sorting a large set to displaying a single page.
// Keep each user's index current independently, including time spent off page.
function advance(account, now) {
  account.buckets = undefined
  account.nextChange = Infinity
  account.recent = account.recent.filter(row => {
    if (row.at <= now) account.last = Math.max(account.last, row.at)
    if (row.at < now - retention) {
      archive(account, row)
      return false
    }
    account.nextChange = Math.min(account.nextChange, row.at > now ? row.at : row.at + retention + 1)
    return true
  })
}

// Compute only missing periods, in one pass over this account's recent calls.
function windows(account, now, requested) {
  if (!requested.length) return []
  const buckets = account.buckets ??= new Map()
  const missing = requested.filter(hours => !buckets.has(hours)).map(emptyBucket)
  if (missing.length) {
    for (const bucket of missing) {
      if (bucket.hours === "all" && account.history) add(bucket, account.history)
      buckets.set(bucket.hours, bucket)
    }
    for (const row of account.recent) {
      if (row.at > now) continue
      for (const bucket of missing) {
        if (bucket.hours !== "all") {
          const end = row.at + bucket.hours * hour
          if (end < now) continue
          account.nextChange = Math.min(account.nextChange, end + 1)
        }
        add(bucket, row)
      }
    }
  }
  return requested.map(hours => buckets.get(hours))
}

function summarize(state, now, scope) {
  const result = new Map()
  let requested = periods
  if (scope?.sort === "last") requested = []
  else if (scope?.sort) requested = periods.filter(hours => String(hours) === String(scope.period ?? 24))
  for (const user of scope?.keys ?? state.accounts.keys()) {
    const account = state.accounts.get(user)
    if (!account) continue
    if (now >= account.nextChange) advance(account, now)
    if (!Number.isFinite(account.last)) continue
    result.set(user, { lastUsed: new Date(account.last).toISOString(), usage: windows(account, now, requested) })
  }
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

  async function read(id, settings, now, scope) {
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
        state = { id, filter, dev, ino, offset: 0, accounts: new Map() }
      }
      const changed = state.size !== size
      if (changed) await appendRows(file, state, size, clears, now)
      Object.assign(state, { size, mtimeMs, now })
      return summarize(state, now, scope)
    } catch (error) {
      state = undefined
      if (error.code === "ENOENT") return new Map()
      throw error
    } finally {
      await file?.close()
    }
  }

  // Concurrent page refreshes must not consume the same bytes twice.
  return (id, settings, now = Date.now(), scope) => {
    const result = previous.then(() => read(id, settings, now, scope))
    previous = result.catch(() => {})
    return result
  }
}
