import { createHmac, randomBytes } from 'node:crypto'
import { problem } from '../../core/gateway.mjs'
import { pageOf } from '../accounts/list.mjs'
import { testImportProxy, testProxy } from './probe.mjs'

// Never expose a saved login, SSH key, query string or the imported proxy_key.
function address(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const url = new URL(raw.includes('://') ? raw.trim() : 'http://' + raw.trim())
    if (!url.hostname || !['http:', 'https:', 'socks5:', 'socks5h:', 'ssh:'].includes(url.protocol)) return null
    const port = url.port || ({ 'http:': '80', 'https:': '443' })[url.protocol]
    const endpoint = url.hostname.toLowerCase() + (port ? ':' + port : '')
    return {
      url: url.protocol + '//' + endpoint,
      mergeable: url.protocol !== 'ssh:' && !url.username && !url.password &&
        !url.search && !url.hash && (!url.pathname || url.pathname === '/'),
    }
  } catch {
    return null
  }
}

export function savedProxies(settings) {
  const saved = settings.proxies === undefined ? [] : settings.proxies
  if (!Array.isArray(saved) || saved.some(p => !p?.id || typeof p.id !== 'string' || typeof p.name !== 'string') ||
      new Set(saved.map(p => p.id)).size !== saved.length) {
    throw new Error('Magpie 代理配置格式异常')
  }
  return saved
}

function accountUses(providers, wanted) {
  const uses = new Map()
  for (const p of providers.providers ?? []) {
    for (const ref of Object.values(p.accountProxies ?? {})) {
      const id = ref.trim()
      if (wanted && !wanted.has(id.slice(1))) continue
      uses.set(id, (uses.get(id) ?? 0) + 1)
    }
  }
  return uses
}

// Match Magpie's native delete guard, including choices outside agy-cli.
function references(settings, providers, saved, uses, wanted) {
  const refs = new Map()
  function add(value, label) {
    if (!value?.trim().startsWith('@')) return
    const id = value.trim().slice(1)
    if (wanted && !wanted.has(id)) return
    if (!refs.has(id)) refs.set(id, new Set())
    refs.get(id).add(label)
  }
  add(settings.proxy, '全局代理')
  add(settings.pluginProxy, '插件下载')
  add(settings.updateProxy, '应用更新')
  add(settings.syncProxy, '同步备份')
  for (const value of Object.values(settings.modelProxies ?? {})) add(value, '模型代理')
  for (const p of providers.providers ?? []) add(p.proxy, '供应商代理')
  for (const [value, count] of uses) add(value, count + ' 个账号或密钥')
  for (const group of saved) {
    for (const member of group.members ?? []) add('@' + member, '代理组「' + group.name + '」')
  }
  return refs
}

function editable(p) {
  return !p.members?.length && !!address(p.url)?.mergeable
}

// Invalidate results when a proxy or a group member changes. A per-process
// key keeps the fingerprint from exposing a reusable password hash.
const signingKey = randomBytes(32)
function testKey(proxy, byID) {
  const members = proxy.members?.map(id => byID.get(id))
  return createHmac('sha256', signingKey).update(JSON.stringify([proxy, members])).digest('hex')
}

export function proxyLabel(p) {
  return { id: p.id, name: p.name, url: p.members?.length ? '代理组' : address(p.url)?.url ?? '' }
}

// Match against the same sanitized address the UI displays, never credentials.
function matchingProxies(saved, query) {
  const q = (query.q ?? '').trim().toLowerCase()
  if (!q) return saved
  return saved.filter(p => p.name.toLowerCase().includes(q) ||
    (p.name + ' ' + proxyLabel(p).url).toLowerCase().includes(q))
}

export function proxyOptionsPage(settings, query = {}) {
  const { items, ...meta } = pageOf(matchingProxies(savedProxies(settings), query), query)
  return { ...meta, proxies: items.map(proxyLabel) }
}

// A visible group needs its off-page members for its fingerprint. A visible
// member also needs the names of off-page groups that prevent its removal.
function details(settings, providers, saved, items, selection, accountCounts) {
  if (!items.length) return []
  const wanted = new Set(items.map(p => p.id))
  const uses = accountUses(providers, wanted)
  const refs = references(settings, providers, saved, uses, wanted)
  const byID = items.some(p => p.members?.length) ? new Map(saved.map(p => [p.id, p])) : null
  return items.map(p => {
    const row = { ...proxyLabel(p), uses: uses.get('@' + p.id) ?? 0,
      blockedBy: Array.from(refs.get(p.id) ?? []), testKey: testKey(p, byID) }
    if (selection) return row
    if (accountCounts) row.accountCount = accountCounts.get(p.name) ?? 0
    return { ...row, hasUser: !!p.user, hasPass: !!p.pass, editable: editable(p) }
  })
}

export function proxyPage(settings, providers, query = {}, accountCounts = new Map()) {
  const saved = savedProxies(settings)
  const matches = matchingProxies(saved, query)
  const { items, ...meta } = pageOf(matches, query)
  const selection = query.projection === 'selection'
  const proxies = details(settings, providers, saved, items, selection, accountCounts)
  if (selection) return { ...meta, proxies }
  let probeCount = 0
  for (const p of matches) {
    if (p.members?.length || !/^\s*ssh:/i.test(p.url)) probeCount++
  }
  return { ...meta, proxies, accounts: [], probeCount }
}

export function listProxies(settings, providers) {
  const saved = savedProxies(settings)
  return details(settings, providers, saved, saved)
}

function newID(ids) {
  let id
  do { id = 'px' + randomBytes(5).toString('hex') } while (ids.has(id))
  ids.add(id)
  return id
}

export function saveProxy(settings, input) {
  const saved = savedProxies(settings)
  const old = saved.find(p => p.id === input.id)
  if (input.id !== undefined && !old) throw problem('代理已不存在，请刷新列表', 409)
  if (old && !editable(old)) throw problem('请在 Magpie 网络设置中编辑此代理')
  const { name, protocol, host, port, username, password, clearAuth } = input
  const row = {}
  const error = parseRow({ name, protocol, host, port, username, password }, row)
  if (error) throw problem(error)
  if (saved.some(p => p !== old && p.name.trim().toLowerCase() === row.name.toLowerCase())) {
    throw problem('代理名称已存在，请换一个名称')
  }
  const user = username?.trim()
  if ([user, password].some(s => s && /[\x00-\x1f\x7f]/.test(s))) throw problem('代理凭据中不能包含控制字符')
  // Never silently transfer credentials to a different server.
  if (old && address(old.url).url !== row.url && clearAuth !== true &&
      ((old.user && !user) || (old.pass && !password))) {
    throw problem('连接地址已更改，请重新输入原有凭据或明确清除')
  }
  const proxy = old ?? { id: newID(new Set(saved.map(p => p.id))) }
  proxy.name = row.name
  proxy.url = row.url
  if (clearAuth === true) {
    delete proxy.user
    delete proxy.pass
  } else {
    if (user) proxy.user = user
    if (password) proxy.pass = password
  }
  if (!old) saved.push(proxy)
  settings.proxies = saved
  // Magpie mirrors the first member for clients predating proxy groups.
  for (const group of saved) {
    if (group.members?.[0] !== proxy.id) continue
    for (const field of ['url', 'user', 'pass', 'key', 'hostKey']) {
      if (proxy[field]) group[field] = proxy[field]
      else delete group[field]
    }
  }
  return { count: 1 }
}

export function deleteProxies(settings, providers, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
    throw problem('请选择要删除的代理')
  }
  const saved = savedProxies(settings)
  const removing = new Set(ids)
  const keep = saved.filter(p => !removing.has(p.id))
  if (saved.length - keep.length !== ids.length) throw problem('代理已变更，请刷新后重试', 409)
  const maps = [settings.modelProxies, ...(providers.providers ?? []).map(p => p.accountProxies)]
  if (maps.some(m => m != null && (typeof m !== 'object' || Array.isArray(m))) ||
      saved.some(p => p.members != null && !Array.isArray(p.members))) throw problem('无法核实代理引用，未删除', 409)
  const refs = references(settings, providers, saved, accountUses(providers))
  if (ids.some(id => refs.has(id))) throw problem('有代理仍被引用，未删除任何项目，请刷新后重试', 409)
  settings.proxies = keep
  return { count: ids.length }
}

// The gateway's live group health is private. Check actual members instead
// of using the legacy address copied from the group's first member.
async function probeSaved(proxy, byID, test, signal) {
  async function check(member, timeout = 10000) {
    try { return await test(member, timeout, signal) }
    catch { return { ok: false, error: '代理测试失败' } }
  }
  if (!proxy.members?.length) return check(proxy)
  const members = [...new Set(proxy.members)].map(id => byID.get(id))
    .filter(p => p && !p.members?.length && !/^ssh:/i.test(p.url))
  if (!members.length) return { ok: false, error: '无可测试的成员，请在 Magpie 中测试' }
  let best
  if (proxy.mode === 'latency') {
    // Measure together, breaking equal latencies in the configured order.
    const results = await Promise.all(members.map(member => check(member)))
    for (const [index, result] of results.entries()) {
      if (result.ok && (!best || result.ms < best.ms)) best = { ...result, member: members[index].name }
    }
  } else {
    const deadline = Date.now() + 10000
    for (const [index, member] of members.entries()) {
      const left = deadline - Date.now()
      if (left <= 0 || signal.aborted) break
      const budget = Math.min(left, Math.max(1000, Math.floor(left / (members.length - index))))
      const result = await check(member, budget)
      if (result.ok) return { ...result, member: member.name }
    }
  }
  return best ?? { ok: false, error: '测试时间内没有可连接的成员' }
}

// Probe the exact route selected for this import, without sharing a UI probe.
export async function probeImportProxy(proxy, saved, signal, runCurl) {
  const byID = proxy.members?.length ? new Map(saved.map(p => [p.id, p])) : null
  const test = (member, timeout) => testImportProxy(member, timeout, signal, runCurl)
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    if ((await probeSaved(proxy, byID, test, signal)).ok) return true
  }
  return false
}

export function createProbe(store, test = (proxy, timeout, signal) => testProxy(proxy, timeout, undefined, signal)) {
  const pending = new Map()
  function acquire({ id, testKey: key }, byID) {
    const proxy = byID.get(id)
    if (!proxy || key !== testKey(proxy, byID)) throw problem('代理已变更，请刷新列表后重试', 409)
    if (!proxy.members?.length && /^ssh:/i.test(proxy.url)) throw problem('请在 Magpie 中测试 SSH 代理')
    let entry = pending.get(key)
    if (!entry) {
      entry = { key, users: 0, controller: new AbortController() }
      entry.task = probeSaved(proxy, byID, test, entry.controller.signal)
        .then(result => ({ ...result, at: Math.floor(Date.now() / 1000) }))
        .finally(() => { if (pending.get(key) === entry) pending.delete(key) })
      pending.set(key, entry)
    }
    entry.users++
    return entry
  }

  async function run(items, signal, emit) {
    if (!Array.isArray(items) || !items.length || items.some(p => typeof p?.id !== 'string' || !p.id) ||
        new Set(items.map(p => p.id)).size !== items.length) throw problem('请选择有效且不重复的代理')
    const settings = (await store.read('settings.json')).value
    const byID = new Map(savedProxies(settings).map(p => [p.id, p]))
    const entries = []
    let stopped = false, finish
    const canceled = new Promise(resolve => { finish = resolve })
    // One abort listener per request. A shared curl belongs to every tab
    // still watching it, including a single probe outside this batch.
    function stop() {
      if (stopped) return
      stopped = true
      for (const entry of entries) {
        if (--entry.users || pending.get(entry.key) !== entry) continue
        pending.delete(entry.key)
        entry.controller.abort()
      }
      finish()
    }
    signal?.addEventListener('abort', stop, { once: true })
    try {
      if (signal?.aborted) stop()
      const tasks = items.map(async item => {
        if (stopped) return
        let result
        try {
          const entry = acquire(item, byID)
          entries.push(entry)
          result = await entry.task
        } catch (err) {
          if (!emit) throw err
          result = { ok: false, error: err.status ? err.message : '代理测试失败' }
        }
        if (!stopped) return emit ? emit({ id: item.id, ...result }) : result
      })
      const results = await Promise.race([Promise.all(tasks), canceled])
      if (!emit) {
        if (stopped) throw problem('测试已停止', 499)
        return results[0]
      }
    } finally {
      signal?.removeEventListener('abort', stop)
      stop()
    }
  }

  const probe = (body, signal) => run([body], signal)
  probe.batch = (body, signal, emit) => run(body?.items, signal, emit)
  return probe
}

function parseRow(item, row) {
  if (!item || typeof item !== 'object') return '代理记录格式错误'
  row.name = typeof item.name === 'string' ? item.name.trim() : ''
  const protocol = typeof item.protocol === 'string' ? item.protocol.trim().toLowerCase() : ''
  if (!['http', 'https', 'socks5', 'socks5h'].includes(protocol)) return '不支持的代理协议'
  let host = typeof item.host === 'string' ? item.host.trim() : ''
  if (!host || /[\s\\/@?#%]/.test(host)) return '代理主机无效'
  if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']'
  if (!Number.isInteger(item.port) || item.port < 1 || item.port > 65535) return '端口应为 1 到 65535 的整数'
  const parsed = address(protocol + '://' + host + ':' + item.port)
  if (!parsed?.mergeable) return '代理主机无效'
  row.url = parsed.url
  if (!row.name) return '请填写代理名'
  if ([item.username, item.password, item.status].some(v => v != null && typeof v !== 'string')) return '认证信息或状态格式错误'
  if (item.expires_at != null && !Number.isSafeInteger(item.expires_at)) return '到期时间应为 Unix 秒'
  const status = item.status?.trim().toLowerCase() || 'active'
  const expired = status === 'expired' || (item.expires_at != null && item.expires_at * 1000 <= Date.now())
  if (status === 'inactive' || status === 'disabled' || expired) {
    row.action = 'skip'
    return expired ? '代理已过期' : '代理已停用'
  }
  if (status !== 'active') return '未知代理状态'
  return ''
}

// The address includes protocol, host and port. Compare credentials only in
// memory, keeping separators in passwords unambiguous and ignoring stale keys.
function identity(url, user, pass) {
  return JSON.stringify([url, (user ?? '').trim(), (pass ?? '').trim()])
}

// Each enrollment owns one entry. Identical connections can share a name
// without one request releasing another's claim. Never retain raw credentials.
export function proxyNameReservation(active = new Set()) {
  const entry = {}
  function choose(name, saved, match, key) {
    const taken = new Set()
    for (const p of saved) {
      if (p !== match) taken.add(p.name.trim().toLowerCase())
    }
    // Selection and registration run together without yielding to another request.
    const connection = createHmac('sha256', signingKey).update(key).digest('hex')
    for (const other of active) {
      if (other.connection !== connection) taken.add(other.name)
    }
    const chosen = availableName(name, taken)
    entry.name = chosen.toLowerCase()
    entry.connection = connection
    active.add(entry)
    return chosen
  }
  return { choose, release: () => active.delete(entry) }
}

function availableName(name, taken) {
  if (!taken.has(name.toLowerCase())) return name
  const suffix = / \(([1-9]\d*)\)$/.exec(name)
  const number = Number(suffix?.[1])
  const numbered = Number.isSafeInteger(number + taken.size)
  const base = numbered ? name.slice(0, suffix.index) : name
  let next = numbered ? number + 1 : 1
  do { name = base + ' (' + next++ + ')' } while (taken.has(name.toLowerCase()))
  return name
}

function importPlan(settings, payload, reservation) {
  if (!Array.isArray(payload?.proxies) ||
      ![undefined, '', 'sub2api-data', 'sub2api-bundle'].includes(payload.type) ||
      ![undefined, 0, 1].includes(payload.version)) {
    throw new Error('请选择 sub2api 导出的代理 JSON 文件')
  }
  const saved = savedProxies(settings)
  const names = reservation ? null : new Set(saved.map(p => p.name.trim().toLowerCase()))
  const existing = new Map()
  const endpoints = new Set()
  for (const proxy of saved) {
    const parsed = address(proxy.url)
    if (!parsed?.mergeable || proxy.members?.length) continue
    const key = identity(parsed.url, proxy.user, proxy.pass)
    endpoints.add(parsed.url.split('://')[1])
    existing.set(key, existing.has(key) ? null : proxy)
  }

  // A later valid row supersedes an earlier one for the same connection.
  const latest = new Map()
  const rows = payload.proxies.map((item, index) => {
    const row = { index, name: '', url: '', action: 'error' }
    row.reason = parseRow(item, row)
    if (row.reason) return row
    const key = identity(row.url, item.username, item.password)
    const previous = latest.get(key)
    if (previous) Object.assign(previous, { action: 'skip', reason: '连接重复，采用最后一条有效记录' })
    latest.set(key, row)
    return row
  })

  const matches = new Map()
  for (const [key, row] of latest) {
    const proxy = existing.get(key)
    if (proxy === null) {
      row.reason = '已有多个相同连接，无法确定复用目标'
      continue
    }
    if (proxy) matches.set(row.index, proxy.id)
    if (reservation) row.name = reservation.choose(row.name, saved, proxy, key)
    else {
      // Reserve old names too so every subset of selectable rows is valid.
      const name = row.name.toLowerCase()
      if (names.has(name) && proxy?.name.trim().toLowerCase() !== name) {
        row.reason = '代理名已被占用，请修改名称后重新预览'
        continue
      }
      names.add(name)
    }
    if (!proxy) {
      row.action = 'add'
      const endpoint = row.url.split('://')[1]
      if (endpoints.has(endpoint)) row.reason = '相同主机和端口，协议或凭据不同，另建代理'
      endpoints.add(endpoint)
    }
    else row.action = row.name === proxy.name ? 'reuse' : 'rename'
  }
  return { rows, matches }
}

// Cache the redacted decisions, never raw rows, address credentials or identity keys.
export function previewIndex(settings, providers, payload) {
  const { rows, matches } = importPlan(settings, payload)
  const counts = { add: 0, rename: 0, reuse: 0, skip: 0, error: 0 }
  for (const row of rows) counts[row.action]++
  const previousNames = new Map(), uses = new Map()
  if (matches.size) {
    const wanted = new Set(matches.values())
    for (const [ref, count] of accountUses(providers, wanted)) {
      if (ref.startsWith('@')) uses.set(ref.slice(1), count)
    }
    for (const proxy of settings.proxies) if (wanted.has(proxy.id)) previousNames.set(proxy.id, proxy.name)
  }
  return { rows, matches, counts, previousNames, uses }
}

export function previewRows({ matches, previousNames, uses }, items) {
  return items.map(row => {
    const id = matches.get(row.index)
    const reason = row.action === 'rename' ? '原名称 ' + previousNames.get(id) : row.reason
    return { ...row, uses: uses.get(id) ?? 0, reason }
  })
}

export function previewImport(settings, providers, payload) {
  const index = previewIndex(settings, providers, payload)
  return { rows: previewRows(index, index.rows) }
}

export function applyImport(settings, providers, payload, indices) {
  return applyPlan(settings, payload, indices, importPlan(settings, payload))
}

// Preview a single connection without allocating an ID or writing settings.
export function planOne(settings, providers, proxy, reservation = proxyNameReservation()) {
  const payload = { proxies: [proxy] }
  const plan = importPlan(settings, payload, reservation)
  const row = plan.rows[0]
  if (row.action === 'error' || row.action === 'skip') throw problem(row.reason)
  return { action: row.action, id: plan.matches.get(0) ?? null, name: row.name, url: row.url }
}

export function importOne(settings, providers, proxy, reservation = proxyNameReservation()) {
  const payload = { proxies: [proxy] }
  const plan = importPlan(settings, payload, reservation)
  const { count } = applyPlan(settings, payload, [0], plan)
  const id = plan.matches.get(0)
  const saved = settings.proxies.find(p => p.id === id)
  return { count, id, name: saved.name, fingerprint: testKey(saved, new Map()) }
}

function applyPlan(settings, payload, indices, { rows, matches }) {
  if (!Array.isArray(indices) || !indices.length || new Set(indices).size !== indices.length ||
      indices.some(i => !Number.isInteger(i) || !['add', 'rename', 'reuse'].includes(rows[i]?.action))) {
    throw new Error('选中的代理无效，请重新预览')
  }
  const saved = savedProxies(settings)
  const ids = new Set(saved.map(p => p.id))
  const renamed = new Map()
  const added = []
  for (const index of indices) {
    const { action, name, url } = rows[index]
    if (action === 'rename') renamed.set(matches.get(index), name)
    if (action === 'add') {
      const id = newID(ids)
      matches.set(index, id)
      const { username, password } = payload.proxies[index]
      const proxy = { id, name, url }
      if (username) proxy.user = username
      if (password) proxy.pass = password
      added.push(proxy)
    }
  }
  const count = added.length + renamed.size
  if (count) settings.proxies = saved.map(p => renamed.has(p.id) ? { ...p, name: renamed.get(p.id) } : p).concat(added)
  return { count }
}
