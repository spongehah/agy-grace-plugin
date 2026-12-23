import { problem } from "../../core/gateway.mjs"
import { maskValues } from "../../core/diagnostic.mjs"
import { gatewayLogins } from "../accounts/pins.mjs"
import { accountLimits, planOf } from "../accounts/status.mjs"
import { deleteProxies, importOne, listProxies, planOne, probeImportProxy, savedProxies } from "../proxies/service.mjs"

const userKey = user => user.trim().toLowerCase()
const changed = () => problem("代理或账号已发生变化，请核对绑定", 409)
function proxyFor(snap, id) {
  if (id === "direct") return { choice: "direct", fingerprint: "direct" }
  const proxy = listProxies(snap.settings, snap.providers).find(p => p.id === id)
  if (!proxy) throw problem("请指定有效的 proxy_id", 400)
  return { choice: "@" + id, fingerprint: proxy.testKey, proxyName: proxy.name }
}

// Mask the requested route, the provider default and group members.
function proxyMask({ settings, provider }, choice, proxy) {
  const refs = [choice, provider.proxy || settings.proxy]
  const saved = settings.proxies ?? []
  const selected = saved.filter(p => refs.includes("@" + p.id))
  const members = new Set(selected.flatMap(p => p.members ?? []))
  const secrets = [...selected, ...saved.filter(p => members.has(p.id))].flatMap(p => [p.user, p.pass])
  if (choice?.includes("://")) secrets.unshift(choice)
  for (const value of [proxy?.username, proxy?.password]) {
    if (value) secrets.push(value, encodeURIComponent(value))
  }
  return text => maskValues(text, secrets)
}

// Both Web routes accept a temporary proxy URL. Never expose it as proxy_id.
function loginURL(url, proxy) {
  if (!proxy.username && !proxy.password) return url
  const user = encodeURIComponent(proxy.username || "")
  const pass = proxy.password ? ":" + encodeURIComponent(proxy.password) : ""
  return url.replace("://", "://" + user + pass + "@")
}

// Slice matching references first. Only page members can become public response rows.
function pageOf(rows, page, pageSize) {
  const start = (page - 1) * pageSize
  return { items: rows.slice(start, start + pageSize), total: rows.length, page, pageSize }
}

// Use the same snapshot for the login and its effective route. Never expose a proxy URL.
function identity(snap, { id, user, key, plan }) {
  const { provider, settings } = snap
  const choice = provider.accountProxies?.[key] || provider.proxy || settings.proxy || ""
  const named = typeof choice === "string" && choice.startsWith("@")
  const proxy_id = named ? choice.slice(1) : choice === "direct" ? "direct" : null
  // Index once per snapshot, without building proxy details for every account.
  if (named) snap.proxiesById ??= new Map(savedProxies(settings).map(p => [p.id, p]))
  const proxy_name = named ? snap.proxiesById.get(proxy_id)?.name ?? null : null
  return { id, user, plan: typeof plan === "string" ? plan : "", proxy_id, proxy_name }
}

// Expose only account identifiers and proxy references, never raw login records.
export function createEnrollment(snapshot, config, assignProxy, writeProxies, gateway, store) {
  async function proxies({ q, proxy_id, page = 1, pageSize = 100 } = {}) {
    const { settings } = await config()
    let matches = savedProxies(settings)
    if (q) {
      const name = q.toLowerCase()
      matches = matches.filter(row => row.name.toLowerCase().includes(name))
    } else if (proxy_id) {
      matches = matches.filter(row => row.id === proxy_id)
    }
    const { items, ...meta } = pageOf(matches, page, pageSize)
    return { data: items.map(({ id, name }) => ({ id, name })), ...meta }
  }

  async function catalog(provider, users, pin) {
    try {
      // The gateway lists all IDs. Narrow by user (or requested ID), retaining
      // any conflicting owner of an ID or conflicting ID of a requested user.
      const rows = await gateway.accounts(provider, false)
      const keys = new Set()
      for (const row of rows) {
        if (row?.provider !== provider || row.kind !== "account" || typeof row.user !== "string") continue
        if (pin) {
          if (provider + "/" + row.id === pin) keys.add(userKey(row.user))
        } else if (users.has(userKey(row.user))) keys.add(row.id)
      }
      const candidates = rows.filter(row => pin
        ? typeof row?.user === "string" && keys.has(userKey(row.user))
        : keys.has(row?.id))
      return gatewayLogins(provider, candidates)
    } catch { return null } // A lookup failure must never replay a committed import.
  }

  // A list page already needs the quota file for its windows. Enrollment
  // reads it once per batch only if a confirmed login lacks a plan.
  async function withPlansAndPins(provider, items, pin, quotaFile) {
    const users = new Set(items.filter(item => item.user).map(item => userKey(item.user)))
    const [logins, readings] = await Promise.all([
      !pin && users.size ? catalog(provider, users) : null,
      quotaFile ?? (items.some(item => item.user && !item.plan) ? saved("quotas.json") : null),
    ])
    return items.map(item => {
      if (!item.user) return { ...item, pin: null }
      const key = userKey(item.user)
      return { ...item, plan: item.plan || planOf(readings?.[provider + "/" + key]?.quota),
        pin: pin || logins?.get(key)?.pin || null }
    })
  }

  async function saved(name) {
    const file = await store.read(name, null).catch(() => null)
    const data = file?.value
    return data && typeof data === "object" && !Array.isArray(data) ? data : null
  }

  async function cooldowns(id, web) {
    // Normal quota rests are kept in memory. A successful empty live view
    // takes precedence over any old entries still present on disk.
    let live
    try {
      const provider = await gateway.live(id)
      if (provider) live = provider.accountRests ?? {}
    } catch { /* The Admin key is optional. */ }
    if (!live && web?.accountRests) live = await web.accountRests(id).catch(() => null)
    if (live && typeof live === "object" && !Array.isArray(live)) return { live }
    return { rests: await saved("rests.json") }
  }

  // A failed proxy bind must still be able to confirm logins beyond page one.
  async function identities(context, keys) {
    const snap = await snapshot()
    if (snap.provider.id !== context.provider) return []
    return snap.rows.filter(row => keys.has(row.key) &&
      (!context.before.has(row.key) || context.before.get(row.key).id === row.id))
      .map(row => identity(snap, row))
  }

  async function accounts({ user, account_id, pin, page = 1, pageSize = 100 } = {}, web) {
    const snap = await snapshot()
    const { rows, provider } = snap
    let matches = rows
    if (user) {
      const key = userKey(user)
      matches = rows.filter(row => row.key === key)
    } else if (account_id) {
      matches = rows.filter(row => row.id === account_id)
    } else if (pin && rows.length) {
      // Resolve a pin once against the gateway's actual account IDs.
      const logins = await catalog(provider.id, null, pin)
      matches = rows.filter(row => logins?.get(row.key)?.pin === pin)
    }
    const { items: selected, ...meta } = pageOf(matches, page, pageSize)
    if (!selected.length) return { data: [], ...meta }
    // Only assemble account details for the requested page.
    const items = selected.map(row => ({ ...identity(snap, row),
      name: provider.accountNames?.[row.key] || row.user, on: row.on }))
    const quotaFile = saved("quotas.json")
    const [pinned, quotas, active] = await Promise.all([
      withPlansAndPins(provider.id, items, pin, quotaFile), quotaFile, cooldowns(provider.id, web),
    ])
    const limits = { quotas, ...active }
    const now = Date.now()
    const data = pinned.map(item => ({ ...item, ...accountLimits(provider.id, userKey(item.user), limits, now) }))
    return { data, ...meta }
  }

  async function prepare(proxy, oauth = false, reservation) {
    const snap = await snapshot()
    if (snap.disabled) throw problem("Magpie 已关闭账号发现", 409)
    const plan = typeof proxy === "string" ? null : planOne(snap.settings, snap.providers, proxy, reservation)
    // Carry the candidate on the request's private copy through queue admission.
    // The guarded write checks it again in case another login took the name.
    if (plan) proxy.name = plan.name
    const id = plan ? plan.id : proxy
    const selected = id === null ? { choice: loginURL(plan.url, proxy) } : proxyFor(snap, id)
    if (!oauth && id !== "direct") {
      const saved = snap.settings.proxies
      const target = id === null ? { url: plan.url, user: proxy.username, pass: proxy.password } : saved.find(p => p.id === id)
      selected.probe = (signal, runCurl) => probeImportProxy(target, saved, signal, runCurl)
    }
    const pending = plan && plan.action !== "reuse" ? proxy : null
    // Keep only the information needed to detect an intervening edit.
    const before = new Map(snap.rows.map(({ key, id, user }) => [key, { id, user }]))
    const overrides = new Map(Object.entries(snap.provider.accountProxies ?? {}))
    return { ...selected, provider: snap.provider.id, proxyId: id, before, overrides, pending, reservation,
      replaceDefault: oauth && id === null && snap.provider.proxy !== selected.choice,
      maskProxy: proxyMask(snap, selected.choice, proxy) }
  }

  async function check(context) {
    const snap = await snapshot()
    if (snap.disabled || snap.provider.id !== context.provider) throw changed()
    if (context.pending) {
      // Two requests may both have verified through the same new proxy.
      // Only an exact match can replace a planned add with a reuse.
      let plan
      try { plan = planOne(snap.settings, snap.providers, context.pending, context.reservation) }
      catch { throw changed() }
      if (plan.id !== context.proxyId) {
        const saved = snap.settings.proxies?.find(p => p.id === plan.id)
        if (context.proxyId !== null || plan.action !== "reuse" || !saved ||
            (saved.user ?? "") !== (context.pending.username ?? "") ||
            (saved.pass ?? "") !== (context.pending.password ?? "")) throw changed()
      }
    }
    if (context.proxyId !== null && context.proxyId !== "direct" &&
        (!snap.settings.proxies?.some(p => p.id === context.proxyId) ||
         proxyFor(snap, context.proxyId).fingerprint !== context.fingerprint)) throw changed()
    return snap
  }

  // Local hits bypass the import queue. Serialize only the short binding
  // step with other enrollments, keeping the file revision guards in place.
  let lastBinding = Promise.resolve()
  function bind(context, users, oauth = false) {
    const task = lastBinding.then(() => bindChecked(context, users, oauth))
    lastBinding = task.catch(() => {})
    return task
  }

  async function bindChecked(context, users, oauth) {
    const keys = new Set(users.map(userKey))
    // Only match canonical login names, never aliases or a list delta.
    const snap = await check(context)
    const chosen = []
    for (const row of snap.rows) {
      if (!keys.has(row.key)) continue
      const previous = context.before.get(row.key)
      if (previous && previous.id !== row.id) continue
      // Keep newly discovered IDs for conflict recovery, even if the write throws.
      if (!previous) context.before.set(row.key, { id: row.id, user: row.user })
      const now = snap.provider.accountProxies?.[row.key]
      const native = oauth && !now && snap.provider.proxy === context.choice
      if (now !== context.overrides.get(row.key) && now !== context.choice && !native) continue
      chosen.push(row)
    }
    if (!chosen.length) return new Map()
    if (!context.pending && chosen.every(row => snap.provider.accountProxies?.[row.key] === context.choice)) {
      return new Map(chosen.map(row => [row.key, { ...identity(snap, row), proxy_bound: true }]))
    }
    // A different login can change the files between snapshot and exchange.
    // Retry only an unapplied local write, pinning even newly added logins.
    async function recheck(target) {
      const current = await check(target)
      const byKey = new Map(current.rows.map(row => [row.key, row]))
      for (const { key, id, home } of chosen) {
        const row = byKey.get(key)
        if (row?.id !== id || row.home !== home ||
            current.provider.accountProxies?.[key] !== snap.provider.accountProxies?.[key]) throw changed()
      }
      // Another writer took the newly created proxy. Leave its references intact.
      if (createdOrRenamed && Object.entries(current.provider.accountProxies ?? {}).some(
        ([key, value]) => value === target.choice && snap.provider.accountProxies?.[key] !== value)) throw changed()
      return current
    }

    async function writeChecked(initial, target, write) {
      let current = initial
      for (let attempt = 0; ; attempt++) {
        try { return await write(current) }
        catch (error) {
          if (!error.staleSnapshot || attempt >= 3) throw error
          await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)))
          current = await recheck(target)
        }
      }
    }

    let target = context
    let createdOrRenamed = false
    if (context.pending) {
      const saved = await writeChecked(snap, context, current =>
        writeProxies(current, data => importOne(data, current.providers, context.pending, context.reservation)))
      createdOrRenamed = saved.count > 0
      target = { ...context, pending: null, proxyId: saved.id, proxyName: saved.name,
        choice: "@" + saved.id, fingerprint: saved.fingerprint }
    }
    try {
      const binding = context.pending ? await recheck(target) : snap
      await writeChecked(binding, target, current =>
        assignProxy(current, chosen, target.choice, context.replaceDefault ? context.choice : undefined))
    } catch (error) {
      if (createdOrRenamed) await undoImport(target, snap.settings).catch(() => {})
      throw error
    }
    Object.assign(context, target)
    const verified = await check(target)
    const byKey = new Map(verified.rows.map(row => [row.key, row]))
    const bound = new Map()
    for (const { key, id } of chosen) {
      const row = byKey.get(key)
      if (row?.id === id && verified.provider.accountProxies?.[key] === target.choice) {
        bound.set(key, { ...identity(verified, row), proxy_bound: true })
      }
    }
    return bound
  }

  // Never restore a whole file over concurrent changes. The normal delete
  // guard also protects a new proxy if another account now references it.
  async function undoImport(target, original) {
    const latest = await config()
    const id = target.proxyId
    if (proxyFor(latest, id).fingerprint !== target.fingerprint) return
    const previous = original.proxies?.find(p => p.id === id)
    await writeProxies(latest, data => {
      const current = data.proxies.find(p => p.id === id)
      if (data.proxyNames?.[id] !== current.name) throw changed()
      if (previous) {
        if (data.proxies.some(p => p.id !== id && userKey(p.name) === userKey(previous.name))) throw changed()
        current.name = previous.name
      } else {
        deleteProxies(data, latest.providers, [id])
        if (!original.proxies && !data.proxies.length) delete data.proxies
      }
      // Restore just this alias, including the case where it never existed.
      if (Object.hasOwn(original.proxyNames ?? {}, id)) data.proxyNames[id] = original.proxyNames[id]
      else delete data.proxyNames[id]
      if (!original.proxyNames && !Object.keys(data.proxyNames).length) delete data.proxyNames
    })
  }

  return { proxies, accounts, identities, withPlansAndPins, prepare, check, bind }
}
