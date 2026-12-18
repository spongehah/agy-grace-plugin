import { createStore } from "./core/storage.mjs"
import { createGateway } from "./core/gateway.mjs"
import { createManager } from "./modules/accounts/service.mjs"
import { handler } from "./server.mjs"
import { defaultPort, validPort } from "./core/port.mjs"

let service, retry

// Magpie lets an old host finish live calls for up to ten minutes. Don't
// hold up other plugins during that drain or give up the port after 1.6s.
function listen(options, deadline) {
  try {
    service = Bun.serve(options)
  } catch (error) {
    if (error.code !== "EADDRINUSE" || Date.now() >= deadline) throw error
    retry = setTimeout(() => {
      retry = null
      try { listen(options, deadline) }
      catch { console.error("[agy grace plugin] 无法启动本机服务，请检查插件端口 " + options.port) }
    }, 1000)
  }
}
export default {
  id: "agy-grace-plugin",
  async server({ directory }, options = {}) {
    if (process.platform !== "linux") throw new Error("agy grace plugin 仅支持 Linux Magpie Web")
    // Pairing restarts the host. Leave the port free for the paired instance.
    if (!/^[a-f0-9]{64}$/.test(options?.graceSession)) return {}
    const port = Number(options?.port ?? defaultPort)
    if (!validPort(port)) throw new Error("插件端口无效")
    if (!service && !retry) {
      const manager = createManager(createStore(directory), createGateway(), directory)
      const fetch = handler(manager, options.graceSession, port)
      // The host allows three minutes for file validation.
      listen({ hostname: "127.0.0.1", port, idleTimeout: 210, maxRequestBodySize: 8 * 1024 * 1024, fetch }, Date.now() + 11 * 60_000)
    }
    return {}
  },
}
