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

export function quotaRefresh(resolve, read, now = Date.now) {
  const reserved = new Set()
  let job, hideAt
  function status() {
    // Use the server's remaining time so reopening the page cannot restart
    // the countdown, even when the browser's clock differs from the host.
    const hideInMs = job && !job.running ? hideAt - now() : undefined
    if (hideInMs !== undefined && hideInMs <= 0) job = null
    return { job: job ? { ...job, hideInMs, items: job.items.map(item => ({ ...item })) } : null }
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
  async function refreshbatch(body) {
    if (!body) return status()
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
    const batch = { id: randomUUID(), running: true, stopping: false, concurrency, items }
    job = batch
    for (const id of ids) reserved.add(id)
    let cursor = 0
    async function worker() {
      while (!batch.stopping && cursor < items.length) {
        const index = cursor++
        const item = items[index]
        item.outcome = "running"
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
          item.outcome = (await read(provider, login)).outcome
        } catch (error) {
          item.outcome = "failed"
          item.error = error?.status === 409 ? "账号已变化，请刷新列表后重试" : "额度读取失败，请检查网关和账号状态"
        } finally { reserved.delete(item.id) }
      }
    }
    void Promise.all(Array.from({ length: concurrency }, worker)).then(() => {
      batch.running = batch.stopping = false
      hideAt = now() + 5 * 60_000
    })
    return status()
  }

  async function stoprefresh({ id }) {
    if (!job || id !== job.id) throw problem("刷新任务已变化，请重新查看", 409)
    if (job.running) {
      job.stopping = true
      for (const item of job.items) {
        if (item.outcome !== "queued") continue
        item.outcome = "skipped"
        reserved.delete(item.id)
      }
    }
    return status()
  }

  async function dismissrefresh({ id }) {
    // A stale tab must never dismiss a newer batch or stop a running one.
    if (!job || job.id !== id || job.running) throw problem("请确认当前刷新任务已结束", 409)
    job = null
    return status()
  }
  return { refresh, refreshbatch, stoprefresh, dismissrefresh }
}
