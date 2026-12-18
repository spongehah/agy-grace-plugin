import { problem } from "../../core/gateway.mjs"

// Magpie also interprets pasted OAuth redirects on its import route. Accept
// only the JSON account formats recognized by agy-cli's import.mjs here.
export function importRecords(files, secrets) {
  if (!Array.isArray(files) || !files.length || files.length > 100) throw problem("请提供 1 到 100 份账号文件")
  const records = [], seen = new Set()
  let count = 0
  function inspect(value, depth) {
    if (!value || typeof value !== "object" || depth > 2) return
    const token = value.token?.refresh_token
    // Match agy-cli's format precedence and first-token-wins rule before
    // splitting the request. Count duplicates toward the original limit.
    const legacy = value.type === "oauth" && typeof value.refresh === "string" && value.refresh.split("|")[0].trim()
    const refresh = legacy || (typeof token === "string" && token.trim())
    if (refresh) {
      if (++count > 100) throw problem("一次最多导入 100 个账号")
      // Some CLI errors quote a submitted value without its field name.
      secrets.push(token, value.token?.access_token, value.token?.id_token, value.access)
      if (typeof value.refresh === "string") secrets.push(value.refresh.split("|")[0])
      if (seen.has(refresh)) return
      seen.add(refresh)
      const email = !legacy && typeof value.id_token_email === "string" ? value.id_token_email.trim() : ""
      records.push({ key: /^[^\s@]+@[^\s@]+$/.test(email) ? email.toLowerCase() : "", text: JSON.stringify(value) })
      return
    }
    for (const child of Object.values(value)) inspect(child, depth + 1)
  }
  const texts = files.map(file => {
    let value = file
    if (typeof value === "string") {
      try {
        const text = value.trim()
        value = JSON.parse(text.startsWith("go-keyring-base64:")
          ? Buffer.from(text.slice(18), "base64").toString("utf8") : text)
      } catch { throw problem("请使用 agy-cli 支持的登录 JSON 文件") }
    }
    const before = count
    inspect(value, 0)
    if (count === before) throw problem("文件中缺少 agy-cli 支持的登录记录")
    return JSON.stringify(value)
  })
  checkSize(texts)
  return records
}

// Flattening a nested file can increase the number of JSON string delimiters.
export function checkSize(texts) {
  if (Buffer.byteLength(JSON.stringify({ agent: "agy-cli-plugin", files: texts })) > 8 * 1024 * 1024) {
    throw problem("导入内容超过 8 MiB，请分批提交", 413)
  }
}
