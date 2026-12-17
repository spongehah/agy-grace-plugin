"use strict"

async function testAccounts(accounts, previous = {}) {
  const ids = accounts.map(a => a.id)
  if (!ids.length) return notify("请先选择账号")
  const title = "测试账号 · "+ids.length+" 项"
  const name = a => a.name && a.name !== a.user ? a.name+" · "+a.user : a.user
  dialog(title, '<p id="testLoading" role="status">正在加载可测试的模型…</p>', "", null)
  const loading = $("testLoading")
  let models
  try {
    const result = await api("testmodels", {ids})
    if (!result.models?.length) throw new Error("没有可测试的模型，请检查所选账号和 Magpie 的模型配置")
    models = result.models
  } catch (e) {
    if (modal.open && loading.isConnected) dialog(title, '<p class="danger">'+esc(e.message)+'</p>', "重新加载", () => testAccounts(accounts, previous))
    return
  }
  // A closed or repurposed dialog no longer owns this catalog request.
  if (!modal.open || !loading.isConnected) return

  const preview = accounts.map(a => '<div>'+esc(name(a))+(a.on ? "" : ' <span class="tag warn">已停用</span>')+'</div>').join("")
  const choices = models.map(m => '<option value="'+esc(m.id)+'">'+esc(m.name || m.id)+' · '+number(m.count)+' / '+ids.length+' 个账号支持</option>').join("")
  dialog(title,
    '<p><strong class="tag warn">真实请求，会消耗额度，可能产生费用</strong></p>'+
    '<p>逐个向所选账号发送一次测试请求。已停用的账号也可能收到请求，测试不会改变账号开关。</p>'+
    (ids.length > 1 ? '<details><summary>查看所选账号</summary><div class="preview">'+preview+'</div></details>' : preview)+
    '<p><label>模型<select id="testModel">'+choices+'</select></label><small id="testModelInfo"></small></p>'+
    '<p><label>思考强度<select id="testEffort"></select></label></p>'+
    '<label>提示词<textarea id="testPrompt" rows="3" maxlength="8192" placeholder="留空使用 Hi"></textarea></label>',
    "开始测试", async () => {
      const data = {model:picker.value, effort:$("testEffort").value, prompt:$("testPrompt").value.trim() || "Hi"}
      await run(data)
    })
  const picker = $("testModel")
  if (models.some(m => m.id === previous.model)) picker.value = previous.model
  picker.onchange = () => {
    const model = models[picker.selectedIndex]
    const levels = model.efforts || []
    $("testModelInfo").textContent = model.id+(model.count < ids.length ? " · 不支持此模型的账号将显示失败" : "")
    const effort = $("testEffort")
    effort.innerHTML = '<option value="">模型默认</option>'+levels.map(e => '<option value="'+esc(e)+'">'+esc(e)+'</option>').join("")
    effort.disabled = !levels.length
    if (previous.model === model.id && levels.includes(previous.effort)) effort.value = previous.effort
  }
  picker.onchange()
  $("testPrompt").value = previous.prompt ?? "Hi"
  picker.focus()

  async function run(data) {
    $("commit").hidden = true
    $("body").innerHTML = '<b>'+esc(data.model)+'</b> · '+esc(data.effort || "模型默认")+
      '<p id="testProgress" role="status"></p><div class="preview" id="testResults" role="log" aria-label="测试结果" tabindex="0"></div>'+
      '<div class="bar" id="testActions"><button id="stopTest">当前账号完成后停止</button></div>'
    const progress = $("testProgress"), results = $("testResults"), stop = $("stopTest")
    const failed = []
    let stopped = false, done = 0
    stop.hidden = ids.length === 1
    stop.onclick = () => {
      stopped = true
      stop.disabled = true
      stop.textContent = "正在等待当前账号完成…"
    }
    // Never schedule the next billed call until the previous one finishes.
    for (const a of accounts) {
      if (stopped || !modal.open || !results.isConnected) break
      progress.textContent = "正在测试 "+(done+1)+" / "+ids.length+" · "+name(a)
      stop.disabled = done+1 === ids.length
      const line = document.createElement("article")
      const start = performance.now()
      try {
        const result = await api("testaccount", {id:a.id, ...data})
        if (!result.ok) throw new Error(result.error || "测试未成功")
        line.innerHTML = '<span class="tag ok">成功</span> <b>'+esc(name(a))+'</b>'+
          '<small>'+esc(result.model)+' · '+number(result.ms)+' ms · 输入 '+number(result.input)+' / 输出 '+number(result.output)+' Token</small>'+
          '<p>'+esc(result.text || "未返回文本")+'</p>'
      } catch (e) {
        failed.push(a)
        line.innerHTML = '<span class="tag bad">失败</span> <b>'+esc(name(a))+'</b>'+
          '<small>'+esc(data.model)+' · '+number(Math.round(performance.now()-start))+' ms</small>'+
          '<p class="danger">'+esc(e.message)+'</p>'
      }
      done++
      results.append(line)
      // Leave the beginning of a long reply in view, including the account it came from.
      results.scrollTop = results.scrollHeight - line.offsetHeight
    }
    if (!modal.open || !results.isConnected) return
    const left = ids.length-done
    $("title").textContent = left ? "已停止测试" : "测试完成"
    progress.textContent = "成功 "+(done-failed.length)+" · 失败 "+failed.length+(left ? " · 未执行 "+left : "")
    $("close").textContent = "关闭"
    stop.remove()
    // Retry always returns to the editable form, with a fresh catalog and explicit confirmation.
    const retry = (label, rows) => {
      const button = document.createElement("button")
      button.textContent = label
      button.onclick = () => testAccounts(rows, data)
      $("testActions").append(button)
    }
    if (failed.length && failed.length < ids.length) retry("重试失败项", failed)
    if (left) retry("继续未执行项", accounts.slice(done))
    retry(ids.length > 1 ? "调整并重试全部" : "调整并重试", accounts)
    reload()
  }
}
