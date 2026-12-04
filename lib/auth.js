import {
  ACCESS_TOKEN_URL,
  DEVICE_CODE_URL,
  DEFAULT_SCOPES,
  ghFetch,
  readUser,
} from './github.js'
import { publicStatus, readAuth, rememberClientId, writeAuth } from './store.js'

// GitHub OAuth App 的 Client ID / scopes 格式校验在 0.3.1 里已无调用方：
// 手填入口被删掉后，凭据只从 config / 环境变量 / 内置常量来，不再需要用户在
// 运行时输入，所以这两条正则一并去掉。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const form = (fields) => new URLSearchParams(fields).toString()

/**
 * 把 token 端点返回的过期相关字段整理成 auth 记录里的形状。
 *
 * 长命 token 的响应里没有这些字段，返回空对象，调用方展开后不影响原有内容。
 * refresh_token_expires_in 也要存：它决定这枚刷新令牌还能不能再用，不存的话
 * 六個月后只能白试一次才知道废了。
 */
function tokenLifetime(data) {
  const out = {}
  if (typeof data?.refresh_token === 'string' && data.refresh_token !== '') {
    out.refreshToken = data.refresh_token
  }
  if (typeof data?.expires_in === 'number' && data.expires_in > 0) {
    out.expiresIn = data.expires_in
    out.expiresAt = new Date(Date.now() + data.expires_in * 1000).toISOString()
  }
  if (typeof data?.refresh_token_expires_in === 'number' && data.refresh_token_expires_in > 0) {
    out.refreshTokenExpiresIn = data.refresh_token_expires_in
    out.refreshTokenExpiresAt = new Date(Date.now() + data.refresh_token_expires_in * 1000).toISOString()
  }
  return out
}

/** 起一个设备码。 */
export async function startDeviceFlow(clientId, scopes = DEFAULT_SCOPES) {
  let res
  try {
    res = await ghFetch(DEVICE_CODE_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'dsh-gitdeck',
      },
      body: form({ client_id: clientId, scope: scopes }),
    })
  } catch (error) {
    return { error: `连不上 github.com：${error instanceof Error ? error.message : String(error)}` }
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || data === null || typeof data.device_code !== 'string') {
    return {
      error: data?.error_description || data?.message || `GitHub 不认这个 Client ID（HTTP ${res.status}）`,
    }
  }
  rememberClientId(clientId)
  return {
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    deviceCode: data.device_code,
    expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 900,
    interval: Math.max(1, typeof data.interval === 'number' ? data.interval : 5),
  }
}

/** 轮询一次设备码状态。 */
export async function pollDeviceFlow(clientId, deviceCode) {
  let res
  try {
    res = await ghFetch(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'dsh-gitdeck',
      },
      body: form({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    })
  } catch (error) {
    return { status: 'error', message: `连不上 github.com：${error instanceof Error ? error.message : String(error)}` }
  }
  const data = await res.json().catch(() => null)
  if (data !== null && typeof data.access_token === 'string' && data.access_token !== '') {
    const me = await readUser(data.access_token)
    if (me.user === undefined) {
      return { status: 'error', message: me.message ?? '拿到令牌了，但读不到账号信息，再试一次' }
    }
    const user = me.user
    const scopes = typeof data.scope === 'string'
      ? data.scope.split(',').map((s) => s.trim()).filter(Boolean)
      : []
    const now = new Date().toISOString()
    writeAuth({
      kind: 'oauth',
      token: data.access_token,
      login: user.login,
      avatarUrl: user.avatar_url ?? null,
      displayName: user.name ?? null,
      scopes,
      connectedAt: now,
      lastVerifiedAt: now,
      clientId,
      ...tokenLifetime(data),
    })
    return {
      status: 'authorized',
      user: { login: user.login, avatarUrl: user.avatar_url ?? null, name: user.name ?? null, scopes },
    }
  }
  const code = data?.error ?? null
  if (code === 'authorization_pending') return { status: 'pending' }
  if (code === 'slow_down') return { status: 'pending', slowDown: true }
  if (code === 'expired_token') return { status: 'expired', message: '验证码过期了，重新开一次连接' }
  if (code === 'access_denied') return { status: 'denied', message: '你在 GitHub 上点了拒绝' }
  return { status: 'error', message: data?.error_description || data?.error || `GitHub 返回 HTTP ${res.status}` }
}

/** 用 PAT 连接（401 之外的可重试错误自动重试一次）。 */
export async function connectWithPat(rawToken) {
  let token = rawToken.trim()
  // 复制粘贴常把引号一起带进来。
  if (/^(["']).*\1$/.test(token)) token = token.slice(1, -1)
  if (token.length < 10 || token.length > 400) return { error: '这不像一个 Personal Access Token' }
  let last = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    const me = await readUser(token)
    if (me.user !== undefined) {
      const now = new Date().toISOString()
      writeAuth({
        kind: 'pat',
        token,
        login: me.user.login,
        avatarUrl: me.user.avatar_url ?? null,
        displayName: me.user.name ?? null,
        scopes: [],
        connectedAt: now,
        lastVerifiedAt: now,
      })
      return { user: { login: me.user.login, avatarUrl: me.user.avatar_url ?? null, name: me.user.name ?? null } }
    }
    last = me
    if (attempt === 1 && (me.status === 0 || me.status >= 500 || me.status === 403)) {
      await sleep(800)
      continue
    }
    break
  }
  return { error: last?.message ?? '这个 Token 用不了' }
}

/**
 * 用一次 /user 复核存量令牌：
 *  - 200：刷新 lastVerifiedAt，标记 verified；
 *  - 401：先尝试续期，续上了就再验一次；确实续不上才清掉连接；
 *  - 其它（网络抖动、5xx）：保留令牌，只报 verified=false，不能因为断网就登出。
 */
export async function verifyStoredToken() {
  const auth = readAuth()
  if (auth === null || typeof auth.token !== 'string' || auth.token === '') {
    return { connected: false, lastVerifiedAt: null }
  }
  const me = await readUser(auth.token)
  if (me.user !== undefined) {
    writeAuth({ ...auth, lastVerifiedAt: new Date().toISOString() })
    return { ...publicStatus(), verified: true }
  }
  if (me.status === 401) {
    // 401 不代表一定过期——也可能是短命令牌刚好到点。先续期一次。
    const renewed = await refreshIfNeeded({ force: true })
    if (renewed !== null) {
      const again = await readUser(renewed)
      if (again.user !== undefined) {
        return { ...publicStatus(), verified: true }
      }
    }
    writeAuth(null)
    return { connected: false, lastVerifiedAt: null, invalidated: true, message: RELOGIN_TEXT }
  }
  return { ...publicStatus(), verified: false, message: me.message }
}

/** 断开：抹掉令牌，但记住 Client ID（它不是秘密，省得每次重填）。 */
export function disconnect() {
  const remembered = readAuth()?.clientId
  writeAuth(null)
  const kept = typeof remembered === 'string' && remembered !== '' ? remembered : null
  if (kept !== null) writeAuth({ clientId: kept })
  return { connected: false, clientId: kept }
}

// ── access token 到期续期 ────────────────────────────────────────────────
//
// 背景：OAuth App 可以设置「用户令牌会过期」。新注册的 App 默认开这一项，此时
// 令牌八小时后失效，同时返回一枚 refresh token。长命 token 没有 refresh token，
// 下面这些分支根本不会进入，所以对现有用户零影响。
//
// 三个必须守住的点：
//   1. 单飞——refresh token 用一次就作废，两个请求同时刷新，第二个必然拿到
//      bad_refresh_token，而那次失败并不代表凭据真废了。
//   2. 新令牌先落盘再用——刷新成功但写盘失败，手上拿的就是已作废的旧值。
//   3. bad_refresh_token 不轻易清凭据——先重读磁盘，可能刚被别的刷新换过。

/** 到期前多久开始续期。留 10 分钟，够一次慢请求走完。 */
const REFRESH_AHEAD_MS = 10 * 60 * 1000

let inFlightRefresh = null

/** 这枚令牌现在需不需要续期。 */
export function needsRefresh(auth = readAuth()) {
  if (auth === null || typeof auth.refreshToken !== 'string' || auth.refreshToken === '') return false
  if (typeof auth.expiresAt !== 'string') return false
  const at = Date.parse(auth.expiresAt)
  if (Number.isNaN(at)) return false
  return at - Date.now() <= REFRESH_AHEAD_MS
}

/** refresh token 本身是否已经过期（六个月不用）。 */
function refreshTokenExpired(auth) {
  if (typeof auth?.refreshTokenExpiresAt !== 'string') return false
  const at = Date.parse(auth.refreshTokenExpiresAt)
  return !Number.isNaN(at) && at <= Date.now()
}

/** 错误文案统一在出口处加工，不出现 refresh token 这个词。 */
const RELOGIN_TEXT = 'GitHub 的登录已过期，重新连接一次就好——通常是太久没用，GitHub 要求重新确认。'

/**
 * 用 refresh token 换一枚新的 access token。
 *
 * 设备流拿到的令牌刷新时不需要 client_secret（官方明确写了这一条），loopback 需
 * 要。所以这里只在有 secret 时才带，不能把它设成硬前提，否则只配了 client_id 的
 * 设备流用户永远刷不了。
 *
 * @returns {Promise<{ok: true} | {ok: false, reason: 'expired'|'rejected'|'network', message: string}>}
 */
async function doRefresh(rawAuth) {
  const auth = withClientCreds(rawAuth)
  if (refreshTokenExpired(auth)) return { ok: false, reason: 'expired', message: RELOGIN_TEXT }

  const clientId = typeof auth.clientId === 'string' ? auth.clientId : ''

  const fields = {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: auth.refreshToken,
  }
  // 只有 loopback 那条路拿得到 secret；设备流没有，也不该有。
  if (typeof auth.clientSecret === 'string' && auth.clientSecret !== '') {
    fields.client_secret = auth.clientSecret
  }

  let res
  try {
    res = await ghFetch(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'dsh-gitdeck',
      },
      body: form(fields),
    })
  } catch {
    // 断网不等于凭据废了，保留现场，下次还能再试。
    return { ok: false, reason: 'network', message: '网络不通，暂时续不上令牌；连上网再试一次。' }
  }

  const data = await res.json().catch(() => null)
  if (data !== null && typeof data.access_token === 'string' && data.access_token !== '') {
    // 先落盘再用：这一步失败就等于手上拿着已作废的旧值。
    //
    // 注意展开的是 rawAuth 不是 auth：auth 被 withClientCreds 补过 clientSecret，
    // 拿它落盘等于把本该只在内存里的 secret 写进 auth.json，白扩大凭据落盘面。
    writeAuth({
      ...rawAuth,
      token: data.access_token,
      lastVerifiedAt: new Date().toISOString(),
      ...tokenLifetime(data),
      // 响应里没带 refresh_token 时保留旧的（GitHub 会 rotate，通常都会带新的）。
      ...(typeof data.refresh_token === 'string' && data.refresh_token !== ''
        ? {}
        : { refreshToken: rawAuth.refreshToken }),
    })
    return { ok: true }
  }

  const code = data?.error ?? null
  if (code === 'bad_refresh_token' || code === 'invalid_grant') {
    // 可能刚被别的刷新换过，重读磁盘再定。
    const fresh = readAuth()
    if (fresh !== null && fresh.refreshToken !== auth.refreshToken && typeof fresh.token === 'string') {
      return { ok: true }
    }
    return { ok: false, reason: 'rejected', message: RELOGIN_TEXT }
  }
  if (res.status >= 500) {
    return { ok: false, reason: 'network', message: 'GitHub 那边出错了，暂时续不上令牌；稍后再试。' }
  }
  return { ok: false, reason: 'rejected', message: RELOGIN_TEXT }
}

/**
 * 需要就续期，并发调用共用一次刷新（单飞）。
 * @returns {Promise<string|null>} 可用的 access token；续不上返回 null
 */
export async function refreshIfNeeded({ force = false } = {}) {
  const auth = readAuth()
  if (auth === null || typeof auth.token !== 'string' || auth.token === '') return null
  if (!force && !needsRefresh(auth)) return auth.token
  if (typeof auth.refreshToken !== 'string' || auth.refreshToken === '') return auth.token

  if (inFlightRefresh !== null) {
    const result = await inFlightRefresh
    return result.ok ? (readAuth()?.token ?? null) : null
  }
  inFlightRefresh = doRefresh(auth)
  try {
    const result = await inFlightRefresh
    if (result.ok) return readAuth()?.token ?? null
    return force ? null : auth.token
  } finally {
    inFlightRefresh = null
  }
}

/** 记下当前 clientId / clientSecret，续期时要用（由 host.js 在 apply 时注入）。 */
let sessionCreds = { clientId: '', clientSecret: '' }

export function configureAuth(creds = {}) {
  sessionCreds = {
    clientId: typeof creds.clientId === 'string' ? creds.clientId : '',
    clientSecret: typeof creds.clientSecret === 'string' ? creds.clientSecret : '',
  }
}

/** 续期时补上 client 凭据：auth 记录里有的优先，没有就用当前配置。 */
export function withClientCreds(auth) {
  if (auth === null) return auth
  const out = { ...auth }
  if (typeof out.clientId !== 'string' || out.clientId === '') {
    if (sessionCreds.clientId !== '') out.clientId = sessionCreds.clientId
  }
  if (typeof out.clientSecret !== 'string' || out.clientSecret === '') {
    if (sessionCreds.clientSecret !== '') out.clientSecret = sessionCreds.clientSecret
  }
  return out
}

export { RELOGIN_TEXT }
