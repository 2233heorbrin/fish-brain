// MEMORY-GLOBAL-PROVIDER-UI-01 前端闭环：用 vm sandbox + DOM 替身驱动真实 assets/js/memory.js，
// 断言“记忆管理 → 记忆插件（全局设置）→ 更换记忆插件”在同一抽屉内进入/返回，
// 当前实现身份与能力来自真实 capabilities/provider，无其他插件时下一步禁用，且全程零写入。
// 后端语义由 memory-provider-factory.test.mjs 覆盖；这里只验证 UI 是否按真实契约接线。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { makeDom, makeWindow } from './front-dom-helper.mjs'

const BASE = '/api/fish-brain/memory'
const MEMORY_JS = await readFile(new URL('../assets/js/memory.js', import.meta.url), 'utf8')
const delay = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const ISO = '2026-01-01T00:00:00.000Z'

const IDS = [
  'app', 'mem', 'memSpacePop', 'memSpace', 'memSearch', 'memPerson', 'memTopic',
  'memKind', 'memStatus', 'memTime', 'memFootText', 'memList', 'memDetail',
  'memBody', 'memToast', 'memDrawer', 'memBack', 'memManage', 'memLoc',
  'memAdd', 'memCount', 'memSave', 'memCorrect', 'memHistory', 'memSource',
  'memSpaceName', 'memEmpty'
]

const SPACE = { spaceId: 'sp-1', displayName: '项目甲' }
const SESSION = { sessionId: 'sess-1', sessionCreatedAt: ISO, isSeeded: false }
const BINDING = { status: 'active', spaceId: 'sp-1', spaceName: '项目甲', bindingId: 'b-1', revision: 7, createdAt: ISO }
const MEM_ROW = {
  memoryId: 'm-1', title: '甲记录', body: '正文', sourceKind: 'user_stated',
  status: 'active', formedAt: ISO, createdAt: ISO, peopleRefs: [], topics: [], revision: 1, retention: 'normal'
}

// 真实 /capabilities 形状：backend/provider/optional 来自 provider-factory 声明常量。
const CAPS = {
  ok: true, enabled: true,
  contract: 'built-in-local-memory', backend: 'builtin-sqlite', schema: 'memory-core-v1',
  write: true, scopes: ['management', 'space-view', 'session'],
  provider: {
    backendId: 'builtin-sqlite', contractVersion: 'memory-core-v1', nodeSqlite: true,
    perSpaceDatabase: true, transactionalRevision: true, registryBindings: true,
    personRevisionHistory: true, schemaVersion: 'memory-core-v1', callbackMode: 'sync'
  },
  optional: { importExport: false, migration: false, externalSwitching: false, remoteAsyncTransaction: false },
  session: { available: true, messagePreview: true, remoteAccess: true }
}

function defaultRoutes(overrides = {}) {
  return Object.assign({
    'GET /capabilities': CAPS,
    'GET /spaces': { ok: true, spaces: [SPACE] },
    'GET /session/context': { ok: true, session: SESSION, binding: BINDING },
    'GET /revision': { ok: true, revision: 7 },
    'POST /query': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /query': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /people': { ok: true, people: [] },
    'GET /topics': { ok: true, topics: [] },
    'GET /history': { ok: true, history: [] },
    'GET /view/list': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /view/history': { ok: true, history: [] }
  }, overrides)
}

function loadMemory(overrides = {}) {
  const routes = defaultRoutes(overrides)
  const { doc, byId, collect } = makeDom(IDS)
  const calls = []
  const browserFetch = async (input, opts = {}) => {
    const url = new URL(String(input), 'http://127.0.0.1')
    const path = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : url.pathname
    const method = opts.method || 'GET'
    let json = { ok: true }
    if (path === '/events-projection') json = { ok: true, regions: [] }
    else {
      const key = method + ' ' + path
      let handler = routes[key]
      if (handler === undefined) handler = routes[method + ' ' + path.split('?')[0]]
      json = handler === undefined ? { ok: false, code: 'NO_ROUTE', message: key } : handler
    }
    calls.push({ path, method, body: opts.body ? JSON.parse(opts.body) : null })
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const win = makeWindow(doc, { fetch: browserFetch, parent: { posted: [], postMessage() {} } })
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
function writes(ui) {
  // POST /query 是读取查询（主路径），不算写入；真正的写操作是 save/correct/bind/people/distill 等。
  return ui.calls.filter((c) => c.method !== 'GET' && c.method !== 'HEAD' && c.path !== '/query')
}

test('[全局入口1] 管理抽屉展示全局设置与更换入口，当前实现来自真实 capabilities', async () => {
  const ui = loadMemory()
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.byId.get('memManage').dispatch('click')
  const dw = ui.byId.get('memDrawer')
  const texts = ui.collect(dw, 'BUTTON').map((b) => b.textContent)
  assert.ok(texts.includes('更换记忆插件'))
  const t = allText(dw)
  assert.match(t, /记忆插件 · 全局设置/)
  assert.match(t, /适用于所有现有空间和以后新建空间/)
  assert.match(t, /当前：内置本地记忆/)
  assert.match(t, /当前使用/)
  // 管理页不暴露 backendId 等开发标识
  assert.doesNotMatch(t, /builtin-sqlite/)
  assert.equal(writes(ui).length, 0)
})

test('[全局入口2] 更换在同一抽屉内进入，不新建模态；清楚按钮+三步状态+当前插件本地事实', async () => {
  const ui = loadMemory()
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.byId.get('memManage').dispatch('click')
  findButton(ui.byId.get('memDrawer'), '更换记忆插件', ui.collect).dispatch('click')
  assert.equal(ui.probe.state.drawerPage, 'switch')
  const dw = ui.byId.get('memDrawer')
  assert.equal(dw.hidden, false)
  assert.equal(ui.collect(ui.byId.get('mem'), 'DIV').filter((n) => n.classes.has('mem-modal')).length, 0)
  const t = allText(dw)
  assert.match(t, /更换记忆插件/)
  assert.match(t, /全局设置/)
  assert.match(t, /更换适用于所有现有空间和以后新建的空间/)
  // 三步状态、当前插件本地事实与可写为产品文案
  assert.match(t, /选择插件/)
  assert.match(t, /处理记忆/)
  assert.match(t, /确认更换/)
  assert.match(t, /内置本地记忆/)
  assert.match(t, /本地存储 · 每空间独立 SQLite/)
  assert.match(t, /写入开启/)
  // 步骤条与当前卡片用清楚组件，按钮非无边框文字链接
  assert.ok(ui.collect(dw, 'DIV').some((n) => n.classes.has('dw-steps')))
  assert.ok(ui.collect(dw, 'DIV').some((n) => n.classes.has('dw-cur-card')))
  assert.ok(ui.collect(dw, 'BUTTON').filter((b) => b.classes.has('d-btn-solid')).length >= 2)
  // 开发材料不出现在页面文案（留在报告）
  assert.doesNotMatch(t, /契约/)
  assert.doesNotMatch(t, /built-in-local-memory/)
  assert.doesNotMatch(t, /memory-core-v1/)
  assert.doesNotMatch(t, /事务回调|sync/)
  assert.doesNotMatch(t, /builtin-sqlite/)
  assert.doesNotMatch(t, /注册表|测试替身|HTTP\/MCP|PowerContext/)
  assert.equal(writes(ui).length, 0)
})

test('[全局入口3] 无其他插件：候选不进正式列表，下一步禁用并给出原因', async () => {
  const ui = loadMemory()
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.byId.get('memManage').dispatch('click')
  findButton(ui.byId.get('memDrawer'), '更换记忆插件', ui.collect).dispatch('click')
  const dw = ui.byId.get('memDrawer')
  const t = allText(dw)
  assert.match(t, /暂无其他可用记忆插件，当前无法继续更换/)
  const next = findButton(dw, '下一步', ui.collect)
  assert.ok(next)
  assert.equal(next.disabled, true)
  assert.match(t, /下一步已禁用：暂无其他可用记忆插件/)
  assert.equal(writes(ui).length, 0)
})

test('[全局入口4] 返回/关闭重开都回到正常管理页；Esc 先返回管理再关闭', async () => {
  const ui = loadMemory()
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  const open = () => ui.byId.get('memManage').dispatch('click')
  open()
  findButton(ui.byId.get('memDrawer'), '更换记忆插件', ui.collect).dispatch('click')
  assert.equal(ui.probe.state.drawerPage, 'switch')
  // 返回按钮
  findButton(ui.byId.get('memDrawer'), '返回', ui.collect).dispatch('click')
  assert.equal(ui.probe.state.drawerPage, 'manage')
  assert.ok(ui.collect(ui.byId.get('memDrawer'), 'BUTTON').some((b) => b.textContent === '更换记忆插件'))
  // 再进入，Esc 先返回管理
  findButton(ui.byId.get('memDrawer'), '更换记忆插件', ui.collect).dispatch('click')
  ui.doc.dispatch('keydown', { key: 'Escape' })
  assert.equal(ui.probe.state.drawerPage, 'manage')
  // 关闭后重开为管理页
  ui.probe.closeDrawer()
  open()
  assert.equal(ui.probe.state.drawerPage, 'manage')
  assert.equal(writes(ui).length, 0)
})

test('[全局入口5] 未启用/缺字段时如实显示未获取，不臆造已兼容', async () => {
  const ui = loadMemory({
    'GET /capabilities': { ok: true, enabled: false }
  })
  await delay(60)
  ui.byId.get('memManage').dispatch('click')
  findButton(ui.byId.get('memDrawer'), '更换记忆插件', ui.collect).dispatch('click')
  const t = allText(ui.byId.get('memDrawer'))
  assert.match(t, /未启用/)
  assert.match(t, /未获取已登记实现/)
  assert.equal(writes(ui).length, 0)
})

test('[全局入口6] 查看模式仍可进入更换页但零写入；当前插件只显示真实名称', async () => {
  const ui = loadMemory()
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.probe.setViewMode('view')
  ui.byId.get('memManage').dispatch('click')
  findButton(ui.byId.get('memDrawer'), '更换记忆插件', ui.collect).dispatch('click')
  assert.equal(ui.probe.state.drawerPage, 'switch')
  assert.match(allText(ui.byId.get('memDrawer')), /内置本地记忆/)
  assert.equal(writes(ui).length, 0)
})
