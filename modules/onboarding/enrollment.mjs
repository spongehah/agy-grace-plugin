import { problem } from "../../core/gateway.mjs"
import { maskValues } from "../../core/diagnostic.mjs"
import { importOne, listProxies } from "../proxies/service.mjs"

const userKey = user => user.trim().toLowerCase()
const changed = () => problem("代理或账号已发生变化，请核对绑定", 409)
function proxyFor(snap, id) {
  if (id === "direct") return { choice: "direct", fingerprint: "direct" }
  const proxy = listProxies(snap.settings, snap.providers).find(p => p.id === id)
  if (!proxy) throw problem("请指定有效的 proxy_id", 400)
  return { choice: "@" + id, fingerprint: proxy.testKey }
}

// File verification uses the provider default, which can differ from the
// requested proxy. Cover both choices and any credentials on group members.
function proxyMask({ settings, provider }, choice) {
  const refs = [choice, provider.proxy || settings.proxy]
  const saved = settings.proxies ?? []
  const selected = saved.filter(p => refs.includes("@" + p.id))
  const members = new Set(selected.flatMap(p => p.members ?? []))
  const secrets = [...selected, ...saved.filter(p => members.has(p.id))].flatMap(p => [p.user, p.pass])
  return text => maskValues(text, secrets)
}

// Expose only account identifiers and proxy references, never raw login records.
export function createEnrollment(snapshot, config, assignProxy, writeProxies) {
  async function proxies() {
    const { settings, providers } = await config()
    return listProxies(settings, providers).map(({ id, name }) => ({ id, name }))
  }

  async function accounts() {
    const { rows, provider, settings } = await snapshot()
    return rows.map(({ id, user, key, on, plan }) => {
      const choice = provider.accountProxies?.[key] || provider.proxy || settings.proxy || ""
      return { id, user, name: provider.accountNames?.[key] || user, on, plan: plan || "",
        proxy_id: choice.startsWith("@") ? choice.slice(1) : choice === "direct" ? "direct" : null }
    })
  }

  async function prepare(proxy, oauth = false) {
    let snap = await snapshot()
    if (snap.disabled) throw problem("Magpie 已关闭账号发现", 409)
    let saved
    if (typeof proxy !== "string") {
      saved = await writeProxies(snap, data => importOne(data, snap.providers, proxy))
      // Magpie's filememo can hold settings for one second across Web calls.
      // Only OAuth resolves the newly created proxy during verification.
      if (oauth && saved.added) await new Promise(resolve => setTimeout(resolve, 1050))
      // Re-read after the guarded write. A concurrent edit must never redirect login.
      snap = await snapshot()
      if (snap.disabled || !snap.settings.proxies?.some(p => p.id === saved.id)) throw changed()
    }
    const id = saved?.id ?? proxy
    const selected = proxyFor(snap, id)
    if (saved && selected.fingerprint !== saved.fingerprint) throw changed()
    // Keep only the information needed to detect an intervening edit.
    const before = new Map(snap.rows.map(row => [row.key, row.id]))
    const overrides = new Map(Object.entries(snap.provider.accountProxies ?? {}))
    return { ...selected, provider: snap.provider.id, proxyId: id, before, overrides, maskProxy: proxyMask(snap, selected.choice) }
  }

  async function check(context) {
    const snap = await snapshot()
    if (snap.disabled || snap.provider.id !== context.provider ||
        (context.proxyId !== "direct" && !snap.settings.proxies?.some(p => p.id === context.proxyId)) ||
        proxyFor(snap, context.proxyId).fingerprint !== context.fingerprint) throw changed()
    return snap
  }

  async function bind(context, users, oauth = false) {
    const keys = new Set(users.map(userKey))
    // Only match the login returned by Magpie, never aliases or a list delta.
    const snap = await check(context)
    const chosen = []
    for (const row of snap.rows) {
      if (!keys.has(row.key)) continue
      if (context.before.has(row.key) && context.before.get(row.key) !== row.id) continue
      const now = snap.provider.accountProxies?.[row.key]
      const native = oauth && !now && snap.provider.proxy === context.choice
      if (now !== context.overrides.get(row.key) && now !== context.choice && !native) continue
      chosen.push(row)
    }
    if (!chosen.length) return new Map()
    // Even when the native login stored the provider default, make this
    // account's choice independent of later changes to that default.
    await assignProxy(snap, chosen, context.choice)
    const verified = await check(context)
    const byKey = new Map(verified.rows.map(row => [row.key, row.id]))
    return new Map(chosen.map(({ key, id }) => [key, {
      id, proxy_bound: byKey.get(key) === id && verified.provider.accountProxies?.[key] === context.choice,
    }]))
  }

  return { proxies, accounts, prepare, check, bind }
}
