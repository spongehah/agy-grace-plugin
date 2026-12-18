import { randomUUID } from "node:crypto"
import { problem } from "../../core/gateway.mjs"

// Workers dispatched together can share a file read. Detach the group before
// starting I/O so a later gateway response never sees an older snapshot.
export function groupedRead(load) {
  let pending
  return () => pending ??= new Promise(resolve => setTimeout(resolve, 0)).then(() => {
    pending = null
    return load()
  })
}

function positive(value, fallback) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

function mark(batch, item, outcome) {
  batch.counts[item.outcome]--
  item.outcome = outcome
  batch.counts[outcome]++
}

// Polling the results only touches the current detail page and visible accounts.
function pageOf(job, query = {}, hideInMs) {
  const { items, byId, counts, updated, ...meta } = job
  const pageSize = Math.min(1000, positive(query.pageSize, 20))
  const rows = String(query.updated) === "1" ? updated ?? items.filter(i => i.outcome === "updated") : items
  const total = rows.length
  const page = Math.min(positive(query.page, 1), Math.ceil(total / pageSize) || 1)
  const offset = (page - 1) * pageSize
  const visible = String(query.visible ?? "").split(",", 1000).filter(id => byId.has(id))
  const outcomes = Object.fromEntries(visible.map(id => [id, byId.get(id).outcome]))
  return { ...meta, hideInMs, total, page, pageSize, counts: { ...counts }, outcomes,
    items: rows.slice(offset, offset + pageSize).map(item => ({ ...item })) }
}

export function quotaRefresh(resolve, read, now = Date.now) {
  const reserved = new Set()
  let job, hideAt
  function status(query) {
    // Use the server's remaining time so reopening the page cannot restart
    // the countdown, even when the browser's clock differs from the host.
    const hideInMs = job && !job.running ? hideAt - now() : undefined
    if (hideInMs !== undefined && hideInMs <= 0) job = null
    return { job: job ? pageOf(job, query, hideInMs) : null }
  }
  const conflict = () => problem("所选账号正在刷新，请稍后重试", 409)

  async function refresh({ id }) {
    if (reserved.has(id)) throw conflict()
    reserved.add(id)
    try {
      const { provider, logins } = await resolve([id])
      return await read(provider, logins[0])
    } finally { reserved.delete(id) }
  }

  // The job belongs to this plugin process, independent of the submitting
  // frame. Retain only the most recent batch, with no raw login records.
  async function refreshbatch(body, query) {
    if (!body) return status(query)
    if (job?.running) throw problem("已有批量刷新任务正在进行", 409)
    const { ids } = body
    if (!Array.isArray(ids) || !ids.length) throw problem("请选择账号")
    const { concurrency: requested = ids.length } = body
    if (!Number.isSafeInteger(requested) || requested < 1) throw problem("并发数须为正整数")
    const concurrency = Math.min(requested, ids.length)
    const { provider, logins } = await resolve(ids)
    // Another tab may have started a refresh during the asynchronous lookup.
    if (job?.running || ids.some(id => reserved.has(id))) throw conflict()
    const items = logins.map(({ id, user }) => ({ id, user, outcome: "queued" }))
    const counts = { updated: 0, unchanged: 0, failed: 0, skipped: 0, queued: items.length, running: 0 }
    const byId = new Map(items.map(item => [item.id, item]))
    const batch = { id: randomUUID(), running: true, stopping: false, concurrency, items, counts, byId }
    job = batch
    for (const id of ids) reserved.add(id)
    let cursor = 0
    async function worker() {
      while (!batch.stopping && cursor < items.length) {
        const index = cursor++
        const item = items[index]
        mark(batch, item, "running")
        try {
          // The first wave was resolved just above. Recheck queued accounts
          // before dispatch in case a slot was removed or reassigned.
          const login = logins[index]
          if (index >= concurrency) {
            const current = await resolve([item.id])
            if (current.provider !== provider || current.logins[0].key !== login.key || current.logins[0].home !== login.home) {
              throw problem("账号已变化，请刷新列表后重试", 409)
            }
          }
          mark(batch, item, (await read(provider, login)).outcome)
        } catch (error) {
          mark(batch, item, "failed")
          item.error = error?.status === 409 ? "账号已变化，请刷新列表后重试" : "额度读取失败，请检查网关和账号状态"
        } finally { reserved.delete(item.id) }
      }
    }
    void Promise.all(Array.from({ length: concurrency }, worker)).then(() => {
      batch.running = batch.stopping = false
      batch.updated = items.filter(item => item.outcome === "updated")
      hideAt = now() + 5 * 60_000
    })
    return status(query)
  }

  async function stoprefresh({ id }, query) {
    if (!job || id !== job.id) throw problem("刷新任务已变化，请重新查看", 409)
    if (job.running) {
      job.stopping = true
      for (const item of job.items) {
        if (item.outcome !== "queued") continue
        mark(job, item, "skipped")
        reserved.delete(item.id)
      }
    }
    return status(query)
  }

  async function dismissrefresh({ id }, query) {
    // A stale tab must never dismiss a newer batch or stop a running one.
    if (!job || job.id !== id || job.running) throw problem("请确认当前刷新任务已结束", 409)
    job = null
    return status(query)
  }
  return { refresh, refreshbatch, stoprefresh, dismissrefresh }
}
