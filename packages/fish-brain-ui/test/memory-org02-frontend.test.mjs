// MEMORY-ORG-02 前端收口：用 vm sandbox + DOM 替身驱动 assets/js/memory.js，
// 断言会话绑定三语义、space-view 只读拦截、人物管理、来源消息选择与请求代际保护。
// 这里测的是「UI 是否按真实契约接线」，用可配置路由桩替代后端（后端语义由 memory-org02-backend.test.mjs 覆盖）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { makeDom, makeWindow } from './front-dom-helper.mjs'

const BASE = '/api/fish-brain/memory'
const MEMORY_JS = await readFile(new URL('../assets/js/memory.js', import.meta.url), 'utf8')
const delay = (ms = 20) => new Promise((r) => setTimeout(r, ms))

const IDS = [
  'app', 'mem', 'memSpacePop', 'memSpace', 'memSearch', 'memPerson', 'memTopic',
  'memKind', 'memStatus', 'memTime', 'memFootText', 'memList', 'memDetail',
  'memBody', 'memToast', 'memDrawer', 'memBack', 'memManage', 'memLoc',
  'memAdd', 'memCount', 'memSave', 'memCorrect', 'memHistory', 'memSource',
  'memSpaceName', 'memEmpty'
]

const SESSION = { sessionId: 'sess-1', sessionCreatedAt: '2026-01-01T00:00:00.000Z', isSeeded: false }
const BINDING_ACTIVE = {
  status: 'active', spaceId: 'sp-bound', spaceName: '真实绑定空间', bindingId: 'b-1',
  revision: 7, boundAt: '2026-01-01T01:00:00.000Z', unboundAt: null, createdAt: '2026-01-01T00:00:00.000Z'
}
const BINDING_UNBOUND = {
  status: 'unbound', spaceId: 'sp-old', spaceName: '历史绑定空间', bindingId: 'b-1',
  revision: 7, boundAt: '2026-01-01T01:00:00.000Z', unboundAt: '2026-01-02T01:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z'
}
const BINDING_NONE = {
  status: 'none', spaceId: null, spaceName: null, bindingId: null,
  revision: 7, boundAt: null, unboundAt: null, createdAt: null
}
const contextWith = (binding) => ({ ok: true, session: SESSION, binding })
const SPACE = { spaceId: 'sp-1', displayName: '项目甲' }
const PEOPLE = [
  { person_id: 'p-1', display_name: '张三', revision: 1 },
  { person_id: 'p-2', display_name: '张三', revision: 1 }
]
const TOPICS = [{ label: '架构', count: 1 }]
const MEM_ROW = {
  memoryId: 'm-1', title: '甲记录', body: '正文', sourceKind: 'user_stated',
  status: 'active', formedAt: '2026-01-02T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
  peopleRefs: [], topics: ['架构'], revision: 1, retention: 'normal'
}
const MESSAGES = [
  { seq: 5, messageId: 'msg-5', role: 'user', time: '2026-01-03T00:00:00.000Z', excerpt: '真实用户原文', surface: 'chat' },
  { seq: 4, messageId: 'msg-4', role: 'assistant', time: '2026-01-03T00:01:00.000Z', excerpt: '真实助手原文', surface: 'chat' }
]

// 默认路由表；各测试可用 overrides 覆盖某个 path[:METHOD] 的响应或记录调用。
function defaultRoutes(overrides = {}) {
  const routes = Object.assign({
    'GET /capabilities': { ok: true, enabled: true, session: { available: true, messagePreview: true, remoteAccess: true } },
    'GET /spaces': { ok: true, spaces: [SPACE] },
    'GET /session/context': contextWith(BINDING_ACTIVE),
    'GET /revision': { ok: true, revision: 7 },
    'POST /query': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /query': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /people': { ok: true, people: PEOPLE },
    'GET /topics': { ok: true, topics: TOPICS },
    'GET /history': { ok: true, history: [] },
    'GET /view/list': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /view/history': { ok: true, history: [] },
    'GET /session/messages': { ok: true, sessionId: 'sess-1', sessionCreatedAt: SESSION.sessionCreatedAt, limit: 20, beforeSeq: null, messages: MESSAGES, nextBeforeSeq: 4, hasMore: false },
    'POST /bind': { ok: true, revision: 8, binding: { createdAt: 'c-1' } },
    'POST /rebind': { ok: true, revision: 9, binding: { createdAt: 'c-2' } },
    'POST /unbind': { ok: true, revision: 10 },
    'POST /people/create': { ok: true, person: { person_id: 'p-new', display_name: '新人物', revision: 1 } },
    'POST /people/update': { ok: true, person: { person_id: 'p-1', display_name: '张三改名', revision: 2 } },
    'GET /people/history': { ok: true, history: [{ displayName: '张三', revision: 1, recordedAt: '2026-01-01T00:00:00.000Z' }] },
    'POST /save': { ok: true, status: 'saved' },
    'POST /session/save': { ok: true, status: 'saved' },
    'POST /correct': { ok: true, status: 'corrected', memory: { revision: 2 } },
    'POST /session/correct': { ok: true, status: 'corrected', memory: { revision: 2 } }
  }, overrides)
  return routes
}

function loadMemory(overrides = {}) {
  const routes = defaultRoutes(overrides)
  const { doc, byId, collect } = makeDom(IDS)
  const calls = []
  const fakeParent = { posted: [], postMessage(m, origin) { this.posted.push({ m, origin }) } }
  const browserFetch = async (input, opts = {}) => {
    const url = new URL(String(input), 'http://127.0.0.1')
    const path = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : url.pathname
    const method = opts.method || 'GET'
    let json = { ok: true }
    let status = 200
    if (path === '/events-projection') json = { ok: true, regions: [] }
    else {
      const key = method + ' ' + path
      let handler = routes[key]
      if (handler === undefined) handler = routes[method + ' ' + path.split('?')[0]]
      if (typeof handler === 'function') handler = await handler({ method, body: opts.body ? JSON.parse(opts.body) : null, url })
      if (handler && handler.__status) status = handler.__status
      json = handler === undefined ? { ok: false, code: 'NO_ROUTE', message: key } : handler
    }
    calls.push({ path, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {}, json })
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } })
  }
  const win = makeWindow(doc, { fetch: browserFetch, parent: fakeParent })
  const sandbox = Object.assign({}, win, { document: doc, console })
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.createContext(sandbox)
  vm.runInContext(MEMORY_JS, sandbox, { filename: 'assets/js/memory.js' })
  return { sandbox, probe: sandbox.__fishBrainMemory, doc, byId, collect, calls }
}

function findButton(root, text, collect) {
  return collect(root, 'BUTTON').filter((b) => b.textContent === text)[0]
}
function allText(root) {
  const out = []
  const walk = (n) => { for (const c of n.children) { if (c.textContent) out.push(c.textContent); walk(c) } }
  walk(root)
  return out.join(' | ')
}
function kvValue(root, key, collectNodes) {
  const row = collectNodes(root, 'DIV').find((n) => n.classes.has('dw-kv') &&
    collectNodes(n, 'SPAN').some((s) => s.classes.has('k') && s.textContent === key))
  if (!row) return ''
  const value = collectNodes(row, 'SPAN').find((s) => s.classes.has('v'))
  return value ? value.textContent : ''
}
function drawerButtonTexts(root, collectNodes) {
  return collectNodes(root, 'BUTTON').map((b) => b.textContent)
}

// ---------- 会话与绑定 ----------

test('[收口] 抽屉展示会话与绑定状态，bind/rebind/unbind 带 expectedRevision', async () => {
  // /revision 是全局 registry revision，每次绑定写 +1；用闭包模拟真实递增。
  let revision = 7
  const ui = loadMemory({
    'GET /revision': () => ({ ok: true, revision }),
    'POST /bind': () => { revision = 8; return { ok: true, revision: 8, binding: { createdAt: 'c-1' } } },
    'POST /rebind': () => { revision = 9; return { ok: true, revision: 9, binding: { createdAt: 'c-2' } } },
    'POST /unbind': () => { revision = 10; return { ok: true, revision: 10 } }
  })
  await delay(30)
  assert.equal(ui.probe.state.sessionContext.sessionId, 'sess-1')
  assert.equal(ui.probe.state.bindingRevision, 7)

  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  ui.byId.get('memManage').dispatch('click')
  await delay(0)
  const drawerText = allText(ui.byId.get('memDrawer'))
  assert.ok(drawerText.includes('会话与绑定'), '抽屉应含会话与绑定区')
  assert.ok(drawerText.includes('sess-1'), '抽屉应显示当前会话')
  assert.ok(drawerText.includes('r7'), '抽屉应显示绑定修订')
  assert.ok(drawerText.includes('本地项目空间：项目甲'), '查看范围仍显示当前本地空间')
  assert.equal(kvValue(ui.byId.get('memDrawer'), '绑定空间', ui.collect), '真实绑定空间（已绑定）', '绑定空间必须取服务端 binding 事实')

  await ui.probe.bindingAction('bind')
  await delay(0)
  const bindCall = ui.calls.filter((c) => c.path === '/bind').pop()
  assert.ok(bindCall, '应调用 /bind')
  assert.equal(bindCall.body.sessionId, 'sess-1')
  assert.equal(bindCall.body.sessionCreatedAt, SESSION.sessionCreatedAt)
  assert.equal(bindCall.body.spaceId, 'sp-1')
  assert.equal(bindCall.body.expectedRevision, 7)
  assert.equal(ui.probe.state.bindingRevision, 8, '成功后刷新修订号')

  await ui.probe.bindingAction('rebind')
  await delay(0)
  const reb = ui.calls.filter((c) => c.path === '/rebind').pop()
  assert.equal(reb.body.expectedRevision, 8, 'rebind 用刷新后的 revision')
  assert.equal(reb.body.expectedCreatedAt, 'c-1', 'rebind 带 expectedCreatedAt')

  await ui.probe.bindingAction('unbind')
  await delay(0)
  const unb = ui.calls.filter((c) => c.path === '/unbind').pop()
  assert.equal(unb.body.expectedRevision, 9)
  assert.equal(unb.body.expectedCreatedAt, 'c-2')
})

test('[收口] 绑定写操作成功后重拉 /session/context，解绑后不再显示旧已绑定', async () => {
  // 回归 lead 真机发现：unbind 成功后若只 renderDrawer，bindingFacts 仍是写前快照，
  // 抽屉会继续显示“真实绑定空间（已绑定）”。写后必须重拉服务端绑定事实。
  let status = 'active'
  const ui = loadMemory({
    'POST /unbind': () => { status = 'none'; return { ok: true, revision: 10 } },
    'GET /session/context': () => contextWith(status === 'active' ? BINDING_ACTIVE : BINDING_NONE)
  })
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  ui.byId.get('memManage').dispatch('click')
  await delay(0)
  const dw = ui.byId.get('memDrawer')
  assert.equal(kvValue(dw, '绑定空间', ui.collect), '真实绑定空间（已绑定）')
  const beforeCtx = ui.calls.filter((c) => c.path === '/session/context').length
  await ui.probe.bindingAction('unbind')
  await delay(20)
  assert.ok(ui.calls.filter((c) => c.path === '/session/context').length > beforeCtx, 'unbind 成功后必须重拉 /session/context')
  assert.equal(ui.probe.state.bindingFacts.status, 'none', '解绑后 bindingFacts 应更新为 none')
  assert.equal(kvValue(dw, '绑定空间', ui.collect), '未绑定', '解绑后抽屉不得仍显示旧已绑定空间')
})

test('[收口] 绑定版本冲突给出可读提示，不抛异常且不覆盖 revision', async () => {
  const ui = loadMemory({
    'POST /bind': (ctx) => {
      const r = { ok: false, code: 'REVISION_CONFLICT', message: 'rev conflict' }
      r.__status = 409
      return r
    }
  })
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  await ui.probe.bindingAction('bind')
  await delay(20)
  const bindCalls = ui.calls.filter((c) => c.path === '/bind')
  assert.ok(bindCalls.length >= 1, '应发起 /bind')
  assert.equal(ui.probe.state.bindingRevision, 7, '冲突不应写坏 revision')
  const toast = ui.byId.get('memToast')
  assert.ok(String(toast.textContent).includes('冲突'), '应给出可读冲突提示')
})

test('[收口] 绑定事实三态渲染，刷新按钮重拉 context 且查看范围不冒充绑定', async () => {
  let mode = 'active'
  const ui = loadMemory({
    'GET /session/context': () => contextWith(mode === 'active' ? BINDING_ACTIVE : (mode === 'unbound' ? BINDING_UNBOUND : BINDING_NONE))
  })
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  ui.byId.get('memManage').dispatch('click')
  await delay(0)
  const dw = ui.byId.get('memDrawer')
  assert.equal(kvValue(dw, '绑定空间', ui.collect), '真实绑定空间（已绑定）')
  assert.equal(kvValue(dw, '绑定修订', ui.collect), 'r7')
  assert.ok(allText(dw).includes('本地项目空间：项目甲'), '查看范围继续显示当前本地空间')
  assert.ok(!kvValue(dw, '绑定空间', ui.collect).includes('项目甲'), '当前查看空间不得显示为绑定空间')

  const before = ui.calls.filter((c) => c.path === '/session/context').length
  mode = 'unbound'
  findButton(dw, '刷新状态', ui.collect).dispatch('click')
  await delay(20)
  assert.ok(ui.calls.filter((c) => c.path === '/session/context').length > before, '刷新状态应重拉 /session/context')
  assert.equal(kvValue(dw, '绑定空间', ui.collect), '历史绑定空间 · 已解绑（非当前有效绑定）')

  mode = 'none'
  findButton(dw, '刷新状态', ui.collect).dispatch('click')
  await delay(20)
  assert.equal(kvValue(dw, '绑定空间', ui.collect), '未绑定')
  assert.equal(ui.probe.state.bindingFacts.status, 'none')
})

// ---------- space-view 只读浏览 ----------

test('[收口] 查看模式（只读）：走 /view/list 且拦截所有写请求', async () => {
  const ui = loadMemory()
  await delay(20)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲', { view: true })
  await delay(20)
  assert.equal(ui.probe.state.viewMode, 'view')
  assert.ok(ui.calls.some((c) => c.path === '/view/list'), '只读浏览应请求 /view/list')
  assert.ok(!ui.calls.some((c) => c.path === '/query'), '只读浏览不应请求可写 /query')

  ui.calls.length = 0
  ui.probe.openSaveForm()
  ui.probe.openCorrection({ titleZh: '甲', _m: MEM_ROW })
  await delay(0)
  const writes = ui.calls.filter((c) => c.method === 'POST')
  assert.equal(writes.length, 0, '只读模式下保存/纠错不得发起任何写请求')
  assert.ok(!findButton(ui.byId.get('mem'), '保存', ui.collect), '只读模式不应渲染保存按钮')
})

test('[收口] 只读抽屉隐藏全部写按钮，绑定/人物写入口直调也零 POST', async () => {
  const ui = loadMemory()
  await delay(20)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲', { view: true })
  await delay(20)
  ui.byId.get('memManage').dispatch('click')
  await delay(0)
  const dw = ui.byId.get('memDrawer')
  const labels = drawerButtonTexts(dw, ui.collect)
  assert.ok(!labels.includes('绑定'), '只读抽屉不应有绑定按钮')
  assert.ok(!labels.includes('改绑'), '只读抽屉不应有改绑按钮')
  assert.ok(!labels.includes('解绑'), '只读抽屉不应有解绑按钮')
  assert.ok(!labels.includes('+ 创建人物'), '只读抽屉不应有创建人物按钮')
  assert.ok(!labels.includes('改名/别名'), '只读抽屉不应有改名/别名按钮')
  assert.ok(labels.includes('历史'), '只读人物历史按钮保留')
  assert.ok(allText(dw).includes('查看模式（只读）不提供写操作'))

  ui.calls.length = 0
  await ui.probe.bindingAction('bind')
  ui.probe.openPersonCreateForm()
  ui.probe.openPersonUpdateForm({ personId: 'p-1', displayName: '张三', revision: 1 })
  await delay(20)
  const writes = ui.calls.filter((c) => c.method === 'POST')
  assert.equal(writes.length, 0, '只读模式即使表单被别处触发也不得产生 POST')
})

test('[收口] 只读模式下设置可写视图被拒绝；改回管理态恢复写', async () => {
  const ui = loadMemory()
  await delay(20)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  ui.probe.setViewMode('view')
  assert.equal(ui.probe.state.viewMode, 'view')
  ui.probe.setViewMode('manage')
  assert.equal(ui.probe.state.viewMode, 'manage')
  await delay(20)
  ui.calls.length = 0
  ui.probe.openSaveForm()
  await delay(0)
  const root = ui.byId.get('mem')
  const saveBtn = findButton(root, '保存', ui.collect)
  assert.ok(saveBtn, '管理态应渲染保存按钮')
  ui.collect(root, 'INPUT')[0].value = '管理态记忆'
  ui.collect(root, 'TEXTAREA')[1].value = '正文'
  saveBtn.dispatch('click')
  await delay(20)
  assert.ok(ui.calls.some((c) => c.path === '/save'), '管理态应能发起保存写请求')
})

// ---------- 人物管理 ----------

test('[收口] 人物 create / update 调用正确，同名保留两个 personId', async () => {
  const ui = loadMemory()
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  assert.equal(ui.probe.people().length, 2, '同名不合并，保留两个独立 personId')
  assert.notEqual(ui.probe.people()[0].personId, ui.probe.people()[1].personId)
  assert.equal(ui.probe.people()[0].revision, 1, '人物带 revision 供 expectedRevision 使用')

  ui.probe.openPersonCreateForm()
  await delay(0)
  const root = ui.byId.get('mem')
  const createBtn = findButton(root, '创建人物', ui.collect)
  assert.ok(createBtn, '应渲染创建人物按钮')
  const inputs = ui.collect(root, 'INPUT')
  inputs[0].value = '新人物'
  inputs[1].value = '阿明, 小明'
  createBtn.dispatch('click')
  await delay(30)
  const created = ui.calls.filter((c) => c.path === '/people/create').pop()
  assert.ok(created, '应调用 /people/create')
  assert.deepEqual(created.body, { spaceId: 'sp-1', displayName: '新人物', aliases: ['阿明', '小明'] })

  ui.probe.openPersonUpdateForm({ personId: 'p-1', displayName: '张三', revision: 1 })
  await delay(0)
  const upBtn = findButton(ui.byId.get('mem'), '保存修改', ui.collect)
  assert.ok(upBtn)
  const upInputs = ui.collect(ui.byId.get('mem'), 'INPUT')
  upInputs[0].value = '张三改名'
  upBtn.dispatch('click')
  await delay(30)
  const updated = ui.calls.filter((c) => c.path === '/people/update').pop()
  assert.ok(updated, '应调用 /people/update')
  assert.equal(updated.body.personId, 'p-1')
  assert.equal(updated.body.expectedRevision, 1)
  assert.equal(updated.body.displayName, '张三改名')
})

test('[收口] 人物 update 版本冲突可读提示，不抛异常', async () => {
  const ui = loadMemory({
    'POST /people/update': (ctx) => {
      const r = { ok: false, code: 'REVISION_CONFLICT', message: 'rev conflict' }
      r.__status = 409
      return r
    }
  })
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  ui.probe.openPersonUpdateForm({ personId: 'p-1', displayName: '张三', revision: 1 })
  await delay(0)
  const upBtn = findButton(ui.byId.get('mem'), '保存修改', ui.collect)
  upBtn.dispatch('click')
  await delay(30)
  assert.ok(ui.calls.some((c) => c.path === '/people/update'))
  // 冲突分支不 remove 弹窗、不刷新列表，保持可重试
  assert.ok(ui.probe.people().some((p) => p.personId === 'p-1'))
})

// ---------- 来源消息选择 ----------

test('[收口] 有 preview 能力：选消息把 sourceRef 带进 /session/save', async () => {
  const ui = loadMemory()
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  assert.equal(ui.probe.state.messagePreview, true)

  ui.probe.openSaveForm()
  await delay(0)
  const root = ui.byId.get('mem')
  const pickBtn = findButton(root, '从当前会话选择消息', ui.collect)
  assert.ok(pickBtn, '应提供从当前会话选择消息入口')
  pickBtn.dispatch('click')
  await delay(30)
  assert.ok(ui.calls.some((c) => c.path === '/session/messages'), '应调 /session/messages 拉消息')

  // 消息行来自 el('button','mem-msg-item')，tagName=BUTTON，用 class 过滤
  const rows = ui.collect(ui.byId.get('mem'), 'BUTTON').filter((b) => b.classes.has('mem-msg-item'))
  assert.ok(rows.length >= 1, '应渲染消息行')
  rows[0].dispatch('click')
  await delay(0)

  assert.equal(ui.probe.state.selectedMessage.excerpt, '真实用户原文')
  const inputs = ui.collect(root, 'INPUT')
  inputs[0].value = '带核验来源的记忆'
  const saveBtn = findButton(root, '保存', ui.collect)
  assert.ok(saveBtn)
  saveBtn.dispatch('click')
  await delay(30)
  const saveCall = ui.calls.filter((c) => c.path === '/session/save').pop()
  assert.ok(saveCall, '选消息后应走 /session/save 而非 /save')
  assert.equal(saveCall.body.source.text, '真实用户原文', 'source.text 必须是选中的原文')
  const ref = saveCall.body.source.sourceRef
  assert.equal(ref.verification, 'host')
  assert.equal(ref.eventSeq, 5)
  assert.equal(ref.messageId, 'msg-5')
  assert.equal(ref.role, 'user')
  assert.equal(ref.sessionId, 'sess-1')
})

test('[收口] 无 preview 能力：隐藏选择入口，保存走 /save 且无 sourceRef', async () => {
  const ui = loadMemory({
    'GET /capabilities': { ok: true, enabled: true, session: { available: true, messagePreview: false } }
  })
  await delay(30)
  assert.equal(ui.probe.state.messagePreview, false)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  ui.probe.openSaveForm()
  await delay(0)
  const root = ui.byId.get('mem')
  assert.ok(!findButton(root, '从当前会话选择消息', ui.collect), '无能力时不得出现选择入口')
  const inputs = ui.collect(root, 'INPUT')
  inputs[0].value = '手工来源记忆'
  const areas = ui.collect(root, 'TEXTAREA')
  areas[0].value = '手工原文'
  findButton(root, '保存', ui.collect).dispatch('click')
  await delay(30)
  const saveCall = ui.calls.filter((c) => c.path === '/save').pop()
  assert.ok(saveCall)
  assert.ok(!saveCall.body.source.sourceRef, '手工来源不应带 sourceRef')
})

test('[收口] 纠错选中 assistant 消息：kind=system_extracted，走 /session/correct 读到 r2', async () => {
  const ui = loadMemory()
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  ui.probe.openCorrection({ id: 'm-1', titleZh: '甲记录', _m: MEM_ROW })
  await delay(0)
  const root = ui.byId.get('mem')
  const modalBox = ui.collect(root, '.mem-modal-box')[0]
  assert.ok(modalBox, '应渲染纠错表单')
  const selects = ui.collect(modalBox, 'SELECT')
  assert.equal(selects.length, 2, '人物选择与来源性质选择应同时存在')
  const kindSelect = selects[1]
  assert.equal(kindSelect.value, 'user_stated', '原记忆为 user_stated 时保持默认')

  findButton(modalBox, '从当前会话选择消息', ui.collect).dispatch('click')
  await delay(30)
  const rows = ui.collect(root, 'BUTTON').filter((b) => b.classes.has('mem-msg-item'))
  const assistantRow = rows.find((b) => allText(b).includes('assistant'))
  assert.ok(assistantRow, '应能选中 assistant 消息')
  assistantRow.dispatch('click')
  await delay(0)
  assert.equal(kindSelect.value, 'system_extracted', '助手消息不作为用户陈述')

  ui.calls.length = 0
  findButton(modalBox, '确认纠错', ui.collect).dispatch('click')
  await delay(30)
  const correctCall = ui.calls.filter((c) => c.path === '/session/correct').pop()
  assert.ok(correctCall, '选消息纠错应走 /session/correct')
  assert.equal(correctCall.body.source.kind, 'system_extracted')
  assert.equal(correctCall.body.source.sourceRef.role, 'assistant')
  assert.equal(correctCall.body.source.text, '真实助手原文')
  assert.ok(ui.byId.get('memToast').textContent.includes('r2'), '服务端返回 revision=2 应显示为 r2')
})

test('[收口] 手动来源纠错保持 user_stated 并走 /correct', async () => {
  const ui = loadMemory()
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  ui.probe.openCorrection({ id: 'm-1', titleZh: '甲记录', _m: MEM_ROW })
  await delay(0)
  const modalBox = ui.collect(ui.byId.get('mem'), '.mem-modal-box')[0]
  const kindSelect = ui.collect(modalBox, 'SELECT')[1]
  assert.equal(kindSelect.value, 'user_stated')

  ui.calls.length = 0
  findButton(modalBox, '确认纠错', ui.collect).dispatch('click')
  await delay(30)
  const correctCall = ui.calls.filter((c) => c.path === '/correct').pop()
  assert.ok(correctCall, '手工来源纠错应走 /correct')
  assert.equal(correctCall.body.source.kind, 'user_stated')
  assert.ok(!correctCall.body.source.sourceRef, '手工来源不应带 sourceRef')
})

// ---------- 请求代际保护 ----------

test('[收口] 迟到请求代际落后不得覆盖新状态', async () => {
  let resolveSlow = null
  let slowIssued = 0
  const ui = loadMemory({
    'POST /query': (ctx) => {
      // 只让第一个带 query='slow' 的请求挂起；后续（含切换范围后）快速返回新数据。
      if (ctx.body && ctx.body.query === 'slow' && slowIssued === 0) {
        slowIssued += 1
        return new Promise((resolve) => { resolveSlow = resolve })
      }
      return { ok: true, items: [{ memory: Object.assign({}, MEM_ROW, { memoryId: 'm-new' }), source: {} }], facets: {} }
    }
  })
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)

  // 搜索触发一个慢请求（debounce 后发出），此刻代际号为 slowEpoch。
  ui.byId.get('memSearch').value = 'slow'
  ui.byId.get('memSearch').dispatch('input')
  await delay(220)
  assert.ok(resolveSlow, '慢请求应已发出')
  const slowEpoch = ui.probe.state.reqEpoch

  // 慢请求未回时切到另一个空间：代际号递增，新请求快速拿到 m-new。
  await ui.probe.chooseSource('local', 'sp-2', '项目乙')
  await delay(40)
  assert.ok(ui.probe.state.reqEpoch > slowEpoch, '范围切换应递增代际号')
  assert.deepEqual(ui.probe.nodes().map((n) => n.id), ['m-new'], '新空间应展示新结果')
  const newCountBefore = ui.probe.state.count

  // 迟到的旧请求返回 m-stale：代际落后，必须丢弃。
  resolveSlow({ ok: true, items: [{ memory: Object.assign({}, MEM_ROW, { memoryId: 'm-stale' }), source: {} }], facets: {} })
  await delay(20)
  assert.equal(ui.probe.state.count, newCountBefore, '迟到响应不得覆盖新状态')
  assert.ok(!ui.probe.nodes().some((n) => n.id === 'm-stale'), '旧响应条目不应出现')
})

test('[新库召回] 详情页“参与回答/停止参与”双向切换是真实 POST /participation', async () => {
  const ui = loadMemory({
    'POST /participation': { ok: true, status: 'updated', memory: { revision: 2, participateInAnswers: true } }
  })
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(20)
  const row = Object.assign({}, MEM_ROW, { participateInAnswers: false })
  ui.probe.openParticipation({ id: 'm-1', titleZh: '甲记录', _m: row })
  await delay(0)
  let root = ui.byId.get('mem')
  let confirm = findButton(root, '确认参与', ui.collect)
  assert.ok(confirm, '未参与时应出现确认参与按钮')
  confirm.dispatch('click')
  await delay(30)
  let call = ui.calls.filter((c) => c.path === '/participation').pop()
  assert.ok(call, '参与设置应 POST /participation')
  assert.equal(call.body.participateInAnswers, true)
  assert.equal(call.body.expectedRevision, 1)

  const row2 = Object.assign({}, MEM_ROW, { participateInAnswers: true, revision: 2 })
  ui.probe.openParticipation({ id: 'm-1', titleZh: '甲记录', _m: row2 })
  await delay(0)
  root = ui.byId.get('mem')
  confirm = findButton(root, '确认停止参与', ui.collect)
  assert.ok(confirm, '已参与时应出现停止参与按钮')
  confirm.dispatch('click')
  await delay(30)
  call = ui.calls.filter((c) => c.path === '/participation').pop()
  assert.equal(call.body.participateInAnswers, false)
})

test('[新库召回] 查看模式下参与按钮只读，不发 POST', async () => {
  const ui = loadMemory()
  await delay(30)
  await ui.probe.chooseSource('local', 'sp-1', '项目甲', { view: true })
  await delay(20)
  ui.calls.length = 0
  ui.probe.openParticipation({ id: 'm-1', titleZh: '甲记录', _m: MEM_ROW })
  await delay(20)
  assert.equal(ui.calls.filter((c) => c.method === 'POST' && c.path === '/participation').length, 0)
})
