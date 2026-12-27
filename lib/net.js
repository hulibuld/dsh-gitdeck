import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
function caCacheFile() {
  return join(
    typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
      ? process.env.DSH_HOME.trim()
      : join(homedir(), '.dsh'),
    '.dsh-gitdeck',
    'github-ca-cache.pem',
  )
}
const CA_MAX_AGE = 30 * 24 * 60 * 60 * 1000
const DEFAULT_NO_PROXY = ['127.0.0.1', 'localhost', '::1']
const UNIX_CA_PATHS = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/pki/tls/cacert.pem', '/etc/ssl/cert.pem']
const DOH_TIMEOUT_MS = 5000
const DOH_MIN_TTL_S = 30
const DOH_MAX_TTL_S = 600
const DOH_CACHE_MAX = 64

export function parseNoProxy(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  return raw.split(/[,\s]+/).map((e) => e.trim()).filter(Boolean)
}

export function bypassesProxy(host, noProxy) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '')
  for (const entry of noProxy) {
    const e = String(entry).toLowerCase().trim()
    if (e === '' || e === '0.0.0.0') continue
    if (e === '*') return true
    const bare = e.split(':')[0]
    if (bare === h) return true
    if (e.startsWith('.')) { if (h === e.slice(1) || h.endsWith(e)) return true }
    else if (h.endsWith('.' + bare)) return true
  }
  return false
}

export function normalizeProxyUrl(proxy) {
  if (typeof proxy !== 'string') return undefined
  const value = proxy.trim().toLowerCase()
  if (value === '' || value === 'direct' || value === 'none') return undefined
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
}

export function envProxy() {
  const read = (n) => process.env[n.toLowerCase()] ?? process.env[n] ?? undefined
  return {
    https: read('HTTPS_PROXY'),
    http: read('HTTP_PROXY'),
    all: read('ALL_PROXY'),
    noProxy: parseNoProxy(process.env.no_proxy ?? process.env.NO_PROXY),
  }
}

export async function winSystemProxy() {
  if (process.platform !== 'win32') return undefined
  try {
    const { stdout } = await execFileAsync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { windowsHide: true, timeout: 5000 })
    const lines = String(stdout).split(/\r?\n/).map((s) => s.trim())
    const enableLine = lines.find((s) => /^ProxyEnable\s+REG_DWORD\s+/i.test(s))
    if (!enableLine || !/0x1\s*$/i.test(enableLine)) return undefined
    const serverLine = lines.find((s) => /^ProxyServer\s+REG_SZ\s+/i.test(s))
    if (!serverLine) return undefined
    const server = serverLine.replace(/^ProxyServer\s+REG_SZ\s+/i, '').trim()
    if (server === '' || server.toLowerCase() === 'none') return undefined
    for (const part of server.split(';')) {
      const m = /^(?:https|http|all)=([^:]+:\d+)$/i.exec(part.trim())
      if (m) return `http://${m[1]}`
    }
    return /^[^:]+:\d+$/.test(server) ? `http://${server}` : undefined
  } catch { return undefined }
}

export async function resolveProxy(host, config = {}) {
  const mode = typeof config.proxy === 'string' && config.proxy !== '' ? config.proxy : 'auto'
  if (mode === 'direct') return undefined
  if (mode !== 'auto') return normalizeProxyUrl(mode)
  const env = envProxy()
  const configNoProxy = Array.isArray(config.noProxy) ? config.noProxy : parseNoProxy(config.noProxy)
  if (bypassesProxy(host, [...DEFAULT_NO_PROXY, ...configNoProxy, ...env.noProxy])) return undefined
  return normalizeProxyUrl(env.https ?? env.http ?? env.all ?? (await winSystemProxy()))
}

let caCache = null

function unixCaPem() {
  for (const p of UNIX_CA_PATHS) { try { if (existsSync(p)) return readFileSync(p, 'utf8') } catch { /* next */ } }
  return undefined
}

async function winCaPem() {
  const cacheFile = caCacheFile()
  try {
    if (existsSync(cacheFile) && Date.now() - statSync(cacheFile).mtimeMs < CA_MAX_AGE) {
      const cached = readFileSync(cacheFile, 'utf8')
      if (cached.includes('BEGIN CERTIFICATE')) return cached
    }
  } catch { /* re-export */ }
  const script = `
$sb=New-Object System.Text.StringBuilder
foreach($loc in 'CurrentUser','LocalMachine'){foreach($s in 'Root','CA'){
$st=New-Object System.Security.Cryptography.X509Certificates.X509Store($s,$loc)
try{$st.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
foreach($c in $st.Certificates){[void]$sb.AppendLine('-----BEGIN CERTIFICATE-----');[void]$sb.AppendLine([Convert]::ToBase64String($c.RawData,[System.Base64FormattingOptions]::InsertLineBreaks));[void]$sb.AppendLine('-----END CERTIFICATE-----')}}catch{}finally{try{$st.Dispose()}catch{}}}}
$sb.ToString()`
  try {
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    if (typeof stdout === 'string' && stdout.includes('BEGIN CERTIFICATE')) {
      try {
        const dir = dirname(cacheFile)
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
        const tmp = `${cacheFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
        writeFileSync(tmp, stdout, { mode: 0o600 })
        renameSync(tmp, cacheFile)
      } catch { /* ignore */ }
      return stdout
    }
  } catch { /* none */ }
  return undefined
}

export async function systemCaPem() {
  if (caCache !== null) return caCache
  const pem = process.platform === 'win32' ? await winCaPem() : unixCaPem()
  caCache = typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE') ? pem : undefined
  return caCache
}

const dispatcherCache = new Map()
const dohCache = new Map()

export function clearDispatchers() {
  for (const dispatcher of dispatcherCache.values()) {
    try {
      dispatcher?.close?.().catch?.(() => {})
    } catch { /* ignore */ }
  }
  dispatcherCache.clear()
  dohCache.clear()
}

export function parseDohRecord(json) {
  const answers = json && Array.isArray(json.Answer) ? json.Answer : []
  const a = answers.find((i) => i && i.type === 1 && typeof i.data === 'string' && i.data !== '')
  if (!a) return undefined
  const rawTtl = typeof a.TTL === 'number' && Number.isFinite(a.TTL) ? a.TTL : DOH_MAX_TTL_S
  const ttl = Math.min(Math.max(rawTtl, DOH_MIN_TTL_S), DOH_MAX_TTL_S)
  return { ip: a.data, ttl }
}

export function parseDohAnswer(json) {
  return parseDohRecord(json)?.ip
}

export async function dohResolve(host, dohUrl = 'https://1.1.1.1/dns-query', timeoutMs = DOH_TIMEOUT_MS) {
  const cacheKey = `${dohUrl}|${host}`
  const cached = dohCache.get(cacheKey)
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) return cached.ip
    dohCache.delete(cacheKey)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const url = `${dohUrl}${dohUrl.includes('?') ? '&' : '?'}name=${encodeURIComponent(host)}&type=A`
    const res = await fetch(url, { headers: { Accept: 'application/dns-json' }, signal: controller.signal })
    if (!res.ok) return undefined
    const record = parseDohRecord(await res.json())
    if (record === undefined) return undefined
    if (dohCache.size >= DOH_CACHE_MAX) {
      const oldest = dohCache.keys().next().value
      if (oldest !== undefined) dohCache.delete(oldest)
    }
    dohCache.set(cacheKey, { ip: record.ip, expiresAt: Date.now() + record.ttl * 1000 })
    return record.ip
  } catch {
    // 失败或超时绝不负缓存，避免网络抖动导致长时间不可用。
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

const pinnedLookup = (ip) => (hostname, options, cb) => cb(null, options && options.all ? [{ address: ip, family: 4 }] : ip, options && options.all ? undefined : 4)

export async function dispatcherFor(host, config = {}) {
  const proxy = await resolveProxy(host, config)
  let pinnedIp
  if (proxy === undefined) {
    const pinned = config?.hosts && typeof config.hosts === 'object' ? config.hosts[host] : undefined
    if (typeof pinned === 'string' && pinned !== '') pinnedIp = pinned
    else if (config?.doh === true || typeof config?.doh === 'string') pinnedIp = await dohResolve(host, typeof config?.doh === 'string' ? config.doh : undefined)
  }
  const key = `${proxy === undefined ? 'direct' : `proxy:${proxy}`}|${host}|${pinnedIp ?? ''}`
  if (dispatcherCache.has(key)) return dispatcherCache.get(key)
  const ca = await systemCaPem()
  let dispatcher
  if (proxy !== undefined || ca !== undefined || pinnedIp !== undefined) {
    let undici = null
    let importError = null
    try {
      undici = await import('undici')
    } catch (e) {
      importError = e
    }
    if (undici === null) {
      if (proxy === undefined && pinnedIp === undefined) {
        dispatcher = undefined
      } else {
        const why = importError?.message ?? String(importError)
        const what = proxy !== undefined
          ? `检测到代理 ${proxy}`
          : 'DNS 解析或钉 IP 已经生效'
        throw new Error(
          `${what}，但环境里没有 undici，这部分设置无法生效。` +
          `装 undici（npm i undici）或把 proxy 设为 "direct" 再试。(原因：${why})`,
        )
      }
    } else {
      try {
        if (proxy !== undefined) dispatcher = new undici.ProxyAgent({ uri: proxy, requestTls: ca !== undefined ? { ca } : undefined })
        else { const connect = {}; if (ca !== undefined) connect.ca = ca; if (pinnedIp !== undefined) connect.lookup = pinnedLookup(pinnedIp); dispatcher = new undici.Agent({ connect }) }
      } catch (e) {
        throw new Error(`建连（代理/证书/钉 IP）失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  dispatcherCache.set(key, dispatcher)
  return dispatcher
}
