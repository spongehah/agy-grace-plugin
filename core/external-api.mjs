import { createHash, timingSafeEqual } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { problem, readPrivate, writePrivate } from "./gateway.mjs"
import { createWebClient, normalizeWebURL } from "./web.mjs"
import { createAccountAPI, readBody } from "../modules/onboarding/api.mjs"
import { createImportQueue, disconnected } from "./import-queue.mjs"
import { defaultPort } from "./port.mjs"
import { createListener, listenOptions, validateListener } from "./listener.mjs"

// Preserve existing installations. This file stores the shared Web login
// and external API key digest, never the plain Bearer credential.
const filename = "onboarding.json"
const defaultURL = "http://127.0.0.1:3430"
const keyPattern = /^[a-zA-Z0-9_-]{32,128}$/
const hash = key => createHash("sha256").update(key).digest("hex")
const root = "/v1"
const unauthorized = () => problem("对外 API 未启用或密钥无效", 401)
const json = (value, status = 200) => Response.json(value, { status, headers: {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
} })

// Read once per instance, using the same defaults and validation as agy-cli.
function concurrency(value, fallback) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

export function createExternalAPI(enrollment, { directory = join(homedir(), ".config/agy-grace-plugin"), port = defaultPort, webFactory = createWebClient, runCurl, sessionKey, isCurrent = () => false, env = process.env } = {}) {
  let runtime
  const imports = concurrency(env.AGY_CLI_IMPORT_CONCURRENCY, 4)
  const logins = concurrency(env.AGY_CLI_OAUTH_CONCURRENCY, 8)
  const queue = createImportQueue(directory, imports)
  let configuring = false, activeRequests = 0
  let listenError, retry
  const listener = createListener(handle, isCurrent)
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

  // A previous Magpie host can retain the remote port while draining.
  async function restore(deadline = Date.now() + 11 * 60_000) {
    function later() {
      if (Date.now() < deadline) retry = setTimeout(() => restore(deadline), 1000)
    }
    if (queue.busy()) return later()
    return queue.exclusive(async () => {
      try {
        const stored = await read()
        if (!stored?.listen_host || stored.listen_host === "127.0.0.1" || !await isCurrent()) return
        validateListener(stored, port)
        await listener.replace(stored)
        listenError = undefined
      } catch (error) {
        listenError = error.status ? error.message : "请检查监听配置"
        if (error.status === 409) later()
      }
    })
  }

  // Keep the listener and client alive during OAuth and single-account refreshes.
  async function updateConfig(task) {
    if (activeRequests) throw problem("正在处理授权或额度刷新请求，请稍后再更新对外 API 配置", 409)
    return queue.exclusive(async () => {
      configuring = true
      try { return await task() }
      finally { configuring = false }
    })
  }

  // Configuration is accessible only over the paired plugin UI, not by API key.
  async function configure(body) {
    if (body === undefined) {
      const stored = await read()
      return { enabled: !!stored, web_url: stored?.web_url || defaultURL, endpoint,
        ...listenOptions(stored, port), listen_error: listenError, ...await queue.settings() }
    }
    if (body.section === "queue") return queue.settings(body)
    return updateConfig(async () => {
      if (body.enabled === false) {
        await listener.replace(null, () => writePrivate(directory, filename, null))
        clearTimeout(retry)
        listenError = undefined
        await runtime?.ops.discard()
        runtime = null
        return { enabled: false }
      }
      if (body.enabled !== true) throw problem("请明确启用或停用对外 API")
      const stored = await read()
      const web_url = normalizeWebURL(body.web_url)
      const web_key = body.web_key || (stored?.web_url === web_url ? stored.web_key : "")
      if (!web_key || typeof web_key !== "string") throw problem("请输入当前地址对应的 Web Key")
      const key = body.api_key
      if (key && (typeof key !== "string" || !keyPattern.test(key))) throw problem("请使用 32–128 位独立的 Grace API Key")
      const digest = key ? hash(key) : stored?.hash
      if (web_key === sessionKey || !digest || digest === hash(web_key) || (sessionKey && digest === hash(sessionKey))) throw problem("请设置独立的 Web Key 和 Grace API Key")
      const admin = await readPrivate(directory, "admin.key")
      if (admin && (hash(admin) === digest || admin === web_key)) throw problem("请勿复用 Admin Key")
      if (key && stored?.web_key === key) throw problem("请勿复用 Web Key")
      const config = { web_url, web_key, hash: digest, ...listenOptions(stored, port) }
      if (body.listen_host !== undefined) config.listen_host = body.listen_host
      if (body.listen_port !== undefined) config.listen_port = body.listen_port
      validateListener(config, port)
      const web = webFactory(config)
      await web.verify()
      const encoded = JSON.stringify(config)
      if (Buffer.byteLength(encoded) > 8191) throw problem("配置过长")
      await listener.replace(config, () => writePrivate(directory, filename, encoded))
      clearTimeout(retry)
      listenError = undefined
      await runtime?.ops.discard()
      runtime = { fingerprint: hash(encoded), ops: createAccountAPI(enrollment, web, web_key, logins) }
      return { enabled: true, web_url, endpoint }
    })
  }

  async function handle(req, remote, server) {
    try {
      // Only the service-to-service API accepts a Bearer key. No browser CORS.
      // Node's server-side fetch can set Sec-Fetch-Mode alone.
      if (req.headers.has("origin") || req.headers.has("sec-fetch-site") || req.headers.has("sec-fetch-dest")) {
        throw problem("对外 API 仅供服务端调用", 403)
      }
      const match = /^Bearer ([a-zA-Z0-9_-]{32,128})$/i.exec(req.headers.get("authorization") || "")
      if (!match) throw unauthorized()
      const previous = runtime
      const config = await read()
      if (!config || !timingSafeEqual(Buffer.from(config.hash), Buffer.from(hash(match[1])))) throw unauthorized()
      if (remote && !await listener.accepts(remote, config)) throw problem("远程监听已失效", 403)
      const pathname = new URL(req.url).pathname
      if (!pathname.startsWith(root + "/agy/")) throw problem("接口不存在", 404)
      const path = pathname.slice((root + "/agy").length)
      if (configuring) throw problem("正在更新对外 API 配置，请稍后重试", 409)
      const fingerprint = hash(JSON.stringify(config))
      if (runtime?.fingerprint !== fingerprint) {
        // A late read must not restore a client that was just revoked.
        if (runtime !== previous) throw unauthorized()
        runtime = { fingerprint, ops: createAccountAPI(enrollment, webFactory(config), config.web_key, logins) }
      }
      const { ops } = runtime
      if (req.method === "GET" && (path === "/accounts" || path === "/proxies")) return json(await ops.handle(req, path))
      if (req.method === "POST" && path === "/accounts/import") {
        const signal = req.signal
        const plan = ops.planImport(await readBody(req))
        async function execute(localOnly) {
          // A request may outlive its key or listener while waiting. Never
          // dispatch it against a new configuration or replay a Web write.
          const current = await read()
          if (ops !== runtime?.ops || hash(JSON.stringify(current)) !== fingerprint) throw unauthorized()
          if (remote && !await listener.accepts(remote, current)) throw problem("远程监听已失效", 403)
          if (signal.aborted || server?.requestIP(req) === null) throw disconnected()
          return ops.importAccounts(plan, signal, localOnly, runCurl)
        }
        // Keep the name across queue admission and dispatch, including token-only imports.
        let imported
        try {
          const precheck = plan.proxy !== "direct" || plan.records.some(record => record.key)
          const local = precheck ? await execute(true) : null
          // Three probes plus the host's import can exceed the socket idle timeout even without waiting.
          if (!local && plan.proxy !== "direct") server?.timeout(req, 0)
          imported = local ?? await queue.submit(plan.keys, signal, () => execute(false), () => server?.timeout(req, 0))
        } finally {
          plan.reservation.release()
        }
        // Release the import slot before the read-only gateway lookup.
        const { provider, ...result } = imported
        result.results = await enrollment.withPlansAndPins(provider, result.results)
        return json(result)
      }
      activeRequests++
      try { return json(await ops.handle(req, path)) }
      finally { activeRequests-- }
    } catch (error) {
      if (error?.code === "import_queue_timeout") {
        const { code, queue_timeout_seconds } = error
        return json({ error: error.message, code, queue_timeout_seconds }, 504)
      }
      if (error?.code === "import_queue_full") {
        const { code, queue_waiting, queue_limit } = error
        return json({ error: error.message, code, queue_waiting, queue_limit }, 409)
      }
      if (error?.status >= 400 && error.status < 600) {
        // Local UI hints can name the host. The external contract must not.
        return json({ error: error.message.replace(/Magpie(?: Web)?\s*/gi, "上游服务") }, error.status)
      }
      return json({ error: "对外服务异常，请核实结果后重试" }, 500)
    }
  }
  async function checkAdmin(candidate) {
    const key = typeof candidate === "string" ? candidate.trim() : ""
    const stored = await read()
    if (key && (key === sessionKey || key === stored?.web_key || hash(key) === stored?.hash)) {
      throw problem("请使用独立的 Admin 密钥")
    }
  }
  return { configure, handle, checkAdmin, restore, inUse: () => queue.inUse() || activeRequests > 0 || !!runtime?.ops.active() }
}
