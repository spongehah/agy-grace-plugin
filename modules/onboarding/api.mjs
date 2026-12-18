import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { problem, readPrivate, writePrivate } from "../../core/gateway.mjs"
import { createWebClient, normalizeWebURL } from "../../core/web.mjs"
import { importTexts } from "./files.mjs"

const filename = "onboarding.json"
const defaultURL = "http://127.0.0.1:3430"
const keyPattern = /^[a-zA-Z0-9_-]{32,128}$/
const hash = key => createHash("sha256").update(key).digest("hex")
const root = "/v1/agy"
const flowLifetime = 10 * 60_000
const notFound = () => problem("接口或登录会话不存在", 404)
const unauthorized = () => problem("录入 API 未启用或密钥无效", 401)
const json = (value, status = 200) => Response.json(value, { status, headers: {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
} })

async function readBody(req) {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw problem("请使用 application/json", 415)
  }
  const value = await req.json().catch(() => null)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw problem("请求体必须是 JSON 对象")
  return value
}

function proxyId(body) {
  if (typeof body.proxy_id !== "string" || !body.proxy_id.trim()) throw problem("需要指定 proxy_id")
  return body.proxy_id.trim()
}

// Use an opaque Grace session ID, never a caller-supplied Magpie flow ID.
// A second OAuth authorization would cancel the first inside agy itself.
function operations(enrollment, web) {
  let flow
  function active() {
    if (flow && Date.now() >= flow.expires) flow = null
    return flow && !flow.final
  }

  async function discard() {
    if (active()) await web.cancel(flow.native).catch(() => {})
    flow = null
  }

  async function status() {
    try { return await web.status(flow.native) }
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

  async function report(state) {
    if (!state || state.id !== flow.native || (state.agent && state.agent !== flow.ctx.provider)) {
      throw problem("登录状态与发起的会话不符", 502)
    }
    const out = { session_id: flow.id, status: state.state, proxy_id: flow.proxyId }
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
      const account = bound.get(user.toLowerCase())
      out.proxy_bound = account?.proxy_bound === true
      if (account) Object.assign(out, { user, account_id: account.id })
      if (!out.proxy_bound) out.error = "账号已录入，未能确认代理绑定，请在插件中核对"
    } else if (state.state === "failed") out.error = "登录失败，请核对 agy-cli 状态或重新授权"
    else if (state.state !== "canceled") throw problem("无法识别登录状态", 502)
    flow.final = out
    flow.ctx = null
    flow.expires = Date.now() + flowLifetime
    return out
  }

  async function start(body) {
    if (active()) throw problem("已有 agy-cli 登录等待完成，请先完成或取消", 409)
    const id = proxyId(body)
    const ctx = await enrollment.prepare(id)
    const state = await web.start(ctx.choice)
    if (!state?.id) throw problem("未取得登录会话", 502)
    flow = { id: randomUUID(), native: state.id, ctx, proxyId: id, expires: Date.now() + flowLifetime }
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
      await web.cancel(flow.native)
    } else if (action === "callback") {
      const raw = body.code ?? body.url
      if (typeof raw !== "string" || !raw.trim() || /[\r\n\0]/.test(raw.trim()) ||
          Buffer.byteLength(JSON.stringify({ url: raw })) > 16384) throw problem("请提交单行授权码或回调地址")
      const before = await report(await status())
      if (before.status === "installing") throw problem("agy-cli 仍在安装，请稍后提交", 409)
      if (before.status !== "waiting") return before
      if (!before.auth_url) throw problem("授权链接尚未生成，请稍后提交", 409)
      await enrollment.check(flow.ctx)
      try { await web.callback(flow.native, raw.trim()) }
      catch (error) {
        // A refused code can both fail the HTTP call and finish the flow.
        const current = await status()
        if (current.state === "waiting") throw error
        return report(current)
      }
    }
    return report(await status())
  }

  async function importAccounts(body) {
    if (active()) throw problem("请先完成或取消正在进行的授权", 409)
    const id = proxyId(body)
    const files = importTexts(body.files)
    const ctx = await enrollment.prepare(id)
    // The native import endpoint rejects proxy overrides for plugin accounts.
    const rows = await web.importFiles(ctx.provider, files)
    const imported = rows.map(row => {
      const status = ["added", "updated", "exists"].includes(row?.status) ? row.status : "failed"
      return { status, user: status !== "failed" && typeof row.user === "string" ? row.user.trim() : "" }
    })
    const users = imported.map(row => row.user).filter(Boolean)
    const bound = await bindings(ctx, users, false)
    const results = imported.map(({ status, user }) => {
      const account = bound.get(user.toLowerCase())
      if (status === "failed") return { status, proxy_bound: false, error: "账号导入失败" }
      if (!account?.proxy_bound) return { status, proxy_bound: false, error: "已导入，未能确认代理绑定，请核对" }
      return { status, user, account_id: account.id, proxy_bound: true }
    })
    return { proxy_id: id, verification_proxy: "provider_default", results }
  }
  return { start, session, importAccounts, discard }
}

export function createOnboarding(enrollment, { directory = join(homedir(), ".config/agy-grace-plugin"), port = 3487, webFactory = createWebClient, sessionKey } = {}) {
  let runtime, busy = false
  const endpoint = "http://127.0.0.1:" + port + root

  async function read() {
    const raw = await readPrivate(directory, filename, 8192)
    if (!raw) return null
    try {
      const config = JSON.parse(raw)
      if (/^[0-9a-f]{64}$/.test(config.hash) && config.web_key && config.web_url) return config
    } catch { /* Invalid settings must not grant access. */ }
    return null
  }

  // Configuration is accessible only over the paired plugin UI, not by API key.
  async function configure(body) {
    const stored = await read()
    if (body === undefined) return { enabled: !!stored, web_url: stored?.web_url || defaultURL, endpoint }
    if (busy) throw problem("录入操作进行中，请稍后重试", 409)
    busy = true
    try {
      if (body.enabled === false) {
        await writePrivate(directory, filename, null)
        await runtime?.ops.discard()
        runtime = null
        return { enabled: false }
      }
      if (body.enabled !== true) throw problem("请明确启用或停用录入 API")
      const web_url = normalizeWebURL(body.web_url)
      const web_key = body.web_key || (stored?.web_url === web_url ? stored.web_key : "")
      if (!web_key || typeof web_key !== "string") throw problem("请输入当前地址对应的 Web Key")
      const key = body.api_key
      if (key && (typeof key !== "string" || !keyPattern.test(key))) throw problem("请使用 32–128 位独立的 Grace API Key")
      const digest = key ? hash(key) : stored?.hash
      if (!digest || digest === hash(web_key) || (sessionKey && digest === hash(sessionKey))) throw problem("请设置独立的 Grace API Key")
      const admin = await readPrivate(directory, "admin.key")
      if (admin && hash(admin) === digest) throw problem("请勿复用 Admin Key")
      if (key && stored?.web_key === key) throw problem("请勿复用 Web Key")
      const config = { web_url, web_key, hash: digest }
      const web = webFactory(config)
      await web.verify()
      const encoded = JSON.stringify(config)
      if (Buffer.byteLength(encoded) > 8191) throw problem("配置过长")
      await writePrivate(directory, filename, encoded)
      await runtime?.ops.discard()
      runtime = { fingerprint: hash(encoded), ops: operations(enrollment, web) }
      return { enabled: true, web_url, endpoint }
    } finally { busy = false }
  }

  async function handle(req) {
    try {
      // Only the service-to-service API accepts a Bearer key. No browser CORS.
      // Node's server-side fetch can set Sec-Fetch-Mode alone.
      if (req.headers.has("origin") || req.headers.has("sec-fetch-site") || req.headers.has("sec-fetch-dest")) {
        throw problem("录入接口仅供服务端调用", 403)
      }
      const match = /^Bearer ([a-zA-Z0-9_-]{32,128})$/i.exec(req.headers.get("authorization") || "")
      if (!match) throw unauthorized()
      const config = await read()
      if (!config || !timingSafeEqual(Buffer.from(config.hash), Buffer.from(hash(match[1])))) throw unauthorized()
      const pathname = new URL(req.url).pathname
      if (!pathname.startsWith(root + "/")) throw notFound()
      const path = pathname.slice(root.length)
      if (req.method === "GET" && path === "/proxies") return json({ data: await enrollment.proxies() })
      if (req.method === "GET" && path === "/accounts") return json({ data: await enrollment.accounts() })
      if (busy) throw problem("请等待当前录入操作完成", 409)
      busy = true
      try {
        const fingerprint = hash(JSON.stringify(config))
        if (runtime?.fingerprint !== fingerprint) runtime = { fingerprint, ops: operations(enrollment, webFactory(config)) }
        const { ops } = runtime
        if (req.method === "POST" && path === "/oauth/start") return json(await ops.start(await readBody(req)))
        if (req.method === "POST" && path === "/accounts/import") return json(await ops.importAccounts(await readBody(req)))
        const flow = /^\/oauth\/([a-zA-Z0-9_-]+)(?:\/(callback|cancel))?$/.exec(path)
        if (!flow || req.method !== (flow[2] ? "POST" : "GET")) throw notFound()
        return json(await ops.session(flow[1], flow[2], flow[2] === "callback" ? await readBody(req) : null))
      } finally { busy = false }
    } catch (error) {
      if (error?.status >= 400 && error.status < 600) return json({ error: error.message }, error.status)
      return json({ error: "录入服务异常，请核实结果后重试" }, 500)
    }
  }
  return { configure, handle }
}
