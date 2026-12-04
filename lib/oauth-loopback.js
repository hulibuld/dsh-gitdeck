import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

export const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
export const TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const CALLBACK_PATH = '/callback'
// 回调路径同时接受这两个。GitHub 对 loopback 地址忽略端口，但路径必须一字不差，
// 所以升级用户的 OAuth App 里注册的是 `http://127.0.0.1/` 时，用新路径就会被拒
// redirect_uri_mismatch。两条都收，老配置不用改。
export const CALLBACK_PATHS = new Set(['/', '/callback'])
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

const DONE_HTML =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>已连接</title><body style="font:16px system-ui;margin:3rem;text-align:center;color:#111">' +
  '<h1>✓ 已连接 GitHub</h1><p>可以关闭这个页面，回到 DSH 了。</p></body>'
const FAIL_HTML =
  '<!doctype html><meta charset="utf-8"><title>登录失败</title><body style="font:16px system-ui;margin:3rem;text-align:center;color:#111">' +
  '<h1>登录失败</h1><p>请回到 DSH 重试。</p></body>'

const base64url = (bytes) => bytes.toString('base64url')

/** 生成 PKCE verifier + S256 challenge + 抗 CSRF 的 state。 */
export function newPkceAndState() {
  const verifier = base64url(randomBytes(32))
  return {
    verifier,
    challenge: base64url(createHash('sha256').update(verifier).digest()),
    state: base64url(randomBytes(16)),
  }
}

/** 拼 GitHub 授权跳转 URL。 */
export function buildAuthorizeUrl({ clientId, redirectUri, scopes = [], state, challenge, authorizeUrl = AUTHORIZE_URL }) {
  const url = new URL(authorizeUrl)
  const params = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    allow_signup: 'true',
  }
  if (Array.isArray(scopes) && scopes.length > 0) params.scope = scopes.join(' ')
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value)
  }
  return url.toString()
}

/** 用 code 换 token。fetchFn 应返回类似 fetch 的 Response（支持代理/CA 的 ghFetch）。 */
export async function exchangeCode({ clientId, clientSecret, code, verifier, redirectUri, fetchFn, tokenUrl = TOKEN_URL }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  })
  const response = await fetchFn(tokenUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'dsh-gitdeck',
    },
    body: body.toString(),
  })
  const text = await response.text().catch(() => '')
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = null
  }
  // GitHub 默认返回 form-urlencoded，只有带 Accept: application/json 才是 JSON；这里再兜一层。
  if (data === null && text.includes('access_token=')) {
    data = Object.fromEntries(new URLSearchParams(text))
  }
  if (!response.ok || data === null || typeof data.access_token !== 'string' || data.access_token === '') {
    const reason = data?.error_description || data?.error || `token 端点 HTTP ${response.status}`
    throw new Error(reason)
  }
  return data
}

/**
 * 建一个一次性 loopback 登录会话。
 *
 * 返回对象：
 *  - start(): Promise<string> 等端口就绪后返回 authUrl（浏览器要打开的地址）
 *  - done: Promise<{status, token?, error?}> 回调完成时 resolve
 *  - cancel(reason)
 *  - 状态字段 get result()
 *
 * 注意：会话活在宿主进程里，面板关了、切页签、后台被回收都不影响它。
 */
export function createLoopbackLogin({
  clientId,
  clientSecret,
  scopes = [],
  fetchFn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  authorizeUrl = AUTHORIZE_URL,
  tokenUrl = TOKEN_URL,
  callbackPath = CALLBACK_PATH,
}) {
  const pkce = newPkceAndState()
  const sendPath = CALLBACK_PATHS.has(callbackPath) ? callbackPath : CALLBACK_PATH
  const result = { status: 'pending', authUrl: null, redirectUri: null, error: null, token: null }
  let server = null
  let timer = null
  let settled = false
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (server !== null) {
      try { server.close() } catch { /* ignore */ }
      server = null
    }
  }

  const finish = (status, extra = {}) => {
    if (settled) return
    settled = true
    Object.assign(result, { status }, extra)
    cleanup()
    resolveDone(result)
  }

  const ready = new Promise((resolveReady, rejectReady) => {
    server = createServer(async (req, res) => {
      let url
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1')
      } catch {
        res.writeHead(400).end()
        return
      }
      // 两个路径都当回调接，见 CALLBACK_PATHS 的说明。
      if (!CALLBACK_PATHS.has(url.pathname)) {
        res.writeHead(404).end()
        return
      }
      const error = url.searchParams.get('error')
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      if (error !== null) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(FAIL_HTML)
        finish('error', { error: `GitHub 返回 ${error}` })
        return
      }
      if (state !== pkce.state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(FAIL_HTML)
        finish('error', { error: 'state 校验失败（可能有第三方在伪造回调）' })
        return
      }
      if (typeof code !== 'string' || code === '') {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(FAIL_HTML)
        finish('error', { error: '回调没带 code' })
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(DONE_HTML)
      try {
        const token = await exchangeCode({
          clientId,
          clientSecret,
          code,
          verifier: pkce.verifier,
          redirectUri: result.redirectUri,
          fetchFn,
          tokenUrl,
        })
        finish('done', { token })
      } catch (err) {
        finish('error', { error: err instanceof Error ? err.message : String(err) })
      }
    })
    server.on('error', rejectReady)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      result.redirectUri = `http://127.0.0.1:${port}${sendPath}`
      result.authUrl = buildAuthorizeUrl({
        clientId,
        redirectUri: result.redirectUri,
        scopes,
        state: pkce.state,
        challenge: pkce.challenge,
        authorizeUrl,
      })
      resolveReady()
    })
  })

  timer = setTimeout(() => finish('error', { error: '授权超时，请重试' }), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  return {
    state: pkce.state,
    get result() { return result },
    done,
    async start() {
      await ready
      return result.authUrl
    },
    cancel(reason = '已取消') {
      finish('error', { error: reason })
    },
  }
}
