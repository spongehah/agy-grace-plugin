import { createHash } from "node:crypto"
import { problem } from "../../core/gateway.mjs"
import { accountStatus } from "./status.mjs"
import { periods } from "../../core/periods.mjs"
import { createUsageReader, emptyUsage } from "./usage.mjs"
import { connectionTests } from "./connection.mjs"
import { groupedRead, quotaRefresh } from "./refresh.mjs"
import { createEnrollment } from "../onboarding/enrollment.mjs"
import { createProbe, listProxies, previewImport, applyImport, saveProxy, deleteProxies } from "../proxies/service.mjs"

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const keyOf = user => user.trim().toLowerCase()
const stale = () => problem("配置或账号已发生变化，请刷新后重试", 409)
const ambiguous = () => problem("账号或供应商标识冲突，请先在 Magpie 中核对", 409)
const isEndpoint = p => p.chat || p.responses || p.anthropic || p.gemini || p.decide || p.vertex
const object = value => value && typeof value === "object" && !Array.isArray(value)

function providerOf(data) {
  // Magpie reserves the original name for a pre-existing custom endpoint.
  const rows = data.providers ?? []
  const id = rows.some(p => p.id === "agy-cli" && isEndpoint(p)) ? "agy-cli-plugin" : "agy-cli"
  const matches = rows.filter(p => p.id === id)
  const provider = matches[0] ?? { id }
  if (matches.length > 1 || isEndpoint(provider) || provider.key || provider.keys?.length ||
      (provider.accountProxies != null && !object(provider.accountProxies))) throw ambiguous()
  return provider
}

function accounts(logins, auth) {
  if (!Array.isArray(logins) || !object(auth)) throw ambiguous()
  const rows = logins.filter(l => l?.agent === "plugin:agy-cli" && !l.hidden &&
    /^agy-cli(?:#.+)?$/.test(l.home) && Object.hasOwn(auth, l.home))
  const first = rows.find(l => l.first) ?? rows[0]
  const used = new Set(), ids = new Set()
  return rows.map(l => {
    const user = l.user?.trim()
    if (!user) throw ambiguous()
    const key = keyOf(user)
    const id = l.id || createHash("sha256").update("magpie login\n" + l.agent + "\n" + key).digest("hex").slice(0, 16)
    if (used.has(key) || ids.has(id) || typeof id !== "string") throw ambiguous()
    used.add(key)
    ids.add(id)
    const resumes = l.offUntil && !(Date.parse(l.offUntil) > Date.now())
    // Magpie stamps a newly discovered plugin login slot with Seen.
    const seen = typeof l.seen === "string" ? Date.parse(l.seen) : NaN
    return { id, user, key, home: l.home, first: first === l, on: first === l || !!l.on || !!resumes,
      joinedAt: seen > 0 ? new Date(seen).toISOString() : null,
      plan: l.plan, lapsed: l.lapsed, paused: !!l.paused, offUntil: l.offUntil }
  })
}

function checkedAddress(choice) {
  try {
    if (typeof choice !== "string" || /[\s\\]/.test(choice)) throw new Error()
    const url = new URL(choice.includes("://") ? choice : "http://" + choice)
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) ||
        !url.hostname || url.port === "0" || url.search || url.hash || (url.pathname && url.pathname !== "/")) throw new Error()
    return url.protocol + "//" + url.host
  } catch {
    throw problem("请输入有效的 HTTP、HTTPS、SOCKS5 或 SOCKS5H 代理地址")
  }
}

function accountProxy(provider, key, settings, proxies) {
  const own = Object.hasOwn(provider.accountProxies ?? {}, key) ? provider.accountProxies[key] : ""
  const value = own || provider.proxy || settings.proxy || ""
  const source = own ? "账号" : provider.proxy ? "供应商" : "全局"
  const choice = own && !own.startsWith("@") && own !== "direct" ? "custom" : own
  if (!value || value === "direct") return { source, choice, name: value ? "直连" : "系统默认", url: "" }
  if (value.startsWith("@")) {
    const item = proxies.find(p => "@" + p.id === value)
    return { source, choice, name: item?.name || "代理已失效", url: item?.url || "" }
  }
  try { return { source, choice, name: "自定义代理", url: checkedAddress(value) } }
  catch { return { source, choice, name: "代理地址异常", url: "" } }
}

function selected(state, ids) {
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw problem("请选择账号")
  // Concurrent workers can resolve multiple queued IDs from the same snapshot.
  const byId = state.byId ??= new Map(state.rows.map(l => [l.id, l]))
  return ids.map(id => {
    const login = byId.get(id)
    if (!login) throw stale()
    return login
  })
}

export function createManager(store, gateway, directory) {
  const usage = createUsageReader(directory)
  let current
  async function config() {
    const [s, p] = await Promise.all([store.read("settings.json"), store.read("providers.json")])
    return { s, p, settings: s.value, providers: p.value, proxyRevision: digest([s.revision, p.revision]) }
  }

  async function snapshot(withLive = false) {
    const base = await config()
    const { settings, providers, s, p } = base
    const provider = providerOf(providers)
    const disabled = settings.noAccountDiscovery || !/^(0|false|)$/i.test(process.env.MAGPIE_NO_ACCOUNTS ?? "")
    // The host reconciles new sign-ins into logins.json while listing providers.
    // Read the resulting slots after the request, including on the very first load.
    const live = withLive && !disabled ? await gateway.live(provider.id).catch(() => null) : null
    const dependencies = { "settings.json": s.revision }
    let rows = []
    if (!disabled) {
      const [logins, auth] = await Promise.all([store.read("logins.json", []), store.read("plugin-auth.json")])
      rows = accounts(logins.value, auth.value)
      dependencies["logins.json"] = logins.revision
      dependencies["plugin-auth.json"] = auth.revision
    }
    const revision = digest([s.revision, p.revision, provider.id, rows])
    return { ...base, provider, rows, revision, disabled, dependencies, live }
  }

  function readings(totals, key) {
    return totals?.get(key) ?? { lastUsed: null, usage: totals ? emptyUsage() : [] }
  }

  async function stats() {
    if (!current?.rows.length) return { stats: {} }
    const { id, rows } = current
    const totals = await usage(id, (await store.read("settings.json")).value)
    return { stats: Object.fromEntries(rows.map(l => [l.id, readings(totals, l.key)])) }
  }

  async function state() {
    const { provider, settings, providers, rows, revision, proxyRevision, disabled, live } = await snapshot(true)
    const warnings = []
    const id = provider.id
    const proxies = listProxies(settings, providers)
    const optional = async name => {
      try { return (await store.read(name)).value }
      catch { warnings.push(name + " 暂不可读"); return {} }
    }
    const [totals, quotas, misses, rests, notices] = await Promise.all([
      rows.length ? usage(id, settings).catch(() => null) : new Map(),
      optional("quotas.json"), optional("quota-misses.json"), optional("rests.json"), optional("limit-notices.json"),
    ])
    if (disabled) warnings.push("Magpie 已关闭订阅账号发现")
    else if (!live) warnings.push("仅显示文件快照，实时状态和启停需要本机 Admin 密钥及已启用的 agy-cli")
    if (!totals) warnings.push("请求日志读取失败，统计暂不可用")
    if (Object.keys(settings.modelProxies ?? {}).some(k => k.startsWith(id + "/"))) warnings.push("部分模型使用独立代理，优先于账号默认代理")
    const items = rows.map(login => {
      const { key, user, on, first } = login
      const status = accountStatus({ id, user, login, provider, rests, notices, quotas, misses, live })
      const active = live?.account.logins?.find(l => l.user === user)
      return { id: login.id, user, name: provider.accountNames?.[key] || user, on, first,
        joinedAt: login.joinedAt,
        plan: active?.plan || login.plan || quotas?.[id + "/" + key]?.quota?.plan || "",
        until: active?.until || quotas?.[id + "/" + key]?.quota?.until || null,
        proxy: accountProxy(provider, key, settings, proxies),
        limit: provider.accountConcurrency?.[key] ?? provider.maxConcurrency ?? live?.pluginConcurrency ?? null,
        ...status, ...readings(totals, key) }
    })
    current = { id, rows: rows.map(({ id, key }) => ({ id, key })) }
    return { revision, proxyRevision, accounts: items, proxies, admin: !!live, warnings }
  }

  // Share each summary between the list, expanded rows and other open tabs.
  const prices = new Map()
  async function costs(hours) {
    if (!periods.includes(hours)) throw problem("不支持的用量窗口")
    if (!current?.rows.length) return { costs: {} }
    const { id, rows } = current
    let entry = prices.get(hours)
    if (entry?.id !== id || Date.now() - entry.at >= 30000) {
      entry = { id, at: Date.now(), pending: gateway.costs(id, hours) }
      prices.set(hours, entry)
    }
    const totals = await entry.pending
    const costs = Object.create(null)
    for (const row of rows) {
      if (totals.has(row.key)) costs[row.id] = totals.get(row.key)
    }
    return { costs, at: entry.at }
  }

  async function lanes() {
    const { id, rows } = current ?? { rows: [] }
    if (!rows.length) return { lanes: {} }
    const data = await gateway.lanes()
    const lanes = Object.create(null)
    for (const row of rows) {
      const lane = data[id + "@" + row.key]
      if (lane) lanes[row.id] = { busy: lane.busy, waiting: lane.waiting, limit: lane.limit }
    }
    return { lanes }
  }

  // Share the same guarded settings write for imports and manual changes.
  function writeProxies({ s, p, dependencies }, mutate) {
    return store.update("settings.json", s.revision, data => {
      const result = mutate(data)
      if (result?.count) {
        if (data.proxyNames != null && !object(data.proxyNames)) throw stale()
        const rows = result.id ? data.proxies.filter(p => p.id === result.id) : data.proxies
        data.proxyNames = { ...data.proxyNames, ...Object.fromEntries(rows.map(x => [x.id, x.name])) }
      }
      return result
    }, { ...dependencies, "providers.json": p.revision })
  }

  async function editProxies(input, remove) {
    const snap = await config()
    if (input.revision !== snap.proxyRevision) throw stale()
    return writeProxies(snap, data => remove
      ? deleteProxies(data, snap.providers, input.ids)
      : saveProxy(data, input))
  }

  // Bind the preview to both files and to the actual submitted connection data.
  async function imports({ payload, revision, indices }, save) {
    const { s, p, settings, providers } = await config()
    const token = digest([s.revision, p.revision, payload])
    if (save && revision !== token) throw stale()
    let preview
    try { preview = previewImport(settings, providers, payload) }
    catch { throw problem("无法解析 sub2api 代理，请检查文件及已有代理配置") }
    if (!save) return { ...preview, revision: token }
    return writeProxies({ s, p }, data => {
      try { return applyImport(data, providers, payload, indices) }
      catch { throw problem("请选择有效代理并重新预览") }
    })
  }

  async function change({ ids, revision, choice, on }, toggle) {
    const snap = await snapshot()
    if (revision !== snap.revision) throw stale()
    const chosen = selected(snap, ids)
    const id = snap.provider.id
    if (toggle) {
      if (typeof on !== "boolean") throw problem("请选择开关状态")
      if (!on && !snap.rows.some(l => !ids.includes(l.id) && l.on && !l.lapsed)) throw problem("至少保留一个可用账号")
      async function setEnabled(l) {
        try {
          if (l.on !== on) await gateway.toggle(id, l.user, on)
          return { id: l.id, ok: true }
        } catch (err) {
          return { id: l.id, ok: false, error: err.status ? err.message : "启停失败，请刷新核对" }
        }
      }
      // Turning off the primary promotes another enabled login. Let the
      // other changes settle first so the host cannot promote a retiring row.
      const primary = !on && chosen.find(l => l.first)
      const results = await Promise.all(chosen.filter(l => l !== primary).map(setEnabled))
      if (primary) {
        const latest = await snapshot()
        const current = latest.rows.find(l => l.id === primary.id)
        if (latest.provider.id !== id || current?.key !== primary.key || !current.first ||
            !latest.rows.some(l => !ids.includes(l.id) && l.on && !l.lapsed)) {
          results.push({ id: primary.id, ok: false, error: "首选账号或可用账号已变化，请刷新核对" })
        } else results.push(await setEnabled(current))
      }
      return { results }
    }
    return assignProxy(snap, chosen, choice)
  }

  function assignProxy(snap, chosen, choice, nativeDefault) {
    if (typeof choice !== "string" || choice.trim() !== choice) throw problem("代理设置无效")
    if (choice.startsWith("@")) {
      if (!snap.settings.proxies?.some(x => "@" + x.id === choice)) throw stale()
    } else if (choice && choice !== "direct") checkedAddress(choice)
    return store.update("providers.json", snap.p.revision, data => {
      const provider = providerOf(data)
      const map = new Map(Object.entries(provider.accountProxies ?? {}))
      let count = 0
      // Magpie can keep the first OAuth account's connection as its default.
      // Replace only the exact connection saved by this login.
      if (nativeDefault && provider.proxy === nativeDefault) {
        provider.proxy = choice
        count++
      }
      for (const { key } of chosen) {
        if ((map.get(key) || "") === choice) continue
        if (choice) map.set(key, choice)
        else map.delete(key)
        count++
      }
      if (!count) return { count }
      data.providers ??= []
      if (!data.providers.includes(provider)) data.providers.push(provider)
      if (map.size) provider.accountProxies = Object.fromEntries(map)
      else delete provider.accountProxies
      provider.edited = new Date().toISOString()
      return { count }
    }, snap.dependencies)
  }

  const quotaFiles = groupedRead(async () => {
    const [quotas, misses] = await Promise.all([store.read("quotas.json"), store.read("quota-misses.json")])
    return { quotas: quotas.value, misses: misses.value }
  })
  async function quotaReading(provider, key) {
    const { quotas, misses } = await quotaFiles()
    const entry = quotas?.[provider + "/" + key]
    const miss = misses?.[provider + "|" + key]?.at(-1)
    return { at: entry?.quota?.windows?.length ? Date.parse(entry.at) || 0 : 0,
      failure: miss?.why ? digest([miss.to, miss.why]) : null }
  }

  async function readQuota(provider, login) {
    // A rate-limited request can return HTTP 200 without a fresh reading.
    const before = await quotaReading(provider, login.key)
    const result = await gateway.refresh(provider, login.user)
    const after = await quotaReading(provider, login.key)
    const failed = result?.failed || (after.failure && after.failure !== before.failure)
    const outcome = after.at > before.at ? "updated" : failed ? "failed" : "unchanged"
    return { ok: outcome !== "failed", outcome }
  }

  const refreshSnapshot = groupedRead(snapshot)
  const refresh = quotaRefresh(async ids => {
    const snap = await refreshSnapshot()
    return { provider: snap.provider.id, logins: selected(snap, ids) }
  }, readQuota)
  const tests = connectionTests(gateway, async ids => {
    const snap = await snapshot()
    return { provider: snap.provider.id, logins: selected(snap, ids) }
  })
  const enrollment = createEnrollment(snapshot, config, assignProxy, writeProxies, gateway, store)
  const probe = createProbe(store)
  return { state, lanes, costs, usage: stats, ...refresh, ...tests, enrollment, probe, probebatch: probe.batch,
    hasAdmin: () => gateway.hasAdmin(), admin: ({ key }) => gateway.configure(key),
    saveproxy: data => editProxies(data, false), deleteproxies: data => editProxies(data, true),
    preview: data => imports(data, false), import: data => imports(data, true),
    proxy: data => change(data, false), toggle: data => change(data, true) }
}
