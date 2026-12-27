import { configureAuth, connectWithPat, disconnect, verifyStoredToken } from './auth.js'
import { clearRememberedClientId, publicStatus, recentCalls, rememberClientId, writeSettings } from './store.js'
import { cancel, clearCredentials, credentialState, getState, sanitizeScopes, setCredentials, start } from './session.js'
import { executePublish } from './publish-tool.js'

export const ROUTE_PREFIX = '/dsh-gitdeck'

let allowedHosts = []

export function configureRoutes(config = {}) {
  const raw = Array.isArray(config?.allowedHosts) ? config.allowedHosts : []
  allowedHosts = raw
    .map((value) => (typeof value === 'string' ? value.trim().toLowerCase() : ''))
    .filter((value) => value !== '' && value !== '*')
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function sendText(response, status, text) {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  response.end(text)
}

function isUnsupportedContentType(request) {
  const raw = request.headers?.['content-type']
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const mediaType = raw.split(';')[0].trim().toLowerCase()
  return mediaType !== 'application/json'
}

async function readJson(request, limitBytes = 65536) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limitBytes) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  return JSON.parse(text)
}

function hostnameOf(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase()
  } catch {
    return null
  }
}

function isTrustedHostname(hostname) {
  if (hostname === null) return false
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true
  return allowedHosts.includes(hostname)
}

function isLoopbackHost(request) {
  const hostname = hostnameOf(request.headers.host)
  if (hostname === null) return false
  return LOOPBACK_HOSTNAMES.has(hostname)
}

/**
 * 写接口准入校验：
 * 1. 对端地址为回环（allowedHosts 非空时放宽给反代）；
 * 2. Host 必须在回环或 allowedHosts 白名单；
 * 3. Sec-Fetch-Site 为 cross-site 直接拒绝；
 * 4. 有 Origin 时不得为 null 且必须与 Host 一致。
 */
function isAllowedRequest(request) {
  const remote = request.socket?.remoteAddress
  if (typeof remote === 'string' && remote !== '' && !LOOPBACK_ADDRESSES.has(remote)) {
    if (allowedHosts.length === 0) return { ok: false, reason: 'origin' }
  }

  const hostname = hostnameOf(request.headers.host)
  if (!isTrustedHostname(hostname)) return { ok: false, reason: 'host' }

  const fetchSite = request.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
    return { ok: false, reason: 'origin' }
  }

  const origin = request.headers.origin
  if (origin === undefined) return { ok: true }
  if (origin === 'null') return { ok: false, reason: 'origin' }
  const host = request.headers.host
  if (host === undefined) return { ok: false, reason: 'origin' }
  try {
    const a = new URL(origin).host.toLowerCase()
    return a === host.toLowerCase() ? { ok: true } : { ok: false, reason: 'origin' }
  } catch {
    return { ok: false, reason: 'origin' }
  }
}

const HOST_BLOCKED_TEXT =
  '这个网址没被允许访问：请用本机 127.0.0.1 打开，或将域名加入 allowedHosts。'
const ORIGIN_BLOCKED_TEXT = '跨域请求被拒绝'

const ROUTES = [
  {
    method: 'GET',
    subpath: '/status',
    mutation: false,
    handle: async () => ({ ...publicStatus(), oauth: getState(), client: credentialState() }),
  },
  {
    method: 'GET',
    subpath: '/oauth/state',
    mutation: false,
    handle: async () => getState(),
  },
  {
    method: 'GET',
    subpath: '/client',
    mutation: false,
    handle: async () => credentialState(),
  },
  {
    method: 'POST',
    subpath: '/client',
    mutation: true,
    handle: async (input) => {
      if (input.clear === true) {
        clearRememberedClientId()
        configureAuth({ clientId: '', clientSecret: '' })
        return { ok: true, ...clearCredentials() }
      }
      const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
      const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : ''
      if (clientId === '' && clientSecret === '') {
        return { error: '请填写 Client ID', code: 'BAD_ARGUMENT' }
      }
      const next = setCredentials({ clientId, clientSecret, source: 'saved' })
      configureAuth({ clientId: next.clientId, clientSecret })
      if (next.clientId !== '') rememberClientId(next.clientId)
      return { ok: true, ...credentialState() }
    },
  },
  {
    method: 'POST',
    subpath: '/oauth/start',
    mutation: true,
    handle: async (input, request) => {
      const requested = typeof input.mode === 'string' ? input.mode.trim() : ''
      const mode = requested === 'loopback' || requested === 'device'
        ? requested
        : isLoopbackHost(request)
          ? 'auto'
          : 'device'
      const parsedScopes = sanitizeScopes(input.scopes)
      if (parsedScopes.error !== undefined) {
        return { error: parsedScopes.error, code: 'BAD_ARGUMENT' }
      }
      try {
        return await start(mode, parsedScopes.scopes)
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    },
  },
  {
    method: 'POST',
    subpath: '/oauth/cancel',
    mutation: true,
    handle: async () => {
      cancel()
      return getState()
    },
  },
  {
    method: 'POST',
    subpath: '/verify',
    mutation: true,
    handle: async () => verifyStoredToken(),
  },
  {
    method: 'POST',
    subpath: '/pat',
    mutation: true,
    handle: async (input) => {
      const raw = typeof input.token === 'string' ? input.token : ''
      if (raw.trim() === '') return { error: '请粘贴 Token' }
      return connectWithPat(raw)
    },
  },
  {
    method: 'POST',
    subpath: '/publish',
    mutation: true,
    handle: async (input) => executePublish(input),
  },
  {
    method: 'POST',
    subpath: '/disconnect',
    mutation: true,
    handle: async () => disconnect(),
  },
  {
    method: 'GET',
    subpath: '/history',
    mutation: false,
    handle: async () => ({ calls: recentCalls() }),
  },
  {
    method: 'POST',
    subpath: '/settings',
    mutation: true,
    handle: async (input) => {
      const patch = {}
      if (typeof input.readOnly === 'boolean') patch.readOnly = input.readOnly
      const next = writeSettings(patch)
      return { readOnly: next.readOnly === true }
    },
  },
]

export async function handleRequest(request, response) {
  let url
  try {
    url = new URL(request.url ?? '/', 'http://127.0.0.1')
  } catch {
    sendText(response, 400, 'bad request')
    return
  }
  const method = request.method ?? 'GET'
  const subpath = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length) || '/'
    : null
  const route = subpath === null
    ? undefined
    : ROUTES.find((candidate) => candidate.method === method && candidate.subpath === subpath)
  if (route === undefined) {
    sendJson(response, 404, { error: 'not found' })
    return
  }
  if (route.mutation) {
    const gate = isAllowedRequest(request)
    if (!gate.ok) {
      const text = gate.reason === 'host' ? HOST_BLOCKED_TEXT : ORIGIN_BLOCKED_TEXT
      sendJson(response, 403, { error: text })
      return
    }
    if (isUnsupportedContentType(request)) {
      sendJson(response, 415, { error: 'Content-Type 必须是 application/json' })
      return
    }
  }
  try {
    const input = route.mutation ? await readJson(request) : {}
    const result = await route.handle(input, request)
    const bad = result !== null && typeof result === 'object' && typeof result.error === 'string'
    sendJson(response, bad ? 400 : 200, result)
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}
