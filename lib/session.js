import { createLoopbackLogin } from './oauth-loopback.js'
import { startDeviceFlow, pollDeviceFlow } from './auth.js'
import { readUser, ghFetch } from './github.js'
import { writeAuth } from './store.js'

let config = { clientId: '', clientSecret: '', scopes: [] }
let current = null

export function configureSession(partial = {}) {
  config = { ...config, ...partial }
}

/** 运行时改凭据：让面板或模型不必改配置文件再重启。 */
export function setCredentials({ clientId, clientSecret }) {
  if (typeof clientId === 'string') config.clientId = clientId.trim()
  if (typeof clientSecret === 'string') config.clientSecret = clientSecret.trim()
  return { clientId: config.clientId, canLoopback: canLoopback(), canDevice: canDevice() }
}

/** 当前生效的凭据状态（不含 secret 本身）。 */
export function credentialState() {
  return {
    clientId: typeof config.clientId === 'string' && config.clientId !== '' ? config.clientId : null,
    canLoopback: canLoopback(),
    canDevice: canDevice(),
  }
}

export function canLoopback() {
  return typeof config.clientId === 'string' && config.clientId !== '' &&
    typeof config.clientSecret === 'string' && config.clientSecret !== ''
}

export function canDevice() {
  return typeof config.clientId === 'string' && config.clientId !== ''
}

export function getState() {
  if (current === null) return { status: 'idle' }
  return {
    status: current.status,
    mode: current.mode,
    authUrl: current.authUrl ?? null,
    userCode: current.userCode ?? null,
    verificationUri: current.verificationUri ?? null,
    expiresAt: current.expiresAt ?? null,
    error: current.error ?? null,
  }
}

export function cancel() {
  if (current !== null) {
    if (current.timer !== undefined && current.timer !== null) clearTimeout(current.timer)
    if (typeof current.handle?.cancel === 'function') current.handle.cancel('已取消')
  }
  current = null
}

async function finalizeLoopback(token) {
  const me = await readUser(token.access_token)
  if (me.user === undefined) throw new Error(me.message ?? '拿到令牌了，却读不到账号信息')
  const now = new Date().toISOString()
  const lifetime = {}
  if (typeof token.refresh_token === 'string' && token.refresh_token !== '') {
    lifetime.refreshToken = token.refresh_token
  }
  if (typeof token.expires_in === 'number' && token.expires_in > 0) {
    lifetime.expiresIn = token.expires_in
    lifetime.expiresAt = new Date(Date.now() + token.expires_in * 1000).toISOString()
  }
  if (typeof token.refresh_token_expires_in === 'number' && token.refresh_token_expires_in > 0) {
    lifetime.refreshTokenExpiresIn = token.refresh_token_expires_in
    lifetime.refreshTokenExpiresAt = new Date(Date.now() + token.refresh_token_expires_in * 1000).toISOString()
  }
  writeAuth({
    kind: 'oauth',
    token: token.access_token,
    login: me.user.login,
    avatarUrl: me.user.avatar_url ?? null,
    displayName: me.user.name ?? null,
    scopes: typeof token.scope === 'string'
      ? token.scope.split(',').map((s) => s.trim()).filter(Boolean)
      : [],
    connectedAt: now,
    lastVerifiedAt: now,
    clientId: config.clientId,
    ...lifetime,
  })
}

/** 起一次 loopback 一键登录；返回当前状态（含 authUrl 供前端打开）。 */
export async function startLoopback() {
  if (!canLoopback()) throw new Error('没有配置 OAuth App 的 client_id / client_secret，无法一键登录')
  cancel()
  const handle = createLoopbackLogin({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    scopes: config.scopes,
    fetchFn: (url, init) => ghFetch(url, init),
  })
  const session = {
    mode: 'loopback',
    status: 'pending',
    authUrl: null,
    error: null,
    expiresAt: Date.now() + 5 * 60 * 1000,
    handle,
  }
  current = session
  handle.done
    .then(async (outcome) => {
      if (current !== session) return
      if (outcome.status !== 'done') {
        session.status = 'error'
        session.error = outcome.error ?? '登录失败'
        return
      }
      try {
        await finalizeLoopback(outcome.token)
        session.status = 'done'
      } catch (err) {
        session.status = 'error'
        session.error = err instanceof Error ? err.message : String(err)
      }
    })
    .catch((err) => {
      if (current === session) {
        session.status = 'error'
        session.error = err instanceof Error ? err.message : String(err)
      }
    })
  session.authUrl = await handle.start()
  return getState()
}

/** 起一次设备流登录；宿主自己轮询（遵守 interval / slow_down）。 */
export async function startDevice() {
  if (!canDevice()) throw new Error('没有配置 client_id，无法使用设备流')
  cancel()
  const started = await startDeviceFlow(config.clientId, config.scopes.join(' '))
  if (started.error !== undefined) throw new Error(started.error)
  const session = {
    mode: 'device',
    status: 'pending',
    userCode: started.userCode,
    verificationUri: started.verificationUri,
    expiresAt: Date.now() + (started.expiresIn ?? 900) * 1000,
    error: null,
    deviceCode: started.deviceCode,
    timer: null,
  }
  current = session
  let interval = Math.max(2, Number(started.interval) || 5)
  const clientId = config.clientId
  const tick = async () => {
    if (current !== session || session.status !== 'pending') return
    if (Date.now() > session.expiresAt) {
      session.status = 'error'
      session.error = '验证码过期了，请重试'
      return
    }
    let result
    try {
      result = await pollDeviceFlow(clientId, session.deviceCode)
    } catch (err) {
      session.status = 'error'
      session.error = err instanceof Error ? err.message : String(err)
      return
    }
    if (current !== session) return
    if (result.status === 'authorized') {
      session.status = 'done'
      return
    }
    if (result.status === 'pending') {
      if (result.slowDown) interval += 5
      session.timer = setTimeout(tick, interval * 1000)
      if (typeof session.timer.unref === 'function') session.timer.unref()
      return
    }
    session.status = 'error'
    session.error = result.message ?? '授权失败'
  }
  session.timer = setTimeout(tick, interval * 1000)
  if (typeof session.timer.unref === 'function') session.timer.unref()
  return getState()
}

export async function start(mode = 'auto') {
  if (mode === 'device') return startDevice()
  if (mode === 'loopback') return startLoopback()
  if (canLoopback()) return startLoopback()
  return startDevice()
}
