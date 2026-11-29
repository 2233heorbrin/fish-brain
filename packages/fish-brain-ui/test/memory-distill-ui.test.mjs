// MEMORY-DISTILL-01 前端闭环：用 vm sandbox + DOM 替身驱动真实 assets/js/memory.js，
// 断言待确认候选的查看、编辑确认、拒绝、手动提炼、只读边界与请求代际。
// 后端语义由 test/memory-distill.test.mjs 覆盖；这里只验证 UI 是否按真实契约接线。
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

function candidate(id, title, body, originType, reasonCodes) {
  return {
    candidateId: id, spaceId: 'sp-1', sessionKey: 'k-1', sourceSeq: 5, messageId: 'msg-5',
    originType, title, body,
    sourceRef: {
      verification: 'host', sessionId: 'sess-1', sessionCreatedAt: ISO, sessionKey: 'k-1',
      eventSeq: 5, messageId: 'msg-5', role: originType === 'user_stated' ? 'user' : 'assistant',
      eventTime: ISO, excerpt: body
    },
    reasonCodes, sourceHash: 'abcdef1234567890', status: 'pending', revision: 1,
    confirmedMemoryId: null, createdAt: ISO, updatedAt: ISO
  }
}

const C1 = candidate('cand-1', '用户偏好深色主题', '请把主题设为深色并保存。', 'user_stated', ['EVIDENCE_MISSING'])
const C2 = candidate('cand-2', '助手推断的交付窗口', '推断交付窗口在周五。', 'model_inferred', ['INFERRED_ONLY', 'ROLE_DOWNGRADED'])
const DISTILL_STATUS = {
  ok: true,
  status: { available: true, adapters: { source: 'source-adapter', model: 'model-adapter' }, progress: { lastSeq: 5 }, fault: null }
}

function defaultRoutes(overrides = {}) {
  return Object.assign({
    'GET /capabilities': { ok: true, enabled: true, session: { available: true, messagePreview: true, remoteAccess: true } },
    'GET /spaces': { ok: true, spaces: [SPACE] },
    'GET /session/context': { ok: true, session: SESSION, binding: BINDING },
    'GET /revision': { ok: true, revision: 7 },
    'POST /query': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /query': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /people': { ok: true, people: [] },
    'GET /topics': { ok: true, topics: [] },
    'GET /history': { ok: true, history: [] },
    'GET /view/list': { ok: true, items: [{ memory: MEM_ROW, source: {} }], facets: {} },
    'GET /view/history': { ok: true, history: [] },
    'GET /distill/candidates': { ok: true, candidates: [] },
    'GET /distill/status': DISTILL_STATUS,
    'POST /distill/run': { ok: true, status: 'ok', inserted: 0, skipped: 0, nextSeq: 0, candidates: [] },
    'POST /distill/confirm': { ok: true, status: 'confirmed', memoryId: 'mem-9', candidate: C1 },
    'POST /distill/reject': { ok: true, status: 'rejected', candidate: C1 }
  }, overrides)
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
    calls.push({ path, method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {}, json, url: url.toString() })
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
function drawerButtonTexts(root, collect) {
  return collect(root, 'BUTTON').map((b) => b.textContent)
}
function findModal(ui) {
  return ui.collect(ui.byId.get('mem'), 'DIV').filter((n) => n.classes.has('mem-modal'))[0]
}
function distillWrites(ui) {
  return ui.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/distill/'))
}

test('[候选1] 列表渲染、pending 计数、来源指针与适配器状态', async () => {
  const ui = loadMemory({
    'GET /distill/candidates': { ok: true, candidates: [C1, C2] },
    'GET /distill/status': DISTILL_STATUS
  })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)

  assert.equal(ui.probe.state.distill.pendingCount, 2)
  assert.match(ui.byId.get('memFootText').textContent, /待确认候选：2/)
  ui.byId.get('memManage').dispatch('click')
  const texts = drawerButtonTexts(ui.byId.get('memDrawer'), ui.collect)
  assert.ok(texts.includes('查看候选 · 用户偏好深色主题'))
  assert.ok(texts.includes('查看候选 · 助手推断的交付窗口'))
  assert.match(allText(ui.byId.get('memDrawer')), /来源=source-adapter · 模型=model-adapter · 可用/)
  assert.equal(distillWrites(ui).length, 0)

  findButton(ui.byId.get('memDrawer'), '查看候选 · 用户偏好深色主题', ui.collect).dispatch('click')
  await delay(5)
  const detail = allText(ui.byId.get('memDetail'))
  assert.match(detail, /用户明确表达/)
  assert.match(detail, /请把主题设为深色并保存/)
  assert.match(detail, /sess-1/)
  assert.match(detail, /#5/)
  assert.match(detail, /msg-5/)
  assert.match(detail, /user/)
  assert.match(detail, /EVIDENCE_MISSING/)
  assert.match(detail, /abcdef123456/)
  assert.equal(distillWrites(ui).length, 0)
})

test('[候选2] 读取错误与“无候选”分别显示', async () => {
  const uiErr = loadMemory({ 'GET /distill/candidates': { ok: false, code: 'DISTILL_UNAVAILABLE', message: '提炼能力未就绪' } })
  await uiErr.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  assert.equal(uiErr.probe.state.distill.loadState, 'error')
  assert.match(uiErr.probe.state.distill.error, /提炼能力未就绪/)
  uiErr.byId.get('memManage').dispatch('click')
  assert.match(allText(uiErr.byId.get('memDrawer')), /候选读取失败：提炼能力未就绪/)

  const uiEmpty = loadMemory({ 'GET /distill/candidates': { ok: true, candidates: [] } })
  await uiEmpty.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  assert.equal(uiEmpty.probe.state.distill.loadState, 'empty')
  uiEmpty.byId.get('memManage').dispatch('click')
  assert.match(allText(uiEmpty.byId.get('memDrawer')), /当前空间暂无待确认候选/)
})

test('[候选3] 编辑后确认走 /distill/confirm，人工编辑留痕且幂等', async () => {
  let candidates = [C1]
  const posted = []
  const ui = loadMemory({
    'GET /distill/candidates': () => ({ ok: true, candidates: candidates.slice() }),
    'POST /distill/confirm': ({ body }) => {
      posted.push(body)
      candidates = []
      return { ok: true, status: 'confirmed', memoryId: 'mem-9', candidate: { ...C1, status: 'confirmed', confirmedMemoryId: 'mem-9' } }
    }
  })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.probe.selectDistill(C1.candidateId)
  findButton(ui.byId.get('memDetail'), '编辑并确认', ui.collect).dispatch('click')
  const modal = findModal(ui)
  assert.ok(modal)
  assert.match(allText(modal), /来源性质按最终正文重新判定/)
  assert.match(allText(modal), /只有逐字保留用户原话时才记为「用户明确表达」/)
  const areas = ui.collect(modal, 'TEXTAREA')
  assert.equal(areas.length, 1)
  areas[0].value = '用户改后的正文'
  findButton(modal, '编辑并确认', ui.collect).dispatch('click')
  await delay(60)

  assert.equal(posted.length, 1)
  assert.equal(posted[0].candidateId, 'cand-1')
  assert.equal(posted[0].spaceId, 'sp-1')
  assert.equal(posted[0].expectedRevision, 1)
  assert.deepEqual(posted[0].edits, { title: C1.title, body: '用户改后的正文' })
  assert.match(posted[0].reason, /人工编辑后确认（来源性质按最终正文判定）/)
  assert.match(ui.byId.get('memToast').textContent, /候选已确认为记忆 · 人工编辑/)
  assert.equal(ui.probe.state.distill.pendingCount, 0)
  assert.equal(ui.probe.state.distill.selectedId, null)
  assert.equal(ui.calls.filter((c) => c.path === '/distill/confirm' && c.method === 'POST').length, 1)
})

test('[候选4] 重复确认返回 idempotent 时按幂等提示，无第二条写入', async () => {
  let candidates = [C1]
  const posted = []
  const ui = loadMemory({
    'GET /distill/candidates': () => ({ ok: true, candidates: candidates.slice() }),
    'POST /distill/confirm': ({ body }) => {
      posted.push(body)
      return { ok: true, status: 'idempotent', memoryId: 'mem-9', candidate: { ...C1, status: 'confirmed', confirmedMemoryId: 'mem-9' } }
    }
  })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.probe.openDistillConfirmForm(C1)
  const modal = findModal(ui)
  findButton(modal, '编辑并确认', ui.collect).dispatch('click')
  await delay(60)
  assert.equal(posted.length, 1)
  assert.match(ui.byId.get('memToast').textContent, /已确认（幂等，无第二条记录）/)
  assert.equal(distillWrites(ui).filter((c) => c.path === '/distill/confirm').length, 1)
})

test('[候选5] 拒绝后候选不再显示', async () => {
  let candidates = [C1]
  const posted = []
  const ui = loadMemory({
    'GET /distill/candidates': () => ({ ok: true, candidates: candidates.slice() }),
    'POST /distill/reject': ({ body }) => {
      posted.push(body)
      candidates = []
      return { ok: true, status: 'rejected', candidate: { ...C1, status: 'rejected' } }
    }
  })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.probe.selectDistill(C1.candidateId)
  findButton(ui.byId.get('memDetail'), '拒绝候选', ui.collect).dispatch('click')
  await delay(60)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].candidateId, 'cand-1')
  assert.equal(posted[0].spaceId, 'sp-1')
  assert.equal(ui.probe.state.distill.pendingCount, 0)
  assert.equal(ui.probe.state.distill.selectedId, null)
  assert.equal(ui.calls.filter((c) => c.path === '/distill/confirm' && c.method === 'POST').length, 0)
})

test('[候选6] space-view 可查看候选，确认/拒绝/手动提炼零写请求', async () => {
  const ui = loadMemory({ 'GET /distill/candidates': { ok: true, candidates: [C1] } })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲', { view: true })
  await delay(60)
  assert.equal(ui.probe.state.viewMode, 'view')
  assert.equal(ui.probe.state.distill.pendingCount, 1)
  ui.byId.get('memManage').dispatch('click')
  assert.ok(!drawerButtonTexts(ui.byId.get('memDrawer'), ui.collect).includes('手动提炼一次'))

  ui.probe.selectDistill(C1.candidateId)
  const confirmBtn = findButton(ui.byId.get('memDetail'), '编辑并确认', ui.collect)
  const rejectBtn = findButton(ui.byId.get('memDetail'), '拒绝候选', ui.collect)
  assert.ok(confirmBtn && rejectBtn)
  assert.equal(confirmBtn.disabled, true)
  assert.equal(rejectBtn.disabled, true)

  await ui.probe.distillReject(C1)
  await ui.probe.runDistill()
  ui.probe.openDistillConfirmForm(C1)
  await delay(20)
  assert.equal(distillWrites(ui).length, 0)
  assert.match(ui.byId.get('memToast').textContent, /查看模式（只读）不发起写请求/)
})

test('[候选7] owner 手动提炼带会话标识并标明手动触发', async () => {
  let candidates = []
  const posted = []
  const ui = loadMemory({
    'GET /distill/candidates': () => ({ ok: true, candidates: candidates.slice() }),
    'POST /distill/run': ({ body }) => {
      posted.push(body)
      candidates = [C1]
      return { ok: true, status: 'ok', inserted: 1, skipped: 0, nextSeq: 6, candidates: [C1.candidateId] }
    }
  })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(60)
  ui.byId.get('memManage').dispatch('click')
  findButton(ui.byId.get('memDrawer'), '手动提炼一次', ui.collect).dispatch('click')
  await delay(60)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].spaceId, 'sp-1')
  assert.equal(posted[0].sessionId, 'sess-1')
  assert.equal(ui.probe.state.distill.pendingCount, 1)
  assert.match(ui.byId.get('memToast').textContent, /手动触发，不是自动订阅/)
})

test('[候选8] 请求代际：范围切换后旧候选响应被丢弃', async () => {
  let slowStarted = false
  const ui = loadMemory({
    'GET /distill/candidates': async ({ url }) => {
      const spaceId = url.searchParams.get('spaceId')
      if (spaceId === 'sp-1' && !slowStarted) {
        slowStarted = true
        await delay(80)
        return { ok: true, candidates: [C1] }
      }
      return { ok: true, candidates: [C2] }
    }
  })
  await ui.probe.chooseSource('local', 'sp-1', '项目甲')
  await delay(10)
  const epoch = ui.probe.state.reqEpoch
  await ui.probe.chooseSource('local', 'sp-2', '项目乙')
  assert.ok(ui.probe.state.reqEpoch > epoch)
  await delay(140)
  assert.deepEqual(ui.probe.state.distill.candidates.map((c) => c.title), [C2.title])
  assert.equal(ui.probe.state.distill.pendingCount, 1)
})
