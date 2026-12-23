import { randomUUID } from "node:crypto"
import { problem } from "../../core/gateway.mjs"
import { diagnostic } from "../../core/diagnostic.mjs"
import { disconnected } from "../../core/import-queue.mjs"
import { proxyNameReservation } from "../proxies/service.mjs"
import { checkSize, importRecords } from "./files.mjs"

const flowLifetime = 10 * 60_000
const notFound = () => problem("接口或登录会话不存在", 404)

export async function readBody(req) {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw problem("请使用 application/json", 415)
  }
  const value = await req.json().catch(() => null)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw problem("请求体必须是 JSON 对象")
  return value
}

function listQuery(req, filters) {
  const query = {}
  for (const [key, raw] of new URL(req.url).searchParams) {
    const value = raw.trim()
    if (!value || Object.hasOwn(query, key)) throw problem("查询参数不能为空或重复")
    if (key === "page" || key === "pageSize") {
      const n = Number(value)
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw problem("page 和 pageSize 必须是正整数")
      query[key] = key === "pageSize" ? Math.min(n, 1000) : n
    } else if (filters.includes(key)) {
      if (filters.some(filter => Object.hasOwn(query, filter))) throw problem(filters.join("、") + " 只能指定一个")
      query[key] = value
    } else throw problem("仅支持 " + filters.join("、") + "、page 和 pageSize 查询参数")
  }
  return query
}

function proxyChoice(body) {
  if (Object.hasOwn(body, "proxy")) {
    if (Object.hasOwn(body, "proxy_id")) throw problem("proxy 和 proxy_id 只能指定一个")
    const proxy = body.proxy
    if (!proxy || typeof proxy !== "object" || Array.isArray(proxy)) throw problem("proxy 必须是代理对象")
    if (proxy.protocal !== undefined && proxy.protocol !== undefined && proxy.protocal !== proxy.protocol) {
      throw problem("protocol 和 protocal 不一致")
    }
    return { ...proxy, protocol: proxy.protocol ?? proxy.protocal }
  }
  if (typeof body.proxy_id !== "string" || !body.proxy_id.trim()) throw problem("请指定 proxy_id 或 proxy")
  return body.proxy_id.trim()
}

// Use an opaque Grace session ID, never a caller-supplied Magpie flow ID.
export function createAccountAPI(enrollment, web, webKey, maxFlows) {
  const flows = new Map()
  const reservedNames = new Set()
  let starting = 0

  // HTTP errors, terminal OAuth states and individual file failures use the
  // same credential filter. Never retain the submitted files in a session.
  async function upstream(ctx, request, secrets = []) {
    try { return await request() }
    catch (error) {
      if (!error?.status) throw error
      const text = reason(ctx, { error: error.message }, secrets)
      throw problem(text || "上游请求失败，请核实操作结果", error.status)
    }
  }

  function reason(ctx, source, secrets = []) {
    return diagnostic(source, [webKey, source?.user, ...secrets], ctx.maskProxy)
  }

  function pending() {
    const result = []
    for (const flow of flows.values()) {
      if (!flow.busy && Date.now() >= flow.expires) remove(flow)
      else if (!flow.final) result.push(flow)
    }
    return result
  }

  function remove(flow) {
    clearTimeout(flow.timer)
    flow.ctx?.reservation?.release()
    flows.delete(flow.id)
  }

  // Keep terminal replies for idempotent reads without retaining credentials.
  function expireLater(flow) {
    clearTimeout(flow.timer)
    flow.expires = Date.now() + flowLifetime
    flow.timer = setTimeout(() => {
      if (!flow.busy) remove(flow)
    }, flowLifetime)
    flow.timer.unref?.()
  }

  async function discard() {
    const waiting = pending()
    for (const flow of flows.values()) remove(flow)
    await Promise.allSettled(waiting.map(flow => web.cancel(flow.native)))
  }

  async function status(flow) {
    return upstream(flow.ctx, () => web.status(flow.native), [flow.native])
  }

  async function bindings(ctx, users, oauth) {
    if (!users.length) return new Map()
    // Magpie has already committed the login. A failed bind must not prompt
    // an automatic replay of the login or a rollback of credentials.
    const bound = await enrollment.bind(ctx, users, oauth).catch(() => new Map())
    // A conflict can leave a confirmed login using a different proxy.
    const missing = new Set(users.map(user => user.toLowerCase()).filter(key => !bound.has(key)))
    if (missing.size) {
      const accounts = await enrollment.identities(ctx, missing).catch(() => [])
      for (const account of accounts) bound.set(account.user.toLowerCase(), { ...account, proxy_bound: false })
    }
    return bound
  }

  function accountResult(account) {
    if (!account) return { plan: "", proxy_id: null, proxy_name: null, proxy_bound: false }
    const { id, user, plan, proxy_id, proxy_name, proxy_bound } = account
    return { account_id: id, user, plan, proxy_id, proxy_name, proxy_bound }
  }

  async function report(flow, state, submitted, callbackError) {
    if (!state || state.id !== flow.native || (state.agent && state.agent !== flow.ctx.provider)) {
      throw problem("登录状态与发起的会话不符", 502)
    }
    const out = { session_id: flow.id, status: state.state, proxy_id: flow.ctx.proxyId, proxy_name: flow.ctx.proxyName ?? null }
    if (state.state === "waiting" || state.state === "installing") {
      flow.installing = state.state === "installing"
      if (state.url) {
        let url
        try { url = new URL(state.url) } catch { throw problem("授权链接无效", 502) }
        if (url.origin !== "https://accounts.google.com" || url.username || url.password) {
          throw problem("授权链接域名不符合预期", 502)
        }
        out.auth_url = state.url
      }
      return out
    }
    if (state.state === "done") {
      const user = typeof state.user === "string" ? state.user.trim() : ""
      const bound = await bindings(flow.ctx, user ? [user] : [], true)
      const account = accountResult(bound.get(user.toLowerCase()))
      const [pinned] = await enrollment.withPlansAndPins(flow.ctx.provider, [account])
      Object.assign(out, pinned)
      if (!out.proxy_bound) {
        const detail = reason(flow.ctx, state, [flow.native, submitted])
        out.error = "账号已录入，未能确认代理绑定" + (detail ? " · " + detail : "，请在插件中核对")
      }
    } else if (state.state === "failed") {
      out.error = reason(flow.ctx, state, [flow.native, submitted]) || callbackError || "登录失败，请核对 agy-cli 状态或重新授权"
    } else if (state.state !== "canceled") throw problem("无法识别登录状态", 502)
    flow.final = out
    flow.ctx.reservation?.release()
    flow.ctx = null
    expireLater(flow)
    return out
  }

  async function start(body) {
    const waiting = pending()
    if (waiting.some(flow => flow.installing)) throw problem("agy-cli 仍在安装，请稍后再发起登录", 409)
    if (starting + waiting.length >= maxFlows) throw problem("已有 " + maxFlows + " 个授权正在进行，请先完成或取消其中一个", 409)
    // Reserve before the first await so simultaneous starts share the limit.
    starting++
    const reservation = proxyNameReservation(reservedNames)
    let flow
    try {
      const ctx = await enrollment.prepare(proxyChoice(body), true, reservation)
      await web.verifyEnrollment()
      const state = await upstream(ctx, () => web.start(ctx.choice))
      if (!state?.id) throw problem(reason(ctx, state) || "未取得登录会话", 502)
      flow = { id: randomUUID(), native: state.id, ctx }
      const result = await report(flow, state)
      if (!flow.final) expireLater(flow)
      flows.set(flow.id, flow)
      return result
    } catch (error) {
      reservation.release()
      if (flow) await web.cancel(flow.native).catch(() => {})
      throw error
    } finally { starting-- }
  }

  async function session(id, action, body) {
    const flow = flows.get(id)
    if (!flow) throw notFound()
    if (flow.busy) throw problem("该登录会话正在处理中，请稍后查询状态", 409)
    if (Date.now() >= flow.expires) {
      remove(flow)
      throw notFound()
    }
    if (flow.final) return flow.final
    flow.busy = true
    try { return await advance(flow, action, body) }
    catch (error) {
      if (error.status === 404) remove(flow)
      throw error
    } finally {
      flow.busy = false
      if (Date.now() >= flow.expires) remove(flow)
    }
  }

  async function advance(flow, action, body) {
    if (action === "cancel") {
      await upstream(flow.ctx, () => web.cancel(flow.native), [flow.native])
    } else if (action === "callback") {
      const raw = body.code ?? body.url
      if (typeof raw !== "string" || !raw.trim() || /[\r\n\0]/.test(raw.trim()) ||
          Buffer.byteLength(JSON.stringify({ url: raw })) > 16384) throw problem("请提交单行授权码或回调地址")
      const before = await report(flow, await status(flow))
      if (before.status === "installing") throw problem("agy-cli 仍在安装，请稍后提交", 409)
      if (before.status !== "waiting") return before
      if (!before.auth_url) throw problem("授权链接尚未生成，请稍后提交", 409)
      await enrollment.check(flow.ctx)
      try { await upstream(flow.ctx, () => web.callback(flow.native, raw.trim()), [flow.native, raw.trim()]) }
      catch (error) {
        // A refused code can both fail the HTTP call and finish the flow.
        const current = await status(flow)
        if (current.state === "waiting") throw error
        return report(flow, current, raw.trim(), error.status ? error.message : undefined)
      }
      return report(flow, await status(flow), raw.trim())
    }
    return report(flow, await status(flow))
  }

  function planImport(body) {
    const proxy = proxyChoice(body)
    const secrets = []
    const { records, keys } = importRecords(body.files, secrets)
    return { proxy, records, secrets, keys, reservation: proxyNameReservation(reservedNames) }
  }

  async function importAccounts(plan, signal, localOnly, runCurl) {
    const { proxy, records, secrets, reservation } = plan
    const ctx = await enrollment.prepare(proxy, false, reservation)
    // A named route may have been edited while the request waited.
    if (plan.proxyFingerprint && plan.proxyFingerprint !== ctx.fingerprint) {
      throw problem("代理已变更，请核对后重新提交", 409)
    }
    const files = []
    const local = records.map(record => {
      const login = record.key && ctx.before.get(record.key)
      // If a previously matched login disappeared while queued, don't send
      // its credentials upstream or redirect its binding to a replacement.
      if (record.matched && login?.id !== record.matched) throw problem("已匹配的账号发生变化，请核对后重新提交", 409)
      if (login) {
        record.matched = login.id
        return { status: "exists", user: login.user }
      }
      files.push(record.text)
      return null
    })
    // Stop before dispatch, but always reconcile an import once submitted.
    if (signal.aborted) throw disconnected()
    if (files.length && localOnly) {
      // Only the preflight may retry, never the Web import.
      if (ctx.probe) {
        const available = await ctx.probe(signal, runCurl)
        if (signal.aborted) throw disconnected()
        if (!available) throw problem("代理" + (proxy.name ?? ctx.proxyName) + "不可用")
        if (typeof proxy === "string") plan.proxyFingerprint = ctx.fingerprint
      }
      return null
    }
    // One batch, one explicit verification route. Never retry without it.
    checkSize(files, ctx.choice, ctx.provider)
    if (files.length) {
      await web.verifyEnrollment()
      if (signal.aborted) throw disconnected()
    }
    const rows = files.length ? await upstream(ctx, () => web.importFiles(ctx.provider, files, ctx.choice), secrets) : []
    const remote = rows.map(row => {
      const status = ["added", "updated", "exists"].includes(row?.status) ? row.status : "failed"
      if (status === "failed") return { status, user: "", error: reason(ctx, row, secrets) || "账号导入失败" }
      return { status, user: typeof row.user === "string" ? row.user.trim() : "" }
    })
    // A host can coalesce results. Never infer a remote identity from an
    // input position; preserve order only when the counts agree.
    let index = 0
    const imported = remote.length === files.length ? local.map(row => row ?? remote[index++]) : local.filter(Boolean).concat(remote)
    const users = imported.map(row => row.user).filter(Boolean)
    const bound = await bindings(ctx, users, false)
    const results = imported.map(({ status, user, error }) => {
      const account = accountResult(bound.get(user.toLowerCase()))
      if (status === "failed") return { status, ...account, error }
      if (account.proxy_bound) return { status, ...account }
      return { status, ...account,
        error: status === "exists" ? "账号已存在，未能确认代理绑定，请核对" : "已导入，未能确认代理绑定，请核对" }
    })
    return { provider: ctx.provider, proxy_id: ctx.proxyId, proxy_name: ctx.proxyName ?? null,
      verification_proxy: files.length ? "requested" : "skipped", results }
  }

  async function handle(req, path) {
    if (req.method === "GET" && path === "/proxies") return enrollment.proxies(listQuery(req, ["q", "proxy_id"]))
    if (req.method === "GET" && path === "/accounts") return enrollment.accounts(listQuery(req, ["user", "account_id", "pin"]), web)
    if (req.method === "POST" && path === "/accounts/refresh") {
      const body = await readBody(req)
      if (Object.keys(body).length !== 1 || typeof body.account_id !== "string" || !body.account_id.trim()) {
        throw problem("请仅提交一个非空字符串 account_id")
      }
      return enrollment.refreshAccount(body.account_id.trim())
    }
    if (req.method === "POST" && path === "/oauth/start") return start(await readBody(req))
    const match = /^\/oauth\/([a-zA-Z0-9_-]+)(?:\/(callback|cancel))?$/.exec(path)
    if (!match || req.method !== (match[2] ? "POST" : "GET")) throw notFound()
    return session(match[1], match[2], match[2] === "callback" ? await readBody(req) : null)
  }
  return { handle, discard, planImport, importAccounts, active: () => starting > 0 || pending().length > 0 }
}
