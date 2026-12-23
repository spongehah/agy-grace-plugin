import { execFile } from "node:child_process"
import { isIP } from "node:net"

const trace = "https://www.cloudflare.com/cdn-cgi/trace"
const ipify = "https://api64.ipify.org"
const fail = error => ({ ok: false, error })

// curl reads the proxy (including its credentials) only from stdin. Do not
// inherit a bypass list, login shell, global proxy or Magpie gateway key.
function runCurl(args, config, timeout, signal) {
  return new Promise(resolve => {
    const child = execFile("curl", args, {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
      encoding: "utf8", signal, timeout: timeout + 500, killSignal: "SIGKILL", maxBuffer: 32768,
    }, (error, stdout) => {
      resolve({ code: error ? (error.killed ? 28 : error.code ?? -1) : 0, stdout })
    })
    // The child can exit before consuming stdin, e.g. curl is unavailable.
    child.stdin?.on("error", () => {})
    child.stdin?.end(config)
  })
}

function connection(p) {
  const raw = p.url.trim()
  if (!raw || /[\s\\"?#]/.test(raw) || p.members?.length) return
  const url = new URL(raw.includes("://") ? raw : "http://" + raw)
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) ||
      !url.hostname || url.port === "0" || url.username || url.password ||
      (url.pathname && url.pathname !== "/")) return
  if (!/^[a-zA-Z0-9._-]+$/.test(url.hostname) && !isIP(url.hostname.slice(1, -1))) return
  const user = p.user ?? "", pass = p.pass ?? ""
  if ([user, pass].some(s => typeof s !== "string" || /[\x00-\x1f\x7f]/.test(s))) return
  const auth = user || pass ? encodeURIComponent(user) + ":" + encodeURIComponent(pass) + "@" : ""
  const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "1080")
  return url.protocol + "//" + auth + url.hostname + ":" + port
}

function failure(code, http) {
  if (http === 407 || code === 67) return fail("代理认证失败")
  if (code === "ENOENT") return fail("服务器未安装 curl")
  if (code === 28) return fail("连接超时")
  if (code === 5 || code === 6) return fail("域名解析失败")
  if (code === 7) return fail("无法连接代理")
  if (code === 35 || code === 60) return fail("TLS 握手或证书验证失败")
  if (code === 97) return fail("代理握手失败，请检查协议和凭据")
  if (http >= 300) return fail("HTTP " + http)
  return fail("无法通过该代理访问测试地址")
}

export function testImportProxy(proxy, timeout, signal, run) {
  return testProxy(proxy, timeout, run, signal, ipify)
}

export async function testProxy(proxy, timeout = 10000, run = runCurl, signal, endpoint = trace) {
  if (signal?.aborted) return fail("测试已停止")
  let addr
  try { addr = connection(proxy) } catch { /* Never expose a URL parsing error. */ }
  if (!addr) return fail("代理配置无效或协议不受支持")
  try {
    // -q must come first to disable .curlrc. No redirects or direct retries.
    const args = ["-q", "--silent", "--config", "-", "--noproxy", "", "--max-time", String(timeout / 1000),
      "--max-filesize", "16384", "--write-out", "\\n%{json}", endpoint]
    const { code, stdout } = await run(args, 'proxy = "' + addr + '"\n', timeout, signal)
    if (signal?.aborted) return fail("测试已停止")
    const end = stdout.lastIndexOf("\n")
    let info
    try { info = JSON.parse(stdout.slice(end + 1)) } catch { return failure(code) }
    const status = info.response_code ?? info.http_code
    if (code || status !== 200) return failure(code, info.http_connect >= 300 ? info.http_connect : status)
    if (info.proxy_used === 0 || (addr.startsWith("http") && info.http_connect !== 200)) return fail("请求未通过该代理")
    const body = stdout.slice(0, end)
    if (end < 0 || Buffer.byteLength(body) > 16384) return fail("测试响应异常")
    const ip = endpoint === ipify ? body.trim() : /^ip=(.*)$/m.exec(body)?.[1].trim()
    if (!isIP(ip)) return fail("未获取到出口 IP")
    const loc = /^loc=([A-Z]{2}|T1)$/m.exec(body)?.[1] ?? ""
    // Like Magpie, exclude connection setup from the round trip. curl before
    // 8.10 only has the timestamp immediately before sending the request.
    const first = info.time_starttransfer
    const sent = info.time_posttransfer || info.time_pretransfer
    if (!Number.isFinite(first) || first < 0) return fail("未获取到耗时")
    const elapsed = sent > 0 && first > sent ? first - sent : first
    return { ok: true, ms: Math.max(1, Math.floor(elapsed * 1000 + 1e-7)), ip, loc }
  } catch {
    return fail("代理测试失败，请检查服务器的 curl 和网络")
  }
}
