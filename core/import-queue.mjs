import { problem, readPrivate, writePrivate } from "./gateway.mjs"

const filename = "queue.json"
const validLimit = n => Number.isSafeInteger(n) && n >= 0
const validTimeout = n => Number.isInteger(n) && n >= 1 && n <= 86400
export const disconnected = () => problem("客户端已断开，本次文件导入未执行", 499)

// A single writer serves both listeners. Only imports wait for it; OAuth
// callbacks must be able to finish the session blocking the queue.
export function createImportQueue(directory, authorizationUntil) {
  const waiting = []
  let running = false, timer, limit = 10, timeout = 300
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

  function take() {
    const next = waiting.shift()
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
    if (!waiting.length) return
    const until = running ? 0 : authorizationUntil()
    if (!running && !until) {
      const next = take()
      exclusive(next.task).then(next.resolve, next.reject)
    }
    if (waiting.length) {
      const expires = waiting[0].since + timeout * 1000
      const wake = until ? Math.min(until, expires) : expires
      timer = setTimeout(drain, Math.max(1, wake - now))
    }
  }

  async function exclusive(task) {
    if (running) throw problem("当前正在处理另一个录入请求或更新对外 API 配置。本次操作未执行，仅文件导入支持排队，请稍后重试。", 409)
    running = true
    try { return await task() }
    finally {
      running = false
      drain()
    }
  }

  async function submit(signal, task, onWait) {
    await ready
    if (signal.aborted) throw disconnected()
    if (waiting.length) drain()
    if (!running && !waiting.length && !authorizationUntil()) return exclusive(task)
    if (waiting.length >= limit) {
      const reason = limit === 0 ? "当前正在处理其他操作，已关闭文件导入排队" : "文件导入等待队列已满"
      const error = problem(reason + "（当前等待 " + waiting.length + " 个，上限 " + limit + " 个）。本次请求未入队，也未执行导入，请稍后重试。", 409)
      throw Object.assign(error, { code: "import_queue_full", queue_limit: limit, queue_waiting: waiting.length })
    }
    onWait()
    return new Promise((resolve, reject) => {
      const entry = { signal, task, resolve, reject, since: Date.now() }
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
  return { settings, submit, exclusive, busy: () => running, inUse: () => running || waiting.length > 0 }
}
