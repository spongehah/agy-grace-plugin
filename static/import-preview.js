"use strict"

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
  const names = {add:"新增",rename:"更名",reuse:"复用",skip:"跳过",error:"冲突或错误"}
  // Both maps use original file positions. Hidden pages keep their choices
  // and name drafts without caching another copy of every preview row.
  const excluded = new Set(), drafts = new Map()
  let page = await api("preview",{payload,page:1,pageSize:20})
  let dirty = false
  dialog("导入 sub2api 代理",'<strong id="importSummary"></strong><div id="imports" class="preview"></div>'+
    '<div class="bar"><span id="importCount"></span><span class="spacer"></span>'+
    '<button id="importPrev" aria-label="导入预览上一页">‹</button><span id="importPage"></span>'+
    '<button id="importNext" aria-label="导入预览下一页">›</button></div>'+
    '<p>仅导入代理连接信息。忽略账号及备用路由。修改名称后请重新预览。</p>',"确认导入",submit)
  const rows = $("imports"), prev = $("importPrev"), next = $("importNext")
  function count() {
    $("importCount").textContent = "共 "+number(page.total)+" 项 · 已选 "+number(page.selected)+" 项"
  }
  function render() {
    const pages = Math.ceil(page.total / page.pageSize) || 1
    $("importSummary").textContent = Object.entries(names).map(([k,v]) => v+" "+number(page.counts[k])).join(" · ")
    rows.innerHTML = page.rows.map(r => {
      const check = !["add","rename"].includes(r.action) ? "disabled" : excluded.has(r.index) ? "" : "checked"
      return '<div class="line"><input aria-label="选择代理" type="checkbox" value="'+r.index+'" '+check+'>'+
        '<div><input data-index="'+r.index+'" aria-label="导入名称" value="'+esc(drafts.get(r.index) ?? r.name)+'"><small>'+esc(r.url)+'</small></div>'+
        '<div>'+esc(names[r.action])+" · "+number(r.uses || 0)+" 个引用<small>"+esc(r.reason)+'</small></div></div>'
    }).join("")
    rows.scrollTop = 0
    count()
    $("importPage").textContent = page.page+" / "+pages
    prev.disabled = page.page === 1
    next.disabled = page.page >= pages
    $("commit").textContent = dirty ? "重新预览" : "确认导入"
  }

  async function load(target, recheck = false) {
    // Paging uses the last reviewed payload so a draft cannot silently
    // change the import plan for another page.
    const candidate = recheck ? { ...payload, proxies:payload.proxies.map((p,i) =>
      drafts.has(i) ? { ...p, name:drafts.get(i) } : p) } : payload
    const source = recheck ? {payload:candidate} : {revision:page.revision}
    const result = await api("preview",{...source,page:target,pageSize:page.pageSize,excluded:[...excluded]})
    if (!recheck && result.revision !== page.revision) {
      dirty = true
      throw new Error("代理配置已变化，请重新预览")
    }
    if (recheck) {
      payload = candidate
      drafts.clear()
      dirty = false
    }
    page = result
  }

  async function turn(target) {
    $("problem").textContent = ""
    $("commit").disabled = $("close").disabled = true
    rows.inert = prev.disabled = next.disabled = true
    try { await load(target) }
    catch (error) { dirty = true; $("problem").textContent = error.message }
    finally {
      $("commit").disabled = $("close").disabled = rows.inert = false
      render()
    }
  }

  async function submit() {
    if (!dirty && !page.selected) throw new Error("没有选中可导入的代理")
    rows.inert = prev.disabled = next.disabled = true
    try {
      if (dirty) return await load(page.page,true)
      const result = await api("import",{payload,revision:page.revision,excluded:[...excluded]})
      modal.close()
      notify("已更新 "+result.count+" 项代理")
      reload()
    } catch (error) {
      dirty = true
      throw error
    } finally {
      rows.inert = false
      if (modal.open) render()
    }
  }

  prev.onclick = () => turn(page.page-1)
  next.onclick = () => turn(page.page+1)
  rows.oninput = ({target}) => {
    if (target.type === "checkbox") {
      const index = Number(target.value)
      if (target.checked) excluded.delete(index)
      else excluded.add(index)
      page.selected += target.checked ? 1 : -1
      count()
      return
    }
    drafts.set(Number(target.dataset.index),target.value)
    dirty = true
    $("commit").textContent = "重新预览"
  }
  render()
}
