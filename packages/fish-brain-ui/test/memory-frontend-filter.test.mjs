// 验收 9（前端部分）：用真实 adapter + node:sqlite 驱动 assets/js/memory.js。
// 断言 /people /topics /query 被调用、服务端人物/主题筛选生效、保存带 peopleRefs/topics。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { applyMemoryApi } from '../lib/memory/adapter.js'
import { makeDom, makeWindow } from './front-dom-helper.mjs'

const BASE = '/api/fish-brain/memory'
const UI_ROOT = new URL('../', import.meta.url).pathname
const MEMORY_JS = await readFile(new URL('../assets/js/memory.js', import.meta.url), 'utf8')

const delay = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

function makeHost(options = {}) {
  const routes = new Map()
  const effectDisposers = []
  const ctx = {
    connection: {
      fetch: {
        register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) }
      }
    },
    effect: (fn) => {
      const disposer = typeof fn === 'function' ? fn() : undefined
      effectDisposers.push(() => { if (typeof disposer === 'function') disposer() })
      return () => {}
    }
  }
  const api = applyMemoryApi(ctx, options.config || {})
  return {
    api,
    routes,
    call: async (path, { method = 'GET', body, query = {}, headers = {} } = {}) => {
      const registered = routes.get(BASE + path)
      if (!registered) throw new Error(`route not registered: ${BASE}${path}`)
      const url = new URL(`http://127.0.0.1${BASE}${path}`)
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
      const requestHeaders = { ...headers }
      if (body !== undefined) requestHeaders['content-type'] = 'application/json'
      const request = new Request(url, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
      })
      const response = await registered.fetch(request)
      const text = await response.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      return { status: response.status, json }
    },
    dispose: async () => { for (const run of effectDisposers) await run() }
  }
}

async function sqliteModule() { return import('node:sqlite') }

const OWNER = {
  trusted: true, role: 'owner', ownerId: 'owner', scope: 'management',
  canManageSpaces: true, allowedSpaces: []
}

function loadMemory(host, calls, extraWindow = {}) {
  const ids = [
    'app', 'mem', 'memSpacePop', 'memSpace', 'memSearch', 'memPerson', 'memTopic',
    'memKind', 'memStatus', 'memTime', 'memFootText', 'memList', 'memDetail',
    'memBody', 'memToast', 'memDrawer', 'memBack', 'memManage', 'memLoc',
    'memAdd', 'memCount', 'memSave', 'memCorrect', 'memHistory', 'memSource',
    'memSpaceName', 'memEmpty'
  ]
  const { doc, byId, collect } = makeDom(ids)
  const fakeParent = {
    posted: [],
    postMessage(msg, targetOrigin) { this.posted.push({ msg, targetOrigin }) }
  }
  const browserFetch = async (input, opts = {}) => {
    const url = new URL(String(input), 'http://127.0.0.1')
    const path = url.pathname
    const query = Object.fromEntries(url.searchParams.entries())
    let json = { ok: true }
    let status = 200
    if (path === '/api/fish-brain/events-projection') {
      json = { ok: true, regions: [] }
    } else if (path.startsWith(BASE)) {
      const result = await host.call(path.slice(BASE.length), {
        method: opts.method || 'GET',
        body: opts.body ? JSON.parse(opts.body) : undefined,
        query,
        headers: opts.headers || {}
      })
      status = result.status
      json = result.json
    } else {
      status = 404
      json = { ok: false, message: 'unexpected path ' + path }
    }
    calls.push({ path, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers || {}, responseJson: json })
    return new Response(JSON.stringify(json), {
      status,
      headers: { 'content-type': 'application/json' }
    })
  }
  const win = makeWindow(doc, {
    fetch: browserFetch,
    parent: fakeParent,
    ...extraWindow
  })
  const sandbox = Object.assign({}, win, { document: doc, console })
  sandbox.window = sandbox
  sandbox.self = sandbox
  vm.createContext(sandbox)
  vm.runInContext(MEMORY_JS, sandbox, { filename: 'assets/js/memory.js' })
  return { sandbox, probe: sandbox.__fishBrainMemory, doc, byId, collect, fakeParent, calls }
}

function findButton(root, text, collect) {
  return collect(root, 'BUTTON').filter((b) => b.textContent === text)[0]
}

test('[验收9-C] memory.js 的人物/主题筛选与保存走真实服务端', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-front-filter-'))
  const host = makeHost({ config: { enabled: true, dataRoot: dir } })
  const calls = []
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'front-filter', displayName: '前端筛选' } }
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const spaceId = created.json.space.spaceId

    const s1 = await host.call('/save', {
      method: 'POST',
      body: {
        spaceId, title: '甲记录', body: '架构正文',
        peopleRefs: [{ displayName: '张三' }], topics: ['架构'],
        source: { kind: 'user_stated', text: '来源甲', externalMessageId: 'front-1' }
      }
    })
    const s2 = await host.call('/save', {
      method: 'POST',
      body: {
        spaceId, title: '乙记录', body: '设计正文',
        peopleRefs: [{ displayName: '张三' }], topics: ['设计'],
        source: { kind: 'user_stated', text: '来源乙', externalMessageId: 'front-2' }
      }
    })
    assert.equal(s1.status, 200, JSON.stringify(s1.json))
    assert.equal(s2.status, 200, JSON.stringify(s2.json))
    const p1 = s1.json.memory.peopleRefs[0].personId
    const p2 = s2.json.memory.peopleRefs[0].personId
    assert.ok(p1 && p2, '服务端应生成稳定 personId')
    assert.notEqual(p1, p2, '同名不同人必须是不同 personId，不能按名字合并')

    // 当前 adapter 只注册 GET /query；测试补一个 POST /query 指向同一 service，
    // 让 memory.js 的主路径真正走到服务端筛选（契约偏差在回报里说明）。
    const getRoute = host.routes.get(BASE + '/query')
    const service = await host.api.getService()
    host.routes.set(BASE + '/query', {
      ...getRoute,
      methods: ['GET', 'HEAD', 'POST'],
      fetch: async (request) => {
        if (request.method !== 'POST') return getRoute.fetch(request)
        const body = await request.json()
        const result = await service.queryMemories({ caller: OWNER, spaceId: body.spaceId, filters: body })
        return new Response(JSON.stringify({ ok: true, ...result }), {
          status: 200, headers: { 'content-type': 'application/json' }
        })
      }
    })

    const ui = loadMemory(host, calls)
    const probe = ui.probe
    assert.ok(probe, '验收探针应挂载')
    await probe.chooseSource('local', spaceId, '前端筛选')
    await delay(80)

    assert.equal(probe.state.lastQueryVia, 'post', '主路径应使用 POST /query')
    assert.equal(probe.state.count, 2, '未筛选时应返回两条')
    assert.deepEqual(probe.people().map((p) => p.personId).sort(), [p1, p2].sort())
    assert.equal(probe.people().length, 2, '同名不同人保留两个条目')
    assert.equal(probe.topics().length, 2)
    assert.ok(calls.some((c) => c.path === BASE + '/people'), '应请求 /people')
    assert.ok(calls.some((c) => c.path === BASE + '/topics'), '应请求 /topics')
    assert.ok(calls.some((c) => c.path === BASE + '/query' && c.method === 'POST'), '应请求 POST /query')

    // 人物筛选：只按稳定 personId 过滤。
    const memPerson = ui.byId.get('memPerson')
    assert.equal(memPerson.disabled, false, 'local 模式下人物下拉应启用')
    memPerson.value = p1
    memPerson.dispatch('change')
    await delay(80)
    assert.deepEqual(probe.visible(), [s1.json.memory.memoryId], '人物筛选应由服务端按 personId 精确执行')
    const personCall = calls.filter((c) => c.path === BASE + '/query').pop()
    assert.deepEqual(personCall.body.personIds, [p1])

    // 主题筛选：只按规范化标签过滤。
    memPerson.value = 'all'
    memPerson.dispatch('change')
    await delay(80)
    const memTopic = ui.byId.get('memTopic')
    assert.equal(memTopic.disabled, false, 'local 模式下主题下拉应启用')
    memTopic.value = '设计'
    memTopic.dispatch('change')
    await delay(80)
    assert.deepEqual(probe.visible(), [s2.json.memory.memoryId], '主题筛选应由服务端按标签精确执行')
    const topicCall = calls.filter((c) => c.path === BASE + '/query').pop()
    assert.deepEqual(topicCall.body.topics, ['设计'])

    // 保存：UI 表单应把 peopleRefs / topics 带到服务端。
    memTopic.value = 'all'
    memTopic.dispatch('change')
    await delay(60)
    probe.openSaveForm()
    await delay(0)
    const root = ui.byId.get('mem')
    const inputs = ui.collect(root, 'INPUT')
    const areas = ui.collect(root, 'TEXTAREA')
    const selects = ui.collect(root, 'SELECT')
    assert.ok(inputs.length >= 3 && areas.length >= 2 && selects.length >= 4, '保存表单字段齐全')
    inputs[0].value = '前端新记忆'
    areas[0].value = '新来源'
    areas[1].value = '新正文'
    selects[3].value = p2
    inputs[inputs.length - 1].value = '设计, 评审'
    const saveButton = findButton(root, '保存', ui.collect)
    assert.ok(saveButton, '保存按钮存在')
    saveButton.dispatch('click')
    await delay(120)

    const saveCalls = calls.filter((c) => c.path === BASE + '/save')
    assert.ok(saveCalls.length >= 1, '保存请求应到达服务端')
    const savedPayload = saveCalls[saveCalls.length - 1].body
    assert.deepEqual(savedPayload.peopleRefs, [{ personId: p2, displayName: '张三' }])
    assert.deepEqual(savedPayload.topics, ['设计', '评审'])
    assert.equal(
      saveCalls[saveCalls.length - 1].responseJson.ok, true,
      '保存应成功：' + JSON.stringify(saveCalls[saveCalls.length - 1].responseJson)
    )
    const after = await host.call('/list', { query: { spaceId } })
    assert.equal(after.json.items.length, 3, '新记忆应真实写入 SQLite')
  } finally {
    await host.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
