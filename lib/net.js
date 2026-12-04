import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
// 缓存位置：插件自己的数据目录，不写包目录。
//
// 写包目录有三个问题：全局安装时那里是只读的；包目录里这个文件会被「发布」功能
// 一起收进去；换个版本升级就丢。跟着 DSH 数据目录走，跨版本还能复用。
const CA_CACHE_FILE = join(
  typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh'),
  '.dsh-gitdeck',
  'github-ca-cache.pem',
)
const CA_MAX_AGE = 30 * 24 * 60 * 60 * 1000
const DEFAULT_NO_PROXY = ['127.0.0.1', 'localhost', '::1']
const UNIX_CA_PATHS = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/pki/tls/cacert.pem', '/etc/ssl/cert.pem']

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
  const read = (n) => process.env[n] ?? process.env[n.toLowerCase()] ?? undefined
  return { https: read('HTTPS_PROXY'), http: read('HTTP_PROXY'), noProxy: parseNoProxy(process.env.NO_PROXY ?? process.env.no_proxy) }
}

export async function winSystemProxy() {
  if (process.platform !== 'win32') return undefined
  const q = (v) => execFileAsync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', v], { windowsHide: true, timeout: 5000 })
  try {
    const { stdout } = await q('ProxyEnable')
    if (!/0x1\s*$/i.test(String(stdout).trim())) return undefined
  } catch { return undefined }
  try {
    const { stdout } = await q('ProxyServer')
    const line = String(stdout).split(/\r?\n/).map((s) => s.trim()).find((s) => /ProxyServer\s+REG_SZ\s+/i.test(s))
    if (!line) return undefined
    const server = line.replace(/^.*REG_SZ\s+/i, '').trim()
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
  if (bypassesProxy(host, [...DEFAULT_NO_PROXY, ...parseNoProxy(config.noProxy), ...env.noProxy])) return undefined
  return normalizeProxyUrl(env.https ?? env.http ?? (await winSystemProxy()))
}

let caCache = null

function unixCaPem() {
  if (process.platform === 'win32') return undefined
  for (const p of UNIX_CA_PATHS) { try { if (existsSync(p)) return readFileSync(p, 'utf8') } catch { /* next */ } }
  return undefined
}

async function winCaPem() {
  const script = `
$sb=New-Object System.Text.StringBuilder
foreach($loc in 'CurrentUser','LocalMachine'){foreach($s in 'Root','CA'){
$st=New-Object System.Security.Cryptography.X509Certificates.X509Store($s,$loc)
try{$st.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
foreach($c in $st.Certificates){[void]$sb.AppendLine('-----BEGIN CERTIFICATE-----');[void]$sb.AppendLine([Convert]::ToBase64String($c.RawData,[System.Base64FormattingOptions]::InsertLineBreaks));[void]$sb.AppendLine('-----END CERTIFICATE-----')}}catch{}finally{try{$st.Dispose()}catch{}}}}
$sb.ToString()`
  try {
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    if (typeof stdout === 'string' && stdout.includes('BEGIN CERTIFICATE')) return stdout
  } catch { /* none */ }
  return undefined
}

export async function systemCaPem() {
  if (caCache !== null) return caCache
  try {
    if (existsSync(CA_CACHE_FILE) && Date.now() - statSync(CA_CACHE_FILE).mtimeMs < CA_MAX_AGE) {
      const cached = readFileSync(CA_CACHE_FILE, 'utf8')
      if (cached.includes('BEGIN CERTIFICATE')) return (caCache = cached)
    }
  } catch { /* re-export */ }
  const pem = process.platform === 'win32' ? await winCaPem() : unixCaPem()
  caCache = typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE') ? pem : undefined
  if (caCache) {
    try {
      const dir = dirname(CA_CACHE_FILE)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      writeFileSync(CA_CACHE_FILE, caCache)
    } catch { /* 缓存写不进去不影响主流程 */ }
  }
  return caCache
}

const dispatcherCache = new Map()

export function parseDohAnswer(json) {
  const answers = json && Array.isArray(json.Answer) ? json.Answer : []
  const a = answers.find((i) => i && i.type === 1 && typeof i.data === 'string')
  return a ? a.data : undefined
}

export async function dohResolve(host, dohUrl = 'https://1.1.1.1/dns-query') {
  try {
    const url = `${dohUrl}${dohUrl.includes('?') ? '&' : '?'}name=${encodeURIComponent(host)}&type=A`
    const res = await fetch(url, { headers: { Accept: 'application/dns-json' } })
    return res.ok ? parseDohAnswer(await res.json()) : undefined
  } catch { return undefined }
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
      // 拿不到 undici 就不能装作配好了。以前只有走代理时抛错，doh / hosts 分支
      // 会静默退化成直连——用户以为 DNS 已经绕过污染，其实没有，报错也不说原因。
      //
      // 只对「用户明确配了、缺了就达不到目的」的三项抛错。系统根证书不同：缺了
      // 只是少一层兜底，很多环境本来就用不到，为此拦下整个请求不划算。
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
