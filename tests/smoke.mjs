/**
 * dsh-gitdeck — 冒烟测试。
 *
 * 不连网、不碰真实凭据：把 DSH_HOME 指到临时目录，用桩 ctx 走一遍装配流程，
 * 再逐项验证路径解析、只读拦截和接口错误分支。跑法：
 *
 *   node tests/smoke.mjs
 */
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const home = mkdtempSync(join(tmpdir(), 'gitdeck-test-'))
process.env.DSH_HOME = home

const { apply, name, resolveClient } = await import('../lib/host.js')
const { resolveUrl } = await import('../lib/github.js')
const { handleRequest } = await import('../lib/routes.js')
const { createTool } = await import('../lib/tool.js')
const store = await import('../lib/store.js')
const { newPkceAndState, buildAuthorizeUrl, createLoopbackLogin } = await import('../lib/oauth-loopback.js')
const { parseDohAnswer, parseDohRecord, dohResolve, clearDispatchers } = await import('../lib/net.js')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ✓ ${label}`)
}

// ── 1. 装配：两个注入面都挂上了 ──────────────────────────────────────────
console.log('装配')
{
  const calls = { routes: [], tools: [], prompts: [] }
  const ctx = {
    inject(deps, fn) {
      if (deps.includes('webServer')) {
        fn({
          webServer: {
            register(options) {
              calls.routes.push(options)
              return () => {}
            },
          },
          effect: (dispose) => dispose,
        })
        return
      }
      fn({
        tools: {
          register(tool) {
            calls.tools.push(tool)
          },
        },
        systemPrompt: {
          section(section) {
            calls.prompts.push(section)
          },
        },
      })
    },
  }

  check('插件名是 dsh-gitdeck', () => assert.equal(name, 'dsh-gitdeck'))
  apply(ctx, {})
  check('注册了一个 /dsh-gitdeck 前缀路由', () => {
    assert.equal(calls.routes.length, 1)
    assert.equal(calls.routes[0].path, '/dsh-gitdeck')
    assert.equal(calls.routes[0].kind, 'prefix')
  })
  check('注册了 gitdeck_github_api 工具（默认名，避免与其它插件冲突）', () => {
    assert.equal(calls.tools.length, 2)
    assert.equal(calls.tools[0].name, 'gitdeck_github_api')
  })
  check('注册了 gitdeck_publish 工具（整目录发布，模型可直接调用）', () => {
    const pub = calls.tools.find((t) => t.name === 'gitdeck_publish')
    assert.ok(pub !== undefined)
    const props = Object.keys(pub.parameters.properties)
    assert.ok(props.includes('dir'))
    assert.ok(props.includes('repo'))
    assert.ok(props.includes('dryRun'))
  })
  check('注入两段提示词', () => assert.equal(calls.prompts.length, 2))
  check('提示词段名跟随工具名', () => {
    const names = calls.prompts.map((p) => p.name)
    assert.ok(names.includes('tool:gitdeck_github_api'))
    assert.ok(names.includes('tool:gitdeck_publish'))
  })
}

// ── 1b. config.toolName 可覆盖默认工具名 ──────────────────────────────────
console.log('命名可配置')
{
  const calls = { tools: [], prompts: [] }
  const ctx = {
    inject(deps, fn) {
      if (deps.includes('webServer')) {
        fn({ webServer: { register() { return () => {} } }, effect: (d) => d })
        return
      }
      fn({
        tools: { register(tool) { calls.tools.push(tool) } },
        systemPrompt: { section(section) { calls.prompts.push(section) } },
      })
    },
  }
  apply(ctx, { toolName: 'my_github' })
  check('config.toolName 覆盖工具名与提示词段名', () => {
    assert.equal(calls.tools[0].name, 'my_github')
    assert.equal(calls.prompts[0].name, 'tool:my_github')
  })
}

// ── 2. 路径解析：查询串、中文、越界 ──────────────────────────────────────
console.log('路径解析')
check('允许查询串（保留 + 作空格的惯例）', () => {
  const url = resolveUrl('/search/issues?q=repo:a/b+is:open')
  assert.equal(url, 'https://api.github.com/search/issues?q=repo%3Aa%2Fb+is%3Aopen')
})
check('中文路径按段编码', () => {
  const url = resolveUrl('/repos/o/r/contents/测试资料/README.md')
  assert.ok(url.endsWith('/contents/%E6%B5%8B%E8%AF%95%E8%B5%84%E6%96%99/README.md'))
})
check('放行 compare/main...feature 范围语法', () => {
  const url = resolveUrl('/repos/o/r/compare/main...feature')
  assert.ok(url && url.endsWith('/compare/main...feature'))
})
check('拒绝 .. 与 %2e%2e 越界', () => {
  assert.equal(resolveUrl('/repos/../../etc/passwd'), null)
  assert.equal(resolveUrl('/repos/%2e%2e/secret'), null)
  assert.equal(resolveUrl('//evil.test/x'), null)
  assert.equal(resolveUrl('/repos/o/r#frag'), null)
})
check('拒绝不以 / 开头', () => assert.equal(resolveUrl('repos/a/b'), null))
check('拒绝反斜杠', () => assert.equal(resolveUrl('/a\\b'), null))
check('拒绝空路径', () => assert.equal(resolveUrl(''), null))

// ── 3. 接口：未连接时的状态与错误 ────────────────────────────────────────
console.log('接口')
// socketAddress 默认 127.0.0.1：老用例都按本机访问算，保持向后兼容。
function fakeRequest(method, url, body, headers = {}, socketAddress = '127.0.0.1') {
  const normalizedHeaders = { ...headers }
  const hasContentType = Object.keys(normalizedHeaders).some((k) => k.toLowerCase() === 'content-type')
  if (body !== undefined && !hasContentType) normalizedHeaders['content-type'] = 'application/json'
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  return Object.assign(
    (async function* () {
      for (const chunk of chunks) yield chunk
    })(),
    { method, url, headers: normalizedHeaders, socket: { remoteAddress: socketAddress } },
  )
}
async function fakeResponse() {
  const state = { status: 0, headers: {}, body: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers ?? {}
    },
    end(text) {
      state.body = text ?? ''
    },
  }
}

const statusResponse = await fakeResponse()
await handleRequest(fakeRequest('GET', '/dsh-gitdeck/status', undefined, { host: 'localhost:1' }), statusResponse)
check('未连接时 status 返回 connected=false', () => {
  assert.equal(statusResponse.state.status, 200)
  const payload = JSON.parse(statusResponse.state.body)
  assert.equal(payload.connected, false)
})

const notFound = await fakeResponse()
await handleRequest(fakeRequest('GET', '/dsh-gitdeck/nope', undefined, { host: 'localhost:1' }), notFound)
check('未知子路径 404', () => assert.equal(notFound.state.status, 404))

const badJson = await fakeResponse()
await handleRequest(fakeRequest('POST', '/dsh-gitdeck/pat', undefined, { host: 'localhost:1', origin: 'http://localhost:1' }), badJson)
check('缺 token 的 POST 返回 4xx', () => assert.ok(badJson.state.status >= 400 && badJson.state.status < 500))

// ── 4. 工具：只读拦截 + 未连接报错 ───────────────────────────────────────
console.log('工具')
{
  const tool = createTool({})
  // DSH 的工具约定是「返回结果对象」而不是抛异常，错误也走返回值。
  const write = () => tool.execute({ method: 'POST', path: '/user/repos', body: { name: 'x' } })

  check('未连接时状态是断开', () => {
    assert.equal(store.publicStatus().connected, false)
  })

  store.writeSettings({ readOnly: true })
  const blocked = await write()
  check('只读模式拦下写操作（403）', () => {
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, 403)
    assert.match(blocked.error, /只读/)
  })

  store.writeSettings({ readOnly: false })
  const noToken = await write()
  check('恢复可写后因未连接报 401', () => {
    assert.equal(noToken.ok, false)
    assert.equal(noToken.status, 401)
    assert.match(noToken.error, /连接/)
  })

  const badMethod = await tool.execute({ method: 'HEAD', path: '/user' })
  check('非法 method 被拒（400）', () => {
    assert.equal(badMethod.ok, false)
    assert.equal(badMethod.status, 400)
  })
}

// ── 5. 凭据解析（零内置托管 OAuth App）──────────────────────────────────
console.log('凭据解析')
check('config 覆盖 clientId/clientSecret 且 source=config', () => {
  const c = resolveClient({ clientId: 'cid', clientSecret: 'sec' })
  assert.equal(c.clientId, 'cid')
  assert.equal(c.clientSecret, 'sec')
  assert.equal(c.source, 'config')
})
check('未配置时返回空串且 source=null（无内置 OAuth App）', () => {
  const c = resolveClient({})
  assert.equal(c.clientId, '')
  assert.equal(c.clientSecret, '')
  assert.equal(c.source, null)
})

// ── 6. loopback PKCE 纯函数 ──────────────────────────────────────────────
console.log('loopback PKCE')
check('PKCE verifier/challenge/state 形状', () => {
  const p = newPkceAndState()
  assert.ok(p.verifier.length >= 43)
  assert.equal(p.challenge, createHash('sha256').update(p.verifier).digest('base64url'))
  assert.ok(p.state.length >= 16)
})
check('authorize URL 带 PKCE 参数', () => {
  const url = new URL(buildAuthorizeUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:123/callback', scopes: ['read:user', 'public_repo'], state: 's', challenge: 'c' }))
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), 'c')
  assert.equal(url.searchParams.get('client_id'), 'cid')
  assert.equal(url.searchParams.get('scope'), 'read:user public_repo')
  assert.equal(url.searchParams.get('state'), 's')
})

// ── 7. loopback 端到端（本地假 token 端点，不打外网）────────────────────
console.log('loopback 端到端')
await (async () => {
  const fakeFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'tok_abc', scope: 'read:user' }) })
  const login = createLoopbackLogin({ clientId: 'cid', clientSecret: 'sec', scopes: ['read:user'], fetchFn: fakeFetch, timeoutMs: 5000 })
  const authUrl = await login.start()
  check('authUrl 带 code_challenge', () => assert.ok(authUrl.includes('code_challenge=')))
  const res = await fetch(`${login.result.redirectUri}?code=good&state=${encodeURIComponent(login.state)}`)
  const outcome = await login.done
  check('回调正确时换到 token', () => {
    assert.equal(res.status, 200)
    assert.equal(outcome.status, 'done')
    assert.equal(outcome.token.access_token, 'tok_abc')
  })

  const login2 = createLoopbackLogin({ clientId: 'cid', clientSecret: 'sec', scopes: [], fetchFn: fakeFetch, timeoutMs: 5000 })
  await login2.start()
  const bad = await fetch(`${login2.result.redirectUri}?code=x&state=WRONG`)
  const outcome2 = await login2.done
  check('state 不匹配时拒绝', () => {
    assert.equal(bad.status, 400)
    assert.equal(outcome2.status, 'error')
  })
})()

// ── 8. DNS/DoH 解析与 TTL 缓存 ───────────────────────────────────────────
console.log('DNS/DoH')
check('parseDohAnswer 与 parseDohRecord（TTL 钳位 [30, 600]）', () => {
  assert.equal(parseDohAnswer({ Answer: [{ type: 5, data: 'x' }, { type: 1, data: '140.82.112.4' }] }), '140.82.112.4')
  assert.equal(parseDohAnswer({}), undefined)
  assert.deepEqual(parseDohRecord({ Answer: [{ type: 1, data: '1.2.3.4', TTL: 5 }] }), { ip: '1.2.3.4', ttl: 30 })
  assert.deepEqual(parseDohRecord({ Answer: [{ type: 1, data: '1.2.3.4', TTL: 9999 }] }), { ip: '1.2.3.4', ttl: 600 })
})
{
  const origFetch = globalThis.fetch
  let fetchHits = 0
  try {
    clearDispatchers()
    globalThis.fetch = async () => {
      fetchHits += 1
      return { ok: true, json: async () => ({ Answer: [{ type: 1, data: '140.82.112.4', TTL: 120 }] }) }
    }
    const ip1 = await dohResolve('api.github.com')
    const ip2 = await dohResolve('api.github.com')
    check('dohResolve 命中 TTL 缓存（同域名仅请求一次）', () => {
      assert.equal(ip1, '140.82.112.4')
      assert.equal(ip2, '140.82.112.4')
      assert.equal(fetchHits, 1)
    })

    clearDispatchers()
    fetchHits = 0
    globalThis.fetch = async () => { fetchHits += 1; return { ok: false } }
    const miss1 = await dohResolve('github.com')
    const miss2 = await dohResolve('github.com')
    check('dohResolve 失败不负缓存（二次请求仍重查）', () => {
      assert.equal(miss1, undefined)
      assert.equal(miss2, undefined)
      assert.equal(fetchHits, 2)
    })

    clearDispatchers()
    globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')))
    })
    const timedOut = await dohResolve('timeout.invalid', undefined, 25)
    check('dohResolve 超时自动 abort 并返回 undefined', () => {
      assert.equal(timedOut, undefined)
    })
  } finally {
    clearDispatchers()
    globalThis.fetch = origFetch
  }
}

// ── 9. 路由集成：POST /oauth/start、CSRF 校验、/client clear ──────────────
console.log('路由集成')
{
  const ctx2 = {
    inject(deps, fn) {
      if (deps.includes('webServer')) {
        fn({ webServer: { register() { return () => {} } }, effect: (d) => d })
        return
      }
      fn({ tools: { register() {} }, systemPrompt: { section() {} } })
    },
  }
  apply(ctx2, { clientId: 'cid', clientSecret: 'sec' })

  const getStartRes = await fakeResponse()
  await handleRequest(fakeRequest('GET', '/dsh-gitdeck/oauth/start', undefined, { host: '127.0.0.1:3080' }), getStartRes)
  check('GET /oauth/start 已禁用（返回 404，必须 POST）', () => {
    assert.equal(getStartRes.state.status, 404)
  })

  const badScopeRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/oauth/start', { scopes: ['bad scope!'] }, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }),
    badScopeRes,
  )
  check('POST /oauth/start 非法 scope 返回 400', () => {
    assert.equal(badScopeRes.state.status, 400)
  })

  const startRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/oauth/start', { mode: 'loopback', scopes: ['read:user', 'repo'] }, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }),
    startRes,
  )
  check('POST /oauth/start 走 loopback 并透传本次 scopes', () => {
    assert.equal(startRes.state.status, 200)
    const p = JSON.parse(startRes.state.body)
    assert.equal(p.mode, 'loopback')
    assert.ok(String(p.authUrl).includes('code_challenge='))
    assert.ok(String(p.authUrl).includes('scope=read%3Auser+repo'))
  })

  const stRes = await fakeResponse()
  await handleRequest(fakeRequest('GET', '/dsh-gitdeck/status', undefined, { host: '127.0.0.1:3080' }), stRes)
  check('/status 带 oauth 会话态且未污染默认 scopes', () => {
    const p = JSON.parse(stRes.state.body)
    assert.equal(p.oauth.status, 'pending')
    assert.equal(p.client.source, 'config')
    assert.deepEqual(p.client.defaultScopes, ['read:user', 'repo'])
  })

  const cancelRes = await fakeResponse()
  await handleRequest(fakeRequest('POST', '/dsh-gitdeck/oauth/cancel', undefined, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), cancelRes)
  check('/oauth/cancel 回到 idle', () => {
    const p = JSON.parse(cancelRes.state.body)
    assert.equal(p.status, 'idle')
  })

  const crossSiteRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/settings', { readOnly: true }, { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }),
    crossSiteRes,
  )
  check('Sec-Fetch-Site: cross-site → 403', () => assert.equal(crossSiteRes.state.status, 403))

  const badCtRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/settings', 'readOnly=1', { host: '127.0.0.1:3080', 'content-type': 'text/plain' }),
    badCtRes,
  )
  check('非 JSON Content-Type 写请求 → 415', () => assert.equal(badCtRes.state.status, 415))

  const saveClientRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/client', { clientId: 'Ov23liTest123456' }, { host: '127.0.0.1:3080' }),
    saveClientRes,
  )
  check('POST /client 保存 clientId 成功', () => {
    assert.equal(saveClientRes.state.status, 200)
    assert.equal(store.readAuth()?.clientId, 'Ov23liTest123456')
  })

  const clearClientRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/client', { clear: true }, { host: '127.0.0.1:3080' }),
    clearClientRes,
  )
  check('POST /client { clear: true } 清除已保存 clientId', () => {
    assert.equal(clearClientRes.state.status, 200)
    assert.equal(store.readAuth()?.clientId ?? '', '')
  })
}

// ── 10. 发布到 GitHub（混合内联 + 二进制/空文件 blob + 可执行权限 + 空仓 409 自举）──
console.log('发布/上传')
{
  const { publishProject, walkProject, classifyFile } = await import('../lib/publish.js')
  const srcDir = mkdtempSync(join(tmpdir(), 'gd-src-'))
  mkdirSync(join(srcDir, 'sub'))
  writeFileSync(join(srcDir, 'README.md'), '# hi 你好')
  writeFileSync(join(srcDir, 'sub', 'a.txt'), 'A')
  writeFileSync(join(srcDir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  writeFileSync(join(srcDir, 'empty1.txt'), '')
  writeFileSync(join(srcDir, 'empty2.txt'), '')
  writeFileSync(join(srcDir, 'run.sh'), '#!/bin/sh\necho ok\n')
  if (process.platform !== 'win32') chmodSync(join(srcDir, 'run.sh'), 0o755)
  mkdirSync(join(srcDir, 'node_modules'))
  writeFileSync(join(srcDir, 'node_modules', 'x.js'), 'skip')

  const picked = walkProject(srcDir)
  check('walkProject 收集文件并跳过 node_modules', () => {
    assert.deepEqual(picked.map((f) => f.path).sort(), ['README.md', 'empty1.txt', 'empty2.txt', 'logo.png', 'run.sh', 'sub/a.txt'])
  })
  check('classifyFile 正确区分 inline / empty / blob', () => {
    assert.equal(classifyFile(Buffer.from('# hi 你好')).kind, 'inline')
    assert.equal(classifyFile(Buffer.alloc(0)).kind, 'empty')
    assert.equal(classifyFile(Buffer.from([0x89, 0x50, 0x00])).kind, 'blob')
    assert.equal(classifyFile(Buffer.from([0xff, 0xfe])).kind, 'blob')
  })

  let createRepoBody = null
  const blobBodies = []
  const treeBodies = []
  const patchBodies = []
  let bootstrapPut = false
  const mockApi = async (method, path, body) => {
    if (method === 'GET' && path === '/user') return { status: 200, body: JSON.stringify({ login: 'octo' }) }
    if (method === 'GET' && path === '/repos/octo/demo') return { status: 404, body: '{}' }
    if (method === 'POST' && path === '/user/repos') {
      createRepoBody = body
      return { status: 201, body: JSON.stringify({ name: 'demo', default_branch: 'main' }) }
    }
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return { status: 409, body: JSON.stringify({ message: 'Git Repository is empty.' }) }
    if (method === 'PUT' && path.endsWith('/contents/.dsh-gitdeck-init')) {
      bootstrapPut = true
      return { status: 201, body: '{}' }
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      blobBodies.push(body)
      return { status: 201, body: JSON.stringify({ sha: `blob_${blobBodies.length}` }) }
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      treeBodies.push(body)
      return { status: 201, body: JSON.stringify({ sha: 'tree1' }) }
    }
    if (method === 'POST' && path.endsWith('/git/commits')) return { status: 201, body: JSON.stringify({ sha: 'commit1' }) }
    if (method === 'PATCH' && path.endsWith('/git/refs/heads/main')) {
      patchBodies.push(body)
      return { status: 200, body: '{}' }
    }
    return { status: 500, body: JSON.stringify({ message: 'unexpected ' + method + ' ' + path }) }
  }

  const preview = await publishProject({ dir: srcDir, repo: 'demo', apiFn: mockApi, dryRun: true })
  check('dryRun 返回私有默认、二进制数与估算请求数', () => {
    assert.equal(preview.dryRun, true)
    assert.equal(preview.willBePrivate, true)
    assert.equal(preview.binaryFiles, 1)
    assert.ok(preview.estimatedRequests >= 5)
  })

  const out = await publishProject({ dir: srcDir, repo: 'demo', apiFn: mockApi })
  check('publishProject 默认建私有仓 + 空仓 409 自举 + 混合上传', () => {
    assert.equal(out.owner, 'octo')
    assert.equal(out.files, 6)
    assert.equal(out.binaryFiles, 1)
    assert.equal(out.commit, 'commit1')
    assert.equal(createRepoBody.private, true)
    assert.equal(bootstrapPut, true)
    assert.equal(patchBodies.length, 1)
    assert.equal(patchBodies[0].force, true)
  })
  check('纯文本原文内联（非 base64），二进制与空文件走 git/blobs 且复用空 blob', () => {
    assert.equal(blobBodies.length, 2, '1 个二进制 + 1 个复用的空 blob')
    assert.equal(treeBodies.length, 1)
    assert.equal(treeBodies[0].base_tree, undefined, '空仓自举后不带 base_tree，避免残留占位文件')
    const byPath = Object.fromEntries(treeBodies[0].tree.map((e) => [e.path, e]))
    assert.equal(byPath['README.md'].content, '# hi 你好')
    assert.equal(byPath['README.md'].sha, undefined)
    assert.equal(byPath['logo.png'].content, undefined)
    assert.ok(byPath['logo.png'].sha)
    assert.equal(byPath['empty1.txt'].sha, byPath['empty2.txt'].sha)
    if (process.platform !== 'win32') {
      assert.equal(byPath['run.sh'].mode, '100755')
      assert.equal(byPath['README.md'].mode, '100644')
    }
  })
  rmSync(srcDir, { recursive: true, force: true })

  const pubRes = await fakeResponse()
  await handleRequest(fakeRequest('POST', '/dsh-gitdeck/publish', { dir: '/tmp', repo: 'x' }, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), pubRes)
  check('/publish 未连接时给错误', () => {
    const p = JSON.parse(pubRes.state.body)
    assert.equal(pubRes.state.status, 400)
    assert.ok(p.error)
  })
}

// ── 11. 写接口鉴权四条（routes.js）──────────────────────────────────────
console.log('写接口鉴权')
{
  const { configureRoutes } = await import('../lib/routes.js')
  // POST /settings 是写接口，要过 isAllowedRequest 的四条判断；body 留空，
  // 免得顺手改掉全局的只读设置污染后面的用例。
  const post = async (headers, socketAddress) => {
    const response = await fakeResponse()
    await handleRequest(
      fakeRequest('POST', '/dsh-gitdeck/settings', undefined, headers, socketAddress),
      response,
    )
    return response.state
  }

  const rebind = await post({ host: 'rebind.test:51947', origin: 'http://rebind.test:51947' })
  check('Host 不在信任名单（DNS rebinding）→ 403 并提示 allowedHosts', () => {
    assert.equal(rebind.status, 403)
    assert.match(JSON.parse(rebind.body).error, /allowedHosts/)
  })

  const nullOrigin = await post({ host: '127.0.0.1:3080', origin: 'null' })
  check('Origin: null → 403 跨域请求被拒绝', () => {
    assert.equal(nullOrigin.status, 403)
    assert.equal(JSON.parse(nullOrigin.body).error, '跨域请求被拒绝')
  })

  const noOrigin = await post({ host: '127.0.0.1:3080' })
  check('本机 Host 且不带 Origin（curl/命令行）→ 200', () => assert.equal(noOrigin.status, 200))

  const evilOrigin = await post({ host: '127.0.0.1:3080', origin: 'http://evil.test' })
  check('Origin 与 Host 不一致 → 403', () => assert.equal(evilOrigin.status, 403))

  const sameOrigin = await post({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' })
  check('Origin 与 Host 一致 → 200', () => assert.equal(sameOrigin.status, 200))

  configureRoutes({ allowedHosts: ['dsh.mydomain.com'] })
  const customHost = await post({ host: 'dsh.mydomain.com' })
  const otherHost = await post({ host: 'other.com' })
  check('allowedHosts 里的域名放行（200）', () => assert.equal(customHost.status, 200))
  check('allowedHosts 之外的域名仍然 403', () => assert.equal(otherHost.status, 403))

  configureRoutes({ allowedHosts: ['*'] })
  const wildcard = await post({ host: 'evil.test' })
  check('allowedHosts 里的 * 被过滤掉，evil.test 仍 403', () => {
    assert.equal(wildcard.status, 403)
    assert.match(JSON.parse(wildcard.body).error, /allowedHosts/)
  })

  configureRoutes({})
  const remoteNoList = await post({ host: '127.0.0.1:3080' }, '203.0.113.9')
  check('非回环 remoteAddress 且 allowedHosts 为空 → 403', () => {
    assert.equal(remoteNoList.status, 403)
    assert.equal(JSON.parse(remoteNoList.body).error, '跨域请求被拒绝')
  })

  configureRoutes({ allowedHosts: ['dsh.mydomain.com'] })
  const remoteWithList = await post({ host: 'dsh.mydomain.com' }, '203.0.113.9')
  check('非回环 remoteAddress 但 allowedHosts 有值（反代场景）→ 200', () => {
    assert.equal(remoteWithList.status, 200)
  })

  configureRoutes({})
}
// 复位后再确认一次：真正的断言放这里更直白。
{
  const resetRes = await fakeResponse()
  await handleRequest(
    fakeRequest('POST', '/dsh-gitdeck/settings', undefined, { host: 'dsh.mydomain.com' }),
    resetRes,
  )
  check('复位后 dsh.mydomain.com 回到 403', () => assert.equal(resetRes.state.status, 403))
}

// ── 12. 发布准入：目录遍历四件套（publish.js）──────────────────────────
console.log('发布准入')
{
  const MAX_FILES_PKG = await import('../lib/publish.js')
  const { walkProjectDetailed, isBlockedName, detectSecret, readIgnoreRules, isIgnoredByRules } = MAX_FILES_PKG

  const linkDir = mkdtempSync(join(tmpdir(), 'gd-link-'))
  writeFileSync(join(linkDir, 'real.txt'), 'ok')
  symlinkSync(linkDir, join(linkDir, 'loop'))
  const linkWalk = walkProjectDetailed(linkDir)
  check('符号链接一律不跟随（skipped.symlinks=1 且不在清单里）', () => {
    assert.equal(linkWalk.skipped.symlinks, 1)
    assert.deepEqual(linkWalk.files.map((f) => f.path), ['real.txt'])
  })
  rmSync(linkDir, { recursive: true, force: true })

  const nameDir = mkdtempSync(join(tmpdir(), 'gd-name-'))
  for (const name of ['id_rsa', '.env', '.env.local', 'server.pem', 'id_rsa.pub']) {
    writeFileSync(join(nameDir, name), 'x')
  }
  const nameWalk = walkProjectDetailed(nameDir)
  check('凭据文件名被跳过，公钥放行', () => {
    assert.equal(nameWalk.skipped.names, 4)
    assert.deepEqual(nameWalk.files.map((f) => f.path), ['id_rsa.pub'])
  })
  check('isBlockedName 单测：.env.production 也挡', () => {
    assert.equal(isBlockedName('.env.production'), true)
    assert.equal(isBlockedName('id_ed25519'), true)
    assert.equal(isBlockedName('id_ed25519.pub'), false)
  })
  rmSync(nameDir, { recursive: true, force: true })

  const secretDir = mkdtempSync(join(tmpdir(), 'gd-secret-'))
  writeFileSync(join(secretDir, 'config.txt'), `token = ghp_${'a'.repeat(36)}`)
  const secretWalk = walkProjectDetailed(secretDir)
  check('内容扫描命中 ghp_ 前缀 → 跳过并计数', () => {
    assert.equal(secretWalk.skipped.secrets, 1)
    assert.equal(secretWalk.files.length, 0)
  })
  check('detectSecret 对普通文本返回 null', () => assert.equal(detectSecret(Buffer.from('hello world')), null))
  writeFileSync(join(secretDir, 'plain.txt'), 'nothing sensitive here')
  const plainWalk = walkProjectDetailed(secretDir)
  check('同一目录里不含凭据的普通文件照常收录', () => {
    assert.deepEqual(plainWalk.files.map((f) => f.path), ['plain.txt'])
    assert.equal(plainWalk.skipped.secrets, 1)
  })
  rmSync(secretDir, { recursive: true, force: true })

  // 上限跟着「内容内联」改过：不再是 450（那是 blob 逐个建的时代的限流数字），
  // 现在守的是「一次发布别久到像卡死」。测试从 MAX_FILES 推导，不写死数字，
  // 免得下次调上限又得改测试。
  const manyDir = mkdtempSync(join(tmpdir(), 'gd-many-'))
  for (let i = 0; i <= 2000; i += 1) writeFileSync(join(manyDir, `f${i}.txt`), '')
  let manyError = null
  try { walkProjectDetailed(manyDir) } catch (error) { manyError = error }
  check('文件数超限在读取内容之前就抛错，且报出真实数字与上限', () => {
    assert.ok(manyError instanceof Error)
    const { MAX_FILES } = MAX_FILES_PKG
    assert.equal(manyError.code, 'TOO_MANY_FILES')
    assert.equal(manyError.limit, MAX_FILES)
    assert.equal(manyError.count, MAX_FILES + 1)
    assert.match(manyError.message, new RegExp(String(MAX_FILES)))
  })
  rmSync(manyDir, { recursive: true, force: true })

  const ignoreDir = mkdtempSync(join(tmpdir(), 'gd-ignore-'))
  writeFileSync(join(ignoreDir, '.gitignore'), 'node_modules/\nsecret.txt\n*.log\n')
  writeFileSync(join(ignoreDir, 'keep.txt'), 'k')
  writeFileSync(join(ignoreDir, 'secret.txt'), 's')
  writeFileSync(join(ignoreDir, 'debug.log'), 'l')
  mkdirSync(join(ignoreDir, 'node_modules'))
  writeFileSync(join(ignoreDir, 'node_modules', 'x.js'), 'skip')
  const rules = readIgnoreRules(ignoreDir)
  check('readIgnoreRules 认三条规则（目录 / 精确文件名 / 通配）', () => {
    assert.equal(rules.length, 3)
    assert.deepEqual(rules.map((r) => [r.pattern, r.dirOnly, r.hasWildcard]), [
      ['node_modules', true, false],
      ['secret.txt', false, false],
      ['*.log', false, true],
    ])
  })
  check('isIgnoredByRules：目录规则管住目录本身', () => {
    assert.equal(isIgnoredByRules('node_modules', true, rules), true)
    assert.equal(isIgnoredByRules('secret.txt', false, rules), true)
    assert.equal(isIgnoredByRules('debug.log', false, rules), true)
    assert.equal(isIgnoredByRules('keep.txt', false, rules), false)
  })
  const ignoreWalk = walkProjectDetailed(ignoreDir)
  check('.gitignore 生效：只留下 keep.txt（.gitignore 本身照常上传）', () => {
    assert.deepEqual(ignoreWalk.files.map((f) => f.path).sort(), ['.gitignore', 'keep.txt'])
    // node_modules 先被内置 SKIP_DIRS 挡掉，不走 ignored 计数。
    assert.equal(ignoreWalk.skipped.ignored, 2)
  })
  rmSync(ignoreDir, { recursive: true, force: true })
}

// ── 13. 发布流程：读不到父提交必须中止（P0 防清空仓库）──────────────────
console.log('发布中止')
{
  const { publishProject } = await import('../lib/publish.js')
  const srcDir = mkdtempSync(join(tmpdir(), 'gd-abor-'))
  writeFileSync(join(srcDir, 'a.txt'), 'A')

  const makeApi = (overrides) => {
    const calls = []
    const apiFn = async (method, path) => {
      calls.push(`${method} ${path}`)
      if (method === 'GET' && path === '/user') return { status: 200, body: JSON.stringify({ login: 'octo' }) }
      if (method === 'GET' && path === '/repos/octo/demo') return { status: 200, body: '{}' }
      const override = overrides(method, path)
      if (override !== undefined) return override
      return { status: 500, body: JSON.stringify({ message: `unexpected ${method} ${path}` }) }
    }
    return { apiFn, calls }
  }

  const commit500 = makeApi((method, path) => {
    if (method === 'GET' && path === '/repos/octo/demo/git/ref/heads/main') {
      return { status: 200, body: JSON.stringify({ object: { sha: 'parentsha' } }) }
    }
    if (method === 'GET' && path === '/repos/octo/demo/git/commits/parentsha') return { status: 500, body: '{}' }
    return undefined
  })
  let commitErr = null
  try { await publishProject({ dir: srcDir, repo: 'demo', apiFn: commit500.apiFn }) } catch (error) { commitErr = error }
  check('父提交读不到（500）→ 抛错', () => {
    assert.ok(commitErr instanceof Error)
    assert.match(commitErr.message, /父提交/)
  })
  check('且一条 POST /git/trees 都没发出去（不会清空远端）', () => {
    assert.equal(commit500.calls.filter((c) => c.startsWith('POST ') && c.includes('/git/trees')).length, 0)
    assert.equal(commit500.calls.filter((c) => c.startsWith('POST ')).length, 0)
  })

  const ref500 = makeApi((method, path) => {
    if (method === 'GET' && path === '/repos/octo/demo/git/ref/heads/main') return { status: 500, body: '{}' }
    return undefined
  })
  let refErr = null
  try { await publishProject({ dir: srcDir, repo: 'demo', apiFn: ref500.apiFn }) } catch (error) { refErr = error }
  check('分支状态读不到（500，不是 404）→ 抛错不继续', () => {
    assert.ok(refErr instanceof Error)
    assert.match(refErr.message, /读不到分支/)
    assert.equal(ref500.calls.filter((c) => c.startsWith('POST ')).length, 0)
  })

  const orgApi = makeApi((method, path) => {
    if (method === 'GET' && path === '/orgs/someoneelse') return { status: 404, body: '{}' }
    return undefined
  })
  let orgErr = null
  try { await publishProject({ dir: srcDir, repo: 'demo', owner: 'someoneelse', apiFn: orgApi.apiFn }) } catch (error) { orgErr = error }
  check('owner 填别人且 /orgs 404 → 报「不是你的账号」', () => {
    assert.ok(orgErr instanceof Error)
    assert.match(orgErr.message, /不是你的账号/)
  })
  rmSync(srcDir, { recursive: true, force: true })
}

// ── 14. token 续期（auth.js）────────────────────────────────────────────
console.log('token 续期')
{
  const auth = await import('../lib/auth.js')

  auth.configureAuth({ clientId: 'cid_abc', clientSecret: '' })
  const write = (patch) => store.writeAuth({
    kind: 'oauth',
    token: 'tok_old',
    login: 'octo',
    clientId: '',
    clientSecret: '',
    ...patch,
  })

  check('needsRefresh：1 小时后到期 → false', () => {
    assert.equal(auth.needsRefresh({ refreshToken: 'rt', expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() }), false)
  })
  check('needsRefresh：5 分钟后到期 → true', () => {
    assert.equal(auth.needsRefresh({ refreshToken: 'rt', expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString() }), true)
  })
  check('needsRefresh：没有 refreshToken → 永远 false', () => {
    assert.equal(auth.needsRefresh({ expiresAt: new Date(Date.now() - 1000).toISOString() }), false)
    assert.equal(auth.needsRefresh(null), false)
  })

  // ghFetch 内部用全局 fetch，替换 globalThis.fetch 就能拦下 token 端点，全程零外网。
  const realFetch = globalThis.fetch
  const seen = []
  const stubFetch = (payload, status = 200) => async (url, init) => {
    seen.push({ url: String(url), body: init?.body ?? '' })
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
      headers: { get: () => null },
    }
  }

  try {
    write({ refreshToken: 'rt_1', expiresAt: new Date(Date.now() + 60 * 1000).toISOString() })
    globalThis.fetch = stubFetch({ access_token: 'tok_new', refresh_token: 'rt_2', expires_in: 28800 })
    const renewed = await auth.refreshIfNeeded()
    check('快到期的令牌会被续期，并把新值落盘', () => {
      assert.equal(renewed, 'tok_new')
      assert.equal(store.readAuth().token, 'tok_new')
      assert.equal(store.readAuth().refreshToken, 'rt_2')
    })
    check('续期请求带 grant_type=refresh_token 与 client_id，secret 为空时不带', () => {
      assert.equal(seen.length, 1)
      assert.ok(seen[0].url.includes('/login/oauth/access_token'))
      assert.ok(seen[0].body.includes('grant_type=refresh_token'))
      assert.ok(seen[0].body.includes('refresh_token=rt_1'))
      assert.ok(seen[0].body.includes('client_id=cid_abc'))
      assert.ok(!seen[0].body.includes('client_secret'))
    })

    write({ refreshToken: 'rt_bad', expiresAt: new Date(Date.now() + 60 * 1000).toISOString() })
    seen.length = 0
    globalThis.fetch = stubFetch({ error: 'bad_refresh_token' }, 400)
    const stillOld = await auth.refreshIfNeeded()
    check('续期被拒（bad_refresh_token）→ 退回旧 token，不清凭据', () => {
      assert.equal(stillOld, 'tok_old')
      assert.equal(store.readAuth().token, 'tok_old')
    })

    write({ expiresAt: new Date(Date.now() - 1000).toISOString() })
    seen.length = 0
    globalThis.fetch = stubFetch({ access_token: 'never_used' })
    const longLived = await auth.refreshIfNeeded()
    check('长命 token（无 refreshToken）→ 原样返回且不发请求', () => {
      assert.equal(longLived, 'tok_old')
      assert.equal(seen.length, 0)
    })

    // verifyStoredToken 并发去重（single-flight）
    write({ token: 'tok_verify_ok', refreshToken: '' })
    seen.length = 0
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: init?.body ?? '' })
      await new Promise((r) => setTimeout(r, 20))
      return {
        ok: true,
        status: 200,
        json: async () => ({ login: 'octo', name: 'Octo' }),
        text: async () => JSON.stringify({ login: 'octo', name: 'Octo' }),
        headers: { get: () => 'read:user, repo' },
      }
    }
    const [v1, v2] = await Promise.all([auth.verifyStoredToken(), auth.verifyStoredToken()])
    check('verifyStoredToken 并发调用复用同一请求（single-flight）', () => {
      assert.equal(v1.verified, true)
      assert.equal(v2.verified, true)
      assert.equal(seen.length, 1)
    })

    store.writeAuth(null)
    check('writeAuth(null) 删除凭据文件', () => {
      assert.equal(existsSync(store.resolveAuthPath()), false)
    })
  } finally {
    globalThis.fetch = realFetch
  }
}

// ── 15. loopback 回调双路径（oauth-loopback.js）──────────────────────────
console.log('回调双路径')
{
  const { CALLBACK_PATHS, createLoopbackLogin } = await import('../lib/oauth-loopback.js')
  check('CALLBACK_PATHS 同时收 / 和 /callback', () => {
    assert.equal(CALLBACK_PATHS.has('/'), true)
    assert.equal(CALLBACK_PATHS.has('/callback'), true)
  })

  const noopFetch = async () => ({ ok: false, status: 500, text: async () => '', json: async () => null })
  const root = createLoopbackLogin({ clientId: 'cid', clientSecret: '', scopes: [], fetchFn: noopFetch, callbackPath: '/', timeoutMs: 1000 })
  await root.start()
  check('callbackPath="/" → redirectUri 以 127.0.0.1:PORT/ 结尾', () => {
    assert.match(root.result.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.ok(!root.result.authUrl.includes('%2Fcallback'))
  })
  root.cancel('测试结束')

  const dflt = createLoopbackLogin({ clientId: 'cid', clientSecret: '', scopes: [], fetchFn: noopFetch, timeoutMs: 1000 })
  await dflt.start()
  check('默认 callbackPath → redirectUri 含 /callback', () => {
    assert.match(dflt.result.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  })
  dflt.cancel('测试结束')
}

// ── 16. undici 缺失时抛错（net.js）─────────────────────────────────────
console.log('undici 缺失')
{
  // 项目自带 node_modules/undici，所以「缺 undici」没法在原地构造。把 net.js 单独
  // 复制到临时目录（只改副本，不碰 lib/）再用子进程跑，裸标识符 undici 就解析不到了。
  const { cpSync } = await import('node:fs')
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const here = fileURLToPath(new URL('..', import.meta.url))
  const sandbox = mkdtempSync(join(tmpdir(), 'gd-noundici-'))
  mkdirSync(join(sandbox, 'lib'))
  writeFileSync(join(sandbox, 'package.json'), JSON.stringify({ type: 'module' }))
  cpSync(join(here, 'lib', 'net.js'), join(sandbox, 'lib', 'net.js'))

  const probe = `
    const { dispatcherFor } = await import('./lib/net.js')
    const out = {}
    try { await dispatcherFor('api.github.com', { proxy: 'http://127.0.0.1:7890' }) ; out.proxy = 'ok' }
    catch (e) { out.proxy = e.message }
    try { out.pinned = (await dispatcherFor('api.github.com', { hosts: { 'api.github.com': '140.82.112.4' } })) === undefined ? 'undefined' : 'dispatcher' }
    catch (e) { out.pinned = e.message }
    try { out.plain = (await dispatcherFor('api.github.com', {})) === undefined ? 'undefined' : 'dispatcher' }
    catch (e) { out.plain = e.message }
    console.log(JSON.stringify(out))
  `
  let out = null
  try {
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: sandbox,
      encoding: 'utf8',
      env: { ...process.env, HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '', NO_PROXY: '' },
    })
    out = JSON.parse(raw.trim().split('\n').pop())
  } catch (error) {
    out = { crash: String(error.stderr ?? error.message) }
  }

  check('找不到 undici 且配了代理 → 抛错并点名 undici', () => {
    assert.equal(out.crash, undefined)
    assert.match(out.proxy, /没有 undici/)
  })
  check('找不到 undici 且钉了 IP → 同样抛错（不退化成静默直连）', () => {
    assert.match(out.pinned, /没有 undici/)
  })
  check('找不到 undici 但只用到系统根证书 → 静默返回 undefined，不拦请求', () => {
    assert.equal(out.plain, 'undefined')
  })
  rmSync(sandbox, { recursive: true, force: true })
}

// ghFetch 会经 dispatcherFor 把系统根证书落成 .github-ca-cache.pem，位置在包根目录。
// 测试跑完清掉，别在源码树里留文件（中途断言失败也照清）。
const caCachePath = join(fileURLToPath(new URL('..', import.meta.url)), '.github-ca-cache.pem')
process.on('exit', () => { try { rmSync(caCachePath, { force: true }) } catch { /* 尽力而为 */ } })
rmSync(caCachePath, { force: true })

rmSync(home, { recursive: true, force: true })
console.log(`\n全过：${passed} 项`)

// ── 14b. 内容内联的两条关键路径：增量 base_tree 与按字节分批链式拼接 ──────
console.log('内联 tree 的增量与分批')
{
  const { publishProject, chunkByBytes, MAX_TREE_BODY_BYTES } = await import('../lib/publish.js')

  // 分支已存在：必须带 base_tree，且 PATCH 严禁 force: true。
  const incDir = mkdtempSync(join(tmpdir(), 'gd-inc-'))
  writeFileSync(join(incDir, 'only.txt'), 'x')
  const incTrees = []
  let incPatchBody = null
  const incApi = async (method, path, body) => {
    if (method === 'GET' && path === '/user') return { status: 200, body: JSON.stringify({ login: 'octo' }) }
    if (method === 'GET' && path === '/repos/octo/demo') return { status: 200, body: '{}' }
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      return { status: 200, body: JSON.stringify({ object: { sha: 'parent1' } }) }
    }
    if (method === 'GET' && path.includes('/git/commits/parent1')) {
      return { status: 200, body: JSON.stringify({ tree: { sha: 'parenttree' } }) }
    }
    if (method === 'POST' && path.endsWith('/git/trees')) { incTrees.push(body); return { status: 201, body: JSON.stringify({ sha: 'newtree' }) } }
    if (method === 'POST' && path.endsWith('/git/commits')) return { status: 201, body: JSON.stringify({ sha: 'c2' }) }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) { incPatchBody = body; return { status: 200, body: '{}' } }
    return { status: 500, body: JSON.stringify({ message: 'unexpected ' + method + ' ' + path }) }
  }
  await publishProject({ dir: incDir, repo: 'demo', apiFn: incApi })
  check('分支已存在时 tree 带 base_tree=父树且 PATCH 不带 force', () => {
    assert.equal(incTrees.length, 1)
    assert.equal(incTrees[0].base_tree, 'parenttree')
    assert.equal(incPatchBody.force, undefined)
  })
  rmSync(incDir, { recursive: true, force: true })

  // 按真实 JSON 字节分批：8 个 900KB 纯文本文件（<=1MB 保持 inline，总计 ~7.2MB > 6MB）
  const bigDir = mkdtempSync(join(tmpdir(), 'gd-big-'))
  for (let i = 0; i < 8; i += 1) {
    writeFileSync(join(bigDir, `big${i}.txt`), 'A'.repeat(900 * 1024))
  }
  const bigTrees = []
  let commitCount = 0
  let refCount = 0
  const bigApi = async (method, path, body) => {
    if (method === 'GET' && path === '/user') return { status: 200, body: JSON.stringify({ login: 'octo' }) }
    if (method === 'GET' && path === '/repos/octo/demo') return { status: 404, body: '{}' }
    if (method === 'POST' && path === '/user/repos') return { status: 201, body: '{}' }
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return { status: 404, body: '{}' }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      bigTrees.push(body)
      return { status: 201, body: JSON.stringify({ sha: `t${bigTrees.length}` }) }
    }
    if (method === 'POST' && path.endsWith('/git/commits')) { commitCount += 1; return { status: 201, body: JSON.stringify({ sha: 'cc' }) } }
    if (method === 'POST' && path.endsWith('/git/refs')) { refCount += 1; return { status: 201, body: '{}' } }
    return { status: 500, body: JSON.stringify({ message: 'unexpected ' + method + ' ' + path }) }
  }
  const bigOut = await publishProject({ dir: bigDir, repo: 'demo', apiFn: bigApi })
  check('超预算的目录按真实 JSON 字节切成多批 tree 请求', () => {
    assert.ok(bigTrees.length >= 2, `实际 ${bigTrees.length} 批`)
    assert.equal(bigOut.files, 8)
  })
  check('分批用 base_tree 链起来：第二批接第一批的 tree sha', () => {
    assert.equal(bigTrees[0].base_tree, undefined)
    assert.equal(bigTrees[1].base_tree, 't1')
    if (bigTrees.length > 2) assert.equal(bigTrees[2].base_tree, 't2')
  })
  check('分批只建一个 commit、只更新一次分支引用', () => {
    assert.equal(commitCount, 1)
    assert.equal(refCount, 1)
  })
  check('chunkByBytes 精确计算 JSON UTF-8 字节且不丢单条超大项', () => {
    const fake = [{ path: 'a', mode: '100644', type: 'blob', content: 'A'.repeat(MAX_TREE_BODY_BYTES) }]
    assert.equal(chunkByBytes(fake, MAX_TREE_BODY_BYTES).length, 1, '单个超大文件仍然单独成批，不丢')
    assert.equal(chunkByBytes([], 100).length, 0)
  })
  rmSync(bigDir, { recursive: true, force: true })
}
