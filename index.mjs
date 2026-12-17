import { createStore } from "./core/storage.mjs"
import { createGateway } from "./core/gateway.mjs"
import { createManager } from "./modules/accounts/service.mjs"
import { handler } from "./server.mjs"

let service
export default {
  id: "agy-grace-plugin",
  async server({ directory }, options = {}) {
    if (process.platform !== "linux") throw new Error("agy grace plugin 仅支持 Linux Magpie Web")
    // Pairing restarts the host. Leave the port free for the paired instance.
    if (!/^[a-f0-9]{64}$/.test(options?.graceSession)) return {}
    const port = Number(options?.port ?? 3487)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("插件端口无效")
    if (!service) {
      const manager = createManager(createStore(directory), createGateway(), directory)
      const fetch = handler(manager, options.graceSession, port)
      for (let attempt = 0; !service; attempt++) {
        try {
          service = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 90, maxRequestBodySize: 8 * 1024 * 1024, fetch })
        } catch (error) {
          if (error.code !== "EADDRINUSE" || attempt >= 8) throw error
          await Bun.sleep(200)
        }
      }
    }
    return {}
  },
}
