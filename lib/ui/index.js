window.__ModuleLoader__.load({
  id: 'dsh-gitdeck',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const NS = 'dsh-gitdeck'
    const GUIDE_KEY = 'dsh-gitdeck:guide-seen'
    const h = React.createElement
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

    // 面板开合 + 共享连接状态（按钮与面板实时同步）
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

    const guideSeen = () => { try { return localStorage.getItem(GUIDE_KEY) === '1' } catch { return false } }
    const markGuide = () => { try { localStorage.setItem(GUIDE_KEY, '1') } catch { /* ignore */ } }

    const Section = ({ title, children }) => h('div', { className: 'gd-sec' },
      title && h('div', { className: 'gd-sec-t' }, title), children)

    function Trigger(props) {
      const open = useOpen(props.sessionId)
      const st = useSharedSt()
      React.useEffect(() => { fetchSharedSt().catch(() => {}) }, [])
      return h('button', {
        type: 'button',
        className: `gd-trigger${open ? ' on' : ''}${st?.connected ? ' linked' : ''}`,
        title: st?.connected ? `已连接 @${st.login}${st.readOnly ? '（只读）' : ''}` : '连接 GitHub',
        onClick: () => setOpen(props.sessionId, !open),
      }, h('span', { className: 'gd-dot' }), h('span', { className: 'gd-trigger-t' }, st?.connected ? (st.login || 'Git') : 'Git'))
    }

    const TABS = [['connect', '连接'], ['publish', '发布'], ['guide', '指南'], ['settings', '设置'], ['history', '记录']]

    function Panel(props) {
      const open = useOpen(props.sessionId)
      const st = useSharedSt()
      const [tab, setTab] = React.useState('connect')
      const [err, setErr] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const close = React.useCallback(() => setOpen(props.sessionId, false), [props.sessionId])
      const refresh = React.useCallback(async () => {
        try { await fetchSharedSt() } catch (e) { setErr(e.message || String(e)) }
      }, [])
      React.useEffect(() => { if (open) refresh() }, [open, refresh])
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
      const onConnected = () => { setErr(null); setNotice('已连接'); refresh().then(() => { if (!guideSeen()) { markGuide(); setTab('guide') } }) }
      const switchTab = (id) => { setTab(id); setErr(null); setNotice(null) }
      return h('div', { className: 'gd-mask', onClick: (e) => e.target === e.currentTarget && close() },
        h('div', { className: 'gd-panel', onClick: (e) => e.stopPropagation() },
          h('div', { className: 'gd-head' },
            h('span', { className: 'gd-title' }, 'Git 操作台'),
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
            tab === 'guide' && h(Guide),
            tab === 'settings' && h(Settings, { st, setSt: setSharedSt }),
            tab === 'history' && h(History))))
    }

    function Connect(props) {
      const { st, refresh, setErr, setNotice } = props
      const [busy, setBusy] = React.useState(false)
      const [verifying, setVerifying] = React.useState(false)
      const [adv, setAdv] = React.useState(false)
      const [copied, setCopied] = React.useState(false)
      if (!st) return h('div', { className: 'gd-hint' }, '读取状态…')
      const o = st.oauth || { status: 'idle' }

      if (st.connected) {
        const doVerify = async () => {
          setVerifying(true); setErr(null); setNotice(null)
          try {
            const d = await call(E.verify, {})
            if (d.invalidated) { setErr(d.message || '令牌已失效，请重新连接') }
            else if (d.verified === false) { setErr(d.message || '暂时连不上 GitHub，已保留当前连接') }
            else { setNotice('令牌验证通过') }
            refresh()
          } catch (e) { setErr(e.message || String(e)) } finally { setVerifying(false) }
        }
        const doDisconnect = async () => {
          setErr(null); setNotice(null)
          try { await call(E.disconnect, {}); await refresh(); setNotice('已断开连接') }
          catch (e) { setErr(e.message || String(e)) }
        }
        return h(Section, { title: '账号' },
          h('div', { className: 'gd-user' },
            st.avatarUrl && h('img', { className: 'gd-avatar', src: st.avatarUrl, alt: '' }),
            h('div', null,
              h('div', { className: 'gd-name' }, st.name || st.login || 'GitHub'),
              h('div', { className: 'gd-meta' }, `@${st.login} · ${st.kind === 'pat' ? 'Token' : 'OAuth'} · ${st.readOnly ? '只读' : '可写'}`))),
          st.scopes?.length > 0 && h('div', { className: 'gd-scopes' }, st.scopes.map((s) => h('span', { key: s, className: 'gd-scope' }, s))),
          h('div', { className: 'gd-notice' }, `请确认是你本人：@${st.login}，不对就断开重连。`),
          h('div', { className: 'gd-row' },
            h('button', { type: 'button', className: 'gd-btn', disabled: verifying, onClick: doVerify }, verifying ? '验证中…' : '重新验证'),
            h('button', { type: 'button', className: 'gd-btn danger', onClick: doDisconnect }, '断开连接')))
      }

      const start = async (mode) => {
        setBusy(true); setErr(null); setNotice(null)
        try { const d = await call(E.start + (mode ? `?mode=${mode}` : '')); if (d.error) setErr(d.error); refresh() }
        catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      const cancel = async () => { try { await call(E.cancel, {}); refresh() } catch (e) { setErr(e.message) } }
      const copy = async () => {
        try { await navigator.clipboard.writeText(o.userCode); setCopied(true); setTimeout(() => setCopied(false), 1500) }
        catch { setErr('复制失败，请手动选中那串码') }
      }

      if (o.status === 'pending' && o.mode === 'loopback') {
        return h(Section, { title: '① 在浏览器授权' },
          h('div', { className: 'gd-hint' }, '点下面的按钮打开 GitHub，点一次 Authorize 就会自动连回来。'),
          h('a', { className: 'gd-btn primary wide', href: o.authUrl, target: '_blank', rel: 'noopener' }, '打开 GitHub 授权页'),
          h('div', { className: 'gd-row' },
            h('button', { className: 'gd-btn', onClick: () => start('device') }, '换设备码'),
            h('button', { className: 'gd-btn', onClick: cancel }, '取消')),
          h('div', { className: 'gd-hint' }, '关掉这个面板也不影响，回来会自动变成已连接。'))
      }
      if (o.status === 'pending' && o.mode === 'device') {
        return h(Section, { title: '① 输入设备码' },
          h('div', { className: 'gd-code-box' },
            h('div', { className: 'gd-code-label' }, '在浏览器打开授权页，输入这串码：'),
            h('div', { className: 'gd-code' }, o.userCode),
            h('div', { className: 'gd-row' },
              h('a', { className: 'gd-btn wide', href: o.verificationUri, target: '_blank', rel: 'noopener' }, '打开授权页'),
              h('button', { className: 'gd-btn', onClick: copy }, copied ? '已复制' : '复制码'))),
          h('div', { className: 'gd-row' },
            h('button', { className: 'gd-btn', onClick: () => start('loopback') }, '换一键登录'),
            h('button', { className: 'gd-btn', onClick: cancel }, '取消')))
      }
      if (o.status === 'error') {
        return h(Section, { title: '① 连接 GitHub' },
          h('div', { className: 'gd-error' }, o.error || '登录出错'),
          h('button', { className: 'gd-btn primary wide', disabled: busy, onClick: () => start() }, busy ? '重试中…' : '重试'))
      }
      return h(Section, { title: '① 连接 GitHub' },
        h('button', { className: 'gd-btn primary wide', disabled: busy, onClick: () => start() }, busy ? '正在打开…' : '用 GitHub 登录'),
        h('div', { className: 'gd-hint' }, '点一下，在浏览器登录并授权，自动连回来——不用填 Client ID、不用粘 Token。'),
        h('button', { className: 'gd-adv', onClick: () => setAdv((v) => !v) }, adv ? '收起高级 ▲' : '高级：粘贴 Token / 自带 Client ID ▼'),
        adv && h(ClientForm, { onSaved: props.refresh }),
        adv && h(PatForm, { onConnected: () => { setAdv(false); props.onConnected() } }))
    }

    function ClientForm(props) {
      const [id, setId] = React.useState('')
      const [secret, setSecret] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const [done, setDone] = React.useState(false)
      const submit = async () => {
        setBusy(true); setErr(null); setDone(false)
        try {
          const d = await call(E.client, { clientId: id.trim(), clientSecret: secret.trim() })
          if (d.error) { setErr(d.error); return }
          setDone(true); setId(''); setSecret('')
          if (props.onSaved) props.onSaved()
        } catch (e) { setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      return h('div', { className: 'gd-stack' },
        h('div', { className: 'gd-hint' }, '自带 OAuth App 才需要填这两栏。只填 Client ID 就能用设备流；两个都填才能一键登录。'),
        h('input', { className: 'gd-input mono', value: id, placeholder: 'Client ID（Ov23li… 或 20 位）', spellCheck: false, onChange: (e) => setId(e.target.value) }),
        h('input', { className: 'gd-input mono', type: 'password', autoComplete: 'off', value: secret, placeholder: 'Client Secret（可留空）', spellCheck: false, onChange: (e) => setSecret(e.target.value) }),
        err && h('div', { className: 'gd-error' }, err),
        done && h('div', { className: 'gd-notice' }, '已保存。点上面的「用 GitHub 登录」试试。'),
        h('button', { className: 'gd-btn', disabled: busy || !id.trim(), onClick: submit }, busy ? '保存中…' : '保存 OAuth 凭据'))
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
            value: tok, placeholder: 'ghp_… 或 github_pat_…', spellCheck: false,
            onChange: (e) => setTok(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') submit() },
          }),
          h('button', { type: 'button', className: 'gd-btn', onClick: () => setShow((v) => !v) }, show ? '隐藏' : '显示')),
        h('div', { className: 'gd-hint' }, '建议 fine-grained，只勾要用的仓库和权限。Token 只存本机 0600。'),
        err && h('div', { className: 'gd-error' }, err),
        h('button', { className: 'gd-btn', disabled: busy || !tok.trim(), onClick: submit }, busy ? '验证中…' : '用 Token 连接'))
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
      if (!props.st?.connected) return h('div', { className: 'gd-hint' }, '先到「连接」页连上 GitHub，再回来发布。')
      const submit = async () => {
        setBusy(true); setErr(null); setRes(null)
        try {
          const d = await call(E.publish, { dir: dir.trim(), repo: repo.trim(), owner: owner.trim() || undefined, private: priv, branch: branch.trim() || 'main' })
          if (d.error) { setErr(d.error); props.setErr(d.error); return }
          setRes(d)
        } catch (e) { setErr(e.message || String(e)); props.setErr(e.message || String(e)) } finally { setBusy(false) }
      }
      const notes = []
      if (res) {
        const s = res.skipped ?? {}
        if (s.symlinks > 0) notes.push(`${s.symlinks} 个符号链接`)
        if (s.names > 0) notes.push(`${s.names} 个凭据文件`)
        if (s.secrets > 0) notes.push(`${s.secrets} 个含密钥的文件`)
        if (s.ignored > 0) notes.push(`${s.ignored} 个被 .gitignore 排除`)
      }
      return h(Section, { title: '② 把项目发布到 GitHub' },
        h('div', { className: 'gd-hint' }, '整目录上传：仓库不存在自动建，存在就增量提交。自动跳过 node_modules / .git / dist，不跟随符号链接，含密钥的文件会被挡下来。'),
        h('label', { className: 'gd-label' }, '本地目录（绝对路径）'),
        h('input', { className: 'gd-input', value: dir, placeholder: '/root/my-plugin', spellCheck: false, onChange: (e) => setDir(e.target.value) }),
        h('label', { className: 'gd-label' }, '仓库名'),
        h('input', { className: 'gd-input', value: repo, placeholder: 'my-plugin', spellCheck: false, onChange: (e) => setRepo(e.target.value) }),
        h('div', { className: 'gd-row' },
          h('input', { className: 'gd-input', value: owner, placeholder: '所有者（留空=你）', spellCheck: false, onChange: (e) => setOwner(e.target.value) }),
          h('input', { className: 'gd-input short', value: branch, placeholder: 'main', spellCheck: false, onChange: (e) => setBranch(e.target.value) })),
        h('label', { className: 'gd-check' }, h('input', { type: 'checkbox', checked: priv, onChange: (e) => setPriv(e.target.checked) }), ' 私有仓库（默认）'),
        h('div', { className: 'gd-dim', style: { fontSize: '11px' } }, '单次上限 2000 个文件、单文件 8MB、总计 40MB。整个目录一次请求发完，几秒结束。'),
        err && h('div', { className: 'gd-error' }, err),
        res && h('div', { className: 'gd-notice' },
          `已发布 ${res.files} 个文件 → ${res.url}（${res.branch} · ${String(res.commit).slice(0, 7)}）`,
          notes.length > 0 && h('div', { className: 'gd-dim' }, `跳过了：${notes.join('、')}`)),
        h('button', { className: 'gd-btn primary wide', disabled: busy || !dir.trim() || !repo.trim(), onClick: submit }, busy ? '上传中…' : '发布到 GitHub'))
    }

    const GUIDE = [
      ['它能做什么', '以你的身份调用 GitHub：建仓库、传文件、改代码、提 issue、开 PR、读 Actions。'],
      ['怎么使唤', '不用记 API，直接说事：「把桌面那个文件夹建成私有仓库」「看看这个 PR 为什么挂」。'],
      ['危险动作有闸门', '删仓库、强推这类会先说明再动手；不放心就在「设置」开只读模式。'],
      ['权限与退出', '「断开连接」立刻作废，也可去 GitHub → Settings → Applications 撤销。'],
    ]
    const Guide = () => h(Section, { title: '三步上手' }, GUIDE.map(([t, b], i) => h('div', { key: t, className: 'gd-card' },
      h('div', { className: 'gd-card-t' }, `${i + 1}. ${t}`), h('div', { className: 'gd-card-b' }, b))))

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
      return h(Section, { title: '安全' },
        h('div', { className: 'gd-card row' },
          h('div', null,
            h('div', { className: 'gd-card-t' }, '只读模式'),
            h('div', { className: 'gd-card-b' }, '打开后只允许 GET，写操作一律拒绝。')),
          h('button', { type: 'button', className: `gd-toggle${ro ? ' on' : ''}`, 'aria-pressed': ro, onClick: toggle }, h('span', { className: 'gd-knob' }))),
        saved && h('div', { className: 'gd-notice' }, '已保存'),
        h('div', { className: 'gd-hint' }, '网络：默认跟随系统代理/证书；大陆 DNS 污染可在配置里开 doh 或给 hosts 钉 IP。'))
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
      if (calls === null) return h('div', { className: 'gd-hint' }, '读取中…')
      return h(Section, { title: '最近调用' },
        h('div', { className: 'gd-row gd-between' },
          h('div', { className: 'gd-hint' }, calls.length === 0 ? '还没调用过接口。连上后让我干活，这里会逐条记下。' : `共 ${calls.length} 条（最多留 40 条，重启清空）`),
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
.gd-mask{position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:20px}
.gd-panel{box-sizing:border-box;width:460px;max-width:calc(100vw - 40px);max-height:min(86vh,720px);overflow:auto;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1,#1b1b1f));border:1px solid var(--bd);border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,.45);padding:16px 18px;color:var(--fg);font:13px/1.6 inherit;text-align:left}
.gd-head{display:flex;align-items:baseline;gap:8px;margin-bottom:12px}
.gd-title{font-size:15px;font-weight:650}
.gd-sub{color:var(--mut);font-size:12px}
.gd-x{margin-left:auto;border:0;background:none;color:var(--mut);font-size:18px;cursor:pointer}
.gd-tabs{display:flex;gap:2px;border-bottom:1px solid var(--bd);margin-bottom:14px}
.gd-tab{flex:1;border:0;background:none;color:var(--mut);font:inherit;font-size:12.5px;padding:8px 0;cursor:pointer;border-bottom:2px solid transparent}
.gd-tab.on{color:var(--fg);border-bottom-color:var(--ac);font-weight:600}
.gd-body{display:flex;flex-direction:column;gap:12px}
.gd-sec{display:flex;flex-direction:column;gap:9px}
.gd-sec-t{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--mut);font-weight:600}
.gd-stack{display:flex;flex-direction:column;gap:9px}
.gd-row{display:flex;gap:8px;align-items:center}
.gd-between{justify-content:space-between}
.gd-label{font-size:12px;color:var(--mut)}
.gd-input{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:9px;border:1px solid var(--bd);background:var(--bg);color:var(--fg);font:inherit;font-size:13px}
.gd-input:focus{outline:2px solid var(--ac);outline-offset:1px}
.gd-input.short{max-width:110px}
.gd-input.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px;resize:vertical}
.gd-btn{display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--bd);background:var(--bg);color:var(--fg);font:inherit;font-size:12.5px;padding:8px 12px;border-radius:9px;cursor:pointer;text-decoration:none;white-space:nowrap}
.gd-btn.gd-sm{padding:4px 9px;font-size:11px}
.gd-btn:hover:not(:disabled){border-color:var(--ac)}
.gd-btn:disabled{opacity:.5;cursor:default}
.gd-btn.primary{background:var(--ac);border-color:var(--ac);color:#fff;font-weight:600}
.gd-btn.wide{width:100%;padding:10px 12px}
.gd-btn.danger{color:var(--dg);border-color:color-mix(in srgb,var(--dg) 45%,transparent);background:none}
.gd-adv{border:0;background:none;color:var(--mut);font:inherit;font-size:12px;cursor:pointer;padding:4px 0;text-align:left}
.gd-adv:hover{color:var(--fg)}
.gd-hint{color:var(--mut);font-size:11.5px;line-height:1.55}
.gd-error{color:var(--dg);font-size:12px;padding:7px 9px;border-radius:8px;background:color-mix(in srgb,var(--dg) 12%,transparent)}
.gd-notice{color:var(--ac);font-size:12px;padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--ac) 13%,transparent)}
.gd-user{display:flex;align-items:center;gap:10px}
.gd-avatar{width:38px;height:38px;border-radius:10px}
.gd-name{font-weight:600}
.gd-meta{color:var(--mut);font-size:12px}
.gd-scopes{display:flex;flex-wrap:wrap;gap:4px}
.gd-scope{font-size:10.5px;padding:1px 7px;border-radius:20px;border:1px solid var(--bd);color:var(--mut)}
.gd-code-box{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:11px;background:var(--bg)}
.gd-code-label{font-size:11.5px;color:var(--mut)}
.gd-code{font-family:ui-monospace,Menlo,monospace;font-size:24px;letter-spacing:5px;font-weight:700}
.gd-card{display:flex;flex-direction:column;gap:2px;padding:9px 11px;border-radius:10px;background:var(--bg)}
.gd-card.row{flex-direction:row;align-items:center;justify-content:space-between}
.gd-card-t{font-size:12.5px;font-weight:600}
.gd-card-b{font-size:11.5px;color:var(--mut)}
.gd-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--mut)}
.gd-toggle{width:40px;height:22px;border-radius:11px;border:1px solid var(--bd);background:none;position:relative;cursor:pointer;flex:none}
.gd-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--mut);transition:.15s}
.gd-toggle.on{border-color:var(--ac)}.gd-toggle.on .gd-knob{transform:translateX(18px);background:var(--ac)}
.gd-call-wrap{display:flex;flex-direction:column;gap:3px;padding:5px 8px;border-radius:7px;background:var(--bg)}
.gd-call-wrap.bad{color:var(--dg)}
.gd-call{display:grid;grid-template-columns:48px 1fr auto auto;gap:8px;font-family:ui-monospace,Menlo,monospace;font-size:11px}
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
        { name: 'conversation.input.overlay', id: 'gitdeck-panel', order: 25, label: () => 'Git 操作台' },
        (props) => h(Panel, props)))
    }

    module.exports = { name: NS, inject: ['slots'], apply }
    return module.exports
  },
})
