import { problem } from "./gateway.mjs"
import { diagnostic } from "./diagnostic.mjs"

// Match the literal authority before any URL parser can normalize alternate
// IP spellings, encoded hosts or dot segments into an allowed destination.
export function normalizeWebURL(value) {
  const match = typeof value === "string" && /^(https?):\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})((?:\/[a-z0-9._~-]+)*)\/?$/i.exec(value.trim())
  if (!match || Number(match[2]) > 65535 || match[3].split("/").some(s => s === "." || s === "..")) {
    throw problem("请填写本机 Magpie Web 地址，包含 http 或 https、127.0.0.1 或 localhost 及端口")
  }
  return match[1].toLowerCase() + "://127.0.0.1:" + match[2] + match[3]
}

const denied = () => problem("Magpie Web 密钥无效或访问被拒绝，请检查配置", 403)
const unexpected = () => problem("Magpie Web 返回异常，请核对地址和版本", 502)

function flow(id) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw problem("登录会话无效")
  return "/api/signin/" + id
}

export function createWebClient({ web_url, web_key, request = fetch }) {
  const base = normalizeWebURL(web_url)
  let session

  async function send(path, headers, body, timeout) {
    try {
      return await request(base + path, {
        method: body === undefined ? "GET" : "POST", body, headers,
        proxy: null, redirect: "manual", signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") throw problem("Magpie Web 请求超时，请刷新核对操作结果", 504)
      throw problem("无法连接本机 Magpie Web，请检查服务地址", 503)
    }
  }

  async function login() {
    if (typeof web_key !== "string" || !/^[a-zA-Z0-9._~-]{16,4096}$/.test(web_key)) throw denied()
    const form = new URLSearchParams({ key: web_key, back: "/" }).toString()
    if (form.length > 4096) throw denied()
    const res = await send("/_magpie/sign-in", { "Content-Type": "application/x-www-form-urlencoded" }, form, 10000)
    await res.body?.cancel().catch(() => {})
    if (res.status === 401 || res.status === 403) throw denied()
    // The Web listener may be behind a local proxy. Keep only its own
    // session cookie, never follow the redirect or forward other cookies.
    if (res.status !== 303) throw unexpected()
    const cookie = res.headers.getSetCookie().map(s => s.split(";", 1)[0])
      .find(s => /^magpie_web_\d+=/.test(s) && s.slice(s.indexOf("=") + 1) === web_key)
    if (!cookie) throw unexpected()
    return cookie
  }

  async function api(path, data, timeout = 15000, noContent = false) {
    const body = JSON.stringify(data)
    for (let attempt = 0; ; attempt++) {
      const active = session ??= login()
      let cookie
      try { cookie = await active }
      catch (error) {
        if (session === active) session = undefined
        throw error
      }
      const res = await send(path, { Cookie: cookie, "Content-Type": "application/json" }, body, timeout)
      if (res.status === 200 && !noContent) {
        try { return await res.json() } catch { throw unexpected() }
      }
      // Only sign-in routes return user-facing JSON errors. Never reflect
      // Web login responses, authentication challenges or proxy error pages.
      if (path !== "/api/providers" && res.status >= 400 && ![401, 403].includes(res.status) &&
          res.headers.get("content-type")?.split(";")[0].trim() === "application/json") {
        const payload = await res.json().catch(() => null)
        const reason = diagnostic(payload, [web_key, data?.url])
        if (reason) throw problem(reason, [400, 404].includes(res.status) ? res.status : 502)
      }
      await res.body?.cancel().catch(() => {})
      if (res.status === 204 && noContent) return
      // Only the Web guard's 401 precedes dispatch. Never replay a write on
      // timeout, redirect, malformed response or uncertain server failure.
      if (res.status === 401) {
        if (session === active) session = undefined
        if (!attempt) continue
        throw denied()
      }
      if (res.status === 403) throw denied()
      if (res.status === 404) throw problem("Magpie Web 接口或登录会话不存在，请重新打开", 404)
      if (res.status === 400) throw problem("上游未接受请求，请检查登录或导入内容")
      throw unexpected()
    }
  }

  return {
    async verify() {
      session = undefined
      const state = await api("/api/providers")
      if (!Array.isArray(state?.providers)) throw unexpected()
    },
    async accountRests(id) {
      const state = await api("/api/providers", undefined, 3000)
      const row = state?.providers?.find(p => p.id === id && p.account?.builtin === "agy-cli")
      return row ? row.accountRests ?? {} : null
    },
    async start(proxy) {
      const data = { provider: "agy-cli", method: 1, inputs: {} }
      if (proxy != null) data.proxy = proxy
      return api("/api/plugin-signin", data, 100000)
    },
    async status(id) { return api(flow(id)) },
    async callback(id, value) { await api(flow(id) + "/callback", { url: value }, 130000, true) },
    async cancel(id) { await api(flow(id) + "/cancel", {}, 15000, true) },
    async importFiles(providerId, files) {
      if (!["agy-cli", "agy-cli-plugin"].includes(providerId)) throw problem("不支持该供应商")
      const data = await api("/api/signin/import", { agent: providerId, files }, 190000)
      if (!Array.isArray(data?.results)) throw unexpected()
      return data.results
    },
  }
}
