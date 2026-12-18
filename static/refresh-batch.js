"use strict"

const refreshLabels = { queued:"排队中", running:"读取中", updated:"已更新", unchanged:"未取得新读数", failed:"读取失败", skipped:"已跳过" }
let batchJob, batchSelection, batchTimer, batchVersion = 0, stopping = false
let hideBatchTimer, dismissedJob, dismissingJob
let refreshPage = 1, lastVisible = ""

function visibleForBatch() {
  return proxyPage ? "" : state.accounts.map(account => account.id).join(",")
}

function batchPath(action) {
  lastVisible = visibleForBatch()
  return action+"?"+new URLSearchParams({page:refreshPage, pageSize:$("refreshSize").value, visible:lastVisible})
}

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
  // The detail pager and the main account pager are independent.
  if (batchJob?.running && !stopping && lastVisible !== visibleForBatch()) {
    clearTimeout(batchTimer)
    batchTimer = setTimeout(readBatch,0)
  }
  const button = $("batch").querySelector('[data-action="refresh"]')
  const overlap = [...refreshing].some(id => selected.has(id))
  button.disabled = !!batchJob?.running || overlap
  button.title = batchJob?.running ? "已有批量任务正在进行" : overlap ? "所选账号正在单独刷新" : ""
  for (const row of $("rows").querySelectorAll("tr[data-id]")) {
    const id = row.dataset.id, action = row.querySelector('[data-action="refresh"]')
    const status = refreshing.has(id) ? "running" : batchJob?.outcomes[id]
    action.disabled = status === "running" || status === "queued"
    action.textContent = action.disabled ? refreshLabels[status] : "刷新"
  }
}
function drawRefreshResults() {
  if (!batchJob || $("refreshResults").hidden || proxyPage) return
  const {page, pageSize, total} = batchJob
  const pages = Math.ceil(total / pageSize) || 1
  $("refreshPager").hidden = total <= 20
  $("refreshCount").textContent = "共 "+total+" 条"
  $("refreshPage").textContent = page+" / "+pages
  $("refreshSize").value = pageSize
  $("refreshPrev").disabled = page <= 1
  $("refreshNext").disabled = page >= pages
  const tones = {updated:"ok", failed:"bad", running:"info", unchanged:"warn"}
  $("refreshResults").innerHTML = batchJob.items.map(item =>
    '<div class="pair"><span class="tag '+(tones[item.outcome] || "")+'">'+refreshLabels[item.outcome]+'</span>'+
    '<span>'+esc(item.user)+'</span><span class="muted">'+esc(item.error)+'</span></div>').join("")
}
// Only the submitting tab should remove selections. Fetch successful IDs once
// at completion, never all account details on every progress poll.
async function reconcileBatch(job) {
  const selection = batchSelection
  try {
    if (!selection?.size || !job.counts.updated) return
    if (job.counts.updated === job.total) {
      for (const id of selection) selected.delete(id)
      return
    }
    for (let page = 1; ; page++) {
      const {job: result} = await api("refreshbatch?updated=1&page="+page+"&pageSize=1000")
      if (batchSelection !== selection || result?.id !== job.id) return
      for (const {id} of result.items) if (selection.has(id)) selected.delete(id)
      if (result.page * result.pageSize >= result.total) break
    }
  } catch {
    notify("未能核对全部刷新结果，请检查所选账号")
  } finally {
    if (batchSelection === selection) batchSelection = null
    drawSelection()
    reload()
  }
}

function showBatch(job, startedIds) {
  clearTimeout(batchTimer)
  clearTimeout(hideBatchTimer)
  // A response sent just before expiry can arrive after the panel has closed.
  if (job && job.id === dismissedJob) job = null
  const previous = batchJob
  if (startedIds || job?.id !== previous?.id) {
    batchSelection = startedIds ? new Set(startedIds) : null
    $("refreshPager").hidden = true
    $("refreshResults").hidden = true
    $("refreshResults").replaceChildren()
    $("refreshDetails").setAttribute("aria-expanded","false")
    $("refreshDetails").textContent = "查看明细"
  }
  if (job?.page !== previous?.page || job?.pageSize !== previous?.pageSize) $("refreshResults").scrollTop = 0
  refreshPage = job?.page ?? 1
  batchJob = job
  if (job) {
    const {counts,total} = job
    const done = total-counts.queued-counts.running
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
  if (job?.running) {
    if (!document.hidden) batchTimer = setTimeout(readBatch,1000)
  } else if (startedIds || previous?.running) {
    if (job && batchSelection) reconcileBatch(job)
    else reload()
  }
  drawRefreshButtons()
}
async function readBatch() {
  if (stopping || switchingPort || document.hidden) return
  clearTimeout(batchTimer)
  const version = ++batchVersion
  try {
    const {job} = await api(batchPath("refreshbatch"))
    if (version === batchVersion) showBatch(job)
  } catch {
    if (version !== batchVersion) return
    if (!batchJob?.running) {
      if (batchJob) {
        refreshPage = batchJob.page
        drawRefreshResults()
        notify("未能读取刷新明细，请重试")
      }
      return
    }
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
    refreshPage = 1
    const {job} = await api(batchPath("refreshbatch"),{ids,concurrency})
    if (!job) throw new Error("未能确认刷新任务，请刷新列表")
    ++batchVersion
    clearTimeout(batchTimer)
    modal.close()
    showBatch(job,ids)
  } catch (error) {
    // Another tab may have started a batch, or the submission reply may have been lost.
    readBatch()
    throw error
  }
}
$("refreshDetails").onclick = () => {
  const view = $("refreshResults")
  view.hidden = !view.hidden
  $("refreshPager").hidden = true
  $("refreshDetails").setAttribute("aria-expanded",String(!view.hidden))
  $("refreshDetails").textContent = view.hidden ? "查看明细" : "收起明细"
  drawRefreshResults()
}
$("refreshPrev").onclick = () => { refreshPage = batchJob.page-1; readBatch() }
$("refreshNext").onclick = () => { refreshPage = batchJob.page+1; readBatch() }
$("refreshSize").onchange = () => { refreshPage = 1; readBatch() }
$("dismissRefresh").onclick = async () => {
  if (!batchJob || batchJob.running || dismissingJob === batchJob.id) return
  const id = batchJob.id
  ++batchVersion
  dismissingJob = id
  $("dismissRefresh").disabled = true
  try {
    const {job} = await api(batchPath("dismissrefresh"),{id})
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
    const {job} = await api(batchPath("stoprefresh"),{id:batchJob.id})
    stopping = false
    showBatch(job)
  } catch (error) {
    stopping = $("stopRefresh").disabled = false
    notify(error.message)
    readBatch()
  }
}
