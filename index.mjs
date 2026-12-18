import { createStore } from "./core/storage.mjs"
import { createGateway } from "./core/gateway.mjs"
import { createManager } from "./modules/accounts/service.mjs"
import { handler } from "./server.mjs"
import { defaultPort, serverLimits, validPort } from "./core/port.mjs"
import { createExternalAPI } from "./core/external-api.mjs"

let service, retry

// Magpie lets an old host finish live calls for up to ten minutes. Don't
// hold up other plugins during that drain or give up the port after 1.6s.
function listen(options, deadline, external) {
  try {
    service = Bun.serve(options)
    void external.restore()
  } catch (error) {
    if (error.code !== "EADDRINUSE" || Date.now() >= deadline) throw error
    retry = setTimeout(() => {
      retry = null
      try { listen(options, deadline, external) }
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
      const store = createStore(directory)
      const manager = createManager(store, createGateway(), directory)
      // CLI hosts substitute a temporary port. Only the paired page service
      // may acquire the public socket or keep serving it after a restart.
      async function isCurrent() {
        const { value } = await store.read("plugins.json")
        return value.plugins?.some(entry => !entry.off && entry.options?.graceSession === options.graceSession &&
          Number(entry.options.port ?? defaultPort) === port) === true
      }
      const external = createExternalAPI(manager.enrollment, { port, sessionKey: options.graceSession, isCurrent })
      const fetch = handler(manager, options.graceSession, port, external)
      // The host allows three minutes for file validation.
      listen({ ...serverLimits, hostname: "127.0.0.1", port, fetch }, Date.now() + 11 * 60_000, external)
    }
    return {}
  },
}
