"use strict"
const $ = id => document.getElementById(id)
const session = location.hash.slice(1)
document.documentElement.classList.toggle("dark", new URLSearchParams(location.search).get("theme") === "dark")
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))
const number = value => Number.isFinite(value) ? value.toLocaleString("zh-CN") : "—"
const date = value => value ? new Date(value).toLocaleString("zh-CN", {hour12:false}) : "—"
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
const accountChoices = new Map(), proxyChoices = new Map()
let state = {accounts:[], proxies:[], warnings:[],total:0}, lanes, active, proxyPage = false, page = 1
let metric = "", descending = true, loading, searchTimer, toastTimer, lastRead = "", readError = ""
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
  const pairs = key => {
    const values = state.filters[key], current = $(key).value
    // Keep an active filter visible even when the last matching row disappears.
    return (current && !values.includes(current) ? [current,...values] : values).map(v => [v,v])
  }
  options("status","全部状态", [
    ["reset-soon","一小时内重置"], ["in-flight","使用中"],
    ...pairs("status").filter(([v]) => !["reset-soon","in-flight"].includes(v))
  ])
  options("pool","全部额度池",pairs("pool"))
  options("plan","全部套餐",pairs("plan"))
  options("proxy","全部代理",pairs("proxy"))
  $("proxy").dataset.current = $("proxy").value
  if (state.moreProxies) {
    const more = new Option("搜索更多代理…","")
    more.dataset.more = "true"
    $("proxy").add(more)
  }
}
const metrics = [
  ["","全部账号",""], ["on","已启用","ok"], ["rest","冷却 / 限流","warn"],
  ["quota","配额耗尽","warn"], ["off","已停用",""], ["google","Google 已停用","bad"],
]
let nextMetricExpiry = Infinity
function overview() {
  nextMetricExpiry = state.nextMetricExpiry ?? Infinity
  const current = document.activeElement?.dataset.metric
  $("metrics").innerHTML = metrics.map(([id,text,tone]) =>
    '<button data-metric="'+id+'" class="'+tone+'" aria-pressed="'+(id===metric)+'">'+text+'<b>'+state.metrics[id || "all"]+'</b></button>'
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
// Poll just the visible IDs. Page order can change independently of the page number.
function visibleQuery() {
  return new URLSearchParams({ids:state.accounts.map(a => a.id).join(","),pageSize:state.pageSize}).toString()
}
const prices = new Map(), fetching = new Set()
function readCosts(rows) {
  if (proxyPage || !rows.length || document.hidden) return
  const scope = visibleQuery()
  const wanted = new Set([$("period").value])
  if (rows.some(a => openRows.has(a.id))) {
    for (const option of $("period").options) wanted.add(option.value)
  }
  for (const period of wanted) {
    if (fetching.size >= 2) break
    if (fetching.has(period) || Date.now() - (prices.get(period)?.requested ?? 0) < 30000) continue
    const requested = Date.now()
    fetching.add(period)
    api("costs?hours="+period+"&"+scope).catch(() => null).then(result => {
      fetching.delete(period)
      if (scope === visibleQuery()) prices.set(period, { requested, ...result })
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
  const admin = state.admin ? "" : ' disabled title="需配置本机 Admin 密钥并启用 agy-cli"'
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
    '<button data-action="proxy">代理</button><button data-action="'+(a.on?'off" class="danger':'on')+'"'+admin+'>'+(a.on?"停用":"启用")+'</button>'+
    '<button data-action="remove" class="danger"'+admin+'>移除</button></td></tr>'+(open ? details(a) : "")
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
  for (const p of state.proxies) {
    if (proxySelection.get(p.id) !== p.testKey) proxySelection.delete(p.id)
    if (probeResults.get(p.id)?.key !== p.testKey) probeResults.delete(p.id)
  }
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
  const disabled = !canProbe(p), checked = proxySelection.has(p.id)
  return '<tr data-proxy-id="'+esc(p.id)+'" class="'+(checked?"checked":"")+'">'+
    '<td><input type="checkbox" aria-label="选择代理 '+esc(p.name)+'" '+(checked?"checked":"")+'></td>'+
    '<td><strong>'+esc(p.name)+'</strong></td><td>'+esc(p.url)+'</td>'+probeCells(p)+
    '<td>'+number(p.uses)+'</td><td><button data-proxy="'+esc(p.name)+'">'+p.accountCount+' 个账号 →</button></td>'+
    '<td><button data-probe '+(disabled || probing?"disabled":"")+'>测试</button>'+
    '<button data-edit-proxy '+(p.editable ? "" : 'disabled title="请在 Magpie 网络设置中编辑此代理"')+'>编辑</button>'+
    '<button data-delete-proxy class="danger">删除</button></td></tr>'
}
function drawProbeBar() {
  for (const p of state.proxies) if (proxySelection.has(p.id)) proxyChoices.set(p.id,p)
  for (const id of proxyChoices.keys()) if (!proxySelection.has(id)) proxyChoices.delete(id)
  const visible = [...$("rows").querySelectorAll("tr[data-proxy-id] input:enabled")]
  const selected = visible.filter(input => input.checked).length
  $("probeCheck").disabled = !visible.length
  $("probeCheck").checked = selected > 0 && selected === visible.length
  $("probeCheck").indeterminate = selected > 0 && selected < visible.length
  const count = proxySelection.size
  const n = count ? [...proxyChoices.values()].filter(canProbe).length : state.probeCount
  $("probeAll").disabled = !state.total || gathering
  $("probeClear").hidden = !count
  $("proxyDelete").hidden = !count
  $("proxyDelete").textContent = "删除已选（"+count+"）"
  $("probeRun").disabled = !!probing || gathering || !n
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
  if ($("active")) $("active").textContent = active ?? "—"
  for (const cell of $("rows").querySelectorAll("[data-lane]")) {
    const id = cell.dataset.lane, lane = lanes?.[id]
    const limit = lane?.limit ?? state.accounts.find(a => a.id===id)?.limit
    cell.innerHTML = (lanes ? number(lane?.busy ?? 0) : "—")+" / "+(limit===0 ? "∞" : number(limit))+(lane?.waiting ? "<small>排队 "+number(lane.waiting)+"</small>" : "")
  }
}
let dragging = false
function drawSelection() {
  for (const {id,name,user,proxy,on} of state.accounts) {
    if (selected.has(id)) accountChoices.set(id,{id,name,user,proxy:{name:proxy.name},on})
  }
  for (const id of accountChoices.keys()) if (!selected.has(id)) accountChoices.delete(id)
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
  $("all").textContent = "选择全部筛选结果（"+state.total+"）"
  $("all").disabled = gathering
  for (const action of ["on","off"]) $("batch").querySelector('[data-action="'+action+'"]').disabled = !state.admin
  if (!dragging) drawRefreshButtons()
}
function draw(reset = false) {
  if (dragging) return
  const pages = Math.ceil(state.total / state.pageSize) || 1
  const rows = proxyPage ? state.proxies : state.accounts
  const focus = document.activeElement, row = focus.closest("tr[data-id]")
  const scroll = document.querySelector(".scroll"), top = scroll.scrollTop, left = scroll.scrollLeft
  $("rows").innerHTML = rows.map(proxyPage ? proxyRow : accountRow).join("") ||
    '<tr><td class="empty" colspan="'+(proxyPage?9:10)+'">'+(readError ? "暂时无法读取数据" : state.metrics?.all || proxyPage ? "没有匹配的记录" : "未发现 agy-cli 账号")+'</td></tr>'
  if (row && !reset) {
    const target = [...$("rows").querySelectorAll("tr[data-id]")].find(tr => tr.dataset.id === row.dataset.id)
    target?.querySelector(focus.dataset.action ? '[data-action="'+focus.dataset.action+'"]' : "input")?.focus({preventScroll:true})
  }
  $("count").textContent = "共 "+state.total+" 项"
  $("page").textContent = (state.page || 1)+" / "+pages
  $("prev").disabled = !state.page || state.page===1
  $("next").disabled = !state.page || state.page>=pages
  drawSelection()
  if (proxyPage) drawProbeBar()
  drawLanes()
  scroll.scrollTop = reset ? 0 : top
  scroll.scrollLeft = left
  readCosts(rows)
}

function warnings() {
  $("warning").textContent = [...new Set([readError,...state.warnings,!proxyPage && lanes === null && "实时并发暂不可用。"].filter(Boolean))].join("\n")
}
function listQuery() {
  const params = new URLSearchParams({view:proxyPage ? "proxies" : "accounts",q:$("query").value.trim(),page,pageSize:$("size").value})
  if (!proxyPage) {
    for (const id of ["status","proxy","plan","pool","sort","period"]) params.set(id,$(id).value)
    params.set("direction",descending ? "desc" : "asc")
    params.set("metric",metric)
  }
  return params
}
function clearSelection() {
  selected.clear()
  accountChoices.clear()
  proxySelection.clear()
  proxyChoices.clear()
  batchSelection?.clear()
}
function lockList(locked) {
  for (const id of ["rows","batch","check","probeCheck","probeAll","probeClear","probeRun","proxyDelete","prev","next"]) $(id).inert = locked
  $("list").setAttribute("aria-busy",String(locked))
}
async function reload(reset = false) {
  clearTimeout(searchTimer)
  searchTimer = null
  loading?.abort()
  const request = loading = new AbortController()
  $("reload").disabled = true
  if (reset) lockList(true)
  try {
    const result = await api("state?"+listQuery(),undefined,request.signal)
    if (request !== loading) return
    const key = proxyPage ? "proxyRevision" : "revision"
    if (state[key] && state[key] !== result[key] && (selected.size || proxySelection.size)) {
      clearSelection()
      notify("配置或账号已变更，请重新勾选")
    }
    const previous = visibleQuery()
    state = result
    page = state.page
    if (previous !== visibleQuery()) {
      prices.clear()
      lanes = undefined
    }
    if (proxyPage) reconcileProbes()
    else { choices(); overview() }
    readError = ""
    lastRead = new Date().toLocaleTimeString("zh-CN",{hour12:false})
    $("updated").textContent = "更新于 "+lastRead
    draw(reset)
    if (!proxyPage && Object.hasOwn(state,"concurrency")) {
      lanes = state.concurrency?.lanes ?? null
      active = state.concurrency?.active ?? null
      drawLanes()
    } else if (!proxyPage) poll()
  } catch (e) {
    if (loading !== request) return
    readError = e.message
    if (reset || !lastRead) {
      state = {accounts:[],proxies:[],warnings:[],total:0}
      clearSelection()
      draw()
    }
  } finally {
    if (loading === request) {
      loading = null
      $("reload").disabled = false
      lockList(false)
      warnings()
    }
  }
}
function autoReload() {
  if (!document.hidden && !modal.open && !loading && !searchTimer && !dragging && !gathering) reload()
}
let updatingUsage = false
async function updateUsage() {
  if (updatingUsage || loading || searchTimer || proxyPage || document.hidden || modal.open) return
  if (["last","calls","tokens"].includes($("sort").value)) return autoReload()
  if (!state.accounts.length) return
  updatingUsage = true
  const original = state
  try {
    const {stats} = await api("usage?"+visibleQuery())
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

let polling
async function poll(tick = false) {
  if (document.hidden || proxyPage || searchTimer) return
  if (tick && ($("sort").value==="busy" || $("status").value==="in-flight")) return autoReload()
  const original = state
  if (polling === original || !state.page) return
  polling = original
  try {
    const result = await api("lanes?"+visibleQuery())
    if (original !== state) return
    lanes = result.lanes
    active = result.active
  } catch {
    if (original === state) { lanes = null; active = null }
  } finally {
    if (polling === original) {
      polling = null
      warnings()
      drawLanes()
    }
  }
}
function setDirection(down) {
  descending = down
  $("direction").textContent = descending ? "↓" : "↑"
  $("direction").setAttribute("aria-label", descending ? "降序" : "升序")
}
function resetFilters(nextMetric = "", proxy = "") {
  for (const id of ["query","status","pool","plan","proxy"]) $(id).value = ""
  $("sort").value = "joined"
  $("direction").disabled = false
  setDirection(true)
  metric = nextMetric
  if (proxy) {
    $("proxy").add(new Option(proxy,proxy))
    $("proxy").value = proxy
  }
  clearSelection()
  page = 1
  reload(true)
}
function navigate(proxies, proxy = "") {
  proxyPage = proxies
  $("accounts").setAttribute("aria-pressed",String(!proxies))
  $("proxies").setAttribute("aria-pressed",String(proxies))
  for (const id of ["metrics","status","proxy","plan","pool","sort","direction","head"]) $(id).hidden = proxies
  $("proxyAdd").hidden = $("upload").hidden = $("proxyHead").hidden = $("probeBar").hidden = !proxies
  $("query").placeholder = proxies ? "搜索代理名称或地址" : "搜索邮箱、别名、代理名称或地址"
  $("note").textContent = proxies ? "测试通过代理访问 Cloudflare，悬停在国家或地区上可查看出口 IP。命名代理由 Magpie 共用，更名不影响原有绑定。" :
    "在账号行空白处上下拖动可批量勾选，从已选行拖动可取消勾选。点击账号查看明细，行内刷新会向 agy 请求该账号的额度。"
  nextMetricExpiry = Infinity
  $("batch").hidden = $("refreshTask").hidden = true
  resetFilters("",proxy)
  if (!proxies) drawRefreshResults()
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
modal.onclose = () => { $("commit").onclick = null; $("body").replaceChildren(); previewLines = [] }

// These are immutable receipts or already selected rows, independent of the live list.
let previewLines = []
function pagedPreview(lines,id = "") {
  previewLines = lines
  return '<div class="preview" '+(id ? 'id="'+id+'"' : "")+'>'+previewContent(1)+'</div>'
}
function previewContent(page) {
  const pages = Math.ceil(previewLines.length/20)
  const nav = pages <= 1 ? "" : '<div class="bar"><button data-preview="'+(page-1)+'" '+(page===1?"disabled":"")+'>上一页</button>'+
    '<span>'+page+' / '+pages+' · '+previewLines.length+' 项</span><button data-preview="'+(page+1)+'" '+(page===pages?"disabled":"")+'>下一页</button></div>'
  return nav+previewLines.slice((page-1)*20,page*20).join("")
}
$("body").addEventListener("click",event => {
  const button = event.target.closest("[data-preview]")
  if (!button) return
  const box = button.closest(".preview")
  box.innerHTML = previewContent(Number(button.dataset.preview))
  box.scrollTop = 0
})
const pickerFields = '<input id="find" placeholder="查找代理名称或地址" aria-label="查找代理"><select id="pick" aria-label="选择代理"></select>'+
  '<div class="bar"><button id="pickPrev">上一页</button><span id="pickPage"></span><button id="pickNext">下一页</button></div>'
function filterProxy() {
  const select = $("proxy")
  select.value = select.dataset.current || ""
  dialog("按代理筛选账号",pickerFields,"应用筛选",async () => {
    const name = $("pick").selectedOptions[0]?.dataset.name
    if (!name) throw new Error("请选择代理")
    if (![...select.options].some(o => o.value === name)) select.add(new Option(name,name))
    select.value = name
    modal.close()
    select.onchange()
  })
  proxyPicker(true)
  $("find").focus()
}
function proxyPicker(filter = false) {
  const input = $("find"), pick = $("pick")
  let page = 1, timer, version = 0
  pick.onchange = () => { if (!filter) $("custom").hidden = pick.value !== "custom" }
  function load(n,delay = 0) {
    const request = ++version, q = input.value.trim()
    clearTimeout(timer)
    pick.replaceChildren(new Option("正在加载代理…","none"))
    pick.onchange()
    $("pickPrev").disabled = $("pickNext").disabled = true
    timer = setTimeout(async () => {
      if (!input.isConnected) return
      try {
        const result = await api("proxyoptions?"+new URLSearchParams({q,page:n,pageSize:20}))
        if (request !== version || !input.isConnected) return
        page = result.page
        pick.innerHTML = '<option value="none" selected disabled>选择目标代理</option>'+(!filter && !q ? '<option value="">继承供应商代理</option><option value="direct">直连</option><option value="custom">自定义代理地址</option>' : "") +
          result.proxies.map(p => '<option value="@'+esc(p.id)+'" data-name="'+esc(p.name)+'">'+esc(p.name+" · "+p.url)+'</option>').join("")
        const pages = Math.ceil(result.total/result.pageSize) || 1
        $("pickPrev").disabled = page <= 1
        $("pickNext").disabled = page >= pages
        $("pickPage").textContent = page+" / "+pages+" · "+result.total+" 个代理"
        $("problem").textContent = ""
      } catch (error) {
        if (request === version && input.isConnected) {
          pick.replaceChildren(new Option("加载失败，请重新搜索","none"))
          $("problem").textContent = error.message
        }
      }
    },delay)
  }
  input.oninput = () => load(1,200)
  $("pickPrev").onclick = () => load(page-1)
  $("pickNext").onclick = () => load(page+1)
  load(1)
}

function edit(action, accounts) {
  if (action==="test") return testAccounts(accounts)
  const {revision} = state
  const ids = accounts.map(a => a.id)
  if (!ids.length) return
  const preview = pagedPreview(accounts.map(a => '<div class="line"><b>'+esc(a.user)+'</b><span>'+esc(a.proxy.name)+'</span><span>'+(a.on?"已启用":"已停用")+'</span></div>'))
  if (action==="refresh") {
    dialog("批量刷新额度 · "+ids.length+" 项", preview+
      '<label>并发数<input id="refreshConcurrency" type="number" required min="1" value="'+ids.length+'"></label>'+
      '<small>并发数控制同时提交给 Magpie 的请求数。agy-cli 可能排队读取，并发过高容易超时。</small>'+
      '<p>关闭页面后任务会在后台继续运行，重启插件宿主会中断任务。</p>',
      "开始刷新", () => refreshBatch(ids))
  } else if (action==="proxy") {
    dialog("设置账号默认代理 · "+ids.length+" 项", preview+
      pickerFields+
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
    proxyPicker()
  } else {
    const on = action==="on", title = on ? "启用" : "停用"
    dialog(title+"账号 · "+ids.length+" 项",preview+"<p>仅更改所列账号的启停状态，Magpie 可能相应调整首选账号及关联模型。</p>", "确认"+title, async () => {
      const {results} = await api("toggle",{ids,revision,on})
      const users = new Map(accounts.map(a => [a.id,a.user]))
      const lines = results.map(r => '<p>'+esc(users.get(r.id))+" · "+(r.ok?"成功":esc(r.error || "未完成"))+"</p>")
      dialog("操作结果",pagedPreview(lines),"",null)
      selected.clear()
      reload()
    })
  }
}
function removeAccount(account) {
  const { id, user, name } = account, { revision } = state
  const label = name && name !== user ? esc(name)+"（"+esc(user)+"）" : esc(user)
  dialog("确认移除账号", '<p id="removeAccount">从 Magpie 移除 <b>'+label+'</b>？</p>'+
    '<p>移除后，Magpie 将不再使用此账号发送请求。再次使用需要重新添加，Google 账号本身不会被删除。</p>',
    "确认移除", async () => {
      try { await api("removeaccount",{id,revision}) }
      catch (error) {
        dialog("未能确认移除结果", "<p>"+esc(error.message)+"</p>", "", null)
        reload(true)
        return
      }
      openRows.delete(id)
      clearSelection()
      modal.close()
      notify("已移除账号 "+user)
      reload(true)
    })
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
  })
  const title = ids.length ? "确认删除代理" : "所选代理仍在使用"
  const message = ids.length ? "删除后无法通过插件撤销，仍被引用的代理将保留。" : "请先解除以下引用。"
  dialog(title,'<p>'+message+'</p>'+pagedPreview(rows,"proxyRemoval"), "删除 "+ids.length+" 项", !ids.length ? null : async () => {
    const result = await api("deleteproxies",{revision,ids})
    for (const id of ids) proxySelection.delete(id)
    modal.close()
    notify("已删除 "+result.count+" 项代理，保留 "+(items.length-result.count)+" 项")
    reload()
  })
}

$("metrics").onclick = event => {
  const button = event.target.closest("button")
  if (button) resetFilters(button.dataset.metric)
}
$("accounts").onclick = () => navigate(false)
$("proxies").onclick = () => navigate(true)
$("reload").onclick = () => { reload(); readBatch() }
$("clear").onclick = () => resetFilters()
$("query").oninput = () => {
  loading?.abort()
  loading = null
  clearTimeout(searchTimer)
  clearSelection()
  lockList(true)
  page = 1
  searchTimer = setTimeout(() => reload(true),200)
}
for (const id of ["status","proxy","plan","pool","size","period","sort"]) $(id).onchange = () => {
  if (id === "proxy" && $("proxy").selectedOptions[0]?.dataset.more) return filterProxy()
  if (["status","proxy","plan","pool"].includes(id)) clearSelection()
  $("direction").disabled = !$("sort").value
  page = 1
  reload(true)
}
$("direction").onclick = () => {
  setDirection(!descending)
  page = 1
  reload(true)
}
for (const id of ["prev","next"]) $(id).onclick = () => {
  page = state.page + (id==="next" ? 1 : -1)
  reload(true)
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
  if (button.dataset.proxy) return navigate(false,button.dataset.proxy)
  const id = button.closest("tr").dataset.id, action = button.dataset.action
  const account = state.accounts.find(a => a.id===id)
  if (!account) return
  if (action==="copy") return copyName(account.name || account.user)
  if (action==="remove") return removeAccount(account)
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
// Only explicit cross-page actions request more than the displayed page.
// Stage compact records and verify the entire selection before using any IDs.
let gathering = false
async function gather(run = false) {
  if (gathering || loading || searchTimer) return notify("正在读取列表，请稍后重试")
  const original = state, params = listQuery(), view = params.get("view")
  const key = proxyPage ? "proxyRevision" : "revision"
  const rows = new Map()
  gathering = true
  lockList(true)
  draw()
  try {
    params.set("projection","selection")
    params.set("pageSize","1000")
    for (let i = 1; ; i++) {
      params.set("page",i)
      const result = await api("state?"+params)
      if (original !== state || loading || searchTimer) return
      if (result[key] !== original[key] || result.total !== original.total || result.page !== i) throw new Error("筛选结果已变化，请刷新后重试")
      for (const row of result[view]) rows.set(row.id,row)
      if (i * result.pageSize >= result.total) break
    }
    if (rows.size !== original.total) throw new Error("排序已变化，请刷新后重试")
    if (run) return runProbes([...rows.values()].filter(canProbe))
    // Replace the previous subset in server order, dropping any stale matches.
    selected.clear()
    proxySelection.clear()
    accountChoices.clear()
    proxyChoices.clear()
    for (const [id,row] of rows) {
      if (proxyPage) { proxySelection.set(id,row.testKey); proxyChoices.set(id,row) }
      else { selected.add(id); accountChoices.set(id,row) }
    }
  } catch (error) { notify(error.message) }
  finally {
    gathering = false
    if (!loading && !searchTimer) lockList(false)
    draw()
  }
}
$("all").onclick = () => gather()
$("cancel").onclick = () => { selected.clear(); draw() }
$("batch").onclick = event => {
  if (event.target.dataset.action) edit(event.target.dataset.action,[...accountChoices.values()])
}
$("probeCheck").onchange = () => {
  for (const p of state.proxies) {
    if ($("probeCheck").checked) proxySelection.set(p.id,p.testKey)
    else proxySelection.delete(p.id)
  }
  draw()
}
$("probeAll").onclick = () => gather()
$("probeClear").onclick = () => { proxySelection.clear(); draw() }
$("probeRun").onclick = () => proxySelection.size ? runProbes([...proxyChoices.values()].filter(canProbe)) : gather(true)
$("proxyAdd").onclick = () => editProxy()
$("proxyDelete").onclick = () => deleteProxies([...proxyChoices.values()])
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
    nextMetricExpiry = Infinity
    expired = true
  }
  // Clear expired readings once, without polling the vendor on each tick.
  if (expired) autoReload()
},1000)
setInterval(() => poll(true),3000)
setInterval(updateUsage,5000)
setInterval(autoReload,30000)
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(batchTimer)
  else {
    readBatch()
    if (!modal.open) reload()
  }
})
$("rows").innerHTML = '<tr><td colspan="10" class="empty">正在读取数据…</td></tr>'
document.addEventListener("DOMContentLoaded", () => { navigate(false); readBatch() })
