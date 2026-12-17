import { problem } from "../../core/gateway.mjs"

function chatModel(row, provider) {
  if (typeof row?.id !== "string" || !row.id.startsWith(provider + "/") || (row.owned_by && row.owned_by !== provider)) return
  const out = row.modalities?.output
  if (Array.isArray(out) && out.length && !out.includes("text")) return
  const levels = row.reasoning_levels ?? row.supported_reasoning_levels?.map(item => item.effort) ?? []
  const efforts = [...new Set(levels.filter(level => typeof level === "string" && level))]
  return { id: row.id, name: row.display_name || row.id, efforts }
}

export function connectionTests(gateway, resolve) {
  // A long batch can outlive changes to the account pool. Recheck the pin
  // before each billed request rather than trusting the dialog's snapshot.
  async function catalog(provider, logins) {
    const wanted = new Set(logins.map(l => l.key))
    const rows = new Map()
    for (const row of await gateway.accounts(provider)) {
      if (row?.provider !== provider || row.kind !== "account" || typeof row.user !== "string" || !row.id ||
          row.pin !== provider + "/" + row.id) continue
      // The gateway and logins.json can assign different IDs to a plugin slot.
      // Match the raw login, never an alias, and only send the gateway's own pin.
      const key = row.user.trim().toLowerCase()
      if (!wanted.has(key)) continue
      if (rows.has(key)) {
        rows.set(key, null)
        continue
      }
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

  async function testaccount({ id, model, effort = "", prompt = "Hi" }) {
    if (typeof prompt !== "string" || prompt.length > 8192) throw problem("提示词最多 8192 个字符")
    const { provider, logins } = await resolve([id])
    const account = (await catalog(provider, logins)).get(logins[0].key)
    if (!account) throw problem("网关未能唯一匹配此账号，请刷新列表", 409)
    const choice = account.models.get(model)
    if (!choice) throw problem("该账号不提供所选模型")
    if (effort !== "" && !choice.efforts.includes(effort)) throw problem("模型不支持所选思考强度")
    return gateway.chat(provider, account.pin, choice.id, effort, prompt.trim() || "Hi")
  }

  return { testmodels, testaccount }
}
