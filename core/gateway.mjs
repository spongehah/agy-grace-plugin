import { randomUUID } from "node:crypto"
import { constants, lstat, mkdir, open, rename, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { periods } from "./periods.mjs"

export const problem = (message, status = 400) => Object.assign(new Error(message), { status })
const validKey = key => /^[!-~]{1,4095}$/.test(key)

async function checkDirectory(directory) {
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o022) throw new Error()
}

// The saved credential never goes back to the frame or into plugin options.
async function adminKey(directory) {
  const path = join(directory, "admin.key")
  let file
  try {
    await checkDirectory(directory)
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 4096) return ""
    const key = (await file.readFile("utf8")).trim()
    return validKey(key) ? key : ""
  } catch {
    return ""
  } finally {
    await file?.close()
  }
}

// A private temporary file keeps a failed replacement from truncating the old key.
async function saveKey(directory, key) {
  const target = join(directory, "admin.key")
  const temp = join(directory, "." + randomUUID() + ".tmp")
  let file
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await checkDirectory(directory)
    const previous = await lstat(target).catch(err => {
      if (err.code !== "ENOENT") throw err
    })
    if (previous && (!previous.isFile() || previous.uid !== process.getuid() || previous.nlink !== 1)) throw new Error()
    file = await open(temp, "wx", 0o600)
    await file.writeFile(key + "\n")
    await file.sync()
    await file.close()
    await rename(temp, target)
  } catch {
    if (file) {
      await file.close().catch(() => {})
      await unlink(temp).catch(() => {})
    }
    throw problem("无法保存密钥，请检查服务用户的 ~/.config/agy-grace-plugin 目录和文件权限", 503)
  }
}

export function createGateway({ address = process.env.MAGPIE_ADDR, keyDirectory = join(homedir(), ".config/agy-grace-plugin"), getKey = () => adminKey(keyDirectory), request = fetch } = {}) {
  // The host passes its listener as host:port. Never forward keys to another machine.
  const port = Number(address?.match(/:(\d+)$/)?.[1] || 3425)
  const base = "http://127.0.0.1:" + port + "/v1/magpie/"
  async function call(route, body, suppliedKey) {
    const admin = route.startsWith("admin/")
    const key = admin ? suppliedKey ?? await getKey() : process.env.MAGPIE_LOCAL_KEY || process.env.MAGPIE_KEY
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
    try { return await response.json() }
    catch { throw problem("网关返回的内容无法识别", 502) }
  }
  return {
    async configure(candidate) {
      const key = typeof candidate === "string" ? candidate.trim() : ""
      if (!validKey(key)) throw problem("请粘贴完整密钥，不要包含空格或 Bearer 前缀")
      // Check the candidate itself, even if the previous key still works.
      const state = await call("admin/providers", undefined, key)
      if (!Array.isArray(state?.providers)) throw problem("无法验证管理 API 响应，原密钥未修改", 502)
      await saveKey(keyDirectory, key)
      return { ok: true }
    },
    async live(id) {
      const state = await call("admin/providers")
      return state.providers.find(p => p.id === id && p.account?.builtin === "agy-cli") ?? null
    },
    // Most log entries have no price. Use Magpie's effective price including
    // its cache, model and provider rates, and discard unrelated usage data.
    async costs(id, hours) {
      if (!periods.includes(hours)) throw problem("不支持的用量窗口")
      const period = hours === "all" ? "all" : "last:" + hours + "h"
      const summary = await call("usage?period=" + period)
      if (!Array.isArray(summary?.accounts)) throw problem("网关金额暂不可用", 502)
      const totals = new Map()
      for (const row of summary.accounts) {
        if (row?.provider !== id || typeof row.account !== "string") continue
        const user = row.account.trim().toLowerCase()
        if (!user || !Number.isFinite(row.cost) || row.cost < 0 ||
            !Number.isSafeInteger(row.unpriced) || row.unpriced < 0) continue
        const sum = totals.get(user) ?? { cost: 0, unpriced: 0 }
        sum.cost += row.cost
        sum.unpriced += row.unpriced
        totals.set(user, sum)
      }
      return totals
    },
    async lanes() {
      const result = await call("concurrency")
      if (!result.data) throw problem("实时并发暂不可用", 503)
      return result.data
    },
    async toggle(id, user, on) {
      const state = await call("admin/login/" + (on ? "on" : "off"), { agent: id, user })
      const row = state.providers.find(p => p.id === id && p.account?.builtin === "agy-cli")
      if (row?.account.logins?.find(l => l.user === user)?.on !== on) throw problem("未能确认开关状态，请刷新核对", 409)
    },
    async refresh(id, user) {
      if (!user || !id) throw problem("请选择一个账号")
      // A refresh returns all visible cards, including unrelated failures.
      const result = await call("quotas/refresh?" + new URLSearchParams({ provider: id, user }), {})
      const card = result?.data?.find(c => c.provider === id && c.user?.trim().toLowerCase() === user.trim().toLowerCase())
      return { failed: !!(card?.error || card?.readError) }
    },
  }
}
