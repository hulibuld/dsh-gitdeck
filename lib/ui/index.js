window.__ModuleLoader__.load({
  id: 'dsh-gitdeck',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { ReactDOM = null }
    const NS = 'dsh-gitdeck'
    const h = React.createElement
    const VERIFY_STALE_MS = 5 * 60 * 1000
    const SCOPE_CHOICES = ['repo', 'workflow', 'gist', 'read:org']
    const THEME_VARS = [
      '--dsw-alias-border-l1',
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-bg-layer-2',
      '--dsw-alias-bg-overlay',
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
    ]
    const E = {
      status: '/dsh-gitdeck/status', start: '/dsh-gitdeck/oauth/start', cancel: '/dsh-gitdeck/oauth/cancel',
      verify: '/dsh-gitdeck/verify', pat: '/dsh-gitdeck/pat', publish: '/dsh-gitdeck/publish',
      disconnect: '/dsh-gitdeck/disconnect', history: '/dsh-gitdeck/history', settings: '/dsh-gitdeck/settings',
      client: '/dsh-gitdeck/client',
    }

    async function call(path, body) {
      const res = await fetch(path, body === undefined
        ? { credentials: 'same-origin', cache: 'no-store' }
        : { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`)
      return data
    }

    function readThemeVars() {
      if (typeof document === 'undefined' || typeof window?.getComputedStyle !== 'function') return undefined
      const host = document.querySelector?.('[data-theme], .dsw-app') || document.documentElement
      if (!host) return undefined
      const cs = window.getComputedStyle(host)
      const out = {}
      for (const name of THEME_VARS) {
        const val = cs.getPropertyValue(name)?.trim()
        if (val) out[name] = val
      }
      return Object.keys(out).length > 0 ? out : undefined
    }

    const listeners = new Set()
    let openId = null
    const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn) }
    const setOpen = (id, open) => { openId = open ? id : (openId === id ? null : openId); listeners.forEach((f) => f()) }
    const useOpen = (id) => React.useSyncExternalStore(subscribe, () => openId, () => null) === id

    const stListeners = new Set()
    let sharedSt = null
    const subscribeSt = (fn) => { stListeners.add(fn); return () => stListeners.delete(fn) }
    const setSharedSt = (next) => {
      sharedSt = typeof next === 'function' ? next(sharedSt) : next
      stListeners.forEach((f) => f())
    }
    const useSharedSt = () => React.useSyncExternalStore(subscribeSt, () => sharedSt, () => null)
    const fetchSharedSt = async () => { const d = await call(E.status); setSharedSt(d); return d }

    function Trigger(props) {
      const open = useOpen(props.sessionId)
      const st = useSharedSt()
      React.useEffect(() => { fetchSharedSt().catch(() => {}) }, [])
      return h('button', {
        type: 'button',
        className: `gd-trigger${open ? ' on' : ''}${st?.connected ? ' linked' : ''}`,
        title: st?.connected ? `@${st.login}${st.readOnly ? ' · 只读' : ''}` : 'GitDeck',
        onClick: () => setOpen(props.sessionId, !open),
      }, h('span', { className: 'gd-dot' }), h('span', { className: 'gd-trigger-t' }, st?.connected ? (st.login || 'Git') : 'Git'))
    }

    const TABS = [['connect', '连接'], ['publish', '发布'], ['settings', '设置'], ['history', '记录']]

    function Panel(props) {
      const open = useOpen(props.sessionId)
      const st = useSharedSt()
      const [tab, setTab] = React.useState('connect')
      const [err, setErr] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const verifyGenRef = React.useRef(0)
      const close = React.useCallback(() => setOpen(props.sessionId, false), [props.sessionId])
      const refresh = React.useCallback(async () => {
        try { return await fetchSharedSt() } catch (e) { setErr(e.message || String(e)); return null }
      }, [])

      React.useEffect(() => {
        if (!open) return
        const gen = ++verifyGenRef.current
        refresh().then((d) => {
          if (gen !== verifyGenRef.current || !d?.connected) return
          const lastAt = typeof d.lastVerifiedAt === 'string' ? Date.parse(d.lastVerifiedAt) : NaN
          if (!Number.isNaN(lastAt) && Date.now() - lastAt < VERIFY_STALE_MS) return
          call(E.verify, {}).then((v) => {
            if (gen !== verifyGenRef.current) return
            if (v?.invalidated) setErr(v.message || '登录已过期')
            refresh()
          }).catch(() => {})
        })
      }, [open, refresh])

      React.useEffect(() => {
        if (!open || typeof window?.addEventListener !== 'function') return undefined
        const onKey = (e) => { if (e.key === 'Escape') close() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, close])

      React.useEffect(() => {
        if (!open) return undefined
        const pending = st?.oauth?.status === 'pending'
        if (!st?.connected && !pending) return undefined
        const t = setInterval(refresh, pending ? 2000 : 30000)
        return () => clearInterval(t)
      }, [open, st?.connected, st?.oauth?.status, refresh])

      if (!open) return null
      const onConnected = () => { setErr(null); setNotice('已连接'); refresh() }
      const switchTab = (id) => { setTab(id); setErr(null); setNotice(null) }
      const modal = h('div', { className: 'gd-mask', style: readThemeVars(), onClick: (e) => e.target === e.currentTarget && close() },
        h('div', { className: 'gd-panel', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'gd-head' },
            h('span', { className: 'gd-title' }, 'GitDeck'),
            h('span', { className: 'gd-sub' }, st?.connected ? `@${st.login}` : '未连接'),
            h('button', { type: 'button', className: 'gd-x', onClick: close }, '\u00d7')),
          h('div', { className: 'gd-tabs' }, TABS.map(([id, label]) => h('button', {
            key: id, type: 'button', className: `gd-tab${tab === id ? ' on' : ''}`, onClick: () => switchTab(id),
          }, label))),
          err && h('div', { className: 'gd-error' }, String(err)),
          notice && h('div', { className: 'gd-notice' }, notice),
          h('div', { className: 'gd-body' },
            tab === 'connect' && h(Connect, { st, refresh, setErr, setNotice, onConnected }),
            tab === 'publish' && h(Publish, { st, setErr }),
            tab === 'settings' && h(Settings, { st, setSt: setSharedSt }),
            tab === 'history' && h(History))))

      if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
        try { return ReactDOM.createPortal(modal, document.body) } catch { return modal }
      }
      return modal
    }

    function Connect(props) {
      const { st, refresh, setErr, setNotice } = props
      const [busy, setBusy] = React.useState(false)
      const [verifying, setVerifying] = React.useState(false)
      const [authTab, setAuthTab] = React.useState('oauth')
      const [editCred, setEditCred] = React.useState(false)
      const [copied, setCopied] = React.useState(false)
      const [scopes, setScopes] = React.useState(['read:user', 'repo'])
      if (!st) return h('div', { className: 'gd-hint' }, '加载中…')
      const o = st.oauth || { status: 'idle' }
      const c = st.client || { clientId: st.clientId ?? null, source: null, canLoopback: false, canDevice: Boolean(st.clientId) }

      if (st.connected) {
        const doVerify = async () => {
          setVerifying(true); setErr(null); setNotice(null)
          try {
            const d = await call(E.verify, {})
            if (d.invalidated) setErr(d.message || '令牌已失效')
            else if (d.verified === false) setErr(d.message || '网络异常，已保留连接')
            else setNotice('验证通过')
            refresh()
          } catch (e) { setErr(e.message || String(e)) } finally { setVerifying(false) }
        }
        const doDisconnect = async () => {
          setErr(null); setNotice(null)
          try { await call(E.disconnect, {}); await refresh(); setNotice('已断开') }
          catch (e) { setErr(e.message || String(e)) }
        }
        return h('div', { className: 'gd-sec' },
          h('div', { className: 'gd-user' },
            st.avatarUrl && h('img', { className: 'gd-avatar', src: st.avatarUrl, alt: '' }),
            h('div', null,
              h('div', { className: 'gd-name' }, st.name || st.login || 'GitHub'),
              h('div', { className: 'gd-meta' }, `@${st.login} · ${st.kind === 'pat' ? 'Token' : 'OAuth'} · ${st.readOnly ? '只读' : '可写'}`))),
          st.scopes?.length > 0 && h('div', { className: 'gd-scopes' }, st.scopes.map((s) => h('span', { key: s, className: 'gd-scope' }, s))),
          h('div', { className: 'gd-row' },
            h('button', { type: 'button', className: 'gd-btn', disabled: verifying, onClick: doVerify }, verifying ? '验证中…' : '验证'),
            h('button', { type: 'button', className: 'gd-btn danger', onClick: doDisconnect }, '断开')))
      }

      const toggleScope = (sc) => setScopes((prev) => (prev.includes(sc) ? prev.filter((x) => x !== sc) : [...prev, sc]))
      const start = async (mode) => {
        setBusy(true); setErr(null); setNotice(null)
        try {
          const payload = { scopes }
          if (mode) payload.mode = mode
          const d = await call(E.start, payload)
          if (d.error) setErr(d.error)
          refresh()
        } catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      const cancel = async () => { try { await call(E.cancel, {}); refresh() } catch (e) { setErr(e.message) } }
      const copy = async () => {
        try { await navigator.clipboard.writeText(o.userCode); setCopied(true); setTimeout(() => setCopied(false), 1500) }
        catch { setErr('复制失败') }
      }

      if (o.status === 'pending' && o.mode === 'loopback') {
        return h('div', { className: 'gd-sec' },
          h('a', { className: 'gd-btn primary wide', href: o.authUrl, target: '_blank', rel: 'noopener' }, '打开 GitHub 授权'),
          h('div', { className: 'gd-row' },
            h('button', { type: 'button', className: 'gd-btn', onClick: () => start('device') }, '改用设备码'),
            h('button', { type: 'button', className: 'gd-btn', onClick: cancel }, '取消')))
      }
      if (o.status === 'pending' && o.mode === 'device') {
        return h('div', { className: 'gd-sec' },
          h('div', { className: 'gd-code-box' },
            h('div', { className: 'gd-code' }, o.userCode),
            h('div', { className: 'gd-row' },
              h('a', { className: 'gd-btn primary wide', href: o.verificationUri, target: '_blank', rel: 'noopener' }, '打开授权页'),
              h('button', { type: 'button', className: 'gd-btn', onClick: copy }, copied ? '已复制' : '复制'))),
          h('div', { className: 'gd-row' },
            c.canLoopback && h('button', { type: 'button', className: 'gd-btn', onClick: () => start('loopback') }, '回环登录'),
            h('button', { type: 'button', className: 'gd-btn', onClick: cancel }, '取消')))
      }
      if (o.status === 'error') {
        return h('div', { className: 'gd-sec' },
          h('div', { className: 'gd-error' }, o.error || '登录失败'),
          h('div', { className: 'gd-row' },
            h('button', { type: 'button', className: 'gd-btn primary wide', disabled: busy, onClick: () => start() }, busy ? '重试中…' : '重试'),
            h('button', { type: 'button', className: 'gd-btn', onClick: cancel }, '返回')))
      }

      return h('div', { className: 'gd-sec' },
        h('div', { className: 'gd-seg' },
          h('button', { type: 'button', className: `gd-seg-b${authTab === 'oauth' ? ' on' : ''}`, onClick: () => setAuthTab('oauth') }, 'OAuth'),
          h('button', { type: 'button', className: `gd-seg-b${authTab === 'pat' ? ' on' : ''}`, onClick: () => setAuthTab('pat') }, 'Token')),
        authTab === 'oauth' && h('div', { className: 'gd-stack' },
          c.canDevice && !editCred && h('div', { className: 'gd-stack' },
            h('div', { className: 'gd-scopes' }, SCOPE_CHOICES.map((sc) => h('label', { key: sc, className: 'gd-chip' },
              h('input', { type: 'checkbox', checked: scopes.includes(sc), onChange: () => toggleScope(sc) }), sc))),
            h('button', { type: 'button', className: 'gd-btn primary wide', disabled: busy, onClick: () => start() }, busy ? '连接中…' : '连接 GitHub'),
            h('div', { className: 'gd-row gd-between' },
              h('span', { className: 'gd-hint' }, `ID: ${c.clientId.slice(0, 8)}…${c.source ? ` (${c.source})` : ''}`),
              h('button', { type: 'button', className: 'gd-link', onClick: () => setEditCred(true) }, '更换'))),
          (!c.canDevice || editCred) && h(ClientForm, {
            hasSaved: c.source === 'saved',
            onSaved: () => { setEditCred(false); refresh() },
            onCancel: c.canDevice ? () => setEditCred(false) : null,
          })),
        authTab === 'pat' && h(PatForm, { onConnected: props.onConnected }))
    }

    function ClientForm(props) {
      const [id, setId] = React.useState('')
      const [secret, setSecret] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const submit = async () => {
        setBusy(true); setErr(null)
        try {
          const d = await call(E.client, { clientId: id.trim(), clientSecret: secret.trim() })
          if (d.error) { setErr(d.error); return }
          setId(''); setSecret('')
          if (props.onSaved) props.onSaved()
        } catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      const clearSaved = async () => {
        setBusy(true); setErr(null)
        try { await call(E.client, { clear: true }); if (props.onSaved) props.onSaved() }
        catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      return h('div', { className: 'gd-stack' },
        h('div', { className: 'gd-hint' }, '填自建 OAuth App 凭据（仅 Client ID 走设备流）。'),
        h('input', { className: 'gd-input mono', value: id, placeholder: 'Client ID', spellCheck: false, onChange: (e) => setId(e.target.value) }),
        h('input', { className: 'gd-input mono', type: 'password', autoComplete: 'off', value: secret, placeholder: 'Client Secret（可选）', spellCheck: false, onChange: (e) => setSecret(e.target.value) }),
        err && h('div', { className: 'gd-error' }, err),
        h('div', { className: 'gd-row' },
          h('button', { type: 'button', className: 'gd-btn primary wide', disabled: busy || !id.trim(), onClick: submit }, busy ? '保存中…' : '保存'),
          props.hasSaved && h('button', { type: 'button', className: 'gd-btn danger', disabled: busy, onClick: clearSaved }, '清除'),
          props.onCancel && h('button', { type: 'button', className: 'gd-btn', onClick: props.onCancel }, '取消')))
    }

    function PatForm(props) {
      const [tok, setTok] = React.useState('')
      const [show, setShow] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const submit = async () => {
        if (busy || !tok.trim()) return
        setBusy(true); setErr(null)
        try { const d = await call(E.pat, { token: tok.trim() }); if (d.error) { setErr(d.error); return } setTok(''); props.onConnected() }
        catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      return h('div', { className: 'gd-stack' },
        h('div', { className: 'gd-row' },
          h('input', {
            type: show ? 'text' : 'password', className: 'gd-input mono', autoComplete: 'off',
            value: tok, placeholder: 'ghp_… / github_pat_…', spellCheck: false,
            onChange: (e) => setTok(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submit() },
          }),
          h('button', { type: 'button', className: 'gd-btn', onClick: () => setShow((v) => !v) }, show ? '隐' : '显')),
        err && h('div', { className: 'gd-error' }, err),
        h('button', { type: 'button', className: 'gd-btn primary wide', disabled: busy || !tok.trim(), onClick: submit }, busy ? '验证中…' : '连接'))
    }

    function Publish(props) {
      const [dir, setDir] = React.useState('')
      const [repo, setRepo] = React.useState('')
      const [owner, setOwner] = React.useState('')
      const [priv, setPriv] = React.useState(true)
      const [branch, setBranch] = React.useState('main')
      const [busy, setBusy] = React.useState(false)
      const [res, setRes] = React.useState(null)
      const [err, setErr] = React.useState(null)
      if (!props.st?.connected) return h('div', { className: 'gd-hint' }, '请先连接 GitHub。')
      const run = async (dryRun) => {
        setBusy(true); setErr(null); setRes(null)
        try {
          const d = await call(E.publish, {
            dir: dir.trim(), repo: repo.trim(),
            owner: owner.trim() || undefined, private: priv, branch: branch.trim() || 'main', dryRun,
          })
          if (d.error) { setErr(d.error); props.setErr(d.error); return }
          setRes(d)
        } catch (e) { setErr(e.message || String(e)); props.setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      const notes = []
      if (res?.skipped) {
        const s = res.skipped
        if (s.symlinks > 0) notes.push(`软链 ${s.symlinks}`)
        if (s.names > 0) notes.push(`凭据 ${s.names}`)
        if (s.secrets > 0) notes.push(`密钥 ${s.secrets}`)
        if (s.ignored > 0) notes.push(`忽略 ${s.ignored}`)
      }
      return h('div', { className: 'gd-sec' },
        h('input', { className: 'gd-input', value: dir, placeholder: '本地绝对路径', spellCheck: false, onChange: (e) => setDir(e.target.value) }),
        h('input', { className: 'gd-input', value: repo, placeholder: '仓库名', spellCheck: false, onChange: (e) => setRepo(e.target.value) }),
        h('div', { className: 'gd-row' },
          h('input', { className: 'gd-input', value: owner, placeholder: '所有者（留空=本人）', spellCheck: false, onChange: (e) => setOwner(e.target.value) }),
          h('input', { className: 'gd-input short', value: branch, placeholder: 'main', spellCheck: false, onChange: (e) => setBranch(e.target.value) })),
        h('div', { className: 'gd-row gd-between' },
          h('label', { className: 'gd-check' }, h('input', { type: 'checkbox', checked: priv, onChange: (e) => setPriv(e.target.checked) }), '私有仓库'),
          h('span', { className: 'gd-hint' }, '≤2000 文件 · ≤8MB/单 · ≤40MB')),
        err && h('div', { className: 'gd-error' }, err),
        res && h('div', { className: 'gd-notice' },
          res.dryRun
            ? `预览：${res.files} 文件（二进制 ${res.binaryFiles ?? 0}）/ ${Math.round((res.totalBytes ?? 0) / 1024)}KB · 约 ${res.estimatedRequests ?? res.estimatedSeconds} 次请求`
            : `已发布 ${res.files} 文件 → ${res.url}（${res.branch} · ${String(res.commit).slice(0, 7)}）`,
          notes.length > 0 && h('div', { className: 'gd-dim' }, `跳过：${notes.join(' · ')}`)),
        h('div', { className: 'gd-row' },
          h('button', { type: 'button', className: 'gd-btn', disabled: busy || !dir.trim() || !repo.trim(), onClick: () => run(true) }, '预览'),
          h('button', { type: 'button', className: 'gd-btn primary wide', disabled: busy || !dir.trim() || !repo.trim(), onClick: () => run(false) }, busy ? '处理中…' : '发布')))
    }

    function Settings(props) {
      const ro = props.st?.readOnly === true
      const [saved, setSaved] = React.useState(false)
      const toggle = async () => {
        const next = !ro
        props.setSt((prev) => (prev ? { ...prev, readOnly: next } : prev))
        try {
          const d = await call(E.settings, { readOnly: next })
          props.setSt((prev) => (prev ? { ...prev, readOnly: d.readOnly === true } : prev))
          setSaved(true); setTimeout(() => setSaved(false), 1500)
        } catch {
          props.setSt((prev) => (prev ? { ...prev, readOnly: ro } : prev))
        }
      }
      return h('div', { className: 'gd-sec' },
        h('div', { className: 'gd-card row' },
          h('div', null,
            h('div', { className: 'gd-card-t' }, '只读模式'),
            h('div', { className: 'gd-card-b' }, '仅允许 GET，拦截写操作')),
          h('button', { type: 'button', className: `gd-toggle${ro ? ' on' : ''}`, 'aria-pressed': ro, onClick: toggle }, h('span', { className: 'gd-knob' }))),
        saved && h('div', { className: 'gd-notice' }, '已保存'))
    }

    function History() {
      const [calls, setCalls] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const load = React.useCallback(() => {
        setErr(null)
        call(E.history).then((d) => setCalls(Array.isArray(d.calls) ? d.calls : [])).catch((e) => setErr(e.message))
      }, [])
      React.useEffect(() => { load() }, [load])
      if (err) return h('div', { className: 'gd-error' }, err)
      if (calls === null) return h('div', { className: 'gd-hint' }, '加载中…')
      return h('div', { className: 'gd-sec' },
        h('div', { className: 'gd-row gd-between' },
          h('span', { className: 'gd-hint' }, calls.length === 0 ? '暂无调用记录' : `最近 ${calls.length} 条`),
          h('button', { type: 'button', className: 'gd-btn gd-sm', onClick: load }, '刷新')),
        calls.map((e, i) => h('div', { key: `${e.at || i}-${i}`, className: `gd-call-wrap${e.ok ? '' : ' bad'}`, title: e.error || undefined },
          h('div', { className: 'gd-call' },
            h('b', null, e.method), h('span', { className: 'gd-call-p' }, e.path), h('span', null, e.status), h('span', { className: 'gd-dim' }, `${e.ms}ms`)),
          !e.ok && e.error && h('div', { className: 'gd-call-err' }, e.error))))
    }

    const CSS = `
.gd-trigger,.gd-panel{--ac:#2ea043;--dg:#f85149;--bd:var(--dsw-alias-border-l1,rgba(127,127,127,.28));--bg:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));--fg:var(--dsw-alias-label-primary,#eee);--mut:var(--dsw-alias-label-secondary,#9aa)}
.gd-trigger{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 11px;border-radius:14px;border:1px solid var(--bd);background:transparent;color:var(--mut);font:inherit;font-size:12px;cursor:pointer;transition:.15s}
.gd-trigger:hover,.gd-trigger.on{color:var(--fg);border-color:var(--ac)}
.gd-dot{width:6px;height:6px;border-radius:50%;background:var(--bd)}
.gd-trigger.linked .gd-dot{background:var(--ac)}
.gd-trigger-t{max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gd-mask{position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px}
.gd-panel{box-sizing:border-box;width:410px;max-width:calc(100vw - 32px);max-height:min(84vh,640px);overflow:auto;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1,#1b1b1f));border:1px solid var(--bd);border-radius:14px;box-shadow:0 20px 50px rgba(0,0,0,.45);padding:14px 16px;color:var(--fg);font:13px/1.5 inherit;text-align:left}
.gd-head{display:flex;align-items:baseline;gap:8px;margin-bottom:10px}
.gd-title{font-size:14.5px;font-weight:650}
.gd-sub{color:var(--mut);font-size:12px}
.gd-x{margin-left:auto;border:0;background:none;color:var(--mut);font-size:18px;cursor:pointer}
.gd-tabs{display:flex;gap:2px;border-bottom:1px solid var(--bd);margin-bottom:12px}
.gd-tab{flex:1;border:0;background:none;color:var(--mut);font:inherit;font-size:12.5px;padding:7px 0;cursor:pointer;border-bottom:2px solid transparent}
.gd-tab.on{color:var(--fg);border-bottom-color:var(--ac);font-weight:600}
.gd-body,.gd-sec,.gd-stack{display:flex;flex-direction:column;gap:8px}
.gd-row{display:flex;gap:8px;align-items:center}
.gd-between{justify-content:space-between}
.gd-seg{display:flex;gap:4px;padding:3px;border-radius:9px;background:var(--bg)}
.gd-seg-b{flex:1;border:0;background:none;color:var(--mut);font:inherit;font-size:12px;padding:5px 0;border-radius:7px;cursor:pointer}
.gd-seg-b.on{background:var(--dsw-alias-bg-layer-1,#26262b);color:var(--fg);font-weight:600}
.gd-input{width:100%;box-sizing:border-box;padding:7px 10px;border-radius:8px;border:1px solid var(--bd);background:var(--bg);color:var(--fg);font:inherit;font-size:12.5px}
.gd-input:focus{outline:2px solid var(--ac);outline-offset:1px}
.gd-input.short{max-width:104px}
.gd-input.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px}
.gd-btn{display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--bd);background:var(--bg);color:var(--fg);font:inherit;font-size:12px;padding:7px 12px;border-radius:8px;cursor:pointer;text-decoration:none;white-space:nowrap}
.gd-btn.gd-sm{padding:3px 8px;font-size:11px}
.gd-btn:hover:not(:disabled){border-color:var(--ac)}
.gd-btn:disabled{opacity:.5;cursor:default}
.gd-btn.primary{background:var(--ac);border-color:var(--ac);color:#fff;font-weight:600}
.gd-btn.wide{width:100%;padding:8px 12px}
.gd-btn.danger{color:var(--dg);border-color:color-mix(in srgb,var(--dg) 45%,transparent);background:none}
.gd-link{border:0;background:none;color:var(--mut);font:inherit;font-size:11.5px;cursor:pointer;padding:0;text-decoration:underline}
.gd-link:hover{color:var(--fg)}
.gd-hint{color:var(--mut);font-size:11.5px}
.gd-error{color:var(--dg);font-size:12px;padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--dg) 12%,transparent)}
.gd-notice{color:var(--ac);font-size:12px;padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--ac) 13%,transparent)}
.gd-user{display:flex;align-items:center;gap:10px}
.gd-avatar{width:34px;height:34px;border-radius:9px}
.gd-name{font-weight:600}
.gd-meta{color:var(--mut);font-size:11.5px}
.gd-scopes{display:flex;flex-wrap:wrap;gap:5px}
.gd-scope,.gd-chip{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 7px;border-radius:14px;border:1px solid var(--bd);color:var(--mut)}
.gd-chip{cursor:pointer}
.gd-code-box{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:var(--bg);text-align:center}
.gd-code{font-family:ui-monospace,Menlo,monospace;font-size:22px;letter-spacing:4px;font-weight:700}
.gd-card{display:flex;flex-direction:column;gap:2px;padding:9px 11px;border-radius:9px;background:var(--bg)}
.gd-card.row{flex-direction:row;align-items:center;justify-content:space-between}
.gd-card-t{font-size:12.5px;font-weight:600}
.gd-card-b{font-size:11.5px;color:var(--mut)}
.gd-check{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--mut)}
.gd-toggle{width:38px;height:20px;border-radius:10px;border:1px solid var(--bd);background:none;position:relative;cursor:pointer;flex:none}
.gd-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--mut);transition:.15s}
.gd-toggle.on{border-color:var(--ac)}.gd-toggle.on .gd-knob{transform:translateX(18px);background:var(--ac)}
.gd-call-wrap{display:flex;flex-direction:column;gap:2px;padding:5px 8px;border-radius:7px;background:var(--bg)}
.gd-call-wrap.bad{color:var(--dg)}
.gd-call{display:grid;grid-template-columns:52px 1fr auto auto;gap:8px;font-family:ui-monospace,Menlo,monospace;font-size:11px}
.gd-call-p{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gd-dim{color:var(--mut)}
.gd-call-err{font-size:11px;opacity:.88;word-break:break-word}
`
    function apply(ctx) {
      ctx.effect(() => {
        const tag = document.createElement('style')
        tag.setAttribute('data-plugin', NS); tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.parentNode && tag.parentNode.removeChild(tag)
      }, `${NS}: styles`)
      ctx.slots.inject('conversation.input.left', () => ctx.slots.register(
        { name: 'conversation.input.left', id: 'gitdeck-trigger', order: 90, label: () => 'Git' },
        (props) => h(Trigger, props)))
      ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register(
        { name: 'conversation.input.overlay', id: 'gitdeck-panel', order: 25, label: () => 'GitDeck' },
        (props) => h(Panel, props)))
    }

    module.exports = { name: NS, inject: ['slots'], apply }
    return module.exports
  },
})
