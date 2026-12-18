"use strict"

// Keep draft secrets in this dialog only. Each section sends its own fields.
$("pluginSettings").onclick = async () => {
  $("pluginSettings").disabled = true
  try {
    const config = await api("settings")
    if (!modal.open) openPreferences(config)
  } catch (error) { notify(error.message) }
  finally { $("pluginSettings").disabled = false }
}

function openPreferences(config) {
  dialog("插件设置", $("preferences").innerHTML, "", null)
  const fields = $("preferenceFields"), port = $("servicePort")
  const queue = $("queueLimit"), timeout = $("queueTimeout")
  const admin = $("candidate"), url = $("webURL"), web = $("webKey"), key = $("graceKey")
  const host = $("listenHost"), listener = $("listenPort")
  const local = "127.0.0.1"
  const portChanged = () => Number(port.value) !== config.port
  const queueChanged = () => queue.valueAsNumber !== (config.queue_limit ?? 10) ||
    timeout.valueAsNumber !== (config.queue_timeout_seconds ?? 300)
  const urlChanged = () => url.value.trim() !== config.web_url
  const externalChanged = () => urlChanged() || web.value || key.value ||
    host.value.trim() !== config.listen_host || listener.valueAsNumber !== config.listen_port

  function feedback(section, text, error = false) {
    const line = $(section+"Feedback")
    line.textContent = text
    line.classList.toggle("danger",error)
    if (text) line.scrollIntoView({block:"nearest"})
  }
  function status(id, active, label) {
    $(id).textContent = label
    $(id).classList.toggle("ok",active)
  }
  function clearExternal() {
    web.value = key.value = ""
    key.type = "password"
  }
  function updateWebHint() {
    web.placeholder = !config.enabled ? "填写 Web Key" : urlChanged() ? "地址已变更，请重新输入" : "已保存，留空保留"
  }
  function listenerDraft() {
    const address = host.value.trim(), value = listener.valueAsNumber
    const parts = address.split(".")
    if (parts.length !== 4 || !parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && +p <= 255) ||
        (parts[0] === "127" && address !== local) || (parts[0] === "0" && address !== "0.0.0.0") || +parts[0] >= 224) {
      throw new Error("请填写 127.0.0.1、0.0.0.0 或服务器网卡的 IPv4 地址")
    }
    if (address !== local && (!Number.isInteger(value) || value < 1024 || value > 65535 || value === config.port)) {
      throw new Error("远程 API 端口需为 1024–65535 的整数，且不能与插件服务端口相同")
    }
    return {listen_host:address,listen_port:address === local ? config.listen_port : value}
  }
  function updateListener() {
    const onlyLocal = host.value.trim() === local
    listener.disabled = onlyLocal
    if (onlyLocal) listener.value = config.listen_port
    $("listenWarning").hidden = onlyLocal
    $("remoteExample").hidden = true
    if (onlyLocal) return
    // Never suggest 0.0.0.0 as a client destination, even for a wildcard listener.
    try {
      const {listen_host,listen_port} = listenerDraft()
      const target = listen_host === "0.0.0.0" ? "<服务器 IP>" : listen_host
      $("remoteAddress").textContent = "http://"+target+":"+listen_port+"/v1"
      $("remoteExample").hidden = false
    } catch { /* Keep incomplete addresses out of the preview while typing. */ }
  }
  function showConfig(next, section) {
    // A fresh status read must not replace unfinished edits in other sections.
    if (!section || !portChanged()) port.value = next.port
    if (!section || section === "queue" || !queueChanged()) {
      queue.value = next.queue_limit ?? 10
      timeout.value = next.queue_timeout_seconds ?? 300
    }
    if (!section || section === "external" || !externalChanged()) {
      url.value = next.web_url
      host.value = next.listen_host
      listener.value = next.listen_port
    }
    config = next
    status("queueWaiting",config.queue_waiting > 0,"等待中 "+number(config.queue_waiting)+" 项")
    status("adminStatus",config.admin_configured,config.admin_configured ? "已配置" : "未配置")
    status("apiStatus",config.enabled,config.enabled ? "已启用" : "未启用")
    admin.placeholder = config.admin_configured ? "填写新的 Admin Key 以替换" : "填写 Admin Key，不含 Bearer 前缀"
    key.placeholder = config.enabled ? "留空保留当前密钥" : "填写或生成 32–128 位独立密钥"
    $("apiAddress").textContent = config.endpoint
    $("listenError").hidden = !config.listen_error
    $("listenError").textContent = config.listen_error ? "远程监听异常 · "+config.listen_error : ""
    $("saveExternal").textContent = config.enabled ? "验证并保存对外 API" : "验证并启用对外 API"
    $("revokeAPI").hidden = !config.enabled
    updateWebHint()
    updateListener()
  }
  showConfig(config)
  url.oninput = updateWebHint
  host.oninput = listener.oninput = updateListener
  $("generateGraceKey").onclick = () => {
    // Only the newly generated value is selectable for copying in the sandbox.
    key.value = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,"0")).join("")
    key.type = "text"
    key.focus()
    key.select()
  }
  key.oninput = () => { key.type = "password" }

  async function save(section, body, message) {
    await api("settings",{section,...body})
    if (section === "admin") {
      admin.value = ""
      reload()
    } else if (section === "external") {
      clearExternal()
      confirmRevoke(false)
    }
    try {
      showConfig(await api("settings"),section)
      if (section === "external" && config.listen_error) feedback(section,"远程监听异常 · "+config.listen_error,true)
      else feedback(section,message)
    } catch {
      feedback(section,message+"。状态读取失败，请稍后重新打开插件设置。",true)
    }
  }
  function action(id, section, run) {
    $(id).onclick = async () => {
      if (fields.disabled) return
      fields.disabled = $("close").disabled = true
      feedback(section,section === "port" ? "正在检查并切换端口…" : "正在保存…")
      try { await run() }
      catch (e) { feedback(section,e.message,true) }
      finally { fields.disabled = $("close").disabled = false }
    }
  }
  action("savePort","port",async () => {
    if (!portChanged()) throw new Error("当前正在使用此端口")
    const value = port.valueAsNumber
    if (!Number.isInteger(value) || value<1024 || value>65535) throw new Error("请输入 1024–65535 之间的整数端口")
    if (admin.value || queueChanged() || externalChanged()) throw new Error("切换端口会重载页面。请先保存其他区域的修改，或还原未保存的输入。")
    if (config.enabled && config.listen_host !== local && value === config.listen_port) throw new Error("服务端口不能与远程 API 端口相同")
    await changeServicePort(config.port,value)
    feedback("port","端口已保存，等待页面重载…")
  })
  action("saveAdmin","admin",async () => {
    const value = admin.value.trim()
    if (!value) throw new Error("请输入管理密钥")
    if (value === key.value.trim() || value === web.value.trim()) throw new Error("管理密钥需与对外 API 凭据分开")
    await save("admin",{key:value},"管理密钥已验证并保存")
  })
  action("saveQueue","queue",async () => {
    const limit = queue.valueAsNumber, seconds = timeout.valueAsNumber
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("等待上限应为大于或等于 0 的整数")
    if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error("等待超时应为 1–86400 之间的整数秒")
    await save("queue",{queue_limit:limit,queue_timeout_seconds:seconds},"文件导入队列设置已生效")
  })
  action("saveExternal","external",async () => {
    const listen = listenerDraft()
    const base = url.value.trim(), webKey = web.value.trim(), apiKey = key.value.trim()
    const match = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(?:\/[^?#\\\s]*)?$/i.exec(base)
    if (!match || +match[1]<1 || +match[1]>65535) throw new Error("请使用 127.0.0.1 或 localhost 的 HTTP 或 HTTPS 地址，并指定端口")
    if (!webKey && (!config.enabled || urlChanged())) throw new Error("首次启用或修改地址时，请填写 Magpie Web Key")
    if ((!config.enabled || apiKey) && !/^[a-zA-Z0-9_-]{32,128}$/.test(apiKey)) {
      throw new Error("Grace API Key 需为 32–128 位，只能包含字母、数字、短横线或下划线")
    }
    if (apiKey && [webKey,session,admin.value.trim()].includes(apiKey)) throw new Error("请为对外 API 生成独立密钥")
    await save("external",{enabled:true,web_url:base,web_key:webKey,api_key:apiKey,...listen},"对外 API 已验证并保存")
  })
  function confirmRevoke(visible) {
    $("revokeConfirm").hidden = !visible
    $("revokeAPI").parentElement.hidden = visible
    if (visible) $("cancelRevoke").focus()
  }
  $("revokeAPI").onclick = () => confirmRevoke(true)
  $("cancelRevoke").onclick = () => confirmRevoke(false)
  action("confirmRevoke","external",() => save("external",{enabled:false},"对外 API 已停用，配置已删除"))

  // Closing a shared settings panel must not silently discard a different draft.
  const previousClose = $("close").onclick, previousCancel = modal.oncancel
  function discardPrompt(visible) {
    fields.disabled = visible
    $("discardPrompt").hidden = !visible
    if (visible) $("keepEditing").focus()
    else $("close").focus()
  }
  function requestClose() {
    if ($("close").disabled) return
    if (!admin.value && !externalChanged() && !portChanged() && !queueChanged()) return modal.close()
    discardPrompt(true)
  }
  $("close").onclick = requestClose
  modal.oncancel = event => {
    event.preventDefault()
    if (!$("discardPrompt").hidden) discardPrompt(false)
    else requestClose()
  }
  $("keepEditing").onclick = () => discardPrompt(false)
  $("discardSettings").onclick = () => modal.close()
  modal.addEventListener("close",() => {
    clearExternal()
    admin.value = ""
    $("close").onclick = previousClose
    modal.oncancel = previousCancel
  },{once:true})
}
