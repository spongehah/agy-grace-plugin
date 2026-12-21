import { problem, readPrivate, writePrivate } from "./gateway.mjs"

const filename = "queue.json"
const validLimit = n => Number.isSafeInteger(n) && n >= 0
const validTimeout = n => Number.isInteger(n) && n >= 1 && n <= 86400
export const disconnected = () => problem("客户端已断开，本次文件导入未执行", 499)

// Both listeners share the same request slots. agy-cli applies its own
// account-level bound across all batches that reach Web.
export function createImportQueue(directory, concurrency) {
  const waiting = []
  const active = new Set()
  let running = 0, locked = false, timer, limit = 40, timeout = 300
  const busy = () => locked || running > 0
  const available = () => !locked && running < concurrency
  const ready = readPrivate(directory, filename).then(raw => {
    if (!raw) return
    try {
      const saved = JSON.parse(raw)
      if (validLimit(saved.queue_limit)) limit = saved.queue_limit
      if (validTimeout(saved.queue_timeout_seconds)) timeout = saved.queue_timeout_seconds
    } catch { /* Keep the bounded default for an unreadable setting. */ }
  })

  async function settings(body) {
    await ready
    if (body) {
      const { queue_limit, queue_timeout_seconds = timeout } = body
      if (!validLimit(queue_limit)) throw problem("文件导入等待上限必须是大于或等于 0 的整数")
      if (!validTimeout(queue_timeout_seconds)) throw problem("最长等待时间必须是 1 到 86400 之间的整数秒")
      await writePrivate(directory, filename, JSON.stringify({ queue_limit, queue_timeout_seconds }))
      // Lowering the limit only affects new arrivals.
      limit = queue_limit
      timeout = queue_timeout_seconds
      drain()
    }
    return { queue_limit: limit, queue_timeout_seconds: timeout, queue_waiting: waiting.length }
  }

  function take(index = 0) {
    const [next] = waiting.splice(index, 1)
    next.signal.removeEventListener("abort", next.abort)
    return next
  }

  // Only the head can expire first. Retain each arrival time across live
  // timeout changes; the active Web write has its own independent deadline.
  function drain() {
    clearTimeout(timer)
    const now = Date.now()
    while (waiting.length && waiting[0].since + timeout * 1000 <= now) {
      const error = problem("文件导入排队已超时（等待上限 " + timeout + " 秒）。本次请求已出队，未执行导入，请稍后重试。", 504)
      take().reject(Object.assign(error, { code: "import_queue_timeout", queue_timeout_seconds: timeout }))
    }
    if (!waiting.length) return active
    // Preserve order for overlapping identities, while letting independent
    // requests use a free slot even when an earlier request is blocked.
    const blocked = available() ? new Set(active) : active
    for (let i = 0; i < waiting.length && available();) {
      const entry = waiting[i]
      const conflict = entry.keys.some(key => blocked.has(key))
      for (const key of entry.keys) blocked.add(key)
      if (conflict) { i++; continue }
      take(i)
      run(entry.keys, entry.task).then(entry.resolve, entry.reject)
    }
    if (waiting.length) {
      const expires = waiting[0].since + timeout * 1000
      timer = setTimeout(drain, Math.max(1, expires - now))
    }
    return blocked
  }

  async function run(keys, task) {
    running++
    for (const key of keys) active.add(key)
    try { return await task() }
    finally {
      for (const key of keys) active.delete(key)
      running--
      drain()
    }
  }

  async function exclusive(task) {
    if (busy()) throw problem("正在导入账号或更新对外 API 配置，请稍后重试。", 409)
    locked = true
    try { return await task() }
    finally {
      locked = false
      drain()
    }
  }

  async function submit(keys, signal, task, onWait) {
    await ready
    if (signal.aborted) throw disconnected()
    const blocked = waiting.length ? drain() : active
    if (available() && !keys.some(key => blocked.has(key))) return run(keys, task)
    if (waiting.length >= limit) {
      const reason = limit === 0 ? "当前正在处理其他操作，已关闭文件导入排队" : "文件导入等待队列已满"
      const error = problem(reason + "（当前等待 " + waiting.length + " 个，上限 " + limit + " 个）。本次请求未入队，也未执行导入，请稍后重试。", 409)
      throw Object.assign(error, { code: "import_queue_full", queue_limit: limit, queue_waiting: waiting.length })
    }
    onWait()
    return new Promise((resolve, reject) => {
      const entry = { keys, signal, task, resolve, reject, since: Date.now() }
      entry.abort = () => {
        const index = waiting.indexOf(entry)
        if (index < 0) return
        waiting.splice(index, 1)
        reject(disconnected())
        drain()
      }
      waiting.push(entry)
      signal.addEventListener("abort", entry.abort, { once: true })
      drain()
    })
  }
  return { settings, submit, exclusive, busy, inUse: () => busy() || waiting.length > 0 }
}
