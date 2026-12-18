import { problem } from "../../core/gateway.mjs"
import { pageOf } from "./list.mjs"
import { gatewayLogins } from "./pins.mjs"

function supportsChat(row, provider) {
  if (typeof row?.id !== "string" || !row.id.startsWith(provider + "/") || (row.owned_by && row.owned_by !== provider)) return false
  const out = row.modalities?.output
  return !Array.isArray(out) || !out.length || out.includes("text")
}

function effortsOf(row) {
  const levels = row.reasoning_levels ?? row.supported_reasoning_levels?.map(item => item.effort) ?? []
  return [...new Set(levels.filter(level => typeof level === "string" && level))]
}

export function connectionTests(gateway, resolve) {
  // Resolve all pins again at dispatch, independently of the model picker.
  async function catalog(provider, signal) {
    return gatewayLogins(provider, await gateway.accounts(provider, true, signal))
  }

  async function testmodels({ ids }, query = {}) {
    const search = (query?.q ?? "").trim().toLowerCase()
    const { provider, logins } = await resolve(ids)
    const rows = await catalog(provider)
    const choices = new Map()
    for (const login of logins) {
      const models = rows.get(login.key)?.models ?? []
      const seen = new Set()
      // Keep the last eligible occurrence per account, as at dispatch.
      for (let i = models.length - 1; i >= 0; i--) {
        const row = models[i]
        if (!supportsChat(row, provider) || seen.has(row.id)) continue
        seen.add(row.id)
        const choice = choices.get(row.id)
        if (choice) choice.count++
        else choices.set(row.id, { id: row.id, name: row.display_name || row.id, count: 1, row })
      }
    }
    const models = [...choices.values()]
      .filter(m => !search || m.id.toLowerCase().includes(search) || m.name.toLowerCase().includes(search))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    // Keep only a reference while ranking. Read model details after slicing.
    const detail = ({ id, name, count, row }) => ({ id, name, count, efforts: effortsOf(row) })
    // A retry opens on the page containing the previous choice, even after reordering.
    let { items, total, page, pageSize } = pageOf(models, query)
    if (query.model) {
      const index = models.findIndex(m => m.id === query.model)
      if (index >= 0) {
        page = Math.floor(index / pageSize) + 1
        items = models.slice((page - 1) * pageSize, page * pageSize)
      }
    }
    return { models: items.map(detail), total, page, pageSize }
  }

  function send(provider, account, { model, effort = "", prompt = "Hi" }, signal) {
    if (signal?.aborted) throw problem("测试已取消", 499)
    if (!account) throw problem("网关未能唯一匹配此账号，请刷新列表", 409)
    const choice = account.models?.findLast(row => row?.id === model && supportsChat(row, provider))
    if (!choice) throw problem("该账号不提供所选模型")
    if (effort !== "" && !effortsOf(choice).includes(effort)) throw problem("模型不支持所选思考强度")
    return gateway.chat(provider, account.pin, choice.id, effort, prompt.trim() || "Hi", signal)
  }

  async function testaccounts(body, signal, emit) {
    const { ids, prompt = "Hi" } = body
    if (typeof prompt !== "string" || prompt.length > 8192) throw problem("提示词最多 8192 个字符")
    const { provider, logins } = await resolve(ids)
    let rows
    try {
      if (!signal?.aborted) rows = await catalog(provider, signal)
    } catch (error) {
      if (!signal?.aborted) throw error
    }
    await Promise.all(logins.map(async login => {
      let result
      try {
        result = await send(provider, rows?.get(login.key), body, signal)
      } catch (error) {
        const status = signal?.aborted ? 499 : error?.status || 502
        const message = status === 499 ? "测试已取消" : error?.status ? error.message : "测试未成功"
        result = { ok: false, status, error: message }
      }
      emit({ id: login.id, ...result })
    }))
  }

  async function testaccount(body, signal) {
    let result
    await testaccounts({ ...body, ids: [body.id] }, signal, ({ id, ...item }) => { result = item })
    if (!result.ok) throw problem(result.error, result.status)
    return result
  }

  return { testmodels, testaccount, testaccounts }
}
