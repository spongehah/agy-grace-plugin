import { randomUUID } from "node:crypto"
import { problem } from "../../core/gateway.mjs"
import { diagnostic } from "../../core/diagnostic.mjs"
import { disconnected } from "../../core/import-queue.mjs"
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
// A second OAuth authorization would cancel the first inside agy itself.
export function createAccountAPI(enrollment, web, webKey) {
  let flow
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

  function active() {
    if (flow && Date.now() >= flow.expires) flow = null
    return flow && !flow.final
  }

  async function discard() {
    if (active()) await web.cancel(flow.native).catch(() => {})
    flow = null
  }

  async function status() {
    try { return await upstream(flow.ctx, () => web.status(flow.native), [flow.native]) }
    catch (error) {
      // Web restarts and logins started outside Grace can invalidate the flow.
      if (error.status === 404) flow = null
      throw error
    }
  }

  async function bindings(ctx, users, oauth) {
    if (!users.length) return new Map()
    // Magpie has already committed the login. A failed bind must not prompt
    // an automatic replay of the login or a rollback of credentials.
    try { return await enrollment.bind(ctx, users, oauth) }
    catch { return new Map() }
  }

  async function report(state, submitted, callbackError) {
    if (!state || state.id !== flow.native || (state.agent && state.agent !== flow.ctx.provider)) {
      throw problem("登录状态与发起的会话不符", 502)
    }
    const out = { session_id: flow.id, status: state.state, proxy_id: flow.ctx.proxyId }
    if (state.state === "waiting" || state.state === "installing") {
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
      out.proxy_id = flow.ctx.proxyId
      const account = bound.get(user.toLowerCase())
      out.proxy_bound = account?.proxy_bound === true
      if (account) Object.assign(out, { user, account_id: account.id })
      if (!out.proxy_bound) {
        const detail = reason(flow.ctx, state, [flow.native, submitted])
        out.error = "账号已录入，未能确认代理绑定" + (detail ? " · " + detail : "，请在插件中核对")
      }
    } else if (state.state === "failed") {
      out.error = reason(flow.ctx, state, [flow.native, submitted]) || callbackError || "登录失败，请核对 agy-cli 状态或重新授权"
    } else if (state.state !== "canceled") throw problem("无法识别登录状态", 502)
    flow.final = out
    flow.ctx = null
    flow.expires = Date.now() + flowLifetime
    return out
  }

  async function start(body) {
    if (active()) throw problem("已有 agy-cli 登录等待完成，请先完成或取消", 409)
    const ctx = await enrollment.prepare(proxyChoice(body), true)
    const state = await upstream(ctx, () => web.start(ctx.choice))
    if (!state?.id) throw problem(reason(ctx, state) || "未取得登录会话", 502)
    flow = { id: randomUUID(), native: state.id, ctx, expires: Date.now() + flowLifetime }
    try { return await report(state) }
    catch (error) {
      await discard()
      throw error
    }
  }

  async function session(id, action, body) {
    active()
    if (!flow || id !== flow.id) throw notFound()
    if (flow.final) return flow.final
    if (action === "cancel") {
      await upstream(flow.ctx, () => web.cancel(flow.native), [flow.native])
    } else if (action === "callback") {
      const raw = body.code ?? body.url
      if (typeof raw !== "string" || !raw.trim() || /[\r\n\0]/.test(raw.trim()) ||
          Buffer.byteLength(JSON.stringify({ url: raw })) > 16384) throw problem("请提交单行授权码或回调地址")
      const before = await report(await status())
      if (before.status === "installing") throw problem("agy-cli 仍在安装，请稍后提交", 409)
      if (before.status !== "waiting") return before
      if (!before.auth_url) throw problem("授权链接尚未生成，请稍后提交", 409)
      await enrollment.check(flow.ctx)
      try { await upstream(flow.ctx, () => web.callback(flow.native, raw.trim()), [flow.native, raw.trim()]) }
      catch (error) {
        // A refused code can both fail the HTTP call and finish the flow.
        const current = await status()
        if (current.state === "waiting") throw error
        return report(current, raw.trim(), error.status ? error.message : undefined)
      }
      return report(await status(), raw.trim())
    }
    return report(await status())
  }

  function planImport(body) {
    const proxy = proxyChoice(body)
    const secrets = []
    const records = importRecords(body.files, secrets)
    return { proxy, records, secrets }
  }

  async function importAccounts({ proxy, records, secrets }, signal, localOnly) {
    const ctx = await enrollment.prepare(proxy)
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
    if (files.length && localOnly) return null
    if (files.length && active()) throw problem("请先完成或取消正在进行的授权", 409)
    checkSize(files)
    // The native import endpoint rejects proxy overrides for plugin accounts.
    const rows = files.length ? await upstream(ctx, () => web.importFiles(ctx.provider, files), secrets) : []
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
    // Binding and identity are independent. On conflict, re-read once and
    // only report the same account, never a replacement under that email.
    const confirmed = new Map()
    if (users.some(user => !bound.get(user.toLowerCase())?.proxy_bound)) {
      const accounts = await enrollment.identities().catch(() => [])
      for (const { user, id } of accounts) {
        const key = user.toLowerCase()
        const expected = ctx.before.get(key)?.id ?? bound.get(key)?.id
        if (!expected || expected === id) confirmed.set(key, { user, account_id: id })
      }
    }
    const results = imported.map(({ status, user, error }) => {
      if (status === "failed") return { status, proxy_bound: false, error }
      const key = user.toLowerCase()
      const account = bound.get(key)
      if (account?.proxy_bound) return { status, user, account_id: account.id, proxy_bound: true }
      return { status, ...confirmed.get(key), proxy_bound: false,
        error: status === "exists" ? "账号已存在，未能确认代理绑定，请核对" : "已导入，未能确认代理绑定，请核对" }
    })
    return { provider: ctx.provider, proxy_id: ctx.proxyId, verification_proxy: files.length ? "provider_default" : "skipped", results }
  }

  async function handle(req, path) {
    if (req.method === "GET" && path === "/proxies") return enrollment.proxies(listQuery(req, ["q", "proxy_id"]))
    if (req.method === "GET" && path === "/accounts") return enrollment.accounts(listQuery(req, ["user", "account_id", "pin"]), web)
    if (req.method === "POST" && path === "/oauth/start") return start(await readBody(req))
    const match = /^\/oauth\/([a-zA-Z0-9_-]+)(?:\/(callback|cancel))?$/.exec(path)
    if (!match || req.method !== (match[2] ? "POST" : "GET")) throw notFound()
    return session(match[1], match[2], match[2] === "callback" ? await readBody(req) : null)
  }
  return { handle, active, discard, planImport, importAccounts, authorizationUntil: () => active() ? flow.expires : 0 }
}
