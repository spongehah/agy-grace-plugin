import { createHmac } from "node:crypto"
import { createServer } from "node:net"
import { problem } from "./gateway.mjs"

export const defaultPort = 3487
export const serverLimits = { idleTimeout: 210, maxRequestBodySize: 8 * 1024 * 1024 }

export function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535
}

// Verify the new listener through Magpie's service URL before reloading
// the frame with its pairing secret. Never send that secret to a probe.
export function serviceProof(session, port) {
  return createHmac("sha256", session).update("grace-service:" + port).digest("hex")
}

export async function checkPort(port, session, current, external) {
  if (!validPort(port)) throw problem("服务端口必须是 1024 到 65535 之间的整数")
  if (external.inUse()) throw problem("请等待接口操作完成或先结束 OAuth 授权", 409)
  const gatewayPort = Number(process.env.MAGPIE_ADDR?.match(/:(\d+)$/)?.[1] || 3425)
  const config = await external.configure()
  if (port === gatewayPort || (config.enabled && (port === Number(new URL(config.web_url).port) ||
      (config.listen_host !== "127.0.0.1" && config.listen_port === port)))) {
    throw problem("不能使用 Magpie 网关、Web 或远程 API 端口", 409)
  }
  if (port !== current) {
    await new Promise((resolve, reject) => {
      const probe = createServer(socket => socket.destroy())
      probe.once("error", () => reject(problem("端口已被占用或无法监听，请换一个端口", 409)))
      probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => probe.close(resolve))
    })
  }
  return { port, proof: serviceProof(session, port), previousProof: serviceProof(session, current) }
}
