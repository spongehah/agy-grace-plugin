import { createHmac, randomBytes } from 'node:crypto'
import { problem } from '../../core/gateway.mjs'
import { testProxy } from './probe.mjs'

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

function savedProxies(settings) {
  const saved = settings.proxies === undefined ? [] : settings.proxies
  if (!Array.isArray(saved) || saved.some(p => !p?.id || typeof p.id !== 'string' || typeof p.name !== 'string') ||
      new Set(saved.map(p => p.id)).size !== saved.length) {
    throw new Error('Magpie 代理配置格式异常')
  }
  return saved
}

function accountUses(providers) {
  const uses = new Map()
  for (const p of providers.providers ?? []) {
    for (const ref of Object.values(p.accountProxies ?? {})) {
      const id = ref.trim()
      uses.set(id, (uses.get(id) ?? 0) + 1)
    }
  }
  return uses
}

// Invalidate results when a proxy or a group member changes. A per-process
// key keeps the fingerprint from exposing a reusable password hash.
const signingKey = randomBytes(32)
function testKey(proxy, byID) {
  const members = proxy.members?.map(id => byID.get(id))
  return createHmac('sha256', signingKey).update(JSON.stringify([proxy, members])).digest('hex')
}

export function listProxies(settings, providers) {
  const uses = accountUses(providers)
  const saved = savedProxies(settings)
  const byID = new Map(saved.map(p => [p.id, p]))
  return saved.map(p => ({
    id: p.id,
    name: p.name,
    url: p.members?.length ? '代理组' : address(p.url)?.url ?? '',
    uses: uses.get('@' + p.id) ?? 0,
    testKey: testKey(p, byID),
  }))
}

// The gateway's live group health is private. Check actual members instead
// of using the legacy address copied from the group's first member.
async function probeSaved(proxy, byID, test) {
  if (!proxy.members?.length) return test(proxy)
  const members = [...new Set(proxy.members)].map(id => byID.get(id))
    .filter(p => p && !p.members?.length && !/^ssh:/i.test(p.url))
  if (!members.length) return { ok: false, error: '无可测试的成员，请在 Magpie 中测试' }
  const deadline = Date.now() + 10000
  let best
  for (const [index, member] of members.entries()) {
    const left = deadline - Date.now()
    if (left <= 0) break
    const budget = Math.min(left, Math.max(1000, Math.floor(left / (members.length - index))))
    const result = await test(member, budget)
    if (!result.ok) continue
    if (!best || result.ms < best.ms) best = { ...result, member: member.name }
    if (proxy.mode !== 'latency') break
  }
  return best ?? { ok: false, error: '测试时间内没有可连接的成员' }
}

export function createProbe(store, test = testProxy) {
  const pending = new Map()
  return async ({ id, testKey: key }) => {
    const settings = (await store.read('settings.json')).value
    const byID = new Map(savedProxies(settings).map(p => [p.id, p]))
    const proxy = byID.get(id)
    if (!proxy || key !== testKey(proxy, byID)) throw problem('代理已变更，请刷新列表后重试', 409)
    if (!proxy.members?.length && /^ssh:/i.test(proxy.url)) throw problem('请在 Magpie 中测试 SSH 代理')
    // Coalesce the same click across tabs and cap subprocesses across batches.
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= 3) throw problem('已有 3 项测试进行中，请稍后重试', 429)
    const task = probeSaved(proxy, byID, test)
      .then(result => ({ ...result, at: Math.floor(Date.now() / 1000) }))
      .finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }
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

function importPlan(settings, providers, payload) {
  if (!Array.isArray(payload?.proxies) ||
      ![undefined, '', 'sub2api-data', 'sub2api-bundle'].includes(payload.type) ||
      ![undefined, 0, 1].includes(payload.version)) {
    throw new Error('请选择 sub2api 导出的代理 JSON 文件')
  }
  const saved = savedProxies(settings)
  const uses = accountUses(providers)
  const names = new Set(saved.map(p => p.name.trim().toLowerCase()))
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
    const row = { index, name: '', url: '', action: 'error', reason: '', uses: 0 }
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
    const name = row.name.toLowerCase()
    if (proxy) row.uses = uses.get('@' + proxy.id) ?? 0
    // Reserve old names too so every subset of selectable rows is valid.
    if (names.has(name) && proxy?.name.trim().toLowerCase() !== name) {
      row.reason = '代理名已被占用，请修改名称后重新预览'
      continue
    }
    names.add(name)
    if (!proxy) {
      row.action = 'add'
      const endpoint = row.url.split('://')[1]
      if (endpoints.has(endpoint)) row.reason = '相同主机和端口，协议或凭据不同，另建代理'
      endpoints.add(endpoint)
    }
    else {
      matches.set(row.index, proxy.id)
      row.action = row.name === proxy.name ? 'reuse' : 'rename'
      if (row.action === 'rename') row.reason = '原名称 ' + proxy.name
    }
  }
  return { rows, matches }
}

export function previewImport(settings, providers, payload) {
  return { rows: importPlan(settings, providers, payload).rows }
}

export function applyImport(settings, providers, payload, indices) {
  const { rows, matches } = importPlan(settings, providers, payload)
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
      let id
      do { id = 'px' + randomBytes(5).toString('hex') } while (ids.has(id))
      ids.add(id)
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
