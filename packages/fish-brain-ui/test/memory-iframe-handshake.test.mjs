// 验收 9-F：iframe ↔ 父窗口 postMessage 握手。
// 验证同源/同 source 校验、精确 targetOrigin、父会话 id 同步、迟到响应丢弃与卸载清理。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { makeDom, makeWindow } from './front-dom-helper.mjs'

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)
const MEMORY_PATH = new URL('../assets/js/memory.js', import.meta.url)
const CLIENT = await readFile(CLIENT_PATH, 'utf8')
const MEMORY_JS = await readFile(MEMORY_PATH, 'utf8')

// 按组件维护 hook 槽位，按 deps 决定是否执行 effect；这样才能真实模拟会话切换。
function makeHooks(createElement) {
  const slotsMap = new WeakMap()
  const allSlots = []
  const pending = []
  let current = null
  function begin(comp) {
    current = comp
    if (!slotsMap.has(comp)) slotsMap.set(comp, { i: 0, slots: [] })
    else slotsMap.get(comp).i = 0
  }
  function slot() {
    const st = slotsMap.get(current)
    if (!st.slots[st.i]) { st.slots[st.i] = {}; allSlots.push(st.slots[st.i]) }
    return st.slots[st.i++]
  }
  const React = {
    createElement,
    useRef(init) {
      const s = slot()
      if (!s.value) s.value = { current: init }
      return s.value
    },
    useState(init) {
      const s = slot()
      if (!s.value) s.value = [typeof init === 'function' ? init() : init, () => {}]
      return s.value
    },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    useEffect(fn, deps) {
      const s = slot()
      const changed = !s.deps || !deps || deps.length !== s.deps.length || deps.some((d, i) => !Object.is(d, s.deps[i]))
      s.deps = deps
      if (changed) pending.push({ fn, slot: s })
    }
  }
  function flush() {
    const batch = pending.splice(0, pending.length)
    for (const item of batch) {
      if (typeof item.slot.cleanup === 'function') item.slot.cleanup()
      item.slot.cleanup = undefined
      const cleanup = item.fn()
      if (typeof cleanup === 'function') item.slot.cleanup = cleanup
    }
  }
  function disposeAll() {
    for (const s of allSlots) {
      if (typeof s.cleanup === 'function') { s.cleanup(); s.cleanup = undefined }
    }
  }
  return { React, begin, flush, disposeAll }
}

function loadClient() {
  const { doc } = makeDom([])
  doc.body = doc
  function createElement(type, props, ...children) {
    const el = doc.createElement(type)
    for (const k of Object.keys(props || {})) {
      if (k === 'ref' || k === 'key') continue
      if (k === 'style') Object.assign(el.style, props[k] || {})
      else if (k === 'className') el.className = props[k]
      else el.setAttribute(k, props[k])
    }
    if (props && props.ref) {
      if (typeof props.ref === 'function') props.ref(el)
      else props.ref.current = el
    }
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue
      const child = (c && typeof c === 'object' && c.tagName) ? c : doc.createElement('span')
      if (typeof c === 'string' || typeof c === 'number') child.textContent = String(c)
      el.appendChild(child)
    }
    return el
  }
  const hooks = makeHooks(createElement)
  const body = doc.body
  const registered = []
  const ctxEffects = []
  const layoutNav = []
  const hostNav = []
  const ctx = {
    get(name) {
      if (name === 'uiConversation') return { binding: () => ({ activate(view) { hostNav.push(view) } }) }
      if (name === 'layout') return layout
      return undefined
    },
    layout: null,
    effect(factory) { ctxEffects.push(factory) },
    slots: {
      inject(name, factory) { factory() },
      register(options, component) { registered.push({ options, component }); return () => {} },
      // 模拟真实运行时 sessionEntries:0 / hasActions:false。
      entriesOfSlot() { return [] }
    }
  }
  const layout = { selectPanel(v) { layoutNav.push(v) } }
  ctx.layout = layout
  const win = makeWindow(doc)
  win.ResizeObserver = class {
    constructor(cb) { this.cb = cb }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  let exportsRef = null
  const loader = {
    load({ id, factory }) {
      assert.equal(id, 'fish-brain-ui')
      exportsRef = factory((name) => {
        if (name === 'react') return hooks.React
        throw new Error('unexpected require: ' + name)
      })
    }
  }
  win.__ModuleLoader__ = loader
  const sandbox = Object.assign({}, win, { document: doc, console })
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CLIENT, sandbox, { filename: 'lib/client.js' })
  assert.ok(exportsRef, 'client module must export')
  exportsRef.apply(ctx)
  const workspace = registered.filter((r) => r.options.name === 'conversation.view')[0]
  const bridge = registered.filter((r) => r.options.name === 'conversation.session.header.actions')[0]
  assert.ok(workspace && bridge, 'conversation.view 与 ViewBridge 均注册')
  return { hooks, doc, body, registered, sandbox, win, workspace: workspace.component, bridge: bridge.component, layoutNav, hostNav, ctxEffects }
}

function renderWorkspace(env) {
  env.hooks.begin(env.workspace)
  env.workspace({})
}

function renderBridge(env, sessionId) {
  env.hooks.begin(env.bridge)
  env.bridge({ sessionId, actions: {} })
  env.hooks.flush()
}

function loadMemory(fakeParent) {
  const ids = [
    'app', 'mem', 'memSpacePop', 'memSpace', 'memSearch', 'memPerson', 'memTopic',
    'memKind', 'memStatus', 'memTime', 'memFootText', 'memList', 'memDetail',
    'memBody', 'memToast', 'memDrawer', 'memBack', 'memManage', 'memLoc',
    'memAdd', 'memCount', 'memSave', 'memCorrect', 'memHistory', 'memSource',
    'memSpaceName', 'memEmpty'
  ]
  const { doc, byId } = makeDom(ids)
  const fetches = []
  const fetchStub = async (input, opts = {}) => {
    fetches.push({ url: String(input), headers: opts.headers || {} })
    return new Response(JSON.stringify({ ok: true, enabled: false, regions: [] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    })
  }
  const win = makeWindow(doc, { fetch: fetchStub, parent: fakeParent })
  const sandbox = Object.assign({}, win, { document: doc, console })
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.createContext(sandbox)
  vm.runInContext(MEMORY_JS, sandbox, { filename: 'assets/js/memory.js' })
  return { sandbox, probe: sandbox.__fishBrainMemory, byId, win, fetches }
}

test('[验收9-F] iframe 握手只接受同源同 source，会话同步且丢弃迟到响应', async () => {
  const env = loadClient()

  // 首次只渲染 workspace：此时没有宿主动作链，返回对话应走 layout 兜底。
  renderWorkspace(env)
  env.hooks.flush()
  await new Promise((resolve) => setTimeout(resolve, 10))

  const layer = env.body.children.filter((c) => c.getAttribute && c.getAttribute('data-fish-brain-layer') === 'true')[0]
  assert.ok(layer, 'iframe 层应挂载')
  const frame = layer.children.filter((c) => c.tagName === 'IFRAME')[0]
  assert.ok(frame, '应由两个标签结构内的 iframe 承载工作区')
  assert.equal(frame.getAttribute('src'), '/api/fish-brain/ui')
  const posted = []
  frame.contentWindow = {
    postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }) }
  }
  // frame 的 load 事件在替身里不会自动触发；直接派发一次模拟 iframe 就绪。
  frame.dispatch('load')

  const onParentMessage = (msg, origin, source) => {
    env.sandbox.dispatchEvent({ type: 'message', data: msg, origin, source })
  }
  const EVIL = 'http://evil.example'

  // 非期望 origin 与 source 的消息被忽略。
  env.layoutNav.length = 0
  onParentMessage({ type: 'fish-brain:navigate', view: 'chat' }, EVIL, frame.contentWindow)
  onParentMessage({ type: 'fish-brain:navigate', view: 'chat' }, env.win.location.origin, {})
  assert.equal(env.layoutNav.length, 0, '非同源或非当前 iframe 的消息不得触发导航')

  // 合法响应（会话 id 为空）走 layout.selectPanel(null) 兜底。
  onParentMessage({ type: 'fish-brain:navigate', view: 'chat', sessionId: null, epoch: 1 }, env.win.location.origin, frame.contentWindow)
  assert.deepEqual(env.layoutNav, [null], '合法 navigate 应走返回对话兜底')

  // 渲染 ViewBridge 并更新会话 id：workspace 重渲染时同步给 iframe。
  posted.length = 0
  renderBridge(env, 'session-B')
  renderWorkspace(env)
  env.hooks.flush()
  assert.ok(posted.some((p) => p.msg.type === 'fish-brain:session' && p.msg.sessionId === 'session-B'),
    '父会话 id 变化应同步给 iframe')
  assert.ok(posted.every((p) => p.targetOrigin === env.win.location.origin), 'targetOrigin 必须精确等于 location.origin')

  // 携带旧会话 id 的迟到响应不得覆盖当前视图（此刻动作链来自 ViewBridge）。
  env.hostNav.length = 0
  onParentMessage({ type: 'fish-brain:navigate', view: 'chat', sessionId: 'session-A', epoch: 1 }, env.win.location.origin, frame.contentWindow)
  assert.equal(env.hostNav.length, 0, '旧会话 id 的迟到响应应被丢弃')
  onParentMessage({ type: 'fish-brain:navigate', view: 'chat', sessionId: 'session-B', epoch: 999 }, env.win.location.origin, frame.contentWindow)
  assert.deepEqual(env.hostNav, ['chat'], '当前会话响应仍应生效')

  // 卸载清理：message 监听归零、iframe 释放、Portal 移除。
  const beforeCount = env.win.listenerCount('message')
  assert.ok(beforeCount >= 1, '父窗口应有 message 监听')
  env.hooks.disposeAll()
  assert.equal(env.win.listenerCount('message'), 0, '卸载后父窗口监听应清理')
  assert.equal(frame.src, 'about:blank', '卸载后 iframe 文档应释放')
  assert.equal(env.body.children.indexOf(layer), -1, '卸载后 Portal 应移除')
})

test('[验收9-F] iframe 侧校验父消息、回传会话 id 并使用精确 targetOrigin', async () => {
  const fakeParent = {
    posted: [],
    postMessage(msg, targetOrigin) { this.posted.push({ msg, targetOrigin }) }
  }
  const ui = loadMemory(fakeParent)
  const probe = ui.probe
  assert.ok(probe, '验收探针应挂载')

  const send = (sessionId, origin, source) => {
    ui.sandbox.dispatchEvent({
      type: 'message',
      origin: origin === undefined ? ui.win.location.origin : origin,
      source: source === undefined ? fakeParent : source,
      data: { type: 'fish-brain:session', sessionId, epoch: 1 }
    })
  }

  send('parent-1', 'http://evil.example', fakeParent)
  assert.equal(probe.state.sessionId, null, '非期望 origin 不得改变会话')
  send('parent-1', ui.win.location.origin, {})
  assert.equal(probe.state.sessionId, null, '非期望 source 不得改变会话')
  send('parent-1')
  assert.equal(probe.state.sessionId, 'parent-1', '同源同 source 的会话消息应生效')

  // 会话 id 通过 HTTP 头传到服务端，而不是浏览器自报身份。
  await probe.chooseSource('local', 'space-for-session')
  const headed = ui.fetches.filter((f) => f.headers && f.headers['x-dsh-session-id'] === 'parent-1')
  assert.ok(headed.length >= 1, 'x-dsh-session-id 应携带当前父会话 id')

  fakeParent.posted.length = 0
  ui.byId.get('memBack').dispatch('click')
  assert.equal(fakeParent.posted.length, 1)
  assert.equal(fakeParent.posted[0].targetOrigin, ui.win.location.origin, '回发 targetOrigin 必须精确')
  assert.equal(fakeParent.posted[0].msg.type, 'fish-brain:navigate')
  assert.equal(fakeParent.posted[0].msg.sessionId, 'parent-1')

  // 父会话切换后清掉旧上下文，旧会话 id 不再出现在回发中。
  send('parent-2', undefined, undefined)
  assert.equal(probe.state.sessionId, 'parent-2')
  assert.equal(probe.state.count, 0, '会话切换应清空旧视图条目')
  fakeParent.posted.length = 0
  ui.byId.get('memBack').dispatch('click')
  assert.equal(fakeParent.posted[0].msg.sessionId, 'parent-2')

  // iframe 卸载时清理监听。
  const before = ui.win.listenerCount('message')
  assert.ok(before >= 1)
  ui.sandbox.dispatchEvent({ type: 'pagehide' })
  assert.equal(ui.win.listenerCount('message'), before - 1, 'pagehide 应移除 message 监听')
})
