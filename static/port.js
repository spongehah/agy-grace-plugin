"use strict"

// The service replaced the bootstrap document, but the parent still owns
// this frame. Only Magpie can update the port used by its reverse proxy.
let optionRequest = 0
function hostOptions(options) {
  return new Promise((resolve, reject) => {
    const id = "grace-options-" + ++optionRequest
    const timeout = setTimeout(() => finish(), 10000)
    function receive(event) {
      const message = event.data
      if (event.source !== parent || event.origin !== location.origin ||
          message?.magpie !== 1 || message.id !== id) return
      finish(message.result)
    }
    function finish(result) {
      clearTimeout(timeout)
      window.removeEventListener("message", receive)
      if (result?.graceSession === session) resolve(result)
      else reject(new Error("无法确认 Magpie 插件选项，请刷新整个 Web 页面"))
    }
    window.addEventListener("message", receive)
    parent.postMessage({ magpie:1, id, method:options ? "options.set" : "options.get",
      params:options ? {options} : {} }, location.origin)
  })
}

const pausePortCheck = ms => new Promise(resolve => setTimeout(resolve, ms))

async function serviceReady(proof) {
  // Only the root warms Magpie's new host. Do not send the session, Web
  // key or API key until the new instance proves it has the same pairing.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch("./", { credentials:"omit", redirect:"error", cache:"no-store",
        signal:AbortSignal.timeout(8500) })
      if (response.ok && response.headers.get("X-Grace-Service") === proof) return true
    } catch { /* Magpie may still be restarting. */ }
    await pausePortCheck(500)
  }
  return false
}

async function changeServicePort(currentPort, port) {
  if (port === currentPort) return
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("端口范围为 1024–65535")
  const options = await hostOptions()
  if (Number(options.port ?? 3487) !== currentPort) throw new Error("服务端口已改变，请刷新页面")
  const { proof, previousProof } = await api("checkport", {port})
  if (!proof) throw new Error("未能检查服务端口，请刷新页面")
  switchingPort = true
  // The parent may reject an edit or lose its acknowledgement on restart.
  // Read back the effective option before resuming any paired requests.
  const changed = await hostOptions({ ...options, port }).catch(() => hostOptions())
  if (Number(changed.port ?? 3487) === currentPort && previousProof && await serviceReady(previousProof)) {
    switchingPort = false
    throw new Error("Magpie 未保存端口，仍在使用原端口，请稍后重试")
  }
  if (Number(changed.port) === port && await serviceReady(proof)) {
    location.reload()
    return
  }

  // Don't undo another settings edit. Magpie rate limits options.set to 1/s.
  const latest = await hostOptions()
  if (Number(latest.port) === port) {
    const restored = await hostOptions({ ...latest, port:currentPort })
    if (Number(restored.port) === currentPort && previousProof && await serviceReady(previousProof)) {
      switchingPort = false
      throw new Error("新端口未能启动，已恢复原端口，请选择其他端口")
    }
    throw new Error("无法确认原端口是否已恢复，请在 Magpie 的插件选项中检查 port 后刷新页面")
  }
  throw new Error("服务端口已被其他操作更改，请重新打开 Magpie Web")
}
