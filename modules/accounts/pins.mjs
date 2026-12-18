// Magpie can use different IDs for a plugin's login slot and gateway account.
// Only trust a unique raw login and its provider-qualified gateway pin.
export function gatewayLogins(provider, rows) {
  const logins = new Map()
  const owners = new Map()
  for (const row of rows) {
    if (row?.provider !== provider || row.kind !== "account" || typeof row.user !== "string") continue
    const key = row.user.trim().toLowerCase()
    if (!key) continue
    const valid = typeof row.id === "string" && /^[a-zA-Z0-9._~-]+$/.test(row.id) &&
      row.pin === provider + "/" + row.id
    if (!valid || logins.has(key)) logins.set(key, null)
    else logins.set(key, row)
    if (!valid) continue
    if (owners.has(row.pin)) {
      logins.set(owners.get(row.pin), null)
      logins.set(key, null)
    } else owners.set(row.pin, key)
  }
  return logins
}
