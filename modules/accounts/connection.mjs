import { problem } from "../../core/gateway.mjs"
import { gatewayLogins } from "./pins.mjs"

function chatModel(row, provider) {
  if (typeof row?.id !== "string" || !row.id.startsWith(provider + "/") || (row.owned_by && row.owned_by !== provider)) return
  const out = row.modalities?.output
  if (Array.isArray(out) && out.length && !out.includes("text")) return
  const levels = row.reasoning_levels ?? row.supported_reasoning_levels?.map(item => item.effort) ?? []
  const efforts = [...new Set(levels.filter(level => typeof level === "string" && level))]
  return { id: row.id, name: row.display_name || row.id, efforts }
}

export function connectionTests(gateway, resolve) {
  // Resolve all pins again at dispatch, independently of the model picker.
  async function catalog(provider, logins, signal) {
    const accounts = gatewayLogins(provider, await gateway.accounts(provider, true, signal))
    const rows = new Map()
    for (const { key } of logins) {
      const row = accounts.get(key)
      if (!row) continue
      const models = new Map()
      for (const item of row.models ?? []) {
        const model = chatModel(item, provider)
        if (model) models.set(model.id, model)
      }
      rows.set(key, { pin: row.pin, models })
    }
    return rows
  }

  async function testmodels({ ids }) {
    const { provider, logins } = await resolve(ids)
    const rows = await catalog(provider, logins)
    const choices = new Map()
    for (const login of logins) {
      const account = rows.get(login.key)
      if (!account) continue
      for (const model of account.models.values()) {
        const choice = choices.get(model.id)
        if (choice) choice.count++
        else choices.set(model.id, { ...model, count: 1 })
      }
    }
    return { models: [...choices.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)) }
  }

  function send(provider, account, { model, effort = "", prompt = "Hi" }, signal) {
    if (signal?.aborted) throw problem("测试已取消", 499)
    if (!account) throw problem("网关未能唯一匹配此账号，请刷新列表", 409)
    const choice = account.models.get(model)
    if (!choice) throw problem("该账号不提供所选模型")
    if (effort !== "" && !choice.efforts.includes(effort)) throw problem("模型不支持所选思考强度")
    return gateway.chat(provider, account.pin, choice.id, effort, prompt.trim() || "Hi", signal)
  }

  async function testaccounts(body, signal, emit) {
    const { ids, prompt = "Hi" } = body
    if (typeof prompt !== "string" || prompt.length > 8192) throw problem("提示词最多 8192 个字符")
    const { provider, logins } = await resolve(ids)
    let rows
    try {
      if (!signal?.aborted) rows = await catalog(provider, logins, signal)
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
