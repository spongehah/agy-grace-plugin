import { constants, open } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const problem = (message, status = 400) => Object.assign(new Error(message), { status })

// This credential is never read by the frame or passed as a plugin option.
async function adminKey() {
  const path = join(homedir(), ".config/agy-grace-plugin/admin.key")
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 4096) return ""
    return (await file.readFile("utf8")).trim()
  } catch {
    return ""
  } finally {
    await file?.close()
  }
}

export function createGateway({ address = process.env.MAGPIE_ADDR, getKey = adminKey, request = fetch } = {}) {
  // The host passes its listener as host:port. Never forward keys to another machine.
  const port = Number(address?.match(/:(\d+)$/)?.[1] || 3425)
  const base = "http://127.0.0.1:" + port + "/v1/magpie/"
  async function call(route, body, admin = false) {
    const key = admin ? await getKey() : process.env.MAGPIE_LOCAL_KEY || process.env.MAGPIE_KEY
    if (admin && !key) throw problem("本机管理密钥缺失或权限不正确", 403)
    const headers = { "Content-Type": "application/json" }
    if (key) headers.Authorization = "Bearer " + key
    let response
    try {
      response = await request(base + route, {
        method: body ? "POST" : "GET", headers, redirect: "error", proxy: null,
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(route.startsWith("quotas/") ? 40000 : 10000),
      })
    } catch {
      throw problem("Magpie 网关未响应，请刷新后核实", 503)
    }
    if (!response.ok) throw problem([401, 403].includes(response.status) ? "网关密钥无效或权限不足" : "网关未完成操作，请刷新后检查账号状态", 502)
    return response.json()
  }
  return {
    async live(id) {
      const state = await call("admin/providers", undefined, true)
      return state.providers.find(p => p.id === id && p.account?.builtin === "agy-cli") ?? null
    },
    async lanes() {
      const result = await call("concurrency")
      if (!result.data) throw problem("实时并发暂不可用", 503)
      return result.data
    },
    async toggle(id, user, on) {
      const state = await call("admin/login/" + (on ? "on" : "off"), { agent: id, user }, true)
      const row = state.providers.find(p => p.id === id && p.account?.builtin === "agy-cli")
      if (row?.account.logins?.find(l => l.user === user)?.on !== on) throw problem("未能确认开关状态，请刷新核对", 409)
    },
    async refresh(id, user) {
      if (!user || !id) throw problem("请选择一个账号")
      await call("quotas/refresh?" + new URLSearchParams({ provider: id, user }), {})
    },
  }
}
