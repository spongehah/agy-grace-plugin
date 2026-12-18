"use strict"

async function testAccounts(accounts, previous = {}) {
  const ids = accounts.map(a => a.id)
  if (!ids.length) return notify("请先选择账号")
  const title = "测试账号 · "+ids.length+" 项"
  const name = a => a.name && a.name !== a.user ? a.name+" · "+a.user : a.user
  dialog(title, '<p id="testLoading" role="status">正在加载可测试的模型…</p>', "", null)
  const loading = $("testLoading")
  function catalog(page, q, model, signal) {
    const params = new URLSearchParams({page,pageSize:20,q})
    if (model) params.set("model",model)
    return api("testmodels?"+params, {ids}, signal)
  }
  let initial
  try {
    initial = await catalog(1,"",previous.model)
    if (!initial.models?.length) throw new Error("没有可测试的模型，请检查所选账号和 Magpie 的模型配置")
  } catch (e) {
    if (modal.open && loading.isConnected) dialog(title, '<p class="danger">'+esc(e.message)+'</p>', "重新加载", () => testAccounts(accounts, previous))
    return
  }
  // A closed or repurposed dialog no longer owns this catalog request.
  if (!modal.open || !loading.isConnected) return

  const preview = accounts.map(a => '<div>'+esc(name(a))+(a.on ? "" : ' <span class="tag warn">已停用</span>')+'</div>')
  dialog(title,
    '<p><strong class="tag warn">真实请求，会消耗额度，可能产生费用</strong></p>'+
    '<p>同时向每个所选账号发送一次测试请求。已停用的账号也可能收到请求，测试不会改变账号开关。</p>'+
    (ids.length > 1 ? '<details><summary>查看所选账号</summary>'+pagedPreview(preview)+'</details>' : preview[0])+
    '<input id="testModelQuery" type="search" aria-label="搜索模型" placeholder="搜索模型名称或 ID" autocomplete="off">'+
    '<div class="pair"><small id="testModelPage" role="status"></small><span class="spacer"></span>'+
    '<button id="testModelRetry" hidden>重新加载</button><button id="testModelPrev">上一页</button><button id="testModelNext">下一页</button></div>'+
    '<p><label>模型<select id="testModel"></select></label><small id="testModelInfo"></small></p>'+
    '<p><label>思考强度<select id="testEffort"></select></label></p>'+
    '<label>提示词<textarea id="testPrompt" rows="3" maxlength="8192" placeholder="留空使用 Hi"></textarea></label>',
    "开始测试", async () => {
      if (picker.disabled || !picker.value) throw new Error("请选择测试模型")
      const data = {model:picker.value, effort:$("testEffort").value, prompt:$("testPrompt").value.trim() || "Hi"}
      modal.removeEventListener("close",cancelCatalog)
      await run(data)
    })
  const picker = $("testModel"), effort = $("testEffort"), search = $("testModelQuery")
  const prev = $("testModelPrev"), next = $("testModelNext"), status = $("testModelPage"), retry = $("testModelRetry")
  let selected = previous.model ? initial.models.find(m => m.id === previous.model) : initial.models[0]
  let page, request, timer
  const efforts = new Map([[previous.model,previous.effort]])
  effort.onchange = () => efforts.set(picker.value,effort.value)
  function select(model) {
    selected = model
    const levels = model?.efforts || []
    $("testModelInfo").textContent = model
      ? model.id+(model.count < ids.length ? " · 不支持此模型的账号将显示失败" : "")
      : "原模型已不可用，请重新选择"
    effort.innerHTML = '<option value="">模型默认</option>'+levels.map(e => '<option value="'+esc(e)+'">'+esc(e)+'</option>').join("")
    effort.disabled = !levels.length
    if (model && levels.includes(efforts.get(model.id))) effort.value = efforts.get(model.id)
  }
  function display(result) {
    const {models,total,pageSize} = result
    page = result.page
    const pages = Math.max(1,Math.ceil(total/pageSize))
    status.textContent = total ? "共 "+total+" 个模型 · "+page+" / "+pages+" 页" : "没有匹配的模型"
    prev.disabled = page <= 1
    next.disabled = page >= pages
    // A search or page change must never silently switch the model sent on a paid test.
    const outside = selected && !models.some(m => m.id === selected.id)
    const choices = outside ? [selected,...models] : models
    picker.innerHTML = (selected ? "" : '<option value="" disabled selected>请选择模型</option>')+
      choices.map(m => '<option value="'+esc(m.id)+'">'+(outside && m===selected ? "已选（本页外）· " : "")+
        esc(m.name || m.id)+' · '+number(m.count)+' / '+ids.length+' 个账号支持</option>').join("")
    picker.disabled = false
    picker.onchange = () => {
      select(choices.find(m => m.id === picker.value))
      if (outside && selected !== choices[0] && picker.options[0].value === choices[0].id) picker.remove(0)
    }
    if (selected) picker.value = selected.id
    picker.onchange()
  }
  function cancelCatalog() {
    clearTimeout(timer)
    request?.abort()
  }
  function loadPage(target, delay = 0) {
    cancelCatalog()
    prev.disabled = next.disabled = picker.disabled = true
    retry.hidden = true
    status.textContent = "正在加载模型…"
    timer = setTimeout(async () => {
      if (!picker.isConnected) return
      request = new AbortController()
      const {signal} = request
      try {
        const result = await catalog(target,search.value.trim(),"",signal)
        if (!signal.aborted && picker.isConnected) display(result)
      } catch (error) {
        if (signal.aborted || !picker.isConnected) return
        status.textContent = error.message
        retry.hidden = false
        retry.onclick = () => loadPage(target)
      }
    },delay)
  }
  modal.addEventListener("close",cancelCatalog,{once:true})
  search.oninput = () => loadPage(1,250)
  prev.onclick = () => loadPage(page-1)
  next.onclick = () => loadPage(page+1)
  display(initial)
  $("testPrompt").value = previous.prompt ?? "Hi"
  picker.focus()

  async function run(data) {
    $("commit").hidden = true
    $("body").innerHTML = '<b>'+esc(data.model)+'</b> · '+esc(data.effort || "模型默认")+
      '<div class="bar"><span id="testProgress" role="status"></span><span class="spacer"></span><button id="stopTest" class="danger">取消测试（Esc）</button></div>'+
      '<div class="preview" id="testResults" role="log" aria-label="测试结果" tabindex="0"></div><div class="bar" id="testActions"></div>'
    const progress = $("testProgress"), results = $("testResults"), stop = $("stopTest")
    const controller = new AbortController()
    const pending = new Map(accounts.map(a => [a.id,a]))
    const failed = [], canceled = []
    function updateProgress() {
      const done = ids.length-pending.size
      progress.textContent = "已完成 "+done+" / "+ids.length+" · 成功 "+(done-failed.length-canceled.length)+
        " · 失败 "+failed.length+" · 已取消 "+canceled.length
    }
    function stopTesting(event) {
      event.preventDefault()
      stop.disabled = true
      controller.abort()
    }
    stop.onclick = stopTesting
    modal.addEventListener("cancel",stopTesting)
    stop.focus()
    updateProgress()

    // Results can arrive out of order. Keep completed replies when the rest are canceled.
    function finish(result) {
      const a = pending.get(result.id)
      if (!a) return
      pending.delete(a.id)
      const line = document.createElement("article")
      if (result.ok) {
        line.innerHTML = '<span class="tag ok">成功</span> <b>'+esc(name(a))+'</b>'+
          '<small>'+esc(result.model)+' · '+number(result.ms)+' ms · 输入 '+number(result.input)+' / 输出 '+number(result.output)+' Token</small>'+
          '<p>'+esc(result.text || "未返回文本")+'</p>'
      } else if (result.status === 499) {
        canceled.push(a)
        line.innerHTML = '<span class="tag muted">499 已取消</span> <b>'+esc(name(a))+'</b>'
      } else {
        failed.push(a)
        const code = Number.isInteger(result.status) ? result.status+" " : ""
        line.innerHTML = '<span class="tag bad">'+code+'失败</span> <b>'+esc(name(a))+'</b>'+
          '<p class="danger">'+esc(result.error || "测试未成功")+'</p>'
      }
      results.append(line)
      updateProgress()
    }
    let reason = "测试连接中断，未收到此账号的结果"
    try {
      await api("testaccounts",{ids,...data},controller.signal,result => {
        if (!controller.signal.aborted) finish(result)
      })
    } catch (e) {
      reason = e.message || reason
    } finally {
      modal.removeEventListener("cancel",stopTesting)
      stop.remove()
    }
    if (!modal.open || !results.isConnected) return
    // The aborted stream cannot deliver the server's remaining cancellation replies.
    for (const id of pending.keys()) finish({id,ok:false,status:controller.signal.aborted ? 499 : undefined,error:reason})
    $("title").textContent = controller.signal.aborted ? "测试已停止" : "测试完成"
    $("close").textContent = "关闭"
    // Retry always returns to the editable form, with a fresh catalog and explicit confirmation.
    const retry = (label, rows) => {
      const button = document.createElement("button")
      button.textContent = label
      button.onclick = () => testAccounts(rows, data)
      $("testActions").append(button)
    }
    if (failed.length && failed.length < ids.length) retry("重试失败项", failed)
    if (canceled.length && canceled.length < ids.length) retry("重试已取消项", canceled)
    retry(ids.length > 1 ? "调整并重试全部" : "调整并重试", accounts)
    reload()
  }
}
