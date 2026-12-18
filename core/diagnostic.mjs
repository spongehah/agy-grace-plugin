// Only read explicit error fields. Never serialize a response, provider
// record, callback, or debug payload into a message for the caller.
function message(source) {
  const error = source?.error
  const reason = typeof error === "string" ? error : error?.message
  const detail = source?.error_description ?? error?.error_description
  return [reason, detail].filter(s => typeof s === "string" && s.trim()).join(": ")
}

// A CLI may quote a submitted value without a field name. Avoid replacing
// short names inside ordinary words (for example, a proxy user named "a").
export function maskValues(text, values) {
  for (const value of values) {
    if (typeof value !== "string" || !value || value.length > text.length) continue
    if (value.length >= 4) text = text.replaceAll(value, "[redacted]")
    else text = text.replace(/[^\s,;:="'()，；：]+/g, word => word === value ? "[redacted]" : word)
  }
  return text
}

const credential = /(?:\b(?:magpie_web_\d+|(?:proxy[_-]?)?(?:user(?:name)?|pass(?:word|wd)?)|pwd|secret|key|k|(?:api|web|admin)[_-]?key|(?:access|refresh|id)[_-]?token|token|state|client_secret|email|host|code(?!\s*:\s*\d{3}\b))\b|用户名|密码|密钥|授权码|令牌)["']?\s*[:=：]\s*(?:"[^"]*"|'[^']*'|[^\s,;，；。]+)/gi
const namedLogin = /(?:\b(?:user(?:name)?|password|passwd|pwd)\b|用户名?|密码)\s+(?:"[^"]*"|'[^']*'|(?!or\b|is\b|has\b|not\b|incorrect\b|invalid\b)[^\s,;，；。]+)/gi
const address = /\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[\w-]+\.)+[a-z]{2,})\b(?::\d+)?|\[[\da-f:]+\](?::\d+)?/gi

export function diagnostic(source, secrets = [], maskProxy) {
  let text = message(source).trim()
  if (!text || text.length > 4096 || /<[/!a-z]|-----BEGIN /i.test(text)) return ""
  // Some Google error responses are embedded in a CLI error string.
  const brace = text.indexOf("{")
  if (brace >= 0) {
    let nested
    try { nested = JSON.parse(text.slice(brace)) } catch { return "" }
    text = text.slice(0, brace) + message(nested)
    if (/[{}]/.test(text)) return ""
  }
  if (maskProxy) text = maskProxy(text)
  text = maskValues(text, secrets)
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/[\r\n]+(?:\s*at\s+|Traceback)[\s\S]*/i, "")
    .replace(/\b(?:proxy-authorization|authorization|set-cookie|cookie)\s*[:=][^\r\n]*/gi, "[redacted]")
    .replace(/\b(?:bearer|basic)\s+\S+/gi, "[redacted]")
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s"'<>，；。]+/gi, "[redacted]")
    .replace(/[^\s"'<>，；。]*@[^\s"'<>，；。]+/g, "[redacted]")
    .replace(credential, "[redacted]")
    .replace(namedLogin, "[redacted]")
    .replace(address, "[redacted]")
    .replace(/(?:^|[\s("'=:])(?:[a-z]:\\|~?\/)[^\s"')，；。]+/gi, " [redacted]")
    .replace(/(?:\b(?:1|4)\/|ya29\.|go-keyring-base64:)\S+|[a-z0-9_~+.%/-]{32,}/gi, "[redacted]")
    .replace(/(agy CLI not found\.).*?update magpie.*/i, "$1")
    .replace(/\[?magpie(?:\s+web)?(?:'s)?\]?\s*[:：]?\s*/gi, "")
    .replace(/[\s\x00-\x1f\x7f]+/g, " ").trim()
    .replace(/(?:\[redacted\]\s*){2,}/g, "[redacted] ").trim()
  // A standalone opaque identifier or only masked fields gives no reason.
  if (/^\w+(?:-\w+)+$/.test(text) || !/\p{L}/u.test(text.replaceAll("[redacted]", ""))) return ""
  return text.slice(0, 512)
}
