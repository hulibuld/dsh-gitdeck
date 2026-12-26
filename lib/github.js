import { clearDispatchers, dispatcherFor } from './net.js'

export const API_BASE = 'https://api.github.com'
export const DEVICE_CODE_URL = 'https://github.com/login/device/code'
export const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const USER_AGENT = 'dsh-gitdeck'
// 默认带 repo 写权限：插件要能建仓库、传文件、上传项目才成立。
// 只想只读的用户可在配置里把 scopes 改窄（如 ["read:user","public_repo"]），并开只读模式。
export const DEFAULT_SCOPES = 'read:user repo'

/** 插件当前配置（代理设置），由 host.js 在 apply 时注入。 */
let runtimeConfig = {}

export function configure(config) {
  runtimeConfig = {
    ...(typeof config?.proxy === 'string' ? { proxy: config.proxy } : {}),
    ...(Array.isArray(config?.noProxy) ? { noProxy: config.noProxy } : {}),
    ...(config?.hosts && typeof config.hosts === 'object' ? { hosts: config.hosts } : {}),
    ...(config?.doh === true || typeof config?.doh === 'string' ? { doh: config.doh } : {}),
  }
  clearDispatchers()
}

/** 带 dispatcher 与超时合并的 fetch。 */
export async function ghFetch(url, init, timeoutMs = 30000) {
  const dispatcher = await dispatcherFor(new URL(url).hostname, runtimeConfig)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let signal = controller.signal
  if (init?.signal !== undefined) {
    signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, init.signal])
      : init.signal
  }
  try {
    return await fetch(url, {
      ...init,
      signal,
      ...(dispatcher !== undefined ? { dispatcher } : {}),
    })
  } finally {
    clearTimeout(timer)
  }
}

function decodeLoose(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const encodeSegment = (segment) => encodeURIComponent(decodeLoose(segment))

// 查询串里的 `+` 按 URL 惯例表示空格，GitHub 搜索语法也这么用，所以保留原文；
// 其余字符照常百分号编码（空格会变成 %20，同样等价）。
const encodeQueryToken = (value) => encodeSegment(value).replace(/%2B/g, '+')

/**
 * 把 `/repos/o/r/pulls?state=all` 这样的路径变成完整 URL。
 *
 * 允许查询串、允许 `compare/main...dev` 等含 `...` 的段、允许含空格或非 ASCII 的文件名；
 * 拒绝：不以 `/` 开头、`//` 协议相对路径、含 `#` / 控制字符 / 反斜杠、或含 `.` / `..` 路径段。
 * 不合法返回 null。
 */
export function resolveUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\x00-\x1f\x7f\\#]/.test(raw)) return null
  const mark = raw.indexOf('?')
  const pathPart = mark === -1 ? raw : raw.slice(0, mark)
  const queryPart = mark === -1 ? '' : raw.slice(mark + 1)
  const segments = pathPart.split('/')
  for (const segment of segments) {
    const decoded = decodeLoose(segment)
    if (decoded === '.' || decoded === '..' || /[/\\]/.test(decoded)) return null
  }
  const encodedPath = segments.map(encodeSegment).join('/')
  let finalUrl = `${API_BASE}${encodedPath}`
  if (queryPart !== '') {
    const pairs = queryPart
      .split('&')
      .filter((pair) => pair !== '')
      .map((pair) => {
        const eq = pair.indexOf('=')
        if (eq === -1) return encodeQueryToken(pair)
        const key = encodeQueryToken(pair.slice(0, eq))
        const value = encodeQueryToken(pair.slice(eq + 1))
        return value === '' ? key : `${key}=${value}`
      })
    if (pairs.length > 0) finalUrl += `?${pairs.join('&')}`
  }
  try {
    if (new URL(finalUrl).origin !== API_BASE) return null
  } catch {
    return null
  }
  return finalUrl
}

export function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  }
}

function networkMessage(error) {
  // undici 把真实原因塞在 cause 里，一起吐出来才好排查。
  let reason = error instanceof Error ? error.message : String(error)
  const cause = error?.cause
  if (cause instanceof Error && cause.message !== reason) reason = `${reason}：${cause.message}`
  return reason
}

function parseNextPage(linkHeader) {
  if (typeof linkHeader !== 'string' || linkHeader === '') return undefined
  const match = /<([^>]+)>;\s*rel="next"/i.exec(linkHeader)
  if (match === null) return undefined
  return match[1].startsWith(API_BASE) ? match[1].slice(API_BASE.length) : match[1]
}

/**
 * 调一次 REST 接口。永远不抛：返回 { status, body?, message?, rateLimit?, retryAfter?, nextPage? }。
 * status 0 表示没连上（网络/TLS）。
 */
export async function callApi({ token, method = 'GET', path, body, maxBodyChars = 60000, signal }) {
  const url = resolveUrl(path)
  if (url === null) {
    return { status: 400, message: `路径不合法：${path === '' ? '(空)' : path}。需以 / 开头，不能含 .. 路径段、# 或控制字符。` }
  }
  const headers = authHeaders(token)
  const init = { method, headers, signal }
  if (method !== 'GET' && method !== 'HEAD' && body !== undefined && body !== null) {
    headers['Content-Type'] = 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  let res
  try {
    res = await ghFetch(url, init)
  } catch (error) {
    return { status: 0, message: `连不上 GitHub：${networkMessage(error)}。检查一下代理设置。` }
  }
  const text = await res.text().catch(() => '')
  const rateLimit = `limit=${res.headers.get('x-ratelimit-limit') ?? '?'} remaining=${res.headers.get('x-ratelimit-remaining') ?? '?'}`
  // 限流退避要用它。GitHub 给的是秒数（不是 HTTP-date）；primary 用 x-ratelimit-reset
  // （epoch 秒），secondary 用 retry-after。两个都收，取先到的那个。
  const retryAfter = parseRetryAfter(res.headers)
  const nextPage = parseNextPage(res.headers.get('link'))
  const clipped = text.length > maxBodyChars ? `${text.slice(0, maxBodyChars)}\n…（已截断）` : text
  if (res.ok) {
    return {
      status: res.status,
      body: clipped,
      rateLimit,
      retryAfter,
      ...(nextPage !== undefined ? { nextPage } : {}),
    }
  }
  let detail = ''
  try {
    detail = JSON.parse(text)?.message ?? ''
  } catch {
    detail = text.slice(0, 200)
  }
  return { status: res.status, body: clipped, rateLimit, retryAfter, message: explain(res.status, detail, retryAfter) }
}

/** 从响应头里算出还要等多少秒。拿不到返回 null。 */
function parseRetryAfter(headers) {
  const raw = headers.get('retry-after')
  if (typeof raw === 'string' && raw.trim() !== '') {
    const seconds = Number(raw.trim())
    if (Number.isFinite(seconds) && seconds >= 0) return seconds
    // 也允许 HTTP-date 形式。
    const at = Date.parse(raw)
    if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - Date.now()) / 1000))
  }
  const reset = headers.get('x-ratelimit-reset')
  if (typeof reset === 'string' && reset.trim() !== '') {
    const epoch = Number(reset.trim())
    if (Number.isFinite(epoch) && epoch > 0) {
      return Math.max(0, Math.ceil(epoch - Date.now() / 1000))
    }
  }
  return null
}

function explain(status, detail, retryAfter = null) {
  if (status === 401) return `令牌无效或已失效（Bad credentials）：${detail || 'Bad credentials'}`
  if (status === 403) {
    // 403 在 GitHub 上有两种完全不同的原因，混成一句模型就没法判断该不该重试。
    // 内容创建额度是按账号算的，网页上手动操作也算在内，所以只能等、不能靠本地计数。
    const isContentLimit = /content creation|secondary rate limit|rate limit/i.test(String(detail))
    if (isContentLimit) {
      const wait = typeof retryAfter === 'number' ? `大约 ${Math.ceil(retryAfter / 60)} 分钟后` : '大约一小时后'
      return `GitHub 的写入额度用完了（每小时 500 次，按账号算，网页上手动操作也算）：${wait}再试。`
    }
    return `GitHub 拒绝了这次请求（多半是权限不够）：${detail || 'Forbidden'}`
  }
  if (status === 404) return `令牌能用，但这个对象访问不到：${detail || 'Not Found'}`
  if (status === 422) return `参数没通过校验：${detail || 'Unprocessable Entity'}`
  if (status >= 500) return `GitHub 那边出错了（HTTP ${status}）：${detail || '(无详情)'}，稍后重试`
  return `HTTP ${status}：${detail || '(无详情)'}`
}

/** 读账号；用来校验令牌、刷新状态。 */
export async function readUser(token) {
  let res
  try {
    res = await ghFetch(`${API_BASE}/user`, { headers: authHeaders(token) })
  } catch (error) {
    return { status: 0, message: `连不上 GitHub：${networkMessage(error)}` }
  }
  const text = await res.text().catch(() => '')
  if (res.ok) {
    try {
      return { status: res.status, user: JSON.parse(text) }
    } catch {
      return { status: res.status, message: 'GitHub 返回的内容看不懂，稍后重试' }
    }
  }
  let detail = ''
  try {
    detail = JSON.parse(text)?.message ?? ''
  } catch {
    detail = text.slice(0, 200)
  }
  return { status: res.status, retryAfter: parseRetryAfter(res.headers), message: explain(res.status, detail, parseRetryAfter(res.headers)) }
}
