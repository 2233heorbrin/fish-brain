// MEMORY-ORG-TIME-FIX: host millisecond createdAt compatibility.
// Exercises the real adapter -> service -> provider -> node:sqlite chain with
// synthetic rc.5 host headers whose createdAt is a non-negative safe-integer
// epoch millisecond number (the authoritative @deepseek-ai/dsh-session type),
// not an ISO string. No real session bodies and no real binding database are
// touched: every dataRoot is a temporary directory and all data is synthetic.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

import { applyMemoryApi } from '../lib/memory/adapter.js'
import { ERROR_CODES, sessionIdentity } from '../lib/memory/core.js'

const BASE = '/api/fish-brain/memory'
const MS = 1795855878229
const MS_ISO = new Date(MS).toISOString() // '2026-11-28T08:51:18.229Z'
const MS_FRAC = 1795855878123
const MS_FRAC_ISO = new Date(MS_FRAC).toISOString()
const MS_OTHER = 1795855879000
const MS_OTHER_ISO = new Date(MS_OTHER).toISOString()
const LEGACY_ISO = '2026-11-27T01:00:00.000Z'

async function tempRoot(prefix = 'memtime-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function rmEventually(root) {
  let lastError
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch (error) {
      if (error && error.code !== 'EBUSY' && error.code !== 'EPERM') throw error
      lastError = error
      await delay(50)
    }
  }
  void lastError
}

function admin() {
  return {
    trusted: true, role: 'owner', ownerId: 'owner', scope: 'management',
    canManageSpaces: true, allowedSpaces: []
  }
}

function makeHost(options = {}) {
  const routes = new Map()
  const effectDisposers = []
  const ctx = {
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) } } },
    effect: (fn) => { const d = fn(); effectDisposers.push(d); return () => {} }
  }
  // Keep the adapter's real getService (same provider instance the routes use)
  // and the real node:sqlite module selected by the adapter's config.
  const api = applyMemoryApi(ctx, options.config || {})
  return {
    api,
    call: async (path, { method = 'GET', body, query = {}, headers = {} } = {}) => {
      const registered = routes.get(BASE + path)
      if (!registered) throw new Error(`route not registered: ${BASE}${path}`)
      const url = new URL(`http://127.0.0.1${BASE}${path}`)
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
      const requestHeaders = { ...headers }
      if (body !== undefined) requestHeaders['content-type'] = 'application/json'
      const response = await registered.fetch(new Request(url, {
        method, headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
      }))
      const text = await response.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = text }
      return { status: response.status, json }
    },
    dispose: async () => { for (const d of effectDisposers) if (typeof d === 'function') await d() }
  }
}

function syntheticSession(createdAt, overrides = {}) {
  const header = {
    id: 'ms-session', createdAt, cwd: 'D:/SYNTHETIC/NO-REAL-PATH',
    parentSession: null, isSeeded: false, delegationDepth: 0, ...(overrides.header || {})
  }
  const events = overrides.events || []
  return { header, events, formatStatus: overrides.formatStatus || 'current' }
}

function syntheticQuery(sessions) {
  const state = { sessions }
  return {
    state,
    async listSessions() {
      return state.sessions.map((item) => ({
        header: structuredClone(item.header),
        live: true, persisted: true, formatStatus: item.formatStatus || 'current'
      }))
    },
    async readSession(sessionId) {
      const item = state.sessions.find((entry) => entry.header.id === sessionId)
      if (!item) return null
      return { session: structuredClone(item.header), events: structuredClone(item.events) }
    }
  }
}

// --- 用例1: 真实宿主毫秒 createdAt 由 400 修复为 200，返回正确 ISO ------------
test('[时间兼容1] 宿主毫秒 number createdAt 经 /session/context 得到正确 ISO 身份', async () => {
  const root = await tempRoot('memtime-ms-')
  const query = syntheticQuery([syntheticSession(MS)])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const res = await host.call('/session/context', { query: { sessionId: 'ms-session' } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionId, 'ms-session')
    assert.equal(res.json.session.sessionCreatedAt, MS_ISO)
    assert.equal(res.json.session.sessionCreatedAt, new Date(MS).toISOString())
    assert.equal(res.json.binding.status, 'none')
    // 核心 sessionIdentity 拒绝数字字符串 createdAt；证明归一化必须在 adapter 边界发生。
    assert.throws(() => sessionIdentity('ms-session', String(MS)), /ISO timestamp/)
    assert.equal(typeof sessionIdentity('ms-session', MS_ISO).sessionKey, 'string')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 用例2: 毫秒精度、0 时间、合法旧 ISO 均被接受 -----------------------------
test('[时间兼容2] 毫秒精度 / 0 毫秒 / 合法旧 ISO 身份各自正确且不被改写', async () => {
  const cases = [
    { name: 'fraction', createdAt: MS_FRAC, expect: MS_FRAC_ISO },
    { name: 'zero', createdAt: 0, expect: '1970-01-01T00:00:00.000Z' },
    { name: 'legacy-iso', createdAt: LEGACY_ISO, expect: LEGACY_ISO }
  ]
  for (const item of cases) {
    const root = await tempRoot('memtime-accept-')
    const query = syntheticQuery([syntheticSession(item.createdAt, { header: { id: item.name } })])
    const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
    try {
      const res = await host.call('/session/context', { query: { sessionId: item.name } })
      assert.equal(res.status, 200, `${item.name}: ${JSON.stringify(res.json)}`)
      assert.equal(res.json.session.sessionCreatedAt, item.expect, item.name)
    } finally {
      await host.dispose()
      await rmEventually(root)
    }
  }
})

// --- 用例3: 缺失/非法/nonfinite/out-of-range/数字字符串/非ISO字符串 均拒绝 -----
test('[时间兼容3] 无效 createdAt 不产生可信会话身份，也不生成伪造时间', async () => {
  const invalid = [
    { name: 'missing', createdAt: undefined },
    { name: 'null', createdAt: null },
    { name: 'nan', createdAt: NaN },
    { name: 'infinity', createdAt: Infinity },
    { name: 'negative', createdAt: -1 },
    { name: 'unsafe-int', createdAt: Number.MAX_SAFE_INTEGER + 1 },
    { name: 'out-of-date-range', createdAt: Number.MAX_SAFE_INTEGER },
    { name: 'numeric-string', createdAt: String(MS) },
    { name: 'non-iso-string', createdAt: '2026/11/27' },
    { name: 'boolean', createdAt: true }
  ]
  for (const item of invalid) {
    const root = await tempRoot('memtime-reject-')
    const query = syntheticQuery([syntheticSession(item.createdAt, { header: { id: item.name } })])
    const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
    try {
      const res = await host.call('/session/context', { query: { sessionId: item.name } })
      assert.equal(res.status, 400, `${item.name}: ${JSON.stringify(res.json)}`)
      assert.equal(res.json.code, ERROR_CODES.SESSION_UNBOUND, item.name)
    } finally {
      await host.dispose()
      await rmEventually(root)
    }
  }
})

// --- 用例4: 同一毫秒会话绑定A -> 读取 -> 解绑/改绑及绑定历史 -------------------
test('[时间兼容4] 毫秒会话绑定/解绑/改绑走同一 ISO sessionKey，绑定历史保留', async () => {
  const root = await tempRoot('memtime-bind-')
  const query = syntheticQuery([syntheticSession(MS)])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const service = await host.api.getService()
    const a = await service.createSpace(admin(), { category: 'project', projectKey: 'ms-a', displayName: 'A空间' })
    const b = await service.createSpace(admin(), { category: 'project', projectKey: 'ms-b', displayName: 'B空间' })

    // 前端从 /session/context 读出 ISO 后用 ISO 绑定（management 入口要求 ISO）。
    const bindA = await service.bindSpace(admin(), {
      spaceId: a.spaceId, sessionId: 'ms-session', sessionCreatedAt: MS_ISO,
      createdAt: MS_ISO, expectedRevision: service.getRevision()
    })
    assert.equal(bindA.result.spaceId, a.spaceId)

    // 数字头会话经 adapter 归一化后读取到的是同一绑定（sessionKey 一致）。
    let res = await host.call('/session/context', { query: { sessionId: 'ms-session' } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionCreatedAt, MS_ISO)
    assert.equal(res.json.binding.status, 'active')
    assert.equal(res.json.binding.spaceId, a.spaceId)

    const unbound = await service.unbindSpace(admin(), {
      sessionId: 'ms-session', sessionCreatedAt: MS_ISO,
      expectedRevision: service.getRevision(), expectedCreatedAt: bindA.result.binding.createdAt
    })
    assert.equal(unbound.result.binding.status, 'unbound')
    res = await host.call('/session/context', { query: { sessionId: 'ms-session' } })
    assert.equal(res.json.binding.status, 'unbound')

    const bindB = await service.bindSpace(admin(), {
      spaceId: b.spaceId, sessionId: 'ms-session', sessionCreatedAt: MS_ISO,
      expectedRevision: service.getRevision()
    })
    assert.equal(bindB.result.spaceId, b.spaceId)
    const spaceA = service.getSpace(a.spaceId)
    assert.equal(spaceA.bindings.length, 1)
    assert.equal(spaceA.bindings[0].status, 'unbound')
    assert.ok(spaceA.bindings[0].unboundAt)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 用例5: 同 sessionId 不同 createdAt 不串绑 -------------------------------
test('[时间兼容5] 同 id 不同 createdAt（毫秒/ISO）互不继承绑定与来源', async () => {
  const root = await tempRoot('memtime-nocross-')
  const query = syntheticQuery([syntheticSession(MS, { header: { id: 'same-id' } })])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const service = await host.api.getService()
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'ms-cross', displayName: 'C' })

    // 绑定到毫秒头的 ISO 身份。
    await service.bindSpace(admin(), {
      spaceId: space.spaceId, sessionId: 'same-id', sessionCreatedAt: MS_ISO,
      expectedRevision: service.getRevision()
    })
    let res = await host.call('/session/context', { query: { sessionId: 'same-id' } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionCreatedAt, MS_ISO)
    assert.equal(res.json.binding.status, 'active')
    assert.equal(res.json.binding.spaceId, space.spaceId)

    // 同 id 但换成另一个毫秒 createdAt：应得到另一身份，绑定事实为 none。
    query.state.sessions[0].header.createdAt = MS_OTHER
    res = await host.call('/session/context', { query: { sessionId: 'same-id' } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionCreatedAt, MS_OTHER_ISO)
    assert.equal(res.json.binding.status, 'none', '同 id 不同 createdAt 不得继承绑定')
    assert.equal(sessionIdentity('same-id', MS_ISO).sessionKey !== sessionIdentity('same-id', MS_OTHER_ISO).sessionKey, true)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 用例6: listSessions 与 readSession 数字头一致；真实 event.time 保存为 host --
test('[时间兼容6] 数字头会话 verifySessionSource 用 readSession 快照通过，eventTime 为真实毫秒，伪造时间降为 claim', async () => {
  const root = await tempRoot('memtime-event-')
  const REAL = 1795741201000
  const FORGED = '1900-01-01T00:00:00Z'
  const events = [{
    seq: 1, type: 'assistant/message', time: REAL,
    data: { message: { id: 'm-real', role: 'assistant', content: [{ type: 'text', text: '周五发布的真实消息' }] } }
  }]
  const query = syntheticQuery([syntheticSession(MS, { header: { id: 'ms-session' }, events })])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST', body: { ref: { category: 'project', projectKey: 'ms-event', displayName: 'event' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId
    const bound = await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'ms-session', sessionCreatedAt: MS_ISO, createdAt: MS_ISO, expectedRevision: 1 }
    })
    assert.equal(bound.status, 200, JSON.stringify(bound.json))

    const before = Date.now()
    const saved = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '时间', body: '周五发布的真实消息',
        source: {
          text: '周五发布的真实消息', kind: 'system_extracted', sourceNamespace: 'ms-time', externalMessageId: 'm-real',
          eventTime: FORGED, capturedAt: FORGED, verifiedAt: FORGED,
          sourceRef: {
            verification: 'host', sessionId: 'ms-session', sessionCreatedAt: MS_ISO,
            eventSeq: 1, messageId: 'm-real', role: 'assistant',
            eventTime: FORGED, capturedAt: FORGED, verifiedAt: FORGED
          }
        }
      },
      query: { sessionId: 'ms-session' }
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    const detail = await host.call('/session/detail', {
      query: { spaceId, sessionId: 'ms-session', memoryId: saved.json.memory.memoryId }
    })
    assert.equal(detail.status, 200, JSON.stringify(detail.json))
    const src = detail.json.source
    assert.equal(src.sourceRef.verification, 'host')
    assert.equal(String(src.eventTime), String(REAL), 'verified eventTime must be the real host message time')
    assert.equal(String(src.sourceRef.eventTime), String(REAL))
    assert.notEqual(src.sourceRef.eventTime, FORGED)
    assert.notEqual(src.sourceRef.capturedAt, FORGED)
    assert.notEqual(src.sourceRef.verifiedAt, FORGED)
    assert.equal(src.sourceRef.claimedEventTime, FORGED, 'browser-supplied time retained as claim only')
    const cap = Date.parse(src.sourceRef.capturedAt)
    assert.ok(cap >= before - 2000 && cap <= Date.now() + 2000, 'capturedAt must be server generated')
    const ver = Date.parse(src.sourceRef.verifiedAt)
    assert.ok(ver >= before - 2000 && ver <= Date.now() + 2000, 'verifiedAt must be server generated')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 用例7: 伪造角色/消息ID/seq/文本被拒；assistant 引用纠错双版历史成功 --------
test('[时间兼容7] 伪造 host 引用字段被拒，真实 assistant 纠错产生双版历史', async () => {
  const root = await tempRoot('memtime-correct-')
  const events = [{
    seq: 5, type: 'assistant/message', time: 1002,
    data: { message: { id: 'actual-assistant-message', role: 'assistant', content: [{ type: 'text', text: '真实助手原文' }] } }
  }]
  const query = syntheticQuery([syntheticSession(MS, { header: { id: 'ms-session' }, events })])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST', body: { ref: { category: 'project', projectKey: 'ms-correct', displayName: 'c' } }
    })
    const spaceId = created.json.space.spaceId
    await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'ms-session', sessionCreatedAt: MS_ISO, createdAt: MS_ISO, expectedRevision: 1 }
    })

    const forged = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '伪造', body: '伪造正文',
        source: {
          text: '伪造正文', kind: 'system_extracted', sourceNamespace: 'ms', externalMessageId: 'forged',
          sourceRef: {
            verification: 'host', sessionId: 'ms-session', sessionCreatedAt: MS_ISO,
            eventSeq: '5', messageId: 'wrong-message-id', role: 'user'
          }
        }
      },
      query: { sessionId: 'ms-session' }
    })
    assert.equal(forged.status, 400, JSON.stringify(forged.json))
    assert.equal(forged.json.code, ERROR_CODES.SOURCE_VERIFICATION_FAILED)

    const build = (text) => ({
      spaceId, title: '真实助手来源', body: text,
      source: {
        text, kind: 'system_extracted', sourceNamespace: 'ms', externalMessageId: 'actual-assistant-message',
        sourceRef: {
          verification: 'host', sessionId: 'ms-session', sessionCreatedAt: MS_ISO,
          eventSeq: '5', messageId: 'actual-assistant-message', role: 'assistant'
        }
      }
    })
    const squeezed = await host.call('/session/save', {
      method: 'POST', body: build('真实助手原 文'), query: { sessionId: 'ms-session' }
    })
    assert.equal(squeezed.status, 400, JSON.stringify(squeezed.json))
    assert.equal(squeezed.json.code, ERROR_CODES.SOURCE_VERIFICATION_FAILED)

    const saved = await host.call('/session/save', {
      method: 'POST', body: build('真实助手原文'), query: { sessionId: 'ms-session' }
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))

    const corrected = await host.call('/session/correct', {
      method: 'POST',
      body: {
        ...build('真实助手原文'), memoryId: saved.json.memory.memoryId,
        expectedRevision: saved.json.memory.revision, title: '纠错后的标题'
      },
      query: { sessionId: 'ms-session' }
    })
    assert.equal(corrected.status, 200, JSON.stringify(corrected.json))
    assert.equal(corrected.json.status, 'corrected')

    const history = await host.call('/session/history', {
      query: { spaceId, sessionId: 'ms-session', memoryId: saved.json.memory.memoryId }
    })
    assert.equal(history.status, 200, JSON.stringify(history.json))
    assert.equal(history.json.history.length, 2, 'save + correct 应产生双版历史')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 用例8: 旧 ISO 绑定 key 读回不变，毫秒头切换后不串 ------------------------
test('[时间兼容8] 合法旧 ISO 身份的绑定 key 读回原样，毫秒头切换为另一 createdAt 不继承', async () => {
  const root = await tempRoot('memtime-iso-key-')
  const query = syntheticQuery([syntheticSession(LEGACY_ISO, { header: { id: 'iso-session' } })])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const service = await host.api.getService()
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'iso-key', displayName: 'I' })
    await service.bindSpace(admin(), {
      spaceId: space.spaceId, sessionId: 'iso-session', sessionCreatedAt: LEGACY_ISO,
      expectedRevision: service.getRevision()
    })
    let res = await host.call('/session/context', { query: { sessionId: 'iso-session' } })
    assert.equal(res.json.session.sessionCreatedAt, LEGACY_ISO, '合法旧 ISO 原样保留')
    assert.equal(res.json.binding.status, 'active')

    // 把同一 header 的 createdAt 换成毫秒（不同 createdAt），绑定不得继承。
    query.state.sessions[0].header.createdAt = MS
    res = await host.call('/session/context', { query: { sessionId: 'iso-session' } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionCreatedAt, MS_ISO)
    assert.equal(res.json.binding.status, 'none', '同 id 不同 createdAt 不得串绑')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})
