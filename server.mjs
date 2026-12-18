import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { problem } from "./core/gateway.mjs"
import { createOnboarding } from "./modules/onboarding/api.mjs"

const routes = new Set(["GET state", "GET lanes", "GET usage", "GET costs", "GET onboarding", "POST onboarding", "POST proxy", "POST probe", "POST preview", "POST import",
  "POST toggle", "POST refresh", "POST admin", "POST testmodels", "POST testaccount", "POST saveproxy", "POST deleteproxies"])
const types = { "index.html": "text/html", "app.css": "text/css", "app.js": "text/javascript", "account-test.js": "text/javascript" }
// Pin the UI to this loaded handler even if Git updates its files in place.
const files = new Map(Object.entries(types).map(([name, type]) => [
  "/" + (name === "index.html" ? "" : name),
  { type, body: readFileSync(new URL("./static/" + name, import.meta.url)) },
]))

export function handler(manager, session, port, onboarding = createOnboarding(manager.enrollment, { port, sessionKey: session })) {
  const headers = {
    "Content-Security-Policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
    // Magpie serves the page in a sandbox with an opaque origin.
    "Access-Control-Allow-Origin": "null", "Access-Control-Allow-Headers": "X-Grace-Session, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST",
  }
  const json = (data, status = 200) => Response.json(data, { status, headers })
  let writing = false
  return async function respond(req) {
    try {
      const origin = req.headers.get("origin")
      if ((origin && origin !== "null") || req.headers.get("host") !== "127.0.0.1:" + port) throw problem("无权访问", 403)
      const url = new URL(req.url)
      const path = url.pathname
      if (path.startsWith("/v1/agy/")) return onboarding.handle(req)
      const file = files.get(path)
      if (file && req.method === "GET") {
        return new Response(file.body, { headers: { ...headers, "Content-Type": file.type + "; charset=utf-8" } })
      }
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers })
      const token = req.headers.get("x-grace-session")
      if (!/^[a-f0-9]{64}$/.test(session) || !/^[a-f0-9]{64}$/.test(token) ||
          !timingSafeEqual(Buffer.from(session), Buffer.from(token))) throw problem("请从 Magpie Web 重新打开插件", 403)
      const op = path.match(/^\/api\/([a-z]+)$/)?.[1]
      if (req.method === "GET" && op === "capabilities") return json({ admin: typeof manager.admin === "function" })
      if (!routes.has(req.method + " " + op)) throw problem("接口不存在", 404)
      let body
      if (op === "costs") {
        const hours = url.searchParams.get("hours")
        body = hours === "all" ? hours : Number(hours)
      }
      if (req.method === "POST") {
        if (req.headers.get("content-type")?.split(";")[0] !== "application/json") throw problem("仅支持 JSON")
        try { body = await req.json() } catch { throw problem("JSON 格式错误") }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw problem("请求格式错误")
      }
      if (op === "onboarding") return json(await onboarding.configure(body))
      const write = ["proxy", "import", "toggle", "admin", "saveproxy", "deleteproxies"].includes(op)
      if (write && writing) throw problem("另一项操作尚未完成，请刷新后重试", 409)
      if (write) writing = true
      try { return json(await manager[op](body)) }
      finally { if (write) writing = false }
    } catch (err) {
      return err.status ? json({ error: err.message }, err.status) : json({ error: "读取或保存失败，请检查文件与网关状态" }, 500)
    }
  }
}
