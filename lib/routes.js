import { configureAuth, connectWithPat, disconnect, refreshIfNeeded, verifyStoredToken } from './auth.js'
import { isReadOnly, publicStatus, recentCalls, rememberClientId, writeSettings } from './store.js'
import { cancel, credentialState, getState, setCredentials, start } from './session.js'
import { callApi } from './github.js'
import { publishProject } from './publish.js'

export const ROUTE_PREFIX = '/dsh-gitdeck'

// 额外信任的 Host，只在使用反向代理 / 端口映射时需要填。
// 默认空：只信回环地址。填错等于拆掉鉴权，所以 README 里写明不要填公网域名、不要填 `*`。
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

/** 从 Host 头里取主机名（去掉端口和 IPv6 括号的两种写法都认）。 */
function hostnameOf(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** 这个主机名是否在被信任的名单里（回环 + 用户配置的 allowedHosts）。 */
function isTrustedHostname(hostname) {
  if (hostname === null) return false
  if (LOOPBACK_HOSTNAMES.has(hostname)) return true
  return allowedHosts.includes(hostname)
}

/** 浏览器是否就在 DSH 这台机器上（决定 loopback 回调能不能回连）。 */
function isLoopbackHost(request) {
  const hostname = hostnameOf(request.headers.host)
  if (hostname === null) return false
  return LOOPBACK_HOSTNAMES.has(hostname)
}

/**
 * 写接口的准入判断。四条都过才放行。
 *
 * 1. 对端地址必须是回环——反代场景下这条会失败，靠第 2 条的 allowedHosts 兜住的是 Host，
 *    所以反代部署时要保证反代到 DSH 这一段仍然来自 127.0.0.1。
 * 2. Host 必须是回环，或在 allowedHosts 里。
 * 3. 没有 Origin → 放行（命令行、curl、非浏览器客户端本来就不带）。
 * 4. 有 Origin → `null` 拒绝；否则必须和 Host 一致。
 *
 * 第 4 条刻意仍然比 `Origin` 和 `Host` 两个头，而不是和 `webServer.getOrigin()` 比：
 * 隧道场景下浏览器看到的端口和 DSH 自己监听的端口不同，比 getOrigin() 会把所有隧道
 * 用户拦成 403。两个头都来自浏览器，在隧道下天然一致。
 */
function isAllowedRequest(request) {
  const remote = request.socket?.remoteAddress
  // undefined 有两种：本机走 Unix socket，或者宿主没把 socket 传进来。这两种都
  // 不可能来自远程浏览器，按本机处理。有地址但不是回环，才可能是外部来源。
  if (typeof remote === 'string' && remote !== '' && !LOOPBACK_ADDRESSES.has(remote)) {
    // 反代转发过来时 remoteAddress 是反代自己的地址。allowedHosts 非空说明用户明确
    // 声明了「我是通过反代访问的」，这时不再要求 remoteAddress 是回环。
    if (allowedHosts.length === 0) return { ok: false, reason: 'origin' }
  }

  const hostname = hostnameOf(request.headers.host)
  if (!isTrustedHostname(hostname)) return { ok: false, reason: 'host' }

  const origin = request.headers.origin
  if (origin === undefined) return { ok: true }
  // 沙箱 iframe、部分重定向会发 `Origin: null`。它无法证明来源，一律拒。
  if (origin === 'null') return { ok: false, reason: 'origin' }
  const host = request.headers.host
  if (host === undefined) return { ok: false, reason: 'origin' }
  try {
    // Host 头按 RFC 7230 大小写不敏感（主机名部分），所以两边都降成小写再比。
    // 不这么做时 `Host: LOCALHOST:3080` 配 `Origin: http://localhost:3080` 会被误拒。
    const a = new URL(origin).host.toLowerCase()
    return a === host.toLowerCase() ? { ok: true } : { ok: false, reason: 'origin' }
  } catch {
    return { ok: false, reason: 'origin' }
  }
}

const HOST_BLOCKED_TEXT =
  '这个网址没被允许访问：先用本机 127.0.0.1 打开；要走域名，把该域名加进 allowedHosts。'
const ORIGIN_BLOCKED_TEXT = '跨域请求被拒绝'

const ROUTES = [
  {
    method: 'GET',
    subpath: '/status',
    mutation: false,
    // 面板读这个：连接态 + 当前登录会话态
    handle: async () => ({ ...publicStatus(), oauth: getState() }),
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
    // 会改登录凭据，按写操作做准入校验
    mutation: true,
    handle: async (input) => {
      const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
      const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : ''
      if (clientId === '' && clientSecret === '') {
        return { error: '至少填一个 Client ID', code: 'BAD_ARGUMENT' }
      }
      const next = setCredentials({ clientId, clientSecret })
      // 续期时也要用新的，不然改了凭据之后续期还是拿旧的去换。
      configureAuth({ clientId: next.clientId, clientSecret })
      // Client ID 不是秘密，落盘记下来，重启后不用重填（和断开时保留它的逻辑一致）。
      if (next.clientId !== '') rememberClientId(next.clientId)
      return { ok: true, ...credentialState() }
    },
  },
  {
    method: 'GET',
    subpath: '/oauth/start',
    // 有副作用（起一次登录会话），按写操作做同源校验
    mutation: true,
    handle: async (_input, request) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const requested = url.searchParams.get('mode')
      // 非本机访问（远程/局域网/网页模式）时 loopback 收不到回调，直接走设备流。
      const mode = requested === 'loopback' || requested === 'device'
        ? requested
        : isLoopbackHost(request)
          ? 'auto'
          : 'device'
      try {
        return await start(mode)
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
      if (raw.trim() === '') return { error: '先把 Token 粘进来' }
      return connectWithPat(raw)
    },
  },
  {
    method: 'POST',
    subpath: '/publish',
    mutation: true,
    handle: async (input) => {
      const dryRun = input.dryRun === true
      // dryRun 只读探测，不动任何远端状态，只读模式下也放行——预览被拦掉等于没法自查。
      if (isReadOnly() && !dryRun) {
        return { error: '只读模式开着，发布被拦下了。去面板「设置」关掉只读再试，或者先预览（dryRun）。', code: 'BLOCKED_BY_PARENT' }
      }
      const dir = typeof input.dir === 'string' ? input.dir.trim() : ''
      const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
      if (dir === '' || repo === '') return { error: '需要本地目录和仓库名', code: 'BAD_ARGUMENT' }
      const authToken = await refreshIfNeeded()
      if (authToken === null) return { error: 'GitHub 还没连接，先连上再发布', code: 'NEEDS_USER' }
      try {
        return await publishProject({
          dir,
          repo,
          owner: typeof input.owner === 'string' && input.owner.trim() !== '' ? input.owner.trim() : undefined,
          isPrivate: input.private === true,
          branch: typeof input.branch === 'string' && input.branch.trim() !== '' ? input.branch.trim() : 'main',
          message: typeof input.message === 'string' ? input.message : undefined,
          dryRun,
          apiFn: async (method, path, body) => {
            // 发布链路可能连发十几个请求（大目录按字节切批），中途 401 就是整批白跑。每步都取一次
            // 当前可用的令牌，续期由 refreshIfNeeded 单飞处理。
            const current = (await refreshIfNeeded()) ?? authToken
            return callApi({ token: current, method, path, body })
          },
        })
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
          code: typeof error?.code === 'string' ? error.code : 'INTERNAL',
        }
      }
    },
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

/** 路由分发。 */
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
  const gate = route.mutation ? isAllowedRequest(request) : { ok: true }
  if (!gate.ok) {
    const text = gate.reason === 'host' ? HOST_BLOCKED_TEXT : ORIGIN_BLOCKED_TEXT
    sendJson(response, 403, { error: text })
    return
  }
  try {
    const input = route.mutation ? await readJson(request) : {}
    const result = await route.handle(input, request)
    // 校验失败统一用 400：前端拿到的仍是 { error }，但状态码别撒谎。
    const bad = result !== null && typeof result === 'object' && typeof result.error === 'string'
    sendJson(response, bad ? 400 : 200, result)
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

export { isReadOnly }
