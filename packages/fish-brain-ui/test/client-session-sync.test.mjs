/* ============================================================
 * MEMORY-ORG-02 父组件会话同步修复 · 单元测试（源码级）
 *
 * 直接读取本仓库 packages/fish-brain-ui/lib/client.js 原始源码，
 * 用 vm + mock React 驱动两个「独立 root」：Workspace（main 内，无 session
 * props）与 ViewBridge（独立 root，写 bridgeRef.sessionId）。验证：
 *  - 只更新 ViewBridge、Workspace 不重渲染时，sendSession 仍发送最新会话
 *    （A→B→null），epoch 递增
 *  - 显式 props.sessionId 优先于 bridgeRef
 *  - onMessage 拒绝旧会话 / 旧 epoch 导航，接受当前会话新 epoch 导航
 *
 * 说明：这里用 mock React 验证同步语义，作为单元补充；两个独立 root 的
 * 真实运行判定以 Edge 夹具（org02-parent-edge-fix.cjs）为准，本文件不作为
 * 父组件运行证据。
 * ============================================================ */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT = new URL('../lib/client.js', import.meta.url)
const SOURCE = await readFile(CLIENT, 'utf8')
const ORIGIN = 'http://127.0.0.1'

function loadClient() {
  const posted = []
  const listeners = new Map()
  const timers = []
  const rafs = []

  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      style: {}, attrs: {}, children: [], parentNode: null, src: '',
      get ownerDocument() { return doc },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c },
      getBoundingClientRect() { return this.rect || { top: 76, left: 280, width: 1313, height: 796 } },
      addEventListener() {}, removeEventListener() {}, blur() {}
    }
    if (el.tagName === 'IFRAME') {
      el.contentWindow = {
        postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }) }
      }
    }
    return el
  }
  const body = makeEl('body')
  const doc = { body, activeElement: null, createElement: makeEl }

  const win = {
    location: { origin: ORIGIN },
    document: doc,
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
    setTimeout(fn, ms) { timers.push(fn); return timers.length },
    clearTimeout() {},
    requestAnimationFrame(fn) { rafs.push(fn); return rafs.length },
    cancelAnimationFrame() {},
    ResizeObserver: class { constructor(cb) { this.cb = cb } observe() {} disconnect() {} }
  }

  /* mock React：useRef 保留实例引用；useEffect 记录待提交 effect，commit 时按
     deps 决定是否重跑，模拟真实 React 的「props 变才重渲染」语义。 */
  let currentInstance = null
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.filter((c) => c != null && c !== false) }
    },
    useRef(init) {
      const r = { current: init }
      currentInstance.refs.push(r)
      return r
    },
    useEffect(fn, deps) { currentInstance.pending.push({ fn, deps }) },
    useCallback(fn) { return fn },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] }
  }
  function render(compFn, props) {
    const inst = { refs: [], pending: [], effects: [] }
    currentInstance = inst
    try { compFn(props) } finally { currentInstance = null }
    return inst
  }
  function commit(inst) {
    inst.pending.forEach((p, i) => {
      const prev = inst.effects[i]
      const changed = !prev || !p.deps || !prev.deps ||
        p.deps.length !== prev.deps.length || p.deps.some((d, x) => d !== prev.deps[x])
      if (changed) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup()
        inst.effects[i] = { deps: p.deps, cleanup: p.fn() }
      }
    })
    inst.pending = []
  }

  const registered = {}
  const ctx = {
    get(name) {
      if (name === 'uiConversation') return { binding: () => ({ activate() {} }) }
      if (name === 'layout') return { selectPanel() { ctx.layoutCalls++ } }
      return undefined
    },
    layoutCalls: 0,
    effect() {},
    slots: {
      inject(name, factory) { factory() },
      register(options, component) { registered[options.name] = { options, component }; return () => {} },
      entriesOfSlot() { return [] }
    }
  }

  let exportsRef = null
  const loader = {
    load({ id, factory }) {
      assert.equal(id, 'fish-brain-ui')
      exportsRef = factory((name) => {
        if (name === 'react') return React
        throw new Error('unexpected require: ' + name)
      })
    }
  }
  win.__ModuleLoader__ = loader
  const sandbox = {
    window: win,
    document: doc,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail } },
    console
  }
  vm.runInNewContext(SOURCE, sandbox, { filename: 'lib/client.js' })
  exportsRef.apply(ctx)

  return {
    posted, listeners, makeEl, render, commit, registered, ctx, win,
    Workspace: registered['conversation.view'].component,
    ViewBridge: registered['conversation.session.header.actions'].component
  }
}

function mountWorkspace(app, props) {
  const inst = app.render(app.Workspace, props)
  inst.refs[0].current = app.makeEl('div') // anchorRef
  app.commit(inst)
  return inst
}

function lastSessionPost(app) {
  const sessions = app.posted.filter((p) => p.msg && p.msg.type === 'fish-brain:session')
  return sessions.length ? sessions[sessions.length - 1] : null
}

test('[父组件同步] 只更新 ViewBridge（Workspace 不重渲染）即可同步 A→B→null，epoch 递增', () => {
  const app = loadClient()
  mountWorkspace(app, {})                         // main 内 Workspace：无 session props
  const bridge = app.render(app.ViewBridge, { sessionId: 'synthetic-A', actions: {} })
  app.commit(bridge)                              // bridgeRef.sessionId = A
  assert.equal(lastSessionPost(app).msg.sessionId, 'synthetic-A')

  app.posted.length = 0
  const bridgeB = app.render(app.ViewBridge, { sessionId: 'synthetic-B', actions: {} })
  app.commit(bridgeB)                             // 只重渲染 ViewBridge，Workspace 不动
  const b = lastSessionPost(app)
  assert.ok(b, '桥接变化必须触发一次会话同步')
  assert.equal(b.msg.sessionId, 'synthetic-B', '必须发送最新桥接会话 B，而不是旧 A')
  assert.ok(b.msg.epoch > 1, '每次同步 epoch 必须递增')
  assert.equal(b.targetOrigin, ORIGIN)

  app.posted.length = 0
  const bridgeNull = app.render(app.ViewBridge, { sessionId: null, actions: {} })
  app.commit(bridgeNull)
  const n = lastSessionPost(app)
  assert.ok(n, '桥接清空必须触发一次会话同步')
  assert.equal(n.msg.sessionId, null, '清空后必须发送 null，不得保留旧会话 B')
})

test('[父组件同步] 显式 props.sessionId 优先于 bridgeRef', () => {
  const app = loadClient()
  const b1 = app.render(app.ViewBridge, { sessionId: 'bridge-value', actions: {} })
  app.commit(b1)                                  // bridgeRef = 'bridge-value'

  app.posted.length = 0
  mountWorkspace(app, { sessionId: 'explicit-A', openView() {} })
  assert.equal(lastSessionPost(app).msg.sessionId, 'explicit-A', '显式 props 必须压过桥接值')

  app.posted.length = 0
  const b2 = app.render(app.ViewBridge, { sessionId: 'bridge-B', actions: {} })
  app.commit(b2)                                  // 桥接再变，但显式 props 的 Workspace 仍优先
  const p = lastSessionPost(app)
  assert.equal(p.msg.sessionId, 'explicit-A', '显式 props 会话不应被桥接变化干扰')
})

test('[显式空会话] 桥接旧 A + 显式 props.sessionId=null 必须以 null 发送并用于导航核对', () => {
  const app = loadClient()
  const bridgeA = app.render(app.ViewBridge, { sessionId: 'synthetic-A', actions: {} })
  app.commit(bridgeA)                             // bridgeRef = 'synthetic-A'（此时尚无 Workspace，send 未登记，无 post）

  let opens = 0
  app.posted.length = 0
  const ws = mountWorkspace(app, { sessionId: null, openView(v) { if (v === 'chat') opens++ } })
  const sent = lastSessionPost(app)
  assert.ok(sent, '显式 null 仍须触发一次会话同步')
  assert.equal(sent.msg.sessionId, null, '显式 null 必须原样作为 null，不得回退桥接旧 A')

  /* 显式 null 下导航期望值是 null：旧 A 导航拒绝，null 导航接受。 */
  const frame = ws.refs[1].current
  const onMessage = app.listeners.get('message')
  const nav = (sessionId, epoch) => onMessage({
    origin: ORIGIN,
    source: frame.contentWindow,
    data: { type: 'fish-brain:navigate', view: 'chat', sessionId, epoch }
  })
  nav('synthetic-A', 999999)
  assert.equal(opens, 0, '显式空会话下旧桥接 A 的导航不得触发返回')
  nav(null, 999999)
  assert.equal(opens, 1, '显式空会话下 null 导航应触发返回')

  /* 显式 null 之后桥接再变，仍不得改写显式值。 */
  app.posted.length = 0
  const bridgeB = app.render(app.ViewBridge, { sessionId: 'synthetic-B', actions: {} })
  app.commit(bridgeB)
  assert.equal(lastSessionPost(app).msg.sessionId, null, '显式 null 不应被桥接更新覆盖')
})

test('[显式空会话] props 未提供（字段缺失 / undefined / props 本身缺失）才回退桥接最新值', () => {
  /* {}：无 sessionId 字段 */
  const app1 = loadClient()
  mountWorkspace(app1, {})
  const b1 = app1.render(app1.ViewBridge, { sessionId: 'synthetic-A', actions: {} })
  app1.commit(b1)
  assert.equal(lastSessionPost(app1).msg.sessionId, 'synthetic-A')
  app1.posted.length = 0
  const b2 = app1.render(app1.ViewBridge, { sessionId: 'synthetic-B', actions: {} })
  app1.commit(b2)
  assert.equal(lastSessionPost(app1).msg.sessionId, 'synthetic-B', '未提供 props.sessionId 时必须读桥接最新值')

  /* 显式传入 undefined：按「未提供」处理，回退桥接 */
  const app2 = loadClient()
  mountWorkspace(app2, { sessionId: undefined })
  const c1 = app2.render(app2.ViewBridge, { sessionId: 'bridge-X', actions: {} })
  app2.commit(c1)
  assert.equal(lastSessionPost(app2).msg.sessionId, 'bridge-X', 'sessionId:undefined 应回退桥接')

  /* props 本身缺失 */
  const app3 = loadClient()
  const ws3 = mountWorkspace(app3, undefined)
  assert.ok(ws3)
  const c2 = app3.render(app3.ViewBridge, { sessionId: 'bridge-Y', actions: {} })
  app3.commit(c2)
  assert.equal(lastSessionPost(app3).msg.sessionId, 'bridge-Y', 'props 本身缺失时应回退桥接')
})

test('[父组件同步] 旧会话 / 旧 epoch 导航被拒绝，当前会话新 epoch 导航触发返回', () => {
  const app = loadClient()
  let opens = 0
  const ws = mountWorkspace(app, { openView(v) { if (v === 'chat') opens++ } })
  const bridge = app.render(app.ViewBridge, { sessionId: 'synthetic-B', actions: {} })
  app.commit(bridge)

  /* frameRef 是 FishBrainWorkspace 的第二个 useRef（anchorRef 之后）。
     onMessage 要求 event.source === frameRef.current.contentWindow。 */
  const frame = ws.refs[1].current
  const onMessage = app.listeners.get('message')
  assert.equal(typeof onMessage, 'function')
  const nav = (sessionId, epoch) => onMessage({
    origin: ORIGIN,
    source: frame.contentWindow,
    data: { type: 'fish-brain:navigate', view: 'chat', sessionId, epoch }
  })

  nav('synthetic-A', 999999)                      // 旧会话，epoch 再大也拒绝
  assert.equal(opens, 0, '旧会话导航不得触发返回')
  nav('synthetic-B', 0)                           // 当前会话但旧 epoch
  assert.equal(opens, 0, '旧 epoch 导航不得触发返回')
  nav('synthetic-B', 999999)                      // 当前会话 + 新 epoch
  assert.equal(opens, 1, '当前会话的新 epoch 导航应触发返回对话')

  onMessage({ origin: 'http://evil.example', source: frame.contentWindow,
    data: { type: 'fish-brain:navigate', view: 'chat', sessionId: 'synthetic-B', epoch: 999999 } })
  assert.equal(opens, 1, '跨 origin 消息必须忽略')
})
