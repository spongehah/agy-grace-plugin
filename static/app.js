"use strict"
const $ = id => document.getElementById(id)
const session = location.hash.slice(1)
document.documentElement.classList.toggle("dark", new URLSearchParams(location.search).get("theme") === "dark")
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))
const number = value => Number.isFinite(value) ? value.toLocaleString("zh-CN") : "—"
const date = value => value ? new Date(value).toLocaleString("zh-CN", {hour12:false}) : "—"
const lower = value => String(value ?? "").toLowerCase()
const countWords = n => n >= 1e6 ? (n/1e6).toFixed(2)+"M" : n >= 1e3 ? (n/1e3).toFixed(1)+"K" : number(n)
let tokenUnit = "auto"
const tokenUnits = [["auto","自动"], ["1","Token"], ["1000","K Token"], ["1000000","M Token"]]
function tokenCell(n) {
  if (!Number.isFinite(n)) return "<td>—</td>"
  const scale = tokenUnit === "auto" ? (n >= 1e6 ? 1e6 : n >= 1e3 ? 1e3 : 1) : Number(tokenUnit)
  const amount = n > 0 && n / scale < 0.01 ? "&lt;0.01" : (n / scale).toLocaleString("zh-CN", {maximumFractionDigits:2})
  const suffix = scale === 1e6 ? "M" : scale === 1e3 ? "K" : ""
  return '<td title="'+number(n)+' Token">'+amount+suffix+'</td>'
}
const selected = new Set(), openRows = new Set(), refreshing = new Set()
let state = {accounts:[], proxies:[], warnings:[]}, lanes, filtered = [], proxyPage = false, page = 1
let metric = "", descending = true, loading = false, pending = false, toastTimer, lastRead = "", readError = ""
const hours = n => n % 24 === 0 ? n / 24 + "d" : n+"h"

let switchingPort = false
async function api(path, data, signal, onItem) {
  if (switchingPort) throw new Error("正在切换服务端口，请稍候")
  const headers = {"X-Grace-Session":session}
  if (data) headers["Content-Type"] = "application/json"
  const response = await fetch("api/"+path, {method:data ? "POST" : "GET", headers, body:JSON.stringify(data), redirect:"error", signal})
  if (response.status === 404 && ["settings","checkport"].includes(path)) throw new Error(serviceMismatch)
  if (onItem && response.ok) return readBatchStream(response,onItem)
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) throw new Error(result?.error || "服务暂不可用，请重新打开插件")
  return result
}
// One authenticated POST per batch avoids the browser's per-host connection
// limit. Each server event contains one JSON line, including partial failures.
async function readBatchStream(response,onItem) {
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const {done,value} = await reader.read()
      if (done) break
      buffer += decoder.decode(value,{stream:true})
      const lines = buffer.split("\n")
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.startsWith("data:")) continue
        const item = JSON.parse(line.slice(5))
        if (!item.id) throw new Error(item.error || "测试未能启动")
        onItem(item)
      }
    }
  } finally { await reader.cancel().catch(() => {}) }
}
const serviceMismatch = "插件后台尚未更新，暂时无法配置插件。请等待进行中的请求结束，刷新整个 Magpie Web 后重试。若仍失败，请在空闲时停用再启用插件。"
function notify(text) {
  clearTimeout(toastTimer)
  $("message").textContent = text
  $("message").hidden = false
  toastTimer = setTimeout(() => { $("message").hidden = true }, 5200)
}

// The service frame has an opaque origin. Let Magpie Web copy on this click.
let copyRequest = 0
function copyName(text) {
  const id = "grace-copy-" + ++copyRequest
  const timer = setTimeout(() => finish(false), 4000)
  function finish(ok) {
    clearTimeout(timer)
    window.removeEventListener("message", receive)
    if (ok) notify("已复制账号名称")
    else if (modal.open || id !== "grace-copy-" + copyRequest) return
    else {
      dialog("请手动复制账号名称", '<input id="manualCopy" readonly value="'+esc(text)+'">', "", null)
      $("manualCopy").select()
    }
  }
  function receive(event) {
    const data = event.data
    if (event.source !== parent || event.origin !== location.origin || data?.magpie !== 1 || data.id !== id) return
    finish(data.result?.ok === true)
  }
  window.addEventListener("message", receive)
  parent.postMessage({ magpie: 1, id, method: "text.copy", params: { text } }, location.origin)
}
function ago(value) {
  if (!value) return "—"
  const age = Math.max(0, Date.now() - Date.parse(value))
  return age < 60000 ? "刚刚" : age < 3600000 ? Math.floor(age/60000)+" 分钟前" : age < 86400000 ? Math.floor(age/3600000)+" 小时前" : Math.floor(age/86400000)+" 天前"
}
function countdown(value, timing) {
  if (!value) return "恢复时间未知"
  const n = Math.ceil((Date.parse(value)-Date.now())/1000)
  if (!n || n < 0) return timing === "cooldown" ? "冷却已到期，待确认" : "已过重置时间，待读取"
  const left = (n >= 86400 ? Math.floor(n/86400)+"天 " : "") +
    [n/3600%24,n/60%60,n%60].map(x => String(Math.floor(x)).padStart(2,"0")).join(":")
  if (timing === "cooldown") return left+" 后可重试"
  if (timing === "reset") return "预计 "+left+" 后恢复"
  return left+" 后重置"
}
function options(id, label, rows) {
  const select = $(id), current = select.value
  const html = '<option value="">'+label+'</option>' + rows.map(([value,text]) => '<option value="'+esc(value)+'">'+esc(text)+'</option>').join("")
  if (select.innerHTML !== html) {
    select.innerHTML = html
    select.value = rows.some(([v]) => v === current) ? current : ""
  }
}
function choices() {
  const unique = values => [...new Set(values.filter(Boolean))].sort().map(v => [v,v])
  options("status","全部状态", [
    ["reset-soon","一小时内重置"], ["in-flight","使用中"],
    ...unique(state.accounts.flatMap(a => a.tags.map(t => t.label)))
  ])
  options("pool","全部额度池", unique(state.accounts.flatMap(a => a.windows.map(w => w.pool))))
  options("plan","全部套餐", unique(state.accounts.map(a => a.plan)))
  options("proxy","全部代理", unique([...state.accounts.map(a => a.proxy.name), ...state.proxies.map(p => p.name)]))
}
const cooling = t => t.cooldown && Date.parse(t.until) > Date.now()
const metrics = [
  ["","全部账号","",() => true],
  ["on","已启用","ok",a => a.on],
  ["rest","冷却 / 限流","warn",a => a.tags.some(cooling)],
  ["quota","配额耗尽","warn",a => a.tags.some(t => t.cooldown === "quota" && cooling(t)) ||
    a.windows.some(w => w.used === 100 && current(w))],
  ["off","已停用","",a => !a.on],
  ["google","Google 已停用","bad",a => a.tags.some(t => t.googleDisabled && (!t.cooldown || cooling(t)))],
]
let nextMetricExpiry = Infinity
function overview() {
  // Include hidden pages in the expiry schedule without rescanning every
  // account on each countdown tick.
  const now = Date.now()
  nextMetricExpiry = Infinity
  for (const account of state.accounts) {
    for (const t of account.tags) {
      if (!t.cooldown && t.timing !== "reset") continue
      const at = Date.parse(t.until)
      if (at > now && at < nextMetricExpiry) nextMetricExpiry = at
    }
  }
  const current = document.activeElement?.dataset.metric
  $("metrics").innerHTML = metrics.map(([id,text,tone,test]) =>
    '<button data-metric="'+id+'" class="'+tone+'" aria-pressed="'+(id===metric)+'">'+text+'<b>'+state.accounts.filter(test).length+'</b></button>'
  ).join("") + '<div>实时并发<b id="active"></b></div>'
  if (current != null) $("metrics").querySelector('[data-metric="'+current+'"]')?.focus({preventScroll:true})
}
function windowsOf(account) {
  const pool = $("pool").value
  return account.windows.filter(w => !pool || w.pool === pool)
}
function current(w) {
  return !w.stale && w.used != null && !(w.resetsAt && Date.parse(w.resetsAt) <= Date.now())
}
const usageOf = a => a.usage.find(u => String(u.hours) === $("period").value)
function order(a, key) {
  const u = usageOf(a)
  switch (key) {
    case "joined": return Date.parse(a.joinedAt)
    case "quota": return Math.min(...windowsOf(a).filter(current).map(w => 100-w.used))
    case "reset": return Math.min(...windowsOf(a).filter(current).map(w => Date.parse(w.resetsAt)).filter(Number.isFinite))
    case "last": return Date.parse(a.lastUsed)
    case "busy": return lanes ? lanes[a.id]?.busy || 0 : null
    case "calls": return u?.calls
    case "tokens": return u ? u.input+u.output : null
    case "cost": return u && costOf(a.id, u)
  }
}
function matchesStatus(a) {
  const key = $("status").value
  if (key === "in-flight") return lanes?.[a.id]?.busy > 0
  if (key === "reset-soon") return windowsOf(a).some(w => current(w) && Date.parse(w.resetsAt) <= Date.now()+3600000)
  return !key || a.tags.some(t => t.label === key)
}
function filterRows() {
  const q = lower($("query").value.trim())
  if (proxyPage) return state.proxies.filter(p => lower(p.name+" "+p.url).includes(q))
  const test = metrics.find(m => m[0]===metric)[3]
  const rows = state.accounts.filter(a => test(a) &&
    lower([a.user,a.name,a.proxy.name,a.proxy.url].join(" ")).includes(q) &&
    matchesStatus(a) &&
    (!$("plan").value || a.plan === $("plan").value) &&
    (!$("proxy").value || a.proxy.name === $("proxy").value) &&
    (!$("pool").value || windowsOf(a).length))
  const key = $("sort").value
  if (key) rows.sort((a,b) => {
    const x = order(a,key), y = order(b,key)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return Number.isFinite(x) ? -1 : Number.isFinite(y) ? 1 : 0
    return descending ? y-x : x-y
  })
  return rows
}
function meter(w) {
  const label = w.span ? hours(w.span/3600) : w.name || "额度"
  const valid = current(w), value = valid ? Math.min(100, Math.max(0,w.used)) : 0
  const tone = !valid ? "muted" : value >= 95 ? "bad" : value >= 75 ? "warn" : ""
  const title = [w.pool,w.name,w.display,valid ? "剩余 "+(100-value).toFixed(1)+"%" : "暂无有效读数",w.resetsAt && "重置于 "+date(w.resetsAt)].filter(Boolean).join(" · ")
  return '<div class="meter '+tone+'" title="'+esc(title)+'"><span class="clip">'+esc(label)+'</span><progress aria-label="已用" max="100" value="'+value+'"></progress><span>'+(valid ? +value.toFixed(1)+"%" : "—")+'</span></div>'
}
function quota(a) {
  const main = windowsOf(a).filter(w => !w.model)
  const groups = new Map()
  for (const w of main.length ? main : windowsOf(a)) {
    const key = w.pool || w.model || "额度"
    if (!groups.has(key)) groups.set(key,[])
    groups.get(key).push(w)
  }
  const meters = [...groups].map(([name,ws]) => '<small class="clip">'+esc(name)+'</small><div class="windows">'+ws.map(meter).join("")+'</div>').join("")
  // The timestamp belongs to the last successful account reading, not this page load.
  const stamp = a.asOf ? '<time datetime="'+esc(a.asOf)+'" title="最后成功读取于 '+date(a.asOf)+'">更新于 '+ago(a.asOf)+'</time>' : '<small>尚未更新</small>'
  return meters + stamp
}
function tag(t) {
  const text = [t.detail,t.model,t.until && "至 "+date(t.until)].filter(Boolean).join(" · ")
  return '<span class="tag '+esc(t.tone)+'" title="'+esc(text)+'">'+esc(t.label)+'</span>'
}
function recovery(t) {
  if (!t.timing) return ""
  const clock = t.until ? ' data-reset="'+esc(t.until)+'" data-timing="'+esc(t.timing)+'" title="'+esc(date(t.until))+'"' : ""
  return '<span class="recovery"'+clock+'>'+countdown(t.until,t.timing)+'</span>'
}
function statusTag(t) {
  if (!t.timing) return tag(t)
  const scope = t.model ? '<span class="clip" title="'+esc(t.model)+'">'+esc(t.model)+'</span>' : ""
  return '<span class="quota-status '+esc(t.tone)+'"><span>'+tag(t)+scope+'</span>'+recovery(t)+'</span>'
}
function details(a) {
  const ws = windowsOf(a).map(w => {
    const start = w.span && w.resetsAt ? date(Date.parse(w.resetsAt)-w.span*1000) : ""
    const end = w.resetsAt ? '<small>'+start+' — '+date(w.resetsAt)+'</small><small data-reset="'+esc(w.resetsAt)+'">'+countdown(w.resetsAt)+'</small>' : ""
    return '<hr><div class="pair"><strong>'+esc([w.pool,w.model,w.name].filter(Boolean).join(" · "))+'</strong>'+meter(w)+'</div>'+end+
      (current(w) ? "剩余 "+(100-w.used).toFixed(1)+"%" : esc(w.display || "暂无有效读数"))
  }).join("")
  const stats = a.usage.map(u => '<tr><td>'+(u.hours === "all" ? "全部时间" : u.hours === 24 ? "24h" : hours(u.hours))+'</td>'+
    [u.calls,u.success,u.errors].map(v => '<td>'+number(v)+'</td>').join("")+
    [u.input,u.output,u.input+u.output,u.cacheRead].map(tokenCell).join("")+
    '<td>'+costLabel(a.id,u)+'</td></tr>').join("")
  const units = '<label>Token 单位 <select class="token-unit">'+tokenUnits.map(([v,label]) =>
    '<option value="'+v+'" '+(v===tokenUnit?"selected":"")+'>'+label+'</option>').join("")+'</select></label>'
  return '<tr><td class="details" colspan="10"><strong>'+esc(a.user)+'</strong> · '+esc(a.plan || "未知套餐")+
    (a.until ? " · 套餐到期 "+date(a.until) : "")+" · 最近使用 "+date(a.lastUsed)+
    '<p>账号默认代理 · '+esc([a.proxy.name,a.proxy.url,a.proxy.source].filter(Boolean).join(" · "))+'</p>'+
    a.tags.map(t => '<p>'+tag(t)+' '+esc([t.model,t.detail,t.until && "至 "+date(t.until)].filter(Boolean).join(" · "))+recovery(t)+'</p>').join("")+
    '<div class="grid"><div><strong>官方额度</strong> · 更新于 '+date(a.asOf)+(ws || "<p>尚无额度窗口</p>")+'</div>'+
    '<div><div class="pair"><strong>本地网关用量</strong>'+units+'</div><table><tr><th>窗口</th><th>请求</th><th>成功</th><th>失败</th><th>输入</th><th>输出</th><th>总 Token</th><th>缓存读取</th><th>用量金额</th></tr>'+stats+'</table></div></div></td></tr>'
}
$("rows").addEventListener("change", event => {
  if (!event.target.matches(".token-unit")) return
  tokenUnit = event.target.value
  draw()
})
// Every response covers all accounts. Load extra periods only for visible
// details, limiting concurrent gateway scans and keeping slow replies separate.
const prices = new Map(), fetching = new Set()
function readCosts(rows) {
  if (proxyPage || !rows.length || document.hidden) return
  const wanted = new Set([$("period").value])
  if (rows.some(a => openRows.has(a.id))) {
    for (const option of $("period").options) wanted.add(option.value)
  }
  for (const period of wanted) {
    if (fetching.size >= 2) break
    if (fetching.has(period) || Date.now() - (prices.get(period)?.requested ?? 0) < 30000) continue
    const requested = Date.now()
    fetching.add(period)
    api("costs?hours="+period).catch(() => null).then(result => {
      fetching.delete(period)
      prices.set(period, { requested, ...result })
      if (!proxyPage) draw()
    })
  }
}
function costOf(id, usage) {
  const costs = prices.get(String(usage.hours))?.costs
  const row = costs?.[id]
  if (!row) return costs && !usage.calls && !usage.input && !usage.output ? 0 : null
  return row.unpriced && row.cost === 0 ? null : row.cost
}
function costLabel(id, usage) {
  const snapshot = prices.get(String(usage.hours))
  if (!snapshot) return '<small>金额读取中…</small>'
  const unpriced = snapshot.costs?.[id]?.unpriced
  const cost = costOf(id, usage)
  if (cost == null) return unpriced ? '<small>暂无定价</small>' : '<small>金额暂不可用</small>'
  const value = cost > 0 && cost < 0.001 ? "&lt;$0.001" : "$"+cost.toFixed(cost > 0 && cost < 1 ? 3 : 2)
  const note = unpriced ? " · "+number(unpriced)+" 条记录未定价" : ""
  return '<small title="Magpie 网关估算（美元） · '+date(snapshot.at)+note+'">估算 '+value+(unpriced ? "（部分）" : "")+'</small>'
}
function accountRow(a) {
  const id = esc(a.id), checked = selected.has(a.id), open = openRows.has(a.id), u = usageOf(a)
  const joined = a.joinedAt ? new Date(a.joinedAt) : null
  return '<tr data-id="'+id+'" class="'+(checked?"checked":"")+'"><td><input type="checkbox" aria-label="选择 '+esc(a.user)+'" '+(checked?"checked":"")+'></td>'+
    '<td><button class="expand" data-action="expand" aria-expanded="'+open+'"><span title="'+esc(a.user)+'">'+esc(a.name || a.user)+'</span></button>'+
    '<button class="copy-name" data-action="copy" title="复制账号名称" aria-label="复制账号名称"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1"/></svg></button>'+
    (a.name && a.name!==a.user ? '<small class="clip">'+esc(a.user)+'</small>' : "")+'<small>'+esc(a.plan || "—")+'</small></td>'+
    '<td><div class="tags">'+a.tags.map(statusTag).join("")+'</div></td><td><span class="clip">'+esc(a.proxy.name)+'</span><small class="clip" title="'+esc(a.proxy.url)+'">'+esc(a.proxy.url || a.proxy.source)+'</small></td>'+
    '<td>'+quota(a)+'</td><td>'+(u ? number(u.calls)+" 次 · "+number(u.errors)+' 失败<small>'+countWords(u.input+u.output)+' Token</small>'+costLabel(a.id,u) : "—")+'</td>'+
    '<td data-lane="'+id+'"></td><td>'+(joined ? joined.toLocaleDateString("zh-CN")+'<small>'+joined.toLocaleTimeString("zh-CN",{hour12:false})+'</small>' : "—")+'</td>'+
    '<td title="'+date(a.lastUsed)+'">'+ago(a.lastUsed)+'</td>'+
    '<td class="actions"><button data-action="test" title="测试此账号的模型连接">测试</button>'+
    '<button data-action="refresh" title="读取此账号的官方额度">刷新</button>'+
    '<button data-action="proxy">代理</button><button data-action="'+(a.on?'off" class="danger':'on')+'" '+(state.admin?"":'disabled title="需配置本机 Admin 密钥"')+'>'+(a.on?"停用":"启用")+'</button></td></tr>'+(open ? details(a) : "")
}
// A saved proxy ID survives edits. Scope selections and readings to its current connection.
const proxySelection = new Map(), probeResults = new Map()
const canProbe = p => p.testKey && !/^ssh:\/\//i.test(p.url)
const regions = Intl.DisplayNames && new Intl.DisplayNames("zh-CN", {type:"region"})
let probing
function country(code) {
  if (!code) return "—"
  const loc = String(code).toUpperCase()
  return /^[A-Z]{2}$/.test(loc) && regions ? regions.of(loc) || loc : loc
}
function reconcileProbes() {
  const current = new Map(state.proxies.map(p => [p.id,p.testKey]))
  for (const [id,key] of proxySelection) if (current.get(id) !== key) proxySelection.delete(id)
  for (const [id,r] of probeResults) if (current.get(id) !== r.key) probeResults.delete(id)
}
function probeCells(p) {
  const result = probeResults.get(p.id)
  let status = '<span class="muted">未测试</span>', latency = "—", location = "—"
  if (!canProbe(p)) status = '<span class="muted">请在 Magpie 中测试</span>'
  else if (result?.pending) status = '<span class="tag info">测试中…</span>'
  else if (result?.canceled) status = '<span class="tag muted">已取消</span>'
  else if (result) {
    const label = result.ok ? '<span class="tag ok">连接成功</span>' :
      '<span class="tag bad">测试失败</span><small class="probe-error">'+esc(result.error || "未能连接")+'</small>'
    status = '<div title="'+esc(date(result.at*1000))+'">'+label+'</div>'
    if (result.member) status += '<small class="clip">'+esc(result.member)+'</small>'
    if (result.ok && Number.isFinite(result.ms)) latency = number(result.ms)+" ms"
    if (result.ok) location = '<span class="probe-country" title="'+esc(result.ip)+'">'+esc(country(result.loc))+'</span>'
  }
  return '<td class="probe-status">'+status+'</td><td class="probe-latency">'+latency+'</td><td class="probe-location">'+location+'</td>'
}
function proxyRow(p) {
  const matches = state.accounts.filter(a => a.proxy.name === p.name)
  const disabled = !canProbe(p), checked = proxySelection.has(p.id)
  return '<tr data-proxy-id="'+esc(p.id)+'" class="'+(checked?"checked":"")+'">'+
    '<td><input type="checkbox" aria-label="选择代理 '+esc(p.name)+'" '+(checked?"checked":"")+'></td>'+
    '<td><strong>'+esc(p.name)+'</strong></td><td>'+esc(p.url)+'</td>'+probeCells(p)+
    '<td>'+number(p.uses)+'</td><td><button data-proxy="'+esc(p.name)+'">'+matches.length+' 个账号 →</button></td>'+
    '<td><button data-probe '+(disabled || probing?"disabled":"")+'>测试</button>'+
    '<button data-edit-proxy '+(p.editable ? "" : 'disabled title="请在 Magpie 网络设置中编辑此代理"')+'>编辑</button>'+
    '<button data-delete-proxy class="danger">删除</button></td></tr>'
}
function probeTargets() {
  return filtered.filter(p => canProbe(p) && (!proxySelection.size || proxySelection.has(p.id)))
}
function drawProbeBar() {
  const visible = [...$("rows").querySelectorAll("tr[data-proxy-id] input:enabled")]
  const selected = visible.filter(input => input.checked).length
  $("probeCheck").disabled = !visible.length
  $("probeCheck").checked = selected > 0 && selected === visible.length
  $("probeCheck").indeterminate = selected > 0 && selected < visible.length
  const n = probeTargets().length, count = proxySelection.size
  $("probeAll").disabled = !filtered.length
  $("probeClear").hidden = !count
  $("proxyDelete").hidden = !count
  $("proxyDelete").textContent = "删除已选（"+count+"）"
  $("probeRun").disabled = !!probing || !n
  $("probeRun").textContent = count ? "测试已选（"+n+"）" : "测试全部筛选结果（"+n+"）"
  $("probeRun").title = "SSH 代理需在 Magpie 网络设置中测试"
  $("probeStop").hidden = !probing
  $("probeStop").disabled = !!probing?.controller.signal.aborted
  $("probeProgress").textContent = probing ?
    "正在测试 · "+probing.done+" / "+probing.total+" · 失败 "+probing.failed : ""
}
async function runProbes(items) {
  if (probing || !items.length) return
  const controller = new AbortController()
  const job = probing = {total:items.length, done:0, failed:0, skipped:0, controller}
  const pending = new Map(items.map(p => [p.id,p]))
  for (const p of items) probeResults.set(p.id,{key:p.testKey,pending:true})
  function update(p) {
    if (!proxyPage) return
    const row = [...$("rows").rows].find(r => r.dataset.proxyId === p.id)
    // Refresh only the test columns so checkboxes and focus stay put.
    if (row) {
      row.querySelector(".probe-latency").remove()
      row.querySelector(".probe-location").remove()
      row.querySelector(".probe-status").outerHTML = probeCells(p)
    }
    drawProbeBar()
  }
  function finish(result) {
    const p = pending.get(result.id)
    if (!p) return
    pending.delete(p.id)
    if (!result.canceled) job.done++
    if (probeResults.get(p.id)?.key !== p.testKey) {
      job.skipped++
      return
    }
    if (!result.ok && !result.canceled) job.failed++
    probeResults.set(p.id,{at:Date.now()/1000,...result,key:p.testKey})
    update(p)
  }
  draw()
  let reason = "连接中断，未收到测试结果"
  try {
    const targets = items.map(({id,testKey}) => ({id,testKey}))
    await api("probebatch",{items:targets},controller.signal,finish)
  } catch (error) {
    reason = error.message || reason
  } finally {
    for (const id of pending.keys()) finish({id,ok:false,canceled:controller.signal.aborted,error:reason})
    probing = null
    if (proxyPage) draw()
  }
  if (items.length>1 || job.skipped) notify((controller.signal.aborted ? "测试已停止 " : "测试完成 ")+job.done+" / "+job.total+" · 失败 "+job.failed+
    (job.skipped ? " · 配置变更，跳过 "+job.skipped : ""))
}
function drawLanes() {
  if ($("active")) $("active").textContent = lanes ? state.accounts.reduce((n,a) => n + (lanes[a.id]?.busy || 0),0) : "—"
  for (const cell of $("rows").querySelectorAll("[data-lane]")) {
    const id = cell.dataset.lane, lane = lanes?.[id]
    const limit = lane?.limit ?? state.accounts.find(a => a.id===id)?.limit
    cell.innerHTML = (lanes ? number(lane?.busy ?? 0) : "—")+" / "+(limit===0 ? "∞" : number(limit))+(lane?.waiting ? "<small>排队 "+number(lane.waiting)+"</small>" : "")
  }
}
let dragging = false
function drawSelection() {
  // A later selection, even of the same account, belongs to the user.
  if (batchSelection) for (const id of batchSelection) if (!selected.has(id)) batchSelection.delete(id)
  const visible = [...$("rows").querySelectorAll("tr[data-id]")]
  const n = visible.filter(row => selected.has(row.dataset.id)).length
  $("check").disabled = !visible.length
  $("check").checked = n > 0 && n === visible.length
  $("check").indeterminate = n > 0 && n < visible.length
  // Keep the table under the pointer while starting or clearing a selection.
  if (!dragging) $("batch").hidden = !selected.size || proxyPage
  $("selected").textContent = "已选 "+selected.size+" 项"
  $("all").textContent = "选择全部筛选结果（"+filtered.length+"）"
  for (const action of ["on","off"]) $("batch").querySelector('[data-action="'+action+'"]').disabled = !state.admin
  if (!dragging) drawRefreshButtons()
}
function draw(reset = false) {
  if (dragging) return
  if (reset) page = 1
  filtered = filterRows()
  const size = Number($("size").value), pages = Math.ceil(filtered.length / size) || 1
  page = Math.min(page,pages)
  const rows = filtered.slice((page-1)*size,page*size)
  const focus = document.activeElement, row = focus.closest("tr[data-id]")
  const scroll = document.querySelector(".scroll"), top = scroll.scrollTop, left = scroll.scrollLeft
  $("rows").innerHTML = rows.map(proxyPage ? proxyRow : accountRow).join("") ||
    '<tr><td class="empty" colspan="'+(proxyPage?9:10)+'">'+(readError ? "暂时无法读取数据" : state.accounts.length || proxyPage ? "没有匹配的记录" : "未发现 agy-cli 账号")+'</td></tr>'
  if (row && !reset) {
    const target = [...$("rows").querySelectorAll("tr[data-id]")].find(tr => tr.dataset.id === row.dataset.id)
    target?.querySelector(focus.dataset.action ? '[data-action="'+focus.dataset.action+'"]' : "input")?.focus({preventScroll:true})
  }
  $("count").textContent = "共 "+filtered.length+" 项"
  $("page").textContent = page+" / "+pages
  $("prev").disabled = page===1
  $("next").disabled = page===pages
  drawSelection()
  if (proxyPage) drawProbeBar()
  drawLanes()
  scroll.scrollTop = reset ? 0 : top
  scroll.scrollLeft = left
  readCosts(rows)
}

function warnings() {
  $("warning").textContent = [...new Set([readError,...state.warnings,!lanes && lastRead && "实时并发暂不可用。"].filter(Boolean))].join("\n")
}
async function reload() {
  if (loading) { pending = true; return }
  loading = $("reload").disabled = true
  try {
    state = await api("state")
    reconcileProbes()
    const ids = new Set(state.accounts.map(a => a.id))
    for (const set of [selected,openRows]) for (const id of set) if (!ids.has(id)) set.delete(id)
    choices()
    overview()
    readError = ""
    lastRead = new Date().toLocaleTimeString("zh-CN",{hour12:false})
    $("updated").textContent = "更新于 "+lastRead
    draw()
    poll()
  } catch (e) { readError = e.message; if (!lastRead) draw() }
  finally {
    loading = $("reload").disabled = false
    warnings()
    if (pending) { pending = false; reload() }
  }
}
let updatingUsage = false
async function updateUsage() {
  if (updatingUsage || loading || proxyPage || document.hidden || modal.open || !state.accounts.length) return
  updatingUsage = true
  const original = state
  try {
    const {stats} = await api("usage")
    if (state !== original || proxyPage || modal.open) return
    let changed = false
    for (const a of state.accounts) {
      const update = stats[a.id]
      if (!update || (a.lastUsed===update.lastUsed && JSON.stringify(a.usage)===JSON.stringify(update.usage))) continue
      a.lastUsed = update.lastUsed
      a.usage = update.usage
      changed = true
    }
    if (changed) draw()
  } catch {
    $("updated").textContent = "用量读取失败 · 上次更新 "+lastRead
  } finally { updatingUsage = false }
}

let polling = false
async function poll() {
  if (polling || document.hidden || proxyPage) return
  polling = true
  try { lanes = (await api("lanes")).lanes } catch { lanes = null }
  finally {
    polling = false
    warnings()
    if (($("sort").value==="busy" || $("status").value==="in-flight") && !$("modal").open) draw()
    else drawLanes()
  }
}
function setDirection(down) {
  descending = down
  $("direction").textContent = descending ? "↓" : "↑"
  $("direction").setAttribute("aria-label", descending ? "降序" : "升序")
}
function resetFilters() {
  for (const id of ["query","status","pool","plan","proxy"]) $(id).value = ""
  $("sort").value = "joined"
  $("direction").disabled = false
  setDirection(true)
  metric = ""
  selected.clear()
  proxySelection.clear()
  overview()
  draw(true)
}
function navigate(proxies) {
  proxyPage = proxies
  $("accounts").setAttribute("aria-pressed",String(!proxies))
  $("proxies").setAttribute("aria-pressed",String(proxies))
  for (const id of ["metrics","status","proxy","plan","pool","sort","direction","head"]) $(id).hidden = proxies
  $("proxyAdd").hidden = $("upload").hidden = $("proxyHead").hidden = $("probeBar").hidden = !proxies
  $("query").placeholder = proxies ? "搜索代理名称或地址" : "搜索邮箱、别名、代理名称或地址"
  $("note").textContent = proxies ? "测试通过代理访问 Cloudflare，悬停在国家或地区上可查看出口 IP。命名代理由 Magpie 共用，更名不影响原有绑定。" :
    "在账号行空白处上下拖动可批量勾选，从已选行拖动可取消勾选。点击账号查看明细，行内刷新会向 agy 请求该账号的额度。"
  resetFilters()
  if (!proxies && lastRead) { poll(); drawRefreshResults() }
}

// Every edit owns the revision that was on screen when it was opened.
const modal = $("modal")
function dialog(title, html, label, submit) {
  $("title").textContent = title
  $("body").innerHTML = html
  $("problem").textContent = ""
  $("commit").hidden = !submit
  $("commit").textContent = label
  $("close").textContent = submit ? "取消" : "关闭"
  $("commit").onclick = submit && (async () => {
    $("commit").disabled = $("close").disabled = true
    $("problem").textContent = ""
    try { await submit() }
    catch (e) { $("problem").textContent = e.message }
    finally { $("commit").disabled = $("close").disabled = false }
  })
  if (!modal.open) modal.showModal()
}
modal.oncancel = e => { if ($("close").disabled) e.preventDefault() }
$("close").onclick = () => modal.close()
modal.onclose = () => { $("commit").onclick = null; $("body").replaceChildren() }

function edit(action, accounts) {
  if (action==="test") return testAccounts(accounts)
  const {revision,proxies} = state
  const ids = accounts.map(a => a.id)
  if (!ids.length) return
  const preview = '<div class="preview">'+accounts.map(a => '<div class="line"><b>'+esc(a.user)+'</b><span>'+esc(a.proxy.name)+'</span><span>'+(a.on?"已启用":"已停用")+'</span></div>').join("")+'</div>'
  if (action==="refresh") {
    dialog("批量刷新额度 · "+ids.length+" 项", preview+
      '<label>并发数<input id="refreshConcurrency" type="number" required min="1" value="'+ids.length+'"></label>'+
      '<small>并发数控制同时提交给 Magpie 的请求数。agy-cli 可能排队读取，并发过高容易超时。</small>'+
      '<p>关闭页面后任务会在后台继续运行，重启插件宿主会中断任务。</p>',
      "开始刷新", () => refreshBatch(ids))
  } else if (action==="proxy") {
    dialog("设置账号默认代理 · "+ids.length+" 项", preview+
      '<input id="find" placeholder="查找代理名称或地址" aria-label="查找代理"><select id="pick" aria-label="选择代理"></select>'+
      '<input id="custom" type="password" autocomplete="new-password" placeholder="自定义代理 URL" hidden>'+
      '<small>模型专属配置优先。已有进程可能继续使用原代理。</small>', "确认设置", async () => {
        const choice = $("pick").value
        if (choice==="none" || !$("pick").selectedOptions.length) throw new Error("请选择目标代理")
        if (choice==="custom" && !$("custom").value.trim()) throw new Error("请输入代理 URL")
        const {count} = await api("proxy",{ids,revision,choice:choice==="custom"?$("custom").value.trim():choice})
        modal.close()
        notify("已更新 "+count+" 个账号的代理配置，跳过 "+(ids.length-count)+" 个未变更账号")
        selected.clear()
        reload()
      })
    $("pick").onchange = () => { $("custom").hidden = $("pick").value !== "custom" }
    $("find").oninput = () => {
      const q = lower($("find").value.trim())
      $("pick").innerHTML = '<option value="none" selected disabled>选择目标代理</option>'+(!q ? '<option value="">继承供应商代理</option><option value="direct">直连</option><option value="custom">自定义代理地址</option>' : "") +
        proxies.filter(p => lower(p.name+" "+p.url).includes(q)).map(p => '<option value="@'+esc(p.id)+'">'+esc(p.name+" · "+p.url)+'</option>').join("")
      $("pick").onchange()
    }
    $("find").oninput()
  } else {
    const on = action==="on", title = on ? "启用" : "停用"
    dialog(title+"账号 · "+ids.length+" 项",preview+"<p>仅更改所列账号的启停状态，Magpie 可能相应调整首选账号及关联模型。</p>", "确认"+title, async () => {
      const {results} = await api("toggle",{ids,revision,on})
      const lines = results.map(r => '<p>'+esc(accounts.find(a => a.id===r.id)?.user)+" · "+(r.ok?"成功":esc(r.error || "未完成"))+"</p>").join("")
      dialog("操作结果",lines,"",null)
      selected.clear()
      reload()
    })
  }
}
const refreshLabels = { queued:"排队中", running:"读取中", updated:"已更新", unchanged:"未取得新读数", failed:"读取失败", skipped:"已跳过" }
const batchOutcomes = new Map()
let batchJob, batchSelection, batchTimer, batchVersion = 0, stopping = false
let hideBatchTimer, dismissedJob, dismissingJob

async function refreshOne(a) {
  refreshing.add(a.id)
  try {
    const result = await api("refresh",{id:a.id})
    return result.outcome || "unchanged"
  } finally { refreshing.delete(a.id) }
}
async function refresh(a) {
  const task = refreshOne(a)
  draw()
  try { notify(a.user+" · "+refreshLabels[await task]) }
  catch (e) { notify(e.message) }
  finally { await reload(); draw() }
}

// Progress lives on the server. Update visible controls without replacing the table.
function drawRefreshButtons() {
  $("refreshTask").hidden = proxyPage || !batchJob
  if (proxyPage) return
  const button = $("batch").querySelector('[data-action="refresh"]')
  const overlap = [...selected].some(id => refreshing.has(id))
  button.disabled = !!batchJob?.running || overlap
  button.title = batchJob?.running ? "已有批量任务正在进行" : overlap ? "所选账号正在单独刷新" : ""
  for (const row of $("rows").querySelectorAll("tr[data-id]")) {
    const id = row.dataset.id, action = row.querySelector('[data-action="refresh"]')
    const status = refreshing.has(id) ? "running" : batchOutcomes.get(id)
    action.disabled = status === "running" || status === "queued"
    action.textContent = action.disabled ? refreshLabels[status] : "刷新"
  }
}
function drawRefreshResults() {
  if (!batchJob || $("refreshResults").hidden || proxyPage) return
  const tones = {updated:"ok", failed:"bad", running:"info", unchanged:"warn"}
  $("refreshResults").innerHTML = batchJob.items.map(item =>
    '<div class="pair"><span class="tag '+(tones[item.outcome] || "")+'">'+refreshLabels[item.outcome]+'</span>'+
    '<span>'+esc(item.user)+'</span><span class="muted">'+esc(item.error)+'</span></div>').join("")
}
function showBatch(job, started = false) {
  clearTimeout(hideBatchTimer)
  // A response sent just before expiry can arrive after the panel has closed.
  if (job && job.id === dismissedJob) job = null
  const previous = batchJob
  if (job?.id !== previous?.id) {
    batchSelection = started ? new Set(job.items.map(item => item.id)) : null
    $("refreshResults").hidden = true
    $("refreshResults").replaceChildren()
    $("refreshDetails").setAttribute("aria-expanded","false")
    $("refreshDetails").textContent = "查看明细"
  }
  batchJob = job
  batchOutcomes.clear()
  if (job) {
    const counts = {updated:0,unchanged:0,failed:0,skipped:0,queued:0,running:0}
    for (const item of job.items) {
      batchOutcomes.set(item.id,item.outcome)
      counts[item.outcome]++
    }
    const total = job.items.length, done = total-counts.queued-counts.running
    $("refreshProgress").max = total
    $("refreshProgress").value = done
    $("refreshState").textContent = !job.running ? "批量刷新结束" : job.stopping ? "等待已发出的请求完成" : "后台刷新额度"
    $("refreshSummary").textContent = done+" / "+total+" · 并发上限 "+job.concurrency+" · 已更新 "+counts.updated+
      " · 未取得新读数 "+counts.unchanged+" · 失败 "+counts.failed+" · 跳过 "+counts.skipped
    $("stopRefresh").hidden = !job.running
    $("stopRefresh").disabled = !counts.queued || job.stopping || stopping
    $("dismissRefresh").hidden = job.running
    $("dismissRefresh").disabled = dismissingJob === job.id
    drawRefreshResults()
    if (!job.running && Number.isFinite(job.hideInMs)) {
      hideBatchTimer = setTimeout(() => {
        if (batchJob !== job) return
        dismissedJob = job.id
        showBatch(null)
      },Math.max(0,job.hideInMs))
    }
  }
  drawRefreshButtons()
  if (job?.running) {
    if (!document.hidden) batchTimer = setTimeout(readBatch,1000)
  } else if (started || previous?.running) {
    // Only reconcile selections that still belong to the batch started in this tab.
    if (batchSelection) for (const id of batchSelection) if (batchOutcomes.get(id)==="updated") selected.delete(id)
    batchSelection = null
    reload()
  }
}
async function readBatch() {
  if (stopping || switchingPort || document.hidden) return
  clearTimeout(batchTimer)
  const version = ++batchVersion
  try {
    const {job} = await api("refreshbatch")
    if (version === batchVersion) showBatch(job)
  } catch {
    if (version !== batchVersion || !batchJob?.running) return
    $("refreshState").textContent = "进度读取失败，正在重试"
    batchTimer = setTimeout(readBatch,1000)
  }
}
async function refreshBatch(ids) {
  const concurrency = $("refreshConcurrency").valueAsNumber
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("并发数应为正整数")
  }
  try {
    const {job} = await api("refreshbatch",{ids,concurrency})
    if (!job) throw new Error("未能确认刷新任务，请刷新列表")
    ++batchVersion
    clearTimeout(batchTimer)
    modal.close()
    showBatch(job,true)
  } catch (error) {
    // Another tab may have started a batch, or the submission reply may have been lost.
    readBatch()
    throw error
  }
}
$("refreshDetails").onclick = () => {
  const view = $("refreshResults")
  view.hidden = !view.hidden
  $("refreshDetails").setAttribute("aria-expanded",String(!view.hidden))
  $("refreshDetails").textContent = view.hidden ? "查看明细" : "收起明细"
  drawRefreshResults()
}
$("dismissRefresh").onclick = async () => {
  if (!batchJob || batchJob.running || dismissingJob === batchJob.id) return
  const id = batchJob.id
  ++batchVersion
  dismissingJob = id
  $("dismissRefresh").disabled = true
  try {
    const {job} = await api("dismissrefresh",{id})
    if (batchJob?.id === id) {
      dismissedJob = id
      showBatch(job)
    }
  } catch (error) {
    if (batchJob?.id === id) notify(error.message)
    readBatch()
  } finally {
    if (dismissingJob === id) {
      dismissingJob = null
      $("dismissRefresh").disabled = false
    }
  }
}
$("stopRefresh").onclick = async () => {
  if (!batchJob?.running || batchJob.stopping || stopping) return
  ++batchVersion
  clearTimeout(batchTimer)
  stopping = $("stopRefresh").disabled = true
  try {
    const {job} = await api("stoprefresh",{id:batchJob.id})
    stopping = false
    showBatch(job)
  } catch (error) {
    stopping = $("stopRefresh").disabled = false
    notify(error.message)
    readBatch()
  }
}

function editProxy(proxy) {
  if (proxy && !proxy.editable) return
  const revision = state.proxyRevision
  const endpoint = proxy ? new URL(proxy.url) : null
  const protocol = endpoint?.protocol.slice(0,-1) || "http"
  const host = endpoint?.hostname.replace(/^\[|\]$/g,"") || ""
  const port = endpoint ? Number(endpoint.port || ({http:80,https:443})[protocol] || 1080) : ""
  const protocols = ["http","https","socks5","socks5h"].map(value =>
    '<option value="'+value+'" '+(value===protocol?"selected":"")+'>'+value.toUpperCase()+'</option>').join("")
  const stored = proxy?.hasUser || proxy?.hasPass
  const impact = proxy?.blockedBy?.length ?
    '<p id="proxyImpact">修改将影响所有现有引用，包括 '+esc(proxy.blockedBy.join("、"))+'。</p>' : ""
  const auth = stored ?
    '<label class="full"><input id="clearAuth" type="checkbox"> 清除已保存的用户名和密码</label>'+
    '<small id="authWarning" class="full" hidden>地址或协议已变更，原凭据不会自动沿用。请重新输入或勾选清除。</small>' : ""
  const fields = '<div id="proxyFields">'+
    '<label class="full">代理名称<input id="pxName" required value="'+esc(proxy?.name)+'" autocomplete="off"></label>'+
    '<label>协议<select id="pxProtocol">'+protocols+'</select></label>'+
    '<label>端口<input id="pxPort" required type="number" min="1" max="65535" value="'+port+'"></label>'+
    '<label class="full">主机<input id="pxHost" required value="'+esc(host)+'" placeholder="IP 地址或域名" autocomplete="off"></label>'+
    '<label>用户名<input id="pxUser" autocomplete="off" placeholder="'+(proxy?.hasUser?"已保存，留空保留":"选填")+'"></label>'+
    '<label>密码<input id="pxPass" type="password" autocomplete="new-password" placeholder="'+(proxy?.hasPass?"已保存，留空保留":"选填")+'"></label>'+
    auth+'</div>'
  function moved() {
    return $("pxProtocol").value !== protocol || $("pxHost").value.trim() !== host || Number($("pxPort").value) !== port
  }
  dialog(proxy ? "编辑代理" : "新增代理", impact+fields, proxy ? "保存修改" : "新增代理", async () => {
    const name = $("pxName").value.trim(), host = $("pxHost").value.trim(), port = Number($("pxPort").value)
    if (!name || !host || !Number.isInteger(port) || port<1 || port>65535) throw new Error("请填写名称、主机及有效端口（1–65535）")
    const data = {revision,name,host,port,protocol:$("pxProtocol").value}
    if (proxy) data.id = proxy.id
    if ($("clearAuth")?.checked) data.clearAuth = true
    else {
      // Blank fields leave the stored login untouched only on the same endpoint.
      const username = $("pxUser").value, password = $("pxPass").value
      if (moved() && proxy?.hasUser && !username) throw new Error("请填写用户名")
      if (moved() && proxy?.hasPass && !password) throw new Error("请填写密码")
      if (username) data.username = username
      if (password) data.password = password
    }
    await api("saveproxy",data)
    modal.close()
    notify(proxy ? "代理已更新" : "代理已新增")
    reload()
  })
  if (stored) $("proxyFields").oninput = () => {
    const clear = $("clearAuth").checked, changed = moved()
    for (const [id,has] of [["pxUser",proxy.hasUser],["pxPass",proxy.hasPass]]) {
      if (has) $(id).placeholder = clear ? "将清除" : changed ? "请重新输入" : "已保存，留空保留"
    }
    $("pxUser").disabled = $("pxPass").disabled = clear
    $("authWarning").hidden = clear || !changed
    $("problem").textContent = ""
  }
}
function deleteProxies(items) {
  if (!items.length) return
  // Freeze both the confirmation list and its revision. Never submit referenced IDs.
  const revision = state.proxyRevision, ids = []
  const rows = items.map(p => {
    const reason = p.blockedBy?.join("、") || (p.uses ? number(p.uses)+" 个账号引用" : "")
    if (!reason) ids.push(p.id)
    return '<div class="line"><span>'+esc(p.name)+'<small>'+esc(p.url)+'</small></span>'+
      (reason ? '<span class="retain">保留 · '+esc(reason)+'</span>' : '<span class="remove">删除</span>')+'</div>'
  }).join("")
  const title = ids.length ? "确认删除代理" : "所选代理仍在使用"
  const message = ids.length ? "删除后无法通过插件撤销，仍被引用的代理将保留。" : "请先解除以下引用。"
  dialog(title,'<p>'+message+'</p><div class="preview" id="proxyRemoval">'+rows+'</div>', "删除 "+ids.length+" 项", !ids.length ? null : async () => {
    const result = await api("deleteproxies",{revision,ids})
    for (const id of ids) proxySelection.delete(id)
    modal.close()
    notify("已删除 "+result.count+" 项代理，保留 "+(items.length-result.count)+" 项")
    reload()
  })
}

// Send only the proxy fields. Exported proxy_key can contain credentials.
async function upload(file) {
  if (!file) return
  if (file.size > 8*1024*1024) return notify("文件过大，请分批导出")
  let data
  try { data = JSON.parse(await file.text()) } catch { return notify("无法解析 JSON 文件") }
  if (!Array.isArray(data?.proxies)) return notify("未找到 proxies 数组")
  const proxies = data.proxies.map(p => {
    const {name,protocol,host,port,username,password,status,expires_at,fallback_mode,backup_proxy_name,backup_proxy_id,expiry_warn_days} = p || {}
    return {name,protocol,host,port,username,password,status,expires_at,fallback_mode,backup_proxy_name,backup_proxy_id,expiry_warn_days}
  })
  await preview({proxies,type:data.type,version:data.version})
}
async function preview(payload) {
  const {rows,revision} = await api("preview",{payload})
  const names = {add:"新增",rename:"更名",reuse:"复用",skip:"跳过",error:"冲突或错误"}
  const summary = Object.entries(names).map(([k,v]) => v+" "+rows.filter(r => r.action===k).length).join(" · ")
  const lines = rows.map(r => '<div class="line"><input aria-label="选择代理" type="checkbox" value="'+r.index+'" '+(["add","rename"].includes(r.action)?"checked":"disabled")+'>'+
    '<div><input data-index="'+r.index+'" aria-label="导入名称" value="'+esc(r.name)+'"><small>'+esc(r.url)+'</small></div>'+
    '<div>'+esc(names[r.action])+" · "+number(r.uses || 0)+" 个引用<small>"+esc(r.reason)+'</small></div></div>').join("")
  dialog("导入 sub2api 代理",'<strong>'+summary+'</strong><div id="imports" class="preview">'+lines+'</div><p>仅导入代理连接信息。忽略账号及备用路由。修改名称后请重新预览。</p>',"确认导入",async () => {
    if (dirty) return preview(payload)
    const indices = [...$("imports").querySelectorAll("input:checked")].map(el => Number(el.value))
    if (!indices.length) throw new Error("没有选中可导入的代理")
    const result = await api("import",{payload,revision,indices})
    modal.close()
    notify("已更新 "+result.count+" 项代理")
    reload()
  })
  let dirty = false
  $("imports").oninput = event => {
    const i = event.target.dataset.index
    if (i===undefined) return
    payload.proxies[i].name = event.target.value
    dirty = true
    $("commit").textContent = "重新预览"
  }
}

$("metrics").onclick = event => {
  const button = event.target.closest("button")
  if (!button) return
  resetFilters()
  metric = button.dataset.metric
  overview()
  draw(true)
}
$("accounts").onclick = () => navigate(false)
$("proxies").onclick = () => navigate(true)
$("reload").onclick = () => { reload(); poll(); readBatch() }
$("clear").onclick = resetFilters
$("query").oninput = () => { selected.clear(); proxySelection.clear(); draw(true) }
for (const id of ["status","proxy","plan","pool","size","period","sort"]) $(id).onchange = () => {
  if (["status","proxy","plan","pool"].includes(id)) selected.clear()
  $("direction").disabled = !$("sort").value
  draw(true)
}
$("direction").onclick = () => {
  setDirection(!descending)
  draw(true)
}
for (const id of ["prev","next"]) $(id).onclick = () => {
  page += id==="next" ? 1 : -1
  draw()
  document.querySelector(".scroll").scrollTop = 0
}
$("rows").onclick = event => {
  const button = event.target.closest("button")
  if (!button) return
  if (button.hasAttribute("data-probe")) {
    const id = button.closest("tr").dataset.proxyId
    return runProbes(state.proxies.filter(p => p.id === id && canProbe(p)))
  }
  if (button.matches("[data-edit-proxy], [data-delete-proxy]")) {
    const proxy = state.proxies.find(p => p.id === button.closest("tr").dataset.proxyId)
    if (!proxy) return
    return button.hasAttribute("data-edit-proxy") ? editProxy(proxy) : deleteProxies([proxy])
  }
  if (button.dataset.proxy) {
    navigate(false)
    $("proxy").value = button.dataset.proxy
    return draw(true)
  }
  const id = button.closest("tr").dataset.id, action = button.dataset.action
  const account = state.accounts.find(a => a.id===id)
  if (!account) return
  if (action==="copy") return copyName(account.name || account.user)
  if (action==="expand") {
    if (openRows.has(id)) openRows.delete(id)
    else openRows.add(id)
    draw()
  } else if (action==="refresh") refresh(account)
  else edit(action,[account])
}
function selectRow(row, checked) {
  if (checked) selected.add(row.dataset.id)
  else selected.delete(row.dataset.id)
  row.querySelector("input").checked = checked
  row.classList.toggle("checked",checked)
}
$("rows").onchange = event => {
  if (event.target.matches("tr[data-proxy-id] input")) {
    const row = event.target.closest("tr"), id = row.dataset.proxyId
    const p = state.proxies.find(p => p.id === id)
    if (!p) return
    if (event.target.checked) proxySelection.set(id,p.testKey)
    else proxySelection.delete(id)
    row.classList.toggle("checked",event.target.checked)
    return drawProbeBar()
  }
  if (!event.target.matches('tr[data-id] input[type="checkbox"]')) return
  selectRow(event.target.closest("tr"), event.target.checked)
  drawSelection()
}

// Swipe a contiguous range of the current page. Leave text and actions alone.
$("rows").onpointerdown = event => {
  if (event.pointerType !== "mouse" || event.button !== 0 || proxyPage) return
  const body = $("rows"), target = event.target, row = target.closest("tr[data-id]")
  if (!row || !target.matches('td, input[type="checkbox"]')) return
  if (target.tagName === "TD") {
    const range = document.createRange()
    for (const child of target.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE) continue
      range.selectNodeContents(child)
      if ([...range.getClientRects()].some(r => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom)) return
    }
  }
  const scroller = body.closest(".scroll"), rows = [...body.querySelectorAll("tr[data-id]")]
  const before = new Set(selected), start = rows.indexOf(row), check = !before.has(row.dataset.id)
  const events = new AbortController(), options = {signal:events.signal}
  let y = event.clientY, last = -1, frame

  function paint() {
    const top = $("head").getBoundingClientRect().bottom, bottom = Math.min(innerHeight,scroller.getBoundingClientRect().bottom)
    const point = Math.max(top, Math.min(bottom-1, y))
    let end = rows.findIndex(r => r.getBoundingClientRect().bottom > point)
    if (end < 0) end = rows.length-1
    if (end === last) return
    last = end
    rows.forEach((r,i) => {
      const inside = i >= Math.min(start,end) && i <= Math.max(start,end)
      selectRow(r, inside ? check : before.has(r.dataset.id))
      r.classList.toggle("swiping", inside)
    })
    drawSelection()
  }
  function scroll() {
    const top = $("head").getBoundingClientRect().bottom, bottom = Math.min(innerHeight,scroller.getBoundingClientRect().bottom)
    const delta = y < top+28 ? -8 : y > bottom-28 ? 8 : 0
    if (!delta) return
    const old = scroller.scrollTop
    scroller.scrollTop += delta
    if (old !== scroller.scrollTop) frame = requestAnimationFrame(scroll)
  }
  function finish() {
    events.abort()
    cancelAnimationFrame(frame)
    if (!dragging) return
    dragging = false
    body.classList.remove("dragging")
    draw()
  }
  document.addEventListener("selectstart", e => e.preventDefault(), options)
  document.addEventListener("pointermove", e => {
    if (e.pointerId !== event.pointerId) return
    if (!(e.buttons & 1) || !row.isConnected) return finish()
    y = e.clientY
    if (!dragging) {
      if (Math.abs(y-event.clientY) < 5) return
      dragging = true
      body.setPointerCapture(event.pointerId)
      body.classList.add("dragging")
      scroller.addEventListener("scroll", paint, options)
    }
    paint()
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(scroll)
  }, options)
  document.addEventListener("pointerup", finish, options)
  document.addEventListener("pointercancel", finish, options)
  window.addEventListener("blur", finish, options)
}
$("check").onchange = () => {
  for (const row of $("rows").querySelectorAll("tr[data-id]")) {
    if ($("check").checked) selected.add(row.dataset.id)
    else selected.delete(row.dataset.id)
  }
  draw()
}
$("all").onclick = () => { filtered.forEach(a => selected.add(a.id)); draw() }
$("cancel").onclick = () => { selected.clear(); draw() }
$("batch").onclick = event => {
  if (event.target.dataset.action) edit(event.target.dataset.action,state.accounts.filter(a => selected.has(a.id)))
}
$("probeCheck").onchange = () => {
  const ids = new Set([...$("rows").rows].map(r => r.dataset.proxyId))
  for (const p of filtered) {
    if (!ids.has(p.id)) continue
    if ($("probeCheck").checked) proxySelection.set(p.id,p.testKey)
    else proxySelection.delete(p.id)
  }
  draw()
}
$("probeAll").onclick = () => {
  for (const p of filtered) proxySelection.set(p.id,p.testKey)
  draw()
}
$("probeClear").onclick = () => { proxySelection.clear(); draw() }
$("probeRun").onclick = () => runProbes(probeTargets())
$("proxyAdd").onclick = () => editProxy()
$("proxyDelete").onclick = () => deleteProxies(filtered.filter(p => proxySelection.has(p.id)))
$("probeStop").onclick = () => {
  probing?.controller.abort()
  drawProbeBar()
}
$("upload").onclick = () => $("file").click()
$("file").onchange = async () => {
  const file = $("file").files[0]
  $("file").value = ""
  $("upload").disabled = true
  try { await upload(file) } catch (e) { notify(e.message) }
  finally { $("upload").disabled = false }
}
let lastTick = Date.now()
setInterval(() => {
  if (document.hidden) return
  const now = Date.now()
  let expired = false
  for (const t of document.querySelectorAll("[data-reset]")) {
    const at = Date.parse(t.dataset.reset)
    if (at > lastTick && at <= now) expired = true
    t.textContent = countdown(t.dataset.reset,t.dataset.timing)
  }
  lastTick = now
  if (now >= nextMetricExpiry) {
    overview()
    expired = true
  }
  // Clear expired readings once, without polling the vendor on each tick.
  if (expired) draw()
},1000)
setInterval(poll,3000)
setInterval(updateUsage,5000)
setInterval(() => { if (!document.hidden && !modal.open) reload() },30000)
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(batchTimer)
  else {
    readBatch()
    if (!modal.open) { reload(); poll() }
  }
})
navigate(false)
$("rows").innerHTML = '<tr><td colspan="10" class="empty">正在读取数据…</td></tr>'
reload()
readBatch()
