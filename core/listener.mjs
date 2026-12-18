import { isIP } from "node:net"
import { problem } from "./gateway.mjs"
import { serverLimits, validPort } from "./port.mjs"

const local = "127.0.0.1"

export function listenOptions(config, port) {
  const host = config?.listen_host ?? local
  const fallback = port === 3488 ? 3489 : 3488
  return {
    listen_host: host,
    listen_port: host === local && config?.listen_port === port ? fallback : config?.listen_port ?? fallback,
  }
}

export function validateListener(config, servicePort) {
  const { listen_host: host, listen_port: port } = config
  if (!validPort(port)) throw problem("远程 API 端口必须是 1024 到 65535 之间的整数")
  if (host === local) return
  if (typeof host !== "string" || isIP(host) !== 4 || host.startsWith("127.") || Number(host.split(".")[0]) >= 224 ||
      (host.startsWith("0.") && host !== "0.0.0.0")) {
    throw problem("请填写 127.0.0.1、0.0.0.0 或本机网卡 IPv4 地址")
  }
  if (port === servicePort) throw problem("远程 API 端口不能与插件服务端口相同")
  const gateway = Number(process.env.MAGPIE_ADDR?.match(/:(\d+)$/)?.[1] || 3425)
  if (port === gateway || port === Number(new URL(config.web_url).port)) {
    throw problem("不能使用 Magpie 网关或 Web 端口")
  }
}

// Never route this socket through the page handler, even with a forged Host.
export function createListener(handle, isCurrent) {
  let active
  function matches(listener, config) {
    return listener && listener.host === config?.listen_host && listener.port === config?.listen_port
  }

  async function bind(config) {
    if (!config || config.listen_host === local) return
    if (!await isCurrent()) throw problem("插件实例已变更，请重新打开插件", 409)
    if (matches(active, config)) return active
    const next = { host: config.listen_host, port: config.listen_port }
    try {
      next.server = Bun.serve({
        ...serverLimits, hostname: next.host, port: next.port,
        fetch(req, server) { return handle(req, next, server) },
      })
    } catch {
      const hint = active?.port === next.port ? "。同端口切换网卡时，请先保存为仅本机监听" : ""
      throw problem("无法监听远程 API，请检查网卡地址和端口占用" + hint, 409)
    }
    return next
  }

  // A staged listener stays inaccessible until its settings are durable.
  async function replace(config, persist) {
    const next = await bind(config)
    try {
      if (persist) await persist()
    } catch (error) {
      if (next !== active) next?.server.stop(true)
      throw error
    }
    if (next !== active) active?.server.stop(true)
    active = next
  }

  async function accepts(listener, config) {
    return listener === active && matches(listener, config) && await isCurrent() && listener === active
  }
  return { replace, accepts }
}
