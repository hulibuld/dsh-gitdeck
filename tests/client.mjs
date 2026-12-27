/**
 * dsh-gitdeck — 浏览器半边的离线装载与 Portal 降级测试。
 *
 *   node tests/client.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'lib', 'ui', 'index.js'), 'utf8')

function runClientSuite({ withReactDom }) {
  const rendered = []
  const portals = []
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: props ?? {}, children }
      rendered.push(node)
      return node
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
    useRef(value) {
      return { current: value ?? null }
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }

  const styles = []
  const body = { tag: 'body' }
  const docEl = { tag: 'html' }
  globalThis.document = {
    body,
    documentElement: docEl,
    createElement(tag) {
      return { tag, setAttribute() {}, textContent: '', parentNode: null, dataset: {} }
    },
    head: {
      appendChild(node) {
        styles.push(node)
        node.parentNode = this
      },
      removeChild() {},
    },
    querySelector() {
      return null
    },
  }

  let captured = null
  globalThis.window = {
    getComputedStyle() {
      return {
        getPropertyValue(name) {
          return name === '--dsw-alias-bg-overlay' ? '#ffffff' : ''
        },
      }
    },
    addEventListener() {},
    removeEventListener() {},
    open() {},
    __ModuleLoader__: {
      load({ id, factory }) {
        captured = { id, factory }
      },
    },
  }

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ connected: false }) })

  eval(source)
  assert.ok(captured !== null, '模块应当调用 __ModuleLoader__.load')
  assert.equal(captured.id, 'dsh-gitdeck')

  const mod = captured.factory((name) => {
    if (name === 'react') return React
    if (name === 'react-dom' && withReactDom) {
      return {
        createPortal(node, target) {
          portals.push({ node, target })
          return { __portal: true, node, target }
        },
      }
    }
    throw new Error(`未预期的依赖：${name}`)
  })

  assert.equal(mod.name, 'dsh-gitdeck')
  assert.deepEqual(mod.inject, ['slots'])

  const registrations = []
  const ctx = {
    effect(setup) {
      return setup()
    },
    slots: {
      inject(name, fn) {
        assert.equal(typeof name, 'string')
        return fn()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }

  mod.apply(ctx)
  assert.equal(registrations.length, 2, '应当注册两个 slot')
  assert.equal(registrations[0].options.name, 'conversation.input.left')
  assert.equal(registrations[1].options.name, 'conversation.input.overlay')
  assert.ok(styles.length >= 1, '应当插入样式表')

  const render = (node) => (typeof node?.type === 'function' ? node.type(node.props) : node)

  const trigger = registrations[0].component({ sessionId: 's-1' })
  const triggerNode = render(trigger)
  assert.equal(triggerNode?.type, 'button', '按钮应当渲染成 button')

  const panelClosed = registrations[1].component({ sessionId: 's-1' })
  assert.equal(render(panelClosed), null, '面板默认收起')

  // 点击按钮打开面板，验证 Portal（有 react-dom）与降级（无 react-dom）以及 4 Tab 结构
  triggerNode.props.onClick()
  const panelOpen = render(registrations[1].component({ sessionId: 's-1' }))
  assert.ok(panelOpen !== null, '点击后应当渲染面板')
  if (withReactDom) {
    assert.equal(panelOpen.__portal, true, '有 react-dom 时应当通过 createPortal 挂到 document.body')
    assert.equal(panelOpen.target, body)
    assert.equal(panelOpen.node.props.style['--dsw-alias-bg-overlay'], '#ffffff', '应当同步 DSH 主题 CSS 变量')
  } else {
    assert.equal(panelOpen.type, 'div', '无 react-dom 时应当降级直接渲染 div')
    assert.equal(portals.length, 0)
  }

  // 验证导航栏已精简为 4 个 Tab（连接 / 发布 / 设置 / 记录）
  const maskNode = withReactDom ? panelOpen.node : panelOpen
  const panelDiv = maskNode.children[0]
  const tabsDiv = panelDiv.children[1]
  const tabNodes = tabsDiv.children[0]
  assert.equal(tabNodes.length, 4, '导航栏应当精简为 4 个 Tab')
  assert.deepEqual(tabNodes.map((n) => n.children[0]), ['连接', '发布', '设置', '记录'])

  return { styles: styles.length, rendered: rendered.length }
}

const r1 = runClientSuite({ withReactDom: true })
const r2 = runClientSuite({ withReactDom: false })

console.log('client 装载测试全过：')
console.log('  ✓ 模块导出 name / inject / apply，注册双 slot')
console.log('  ✓ 有 react-dom 时 Portal 到 document.body 并同步主题变量')
console.log('  ✓ 无 react-dom 时平滑降级直接渲染')
console.log(`  ✓ 导航栏 4 Tab（连接/发布/设置/记录），样式 ${r1.styles} 份，节点 ${r1.rendered}/${r2.rendered}`)
