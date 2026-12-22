import { randomUUID } from "node:crypto"
import { constants, lstat, mkdir, open, rename, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { periods } from "./periods.mjs"

export const problem = (message, status = 400) => Object.assign(new Error(message), { status })
function deadline(ms, signal) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
const validKey = key => /^[!-~]{1,4095}$/.test(key)

async function checkDirectory(directory) {
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o022) throw new Error()
}

// The saved credential never goes back to the frame or into plugin options.
export async function readPrivate(directory, name, maxBytes = 4096) {
  const path = join(directory, name)
  let file
  try {
    await checkDirectory(directory)
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > maxBytes) return ""
    return (await file.readFile("utf8")).trim()
  } catch {
    return ""
  } finally {
    await file?.close()
  }
}

async function adminKey(directory) {
  const key = await readPrivate(directory, "admin.key")
  return validKey(key) ? key : ""
}

// A private temporary file keeps a failed replacement from truncating the old key.
export async function writePrivate(directory, name, value) {
  const target = join(directory, name)
  const temp = join(directory, "." + randomUUID() + ".tmp")
  let file
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await checkDirectory(directory)
    const previous = await lstat(target).catch(err => {
      if (err.code !== "ENOENT") throw err
    })
    if (previous && (!previous.isFile() || previous.uid !== process.getuid() || previous.nlink !== 1)) throw new Error()
    if (value === null) {
      if (previous) await unlink(target)
      return
    }
    file = await open(temp, "wx", 0o600)
    await file.writeFile(value + "\n")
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
  const root = "http://127.0.0.1:" + port + "/v1/"
  const base = root + "magpie/"
  const localKey = () => process.env.MAGPIE_LOCAL_KEY || process.env.MAGPIE_KEY
  async function call(route, body, suppliedKey, timeout = route.startsWith("quotas/") ? 40000 : 10000, signal) {
    const admin = route.startsWith("admin/")
    const key = admin ? suppliedKey ?? await getKey() : localKey()
    if (admin && !key) throw problem("本机管理密钥缺失或权限不正确", 403)
    const headers = { "Content-Type": "application/json" }
    if (key) headers.Authorization = "Bearer " + key
    let response
    try {
      response = await request(base + route, {
        method: body ? "POST" : "GET", headers, redirect: "error", proxy: null,
        body: body && JSON.stringify(body), signal: deadline(timeout, signal),
      })
    } catch {
      if (signal?.aborted) throw problem("测试已取消", 499)
      throw problem("Magpie 网关未响应，请刷新后核实", 503)
    }
    if (!response.ok) throw problem([401, 403].includes(response.status) ? "网关密钥无效或权限不足" : "网关未完成操作，请刷新后检查账号状态", 502)
    try { return await response.json() }
    catch { throw problem("网关返回的内容无法识别", 502) }
  }
  return {
    hasAdmin: async () => !!(await getKey()),
    async configure(candidate) {
      const key = typeof candidate === "string" ? candidate.trim() : ""
      if (!validKey(key)) throw problem("请粘贴完整密钥，不要包含空格或 Bearer 前缀")
      // Check the candidate itself, even if the previous key still works.
      const state = await call("admin/providers", undefined, key)
      if (!Array.isArray(state?.providers)) throw problem("无法验证管理 API 响应，原密钥未修改", 502)
      await writePrivate(keyDirectory, "admin.key", key)
      return { ok: true }
    },
    async live(id) {
      const state = await call("admin/providers")
      return state.providers.find(p => p.id === id && p.account?.builtin === "agy-cli") ?? null
    },
    async accounts(id, withModels = true, signal) {
      const route = "accounts?provider=" + encodeURIComponent(id)
      // Keep optional pin lookups short and avoid building the model catalog.
      const result = await call(route + (withModels ? "&models=full" : ""), undefined, undefined, withModels ? 10000 : 3000, signal)
      if (!Array.isArray(result?.data)) throw problem("网关未返回账号模型列表", 502)
      return result.data
    },
    async chat(provider, pin, model, effort, prompt, signal) {
      // A stable pin restricts routing to this account even on a failed call.
      const headers = {
        "Content-Type": "application/json",
        "X-Magpie-Account": encodeURIComponent(pin),
        "X-Magpie-Response-Model": "member",
        "X-Magpie-Session": "grace-test-" + randomUUID(),
      }
      const key = localKey()
      if (key) headers.Authorization = "Bearer " + key
      const body = { model, stream: false, messages: [{ role: "user", content: prompt }] }
      if (effort) body.reasoning_effort = effort
      const start = performance.now()
      let response, data
      try {
        response = await request(root + "chat/completions", {
          method: "POST", headers, body: JSON.stringify(body), redirect: "error", proxy: null,
          signal: deadline(80000, signal),
        })
        if (response.ok) data = await response.json()
        else await response.body?.cancel()
      } catch (err) {
        if (signal?.aborted) throw problem("测试已取消", 499)
        if (err.name === "TimeoutError" || err.name === "AbortError") throw problem("测试超时，请稍后重试", 504)
        throw problem("无法读取网关回复，请检查连接", 502)
      }
      // Error bodies can include credentials, account lists or verification links.
      if (!response.ok) {
        const reason = { 400: "模型或请求参数不受支持", 401: "密钥或登录失效", 403: "访问被拒绝",
          404: "该账号或模型不可用", 429: "限流、冷却或额度不足", 503: "暂时无法提供服务" }
        throw problem("HTTP " + response.status + " · " + (reason[response.status] || "模型请求失败"), 502)
      }
      const source = response.headers.get("X-Magpie-Provider")
      const actual = response.headers.get("X-Magpie-Model") || data?.model
      if ((source && source !== provider) || actual !== model) throw problem("无法确认由所选模型应答", 502)
      const content = data?.choices?.[0]?.message?.content
      const text = Array.isArray(content) ? content.filter(x => x?.type === "text" && typeof x.text === "string").map(x => x.text).join("") : content
      if (data?.error || typeof text !== "string" || !text.trim()) throw problem("网关未返回有效的文本回复", 502)
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
      return { ok: true, model, text: text.length > 8192 ? text.slice(0, 8192) + "…" : text,
        ms: Math.round(performance.now() - start), input: count(data.usage?.prompt_tokens), output: count(data.usage?.completion_tokens) }
    },
    // Most log entries have no price. Use Magpie's effective price including
    // its cache, model and provider rates, and discard unrelated usage data.
    async costs(id, hours, lazy = false) {
      if (!periods.includes(hours)) throw problem("不支持的用量窗口")
      const period = hours === "all" ? "all" : "last:" + hours + "h"
      const summary = await call("usage?period=" + period)
      if (!Array.isArray(summary?.accounts)) throw problem("网关金额暂不可用", 502)
      // Magpie returns the full period. Index matching rows once so page changes
      // share the response but only requested accounts incur aggregation work.
      const groups = new Map()
      for (const row of summary.accounts) {
        if (row?.provider !== id || typeof row.account !== "string") continue
        const user = row.account.trim().toLowerCase()
        if (!user) continue
        if (!groups.has(user)) groups.set(user, [])
        groups.get(user).push(row)
      }
      const totals = new Map()
      function get(user) {
        if (!groups.has(user)) return totals.get(user)
        let sum
        for (const { cost, unpriced } of groups.get(user)) {
          if (!Number.isFinite(cost) || cost < 0 || !Number.isSafeInteger(unpriced) || unpriced < 0) continue
          sum ??= { cost: 0, unpriced: 0 }
          sum.cost += cost
          sum.unpriced += unpriced
        }
        groups.delete(user)
        if (sum) totals.set(user, sum)
        return sum
      }
      if (lazy) return { get }
      for (const key of groups.keys()) get(key)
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
    async forget(id, user) {
      // Magpie's native removal can wait up to 30 seconds for the plugin to sign out.
      const state = await call("admin/login/forget", { agent: id, user }, undefined, 40000)
      if (!Array.isArray(state?.providers)) throw problem("未能确认移除结果，请刷新列表核对", 502)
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
