// Only Magpie's authenticated parent can read this plugin's own options.
// Pass the capability in a fragment so HTTP access logs never include it.
async function connect(pair) {
  const msg = document.querySelector("#status")
  const button = document.querySelector("#pair")
  button.hidden = true
  try {
    const theme = await magpie.ready
    if (!magpie.service) {
      msg.textContent = "此插件需要 Linux 上的 Magpie Web。"
      return
    }
    let options = await magpie.options.get()
    if (!/^[a-f0-9]{64}$/.test(options.graceSession)) {
      if (!pair) {
        msg.textContent = "首次使用需保存此插件的访问密钥。Magpie 可能重启插件宿主，请在空闲时初始化。"
        button.hidden = false
        return
      }
      const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("")
      options = await magpie.options.set({ ...options, graceSession: key })
    }
    const service = new URL(magpie.service, location.href)
    if (service.origin !== location.origin || !/^[a-f0-9]{64}$/.test(options.graceSession)) throw new Error()
    service.searchParams.set("theme", theme.dark ? "dark" : "light")
    service.hash = options.graceSession
    location.replace(service.href)
  } catch {
    msg.textContent = "连接失败，请刷新 Magpie Web 后重试。"
  }
}
document.querySelector("#pair").onclick = () => connect(true)
connect(false)
