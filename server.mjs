import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { problem } from "./core/gateway.mjs"
import { createExternalAPI } from "./core/external-api.mjs"
import { checkPort, serviceProof } from "./core/port.mjs"
import { previewPage } from "./modules/proxies/preview.mjs"

const routes = new Set(["GET state", "GET lanes", "GET usage", "GET costs", "GET onboarding", "POST onboarding", "POST proxy", "POST probe", "POST preview", "POST import",
  "POST toggle", "POST removeaccount", "POST refresh", "POST admin", "POST testmodels", "POST testaccount", "POST saveproxy", "POST deleteproxies",
  "GET settings", "POST settings", "POST checkport", "POST refreshbatch", "GET refreshbatch", "POST stoprefresh", "POST dismissrefresh",
  "POST testaccounts", "POST probebatch", "GET proxyoptions"])
const types = { "index.html": "text/html", "app.css": "text/css", "app.js": "text/javascript", "account-test.js": "text/javascript",
  "port.js": "text/javascript", "settings.js": "text/javascript", "refresh-batch.js": "text/javascript", "import-preview.js": "text/javascript" }
// Pin the UI to this loaded handler even if Git updates its files in place.
const files = new Map(Object.entries(types).map(([name, type]) => [
  "/" + (name === "index.html" ? "" : name),
  { type, body: readFileSync(new URL("./static/" + name, import.meta.url)) },
]))

// The page proxy forwards event streams immediately. Abort the upstream
// work both on a disconnected request and when the response is canceled.
function streamTests(req, headers, run, body) {
  const stop = new AbortController()
  const signal = AbortSignal.any([req.signal, stop.signal])
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      const emit = item => {
        if (!signal.aborted) controller.enqueue(encoder.encode("data: " + JSON.stringify(item) + "\n\n"))
      }
      controller.enqueue(encoder.encode(": start\n\n"))
      run(body, signal, emit).catch(error => {
        emit({ error: error?.status ? error.message : "测试未能完成，请核对服务状态" })
      }).finally(() => {
        if (!stop.signal.aborted) controller.close()
      })
    },
    cancel() { stop.abort() },
  })
  return new Response(stream, { headers: { ...headers, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" } })
}

export function handler(manager, session, port, external = createExternalAPI(manager.enrollment, { port, sessionKey: session })) {
  const proof = serviceProof(session, port)
  const headers = {
    "Content-Security-Policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
    // Magpie serves the page in a sandbox with an opaque origin.
    "Access-Control-Allow-Origin": "null", "Access-Control-Allow-Headers": "X-Grace-Session, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST",
  }
  const json = (data, status = 200) => Response.json(data, { status, headers })
  async function settings(body) {
    if (!body) return { ...await external.configure(), port, admin_configured: await manager.hasAdmin() }
    if (body.section === "external" || body.section === "queue") return external.configure(body)
    if (body.section !== "admin") throw problem("未知的插件设置")
    await external.checkAdmin(body.key)
    return manager.admin(body)
  }
  let writing = false
  return async function respond(req, server) {
    try {
      const origin = req.headers.get("origin")
      if ((origin && origin !== "null") || req.headers.get("host") !== "127.0.0.1:" + port) throw problem("无权访问", 403)
      const url = new URL(req.url)
      const path = url.pathname
      if (path.startsWith("/v1/")) return external.handle(req, undefined, server)
      const file = files.get(path)
      if (file && req.method === "GET") {
        const meta = path === "/" ? { "X-Grace-Service": proof, "Access-Control-Expose-Headers": "X-Grace-Service" } : {}
        return new Response(file.body, { headers: { ...headers, ...meta, "Content-Type": file.type + "; charset=utf-8" } })
      }
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers })
      const token = req.headers.get("x-grace-session")
      if (!/^[a-f0-9]{64}$/.test(session) || !/^[a-f0-9]{64}$/.test(token) ||
          !timingSafeEqual(Buffer.from(session), Buffer.from(token))) throw problem("请从 Magpie Web 重新打开插件", 403)
      const op = path.match(/^\/api\/([a-z]+)$/)?.[1]
      if (req.method === "GET" && op === "capabilities") return json({ admin: typeof manager.admin === "function" })
      if (!routes.has(req.method + " " + op)) throw problem("接口不存在", 404)
      const query = Object.fromEntries(url.searchParams)
      let body = ["state","lanes","usage","proxyoptions"].includes(op) ? query : undefined
      if (op === "costs") {
        const hours = url.searchParams.get("hours")
        body = hours === "all" ? hours : Number(hours)
      }
      if (req.method === "POST") {
        if (req.headers.get("content-type")?.split(";")[0] !== "application/json") throw problem("仅支持 JSON")
        try { body = await req.json() } catch { throw problem("JSON 格式错误") }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw problem("请求格式错误")
      }
      if (op === "settings" && !body) return json(await settings())
      if (op === "testaccounts" || op === "probebatch") return streamTests(req, headers, manager[op], body)
      if (op === "testaccount" || op === "probe") return json(await manager[op](body, req.signal))
      const write = ["proxy", "import", "toggle", "removeaccount", "admin", "saveproxy", "deleteproxies", "settings", "onboarding", "checkport"].includes(op)
      if (write && writing) throw problem("另一项操作尚未完成，请刷新后重试", 409)
      if (write) writing = true
      try {
        if (op === "checkport") return json(await checkPort(body.port, session, port, external))
        if (op === "settings") return json(await settings(body))
        // Open pages from before the unified settings dialog use these two routes.
        if (op === "admin") return json(await settings({ section: "admin", key: body.key }))
        if (op === "onboarding") {
          const result = await external.configure(body)
          if (result.endpoint) result.endpoint += "/agy"
          return json(result)
        }
        if (op === "preview") return json(previewPage(await manager.preview(body), body))
        return json(await manager[op](body, query))
      }
      finally { if (write) writing = false }
    } catch (err) {
      return err.status ? json({ error: err.message }, err.status) : json({ error: "读取或保存失败，请检查文件与网关状态" }, 500)
    }
  }
}
