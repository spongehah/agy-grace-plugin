import assert from 'node:assert/strict'
import test from 'node:test'
import { applyImport, listProxies, previewImport } from '../modules/proxies/service.mjs'

const providers = { providers: [
  { id: 'agy-cli', proxy: '@tokyo', accountProxies: { a: '@tokyo', b: 'direct', c: '@group' } },
  { id: 'another', accountProxies: { d: '@tokyo' } },
] }
const saved = { id: 'tokyo', name: 'Tokyo', url: 'proxy.example:8080', user: 'login', pass: 'secret', extra: 1 }
const item = {
  name: 'Tokyo', protocol: 'http', host: 'proxy.example', port: 8080, username: 'login', password: 'secret',
  proxy_key: 'http|proxy.example|8080|login|secret', expires_at: null, status: 'active',
  fallback_mode: 'none', backup_proxy_id: null, expiry_warn_days: 7,
}

test('lists references across accounts and strips secrets, paths, queries and SSH keys', () => {
  const proxies = [
    saved,
    { ...saved, id: 'group', name: 'Group', members: ['tokyo'] },
    { id: 'ssh', name: 'SSH', url: 'ssh://login@ssh.example:22', key: 'private-key' },
    { id: 'old', name: 'Old', url: 'https://login:secret@proxy.example:4567/path?token=token#hash' },
  ]
  const rows = listProxies({ proxies }, providers)
  assert.deepEqual(rows.map(({ testKey, hasUser, hasPass, blockedBy, editable, ...row }) => row), [
    { id: 'tokyo', name: 'Tokyo', url: 'http://proxy.example:8080', uses: 2 },
    { id: 'group', name: 'Group', url: '代理组', uses: 1 },
    { id: 'ssh', name: 'SSH', url: 'ssh://ssh.example:22', uses: 0 },
    { id: 'old', name: 'Old', url: 'https://proxy.example:4567', uses: 0 },
  ])
  assert.throws(() => listProxies({ proxies: [saved, saved] }, providers))
})

test('last valid duplicate wins, preserving the existing ID, references and unrelated fields', () => {
  const settings = { proxies: [saved], proxy: '@tokyo' }
  const payload = { exported_at: '2026-10-01T00:00:00Z', accounts: [], proxies: [
    item, { ...item, name: 'Japan' }, { ...item, status: 'inactive' }, { ...item, name: '' },
  ] }
  const { rows } = previewImport(settings, providers, payload)
  assert.deepEqual(rows.map(r => r.action), ['skip', 'rename', 'skip', 'error'])
  assert.equal(rows[1].uses, 2)
  assert.doesNotMatch(JSON.stringify(rows), /login|secret|proxy_key/)
  assert.equal(settings.proxies[0].name, 'Tokyo')
  assert.deepEqual(applyImport(settings, providers, payload, [1]), { count: 1 })
  assert.deepEqual(settings, { proxies: [{ ...saved, name: 'Japan' }], proxy: '@tokyo' })
  assert.equal(previewImport(settings, providers, payload).rows[1].action, 'reuse')
  assert.deepEqual(applyImport(settings, providers, payload, [1]), { count: 0 })
})

test('a changed protocol or credential adds a separate proxy, even with the same exported key', () => {
  const settings = { proxies: [saved] }
  const payload = { type: 'sub2api-data', version: 1, accounts: [{ credentials: 'never-read' }], proxies: [
    { ...item, name: 'New login', username: 'changed' },
    { ...item, name: 'New password', password: 'p|@ss' },
    { ...item, name: 'SOCKS', protocol: 'socks5h' },
    { ...item, name: 'tokyo', password: 'different' },
    { ...item, name: 'socks', protocol: 'socks5' },
  ] }
  const { rows } = previewImport(settings, providers, payload)
  assert.deepEqual(rows.map(r => r.action), ['add', 'add', 'add', 'error', 'error'])
  assert.doesNotMatch(JSON.stringify(rows), /never-read|changed|secret|p\|@ss|different/)
  assert.deepEqual(applyImport(settings, providers, payload, [1, 2]), { count: 2 })
  assert.equal(settings.proxies.length, 3)
  assert.deepEqual(settings.proxies[0], saved)
  assert.equal(settings.proxies[1].pass, 'p|@ss')
  assert.equal(settings.proxies[2].url, 'socks5h://proxy.example:8080')
  for (const p of settings.proxies.slice(1)) assert.match(p.id, /^px[0-9a-f]{10}$/)
})

test('groups and SSH servers never merge, and ambiguous existing connections are rejected', () => {
  const group = { ...saved, id: 'group', name: 'Group', members: ['one'] }
  const ssh = { ...saved, id: 'ssh', name: 'SSH', url: 'ssh://proxy.example:8080' }
  const payload = { proxies: [item] }
  assert.equal(previewImport({ proxies: [group, ssh] }, providers, payload).rows[0].action, 'add')
  const duplicate = { ...saved, id: 'duplicate', name: 'Duplicate' }
  assert.equal(previewImport({ proxies: [saved, duplicate] }, providers, payload).rows[0].action, 'error')
})

test('gateway variant and IPv6 work without importing source routing, accounts or secrets', () => {
  const payload = { type: 'sub2api-bundle', version: 1, proxies: [
    { name: 'IPv6', host: '2001:db8::1', protocol: 'socks5', port: 1080, backup_proxy_name: 'Tokyo' },
    { name: 'Default', host: 'proxy.example', protocol: 'https', port: 443 },
  ] }
  const settings = {}
  applyImport(settings, providers, payload, [0, 1])
  assert.deepEqual(settings.proxies.map(({ id, ...value }) => value), [
    { name: 'IPv6', url: 'socks5://[2001:db8::1]:1080' },
    { name: 'Default', url: 'https://proxy.example:443' },
  ])
  assert.deepEqual(previewImport(settings, providers, payload).rows.map(r => r.action), ['reuse', 'reuse'])
})

test('validation and invalid selections leave all proxies untouched', () => {
  const settings = { proxies: [saved] }
  const payload = { proxies: [
    { ...item, name: 'New' }, { ...item, status: 'disabled' }, { ...item, status: 'expired' },
    { ...item, expires_at: 1000 }, { ...item, port: 65536 }, { ...item, host: 'login:secret@proxy.example' },
    { ...item, protocol: 'ssh' }, null,
  ] }
  assert.deepEqual(previewImport(settings, providers, payload).rows.map(r => r.action),
    ['rename', 'skip', 'skip', 'skip', 'error', 'error', 'error', 'error'])
  for (const indices of [[0, 0], [0, 1], [0, 4], [-1], [8], ['0'], [], null]) {
    assert.throws(() => applyImport(settings, providers, payload, indices))
    assert.deepEqual(settings, { proxies: [saved] })
  }
  for (const invalid of [null, {}, { proxies: {} }, { proxies: [], version: 2 }, { proxies: [], type: 'unknown' }]) {
    assert.throws(() => previewImport(settings, providers, invalid))
  }
})
