import { createHash } from "node:crypto"
import { problem } from "../../core/gateway.mjs"
import { accountStatus, accountSummary, planOf, quotaDetails } from "./status.mjs"
import { accountPage, pageOf } from "./list.mjs"
import { importIndices } from "../proxies/preview.mjs"
import { periods } from "../../core/periods.mjs"
import { createUsageReader, emptyUsage } from "./usage.mjs"
import { connectionTests } from "./connection.mjs"
import { groupedRead, quotaRefresh } from "./refresh.mjs"
import { createEnrollment } from "../onboarding/enrollment.mjs"
import { createProbe, savedProxies, proxyLabel, proxyOptionsPage, proxyPage, previewIndex, applyImport, saveProxy, deleteProxies } from "../proxies/service.mjs"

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
      // Usage may have updated the login since the plugin reported its sign-in plan.
      plan: planOf(l) || planOf(auth[l.home]?.metadata), lapsed: l.lapsed, paused: !!l.paused, offUntil: l.offUntil }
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

// A proxy name is sufficient for filters and counts. Resolve a sanitized address
// only for a URL search or a visible row, once per connection per snapshot.
function accountRouting(provider, settings, saved) {
  const named = new Map(saved.map(p => ["@" + p.id, p]))
  const urls = new Map()
  const own = l => Object.hasOwn(provider.accountProxies ?? {}, l.key) ? provider.accountProxies[l.key] : ""
  const value = l => own(l) || provider.proxy || settings.proxy || ""
  function proxyUrl(login) {
    const ref = value(login)
    if (!ref || ref === "direct") return ""
    if (!urls.has(ref)) {
      if (ref.startsWith("@")) urls.set(ref, named.has(ref) ? proxyLabel(named.get(ref)).url : "")
      else {
        try { urls.set(ref, checkedAddress(ref)) }
        catch { urls.set(ref, "") }
      }
    }
    return urls.get(ref)
  }
  function proxyMode(login) {
    const ref = value(login)
    if (!ref || ref === "direct") return ref ? "直连" : "系统默认"
    if (ref.startsWith("@")) return named.get(ref)?.name ? "" : "代理已失效"
    return proxyUrl(login) ? "自定义代理" : "代理地址异常"
  }
  const proxyName = login => named.get(value(login))?.name || proxyMode(login)
  function detail(login) {
    const ref = own(login)
    const source = ref ? "账号" : provider.proxy ? "供应商" : "全局"
    const choice = ref && !ref.startsWith("@") && ref !== "direct" ? "custom" : ref
    return { source, choice, name: proxyName(login), url: proxyUrl(login) }
  }
  return { proxyMode, proxyName, proxyUrl, detail }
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

  // Keep only the provider's identity index between polls, never a tab's page or credentials.
  let identities
  function indexAccounts({ provider, rows }) {
    identities = { id: provider.id, rows: rows.map(({ id, key }) => ({ id, key })), at: Date.now() }
  }

  async function scope(query) {
    if (!identities || Date.now() - identities.at >= 30000) indexAccounts(await refreshSnapshot())
    const { id, rows } = identities
    const ids = query.ids == null ? null : new Set(query.ids.split(","))
    const { items, ...meta } = pageOf(ids ? rows.filter(row => ids.has(row.id)) : rows, query)
    return { id, rows, items, meta }
  }

  async function stats(query = {}) {
    const { id, items, meta } = await scope(query)
    const totals = items.length && await usage(id, (await store.read("settings.json")).value, Date.now(), { keys: items.map(l => l.key) })
    return { ...meta, stats: Object.fromEntries(items.map(l => [l.id, readings(totals, l.key)])) }
  }

  async function proxyoptions(query = {}) {
    const { settings, proxyRevision } = await config()
    return { ...proxyOptionsPage(settings, query), proxyRevision }
  }

  // Coalesce concurrent list reads. Writes still take a fresh snapshot for revision checks.
  const listSnapshot = groupedRead(() => snapshot(true))
  const readLanes = groupedRead(() => gateway.lanes())
  const readStatusFiles = groupedRead(async () => {
    const warnings = []
    const optional = async name => {
      try { return (await store.read(name, {}, true)).value }
      catch { warnings.push(name + " 暂不可读"); return {} }
    }
    const [quotas, misses, rests, notices] = await Promise.all([
      optional("quotas.json"), optional("quota-misses.json"), optional("rests.json"), optional("limit-notices.json"),
    ])
    return { quotas, misses, rests, notices, warnings }
  })

  async function state(query = {}) {
    const proxyView = query.view === "proxies", selection = query.projection === "selection"
    const snap = await (proxyView ? refreshSnapshot() : listSnapshot())
    const { provider, settings, providers, rows, revision, proxyRevision, disabled } = snap
    const warnings = []
    const id = provider.id
    const base = { revision, proxyRevision, warnings, admin: !!snap.live }
    if (proxyView && selection) return { ...base, ...proxyPage(settings, providers, query) }
    const saved = savedProxies(settings)
    const routing = accountRouting(provider, settings, saved)
    if (proxyView) {
      const counts = new Map()
      for (const login of rows) {
        const name = routing.proxyName(login)
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }
      return { ...base, ...proxyPage(settings, providers, query, counts) }
    }

    indexAccounts(snap)
    const logins = snap.live?.account?.logins
    const byUser = new Map()
    for (const row of Array.isArray(logins) ? logins : []) {
      if (typeof row?.user !== "string") continue
      const key = keyOf(row.user)
      if (!byUser.has(key)) byUser.set(key, row)
    }
    const live = snap.live && { ...snap.live, byUser }
    if (disabled) warnings.push("Magpie 已关闭订阅账号发现")
    else if (!live) warnings.push("仅显示文件快照，实时状态、启停和移除账号需要本机 Admin 密钥及已启用的 agy-cli")
    if (Object.keys(settings.modelProxies ?? {}).some(k => k.startsWith(id + "/"))) warnings.push("部分模型使用独立代理，优先于账号默认代理")

    const needLanes = query.sort === "busy" || query.status === "in-flight"
    const [files, lanes] = await Promise.all([
      readStatusFiles(),
      needLanes && rows.length ? readLanes().catch(() => null) : null,
    ])
    warnings.push(...files.warnings)
    const now = Date.now()
    const context = { ...files, id, provider, live, now }
    const quota = l => files.quotas?.[id + "/" + l.key]?.quota
    const name = l => provider.accountNames?.[l.key] || l.user
    const plan = l => planOf(byUser.get(l.key)) || l.plan || planOf(quota(l))
    async function readUsage(items, sort, period) {
      if (!items.length) return new Map()
      try { return await usage(id, settings, now, { keys: items.map(l => l.key), sort, period }) }
      catch {
        warnings.push("请求日志读取失败，统计暂不可用")
        return null
      }
    }

    // Phase 1: compare scalar keys and compute provider-wide counts.
    const { items, ...meta } = await accountPage(rows, saved, query, {
      ...routing, plan, name, usage: readUsage,
      summary: login => accountSummary(context, login, query),
      busy: l => lanes ? lanes[id + "@" + l.key]?.busy ?? 0 : null,
      prices: async period => {
        try { return (await priceIndex(period, id)).totals }
        catch { warnings.push("用量金额暂不可用"); return null }
      },
    })
    if (selection) return { ...base, ...meta, accounts: items.map(l => ({
      id: l.id, user: l.user, name: name(l), on: l.on, proxy: { name: routing.proxyName(l) },
    })) }

    // Phase 2: materialize status, window, usage and routing details only on this page.
    const totals = await readUsage(items)
    const accounts = items.map(login => {
      const { key, user, on, first, joinedAt } = login
      return { id: login.id, user, name: name(login), on, first, joinedAt, plan: plan(login),
        until: byUser.get(key)?.until || quota(login)?.until || null,
        proxy: routing.detail(login),
        limit: provider.accountConcurrency?.[key] ?? provider.maxConcurrency ?? live?.pluginConcurrency ?? null,
        ...accountStatus({ ...context, user, login }), ...readings(totals, key) }
    })
    if (needLanes) base.concurrency = lanes ? lanePage(id, rows, items, lanes) : null
    return { ...base, ...meta, accounts, proxies: [] }
  }

  // Share each summary between the list, expanded rows and other open tabs.
  const prices = new Map()
  async function costs(hours, query = {}) {
    const { id, items, meta } = await scope(query)
    if (!periods.includes(hours)) throw problem("不支持的用量窗口")
    if (!items.length) return { ...meta, costs: {} }
    const { totals, at } = await priceIndex(hours, id)
    const costs = Object.create(null)
    for (const row of items) {
      const cost = totals.get(row.key)
      if (cost) costs[row.id] = cost
    }
    return { ...meta, costs, at }
  }

  async function priceIndex(hours, id) {
    let entry = prices.get(hours)
    if (entry?.id !== id || Date.now() - entry.at >= 30000) {
      entry = { id, at: Date.now(), pending: gateway.costs(id, hours, true) }
      prices.set(hours, entry)
    }
    return { totals: await entry.pending, at: entry.at }
  }

  async function lanes(query = {}) {
    const { id, rows, items, meta } = await scope(query)
    if (!rows.length) return { ...meta, lanes: {}, active: 0 }
    return { ...meta, ...lanePage(id, rows, items, await readLanes()) }
  }

  function lanePage(id, rows, items, data) {
    const lanes = Object.create(null)
    const active = rows.reduce((sum, row) => sum + (data[id + "@" + row.key]?.busy ?? 0), 0)
    for (const row of items) {
      const lane = data[id + "@" + row.key]
      if (lane) lanes[row.id] = { busy: lane.busy, waiting: lane.waiting, limit: lane.limit }
    }
    return { lanes, active }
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

  // Page turns only need the redacted plan. Never cache uploaded credentials.
  const previews = new Map()
  async function imports(body, save) {
    const { payload, revision } = body
    const { s, p, settings, providers, proxyRevision } = await config()
    if (!save && !payload && revision) {
      const entry = previews.get(revision)
      if (!entry || entry.proxyRevision !== proxyRevision || entry.expires <= Date.now()) {
        throw problem("预览已失效或代理配置已变化，请重新预览", 409)
      }
      return { ...entry.index, revision }
    }
    // Bind the preview to both files and to the actual submitted connection data.
    const token = digest([s.revision, p.revision, payload])
    if (save && revision !== token) throw stale()
    let preview
    try { preview = previewIndex(settings, providers, payload) }
    catch { throw problem("无法解析 sub2api 代理，请检查文件及已有代理配置") }
    if (!save) {
      previews.delete(token)
      if (previews.size >= 4) previews.delete(previews.keys().next().value)
      previews.set(token, { index: preview, proxyRevision, expires: Date.now() + 10 * 60_000 })
      return { ...preview, revision: token }
    }
    const indices = importIndices(preview, body)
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

  async function removeaccount({ id, revision }) {
    if (typeof id !== "string" || !id.trim()) throw problem("请选择要移除的账号")
    const snap = await snapshot(true)
    if (revision !== snap.revision) throw stale()
    const [login] = selected(snap, [id])
    if (!snap.live) throw problem("无法核对账号，请检查本机 Admin 密钥和 agy-cli 状态", 403)
    if (!snap.live.account.logins?.some(row => row.user === login.user)) throw stale()
    // Only Magpie can forget a sign-in and promote the next account. Never
    // retry a destructive request or send a caller-supplied login name.
    await gateway.forget(snap.provider.id, login.user)
    const latest = await snapshot()
    if (latest.disabled || latest.rows.some(row => row.id === id || row.key === login.key)) {
      throw problem("未能确认账号已移除，请刷新列表核对", 502)
    }
    identities = null
    return { ok: true }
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
    return { entry, at: entry?.quota?.windows?.length ? Date.parse(entry.at) || 0 : 0,
      failure: miss?.why ? digest([miss.to, miss.why]) : null }
  }

  async function readQuota(provider, login) {
    // A rate-limited request can return HTTP 200 without a fresh reading.
    const before = await quotaReading(provider, login.key)
    const result = await gateway.refresh(provider, login.user)
    const after = await quotaReading(provider, login.key)
    const failed = result?.failed || (after.failure && after.failure !== before.failure)
    const outcome = after.at > before.at ? "updated" : failed ? "failed" : "unchanged"
    return { outcome, entry: after.entry }
  }

  const refreshSnapshot = groupedRead(snapshot)
  const { refresh: refreshOne, ...batch } = quotaRefresh(async ids => {
    const snap = await refreshSnapshot()
    return { provider: snap.provider.id, logins: selected(snap, ids) }
  }, readQuota)
  // Both entry points reserve the same account. Only the external API needs
  // the windows from the exact snapshot used to determine the outcome.
  async function refresh({ id }) {
    const { outcome } = await refreshOne({ id })
    return { ok: outcome !== "failed", outcome }
  }

  async function refreshAccount(account_id) {
    const { outcome, entry } = await refreshOne({ id: account_id })
    return { account_id, outcome, ...quotaDetails(entry) }
  }

  const tests = connectionTests(gateway, async ids => {
    const snap = await snapshot()
    return { provider: snap.provider.id, logins: selected(snap, ids) }
  })
  const enrollment = createEnrollment(snapshot, config, assignProxy, writeProxies, gateway, store)
  const probe = createProbe(store)
  return { state, proxyoptions, lanes, costs, usage: stats, refresh, ...batch, ...tests,
    enrollment: { ...enrollment, refreshAccount }, probe, probebatch: probe.batch,
    hasAdmin: () => gateway.hasAdmin(), admin: ({ key }) => gateway.configure(key),
    saveproxy: data => editProxies(data, false), deleteproxies: data => editProxies(data, true),
    preview: data => imports(data, false), import: data => imports(data, true),
    proxy: data => change(data, false), toggle: data => change(data, true), removeaccount }
}
