import {
  ACCESS_TOKEN_URL,
  DEVICE_CODE_URL,
  DEFAULT_SCOPES,
  ghFetch,
  readUser,
} from './github.js'
import { publicStatus, readAuth, rememberClientId, writeAuth } from './store.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const form = (fields) => new URLSearchParams(fields).toString()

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
      ? data.scope.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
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
  if (/^(["']).*\1$/.test(token)) token = token.slice(1, -1)
  if (token.length < 10 || token.length > 400) return { error: '这不像一个 Personal Access Token' }
  const prevClientId = readAuth()?.clientId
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
        ...(typeof prevClientId === 'string' && prevClientId !== '' ? { clientId: prevClientId } : {}),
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

let inFlightVerify = null

async function runVerify() {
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
    const renewed = await refreshIfNeeded({ force: true })
    if (renewed !== null) {
      const again = await readUser(renewed)
      if (again.user !== undefined) {
        return { ...publicStatus(), verified: true }
      }
    }
    const kept = typeof auth.clientId === 'string' && auth.clientId !== '' ? auth.clientId : null
    writeAuth(kept !== null ? { clientId: kept } : null)
    return { connected: false, lastVerifiedAt: null, invalidated: true, message: RELOGIN_TEXT }
  }
  return { ...publicStatus(), verified: false, message: me.message }
}

/**
 * 用一次 /user 复核存量令牌（单飞去重）：
 *  - 200：刷新 lastVerifiedAt，标记 verified；
 *  - 401：先尝试续期，续上了就再验一次；确实续不上才清掉连接；
 *  - 其它（网络抖动、5xx）：保留令牌，只报 verified=false，不能因为断网就登出。
 */
export async function verifyStoredToken() {
  if (inFlightVerify !== null) return inFlightVerify
  inFlightVerify = runVerify().finally(() => {
    inFlightVerify = null
  })
  return inFlightVerify
}

/** 断开：抹掉令牌，但记住 Client ID（它不是秘密，省得每次重填）。 */
export function disconnect() {
  const remembered = readAuth()?.clientId
  const kept = typeof remembered === 'string' && remembered !== '' ? remembered : null
  writeAuth(kept !== null ? { clientId: kept } : null)
  return { connected: false, clientId: kept }
}

// ── access token 到期续期 ────────────────────────────────────────────────

const REFRESH_AHEAD_MS = 10 * 60 * 1000

let inFlightRefresh = null

export function needsRefresh(auth = readAuth()) {
  if (auth === null || typeof auth.refreshToken !== 'string' || auth.refreshToken === '') return false
  if (typeof auth.expiresAt !== 'string') return false
  const at = Date.parse(auth.expiresAt)
  if (Number.isNaN(at)) return false
  return at - Date.now() <= REFRESH_AHEAD_MS
}

function refreshTokenExpired(auth) {
  if (typeof auth?.refreshTokenExpiresAt !== 'string') return false
  const at = Date.parse(auth.refreshTokenExpiresAt)
  return !Number.isNaN(at) && at <= Date.now()
}

const RELOGIN_TEXT = 'GitHub 登录已过期，请重新连接。'

async function doRefresh(rawAuth) {
  const auth = withClientCreds(rawAuth)
  if (refreshTokenExpired(auth)) return { ok: false, reason: 'expired', message: RELOGIN_TEXT }

  const clientId = typeof auth.clientId === 'string' ? auth.clientId : ''
  const fields = {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: auth.refreshToken,
  }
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
    return { ok: false, reason: 'network', message: '网络不通，暂时续不上令牌；连上网再试。' }
  }

  const data = await res.json().catch(() => null)
  if (data !== null && typeof data.access_token === 'string' && data.access_token !== '') {
    writeAuth({
      ...rawAuth,
      token: data.access_token,
      lastVerifiedAt: new Date().toISOString(),
      ...tokenLifetime(data),
      ...(typeof data.refresh_token === 'string' && data.refresh_token !== ''
        ? {}
        : { refreshToken: rawAuth.refreshToken }),
    })
    return { ok: true }
  }

  const code = data?.error ?? null
  if (code === 'bad_refresh_token' || code === 'invalid_grant') {
    const fresh = readAuth()
    if (fresh !== null && fresh.refreshToken !== auth.refreshToken && typeof fresh.token === 'string') {
      return { ok: true }
    }
    return { ok: false, reason: 'rejected', message: RELOGIN_TEXT }
  }
  if (res.status >= 500) {
    return { ok: false, reason: 'network', message: 'GitHub 出错，暂时续不上令牌；稍后再试。' }
  }
  return { ok: false, reason: 'rejected', message: RELOGIN_TEXT }
}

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

let sessionCreds = { clientId: '', clientSecret: '' }

export function configureAuth(creds = {}) {
  sessionCreds = {
    clientId: typeof creds.clientId === 'string' ? creds.clientId : '',
    clientSecret: typeof creds.clientSecret === 'string' ? creds.clientSecret : '',
  }
}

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
