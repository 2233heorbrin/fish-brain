// MEMORY-DISTILL-START-BOUNDARY regression tests. Real openProvider + node:sqlite
// temp root, synthetic sourceAdapter/modelAdapter. No fish session, no real model
// call, no production data.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openProvider } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'
import { ERROR_CODES } from '../lib/memory/core.js'
import { MemoryCoreError } from '../lib/memory/core.js'
import { installDistillAutoTrigger } from '../lib/memory/distill-host.js'

const ISO = '2026-01-01T00:00:00.000Z'

function admin() {
  return { trusted: true, role: 'owner', ownerId: 'owner', canManageSpaces: true, allowedSpaces: [] }
}
function grant(caller, ...spaceIds) { return { ...caller, allowedSpaces: spaceIds } }
function viewCaller(...spaceIds) {
  return { trusted: true, role: 'viewer', scope: 'space-view', ownerId: 'viewer', allowedSpaces: spaceIds }
}

async function tempRoot(prefix = 'memdistill-start-') {
  return mkdtemp(join(tmpdir(), prefix))
}

function makeSourceAdapter() {
  const adapter = { events: [] }
  adapter.readEvents = async function readEvents({ sinceSeq = 0, signal } = {}) {
    if (signal && signal.aborted) throw new MemoryCoreError(ERROR_CODES.DISTILL_CANCELLED, 'aborted')
    return (adapter.events || []).filter((e) => e.seq >= sinceSeq).map((e) => ({ ...e }))
  }
  return adapter
}

function makeModelAdapter() {
  const adapter = { produce: () => ({ candidates: [] }), seen: [] }
  adapter.refine = async function refine({ items } = {}) {
    adapter.seen.push(items.map((i) => i.messageId))
    return adapter.produce(items)
  }
  return adapter
}

function userEvent(seq, id, text) {
  return { seq, messageId: id, role: 'user', content: text, time: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z` }
}
function assistantEvent(seq, id, text) {
  return { seq, messageId: id, role: 'assistant', content: text, time: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z` }
}
function candidateFor(messageId, text, originType = 'user_stated') {
  return { messageId, originType, title: text.slice(0, 20), body: text, reasonCodes: [] }
}
async function makeSpace(service, projectKey) {
  return service.createSpace(admin(), { category: 'project', projectKey, displayName: projectKey })
}
async function assertCode(promise, code) {
  try {
    await promise
    assert.fail(`expected ${code}`)
  } catch (error) {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
  }
}

async function newReal(options = {}) {
  const root = await tempRoot()
  const provider = await openProvider({ dataRoot: root })
  const src = options.src || makeSourceAdapter()
  const model = options.model || makeModelAdapter()
  const service = await createMemoryService(provider, { sourceAdapter: src, modelAdapter: model })
  return { root, provider, service, src, model }
}

async function bind(provider, space, sessionId, createdAt = ISO) {
  await provider.bindSessionSpace({
    sessionId, sessionCreatedAt: createdAt, spaceId: space.spaceId,
    expectedRevision: await provider.getRevision()
  })
}

test('start boundary: no boundary means no model call and no full-history scan', async () => {
  const { root, provider, service, src, model } = await newReal()
  try {
    const space = await makeSpace(service, 'start-required')
    const c = grant(admin(), space.spaceId)
    src.events = [userEvent(1, 'h1', '旧历史一'), userEvent(2, 'h2', '旧历史二')]
    await assertCode(service.distillRun(c, space.spaceId, { sessionId: 'sess-no-start', sessionCreatedAt: ISO }), ERROR_CODES.DISTILL_START_REQUIRED)
    assert.deepEqual(model.seen, [], 'model must not see old history without a boundary')
  } finally {
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('start boundary: only events at/after the recorded boundary reach the model', async () => {
  const { root, provider, service, src, model } = await newReal()
  try {
    const space = await makeSpace(service, 'start-boundary')
    const c = grant(admin(), space.spaceId)
    const sid = 'sess-boundary'
    await bind(provider, space, sid)
    src.events = [userEvent(1, 'h1', '旧历史一'), userEvent(2, 'h2', '旧历史二'), userEvent(10, 'u10', '新增用户消息'), assistantEvent(11, 'a11', '新增助手回复')]
    const started = await service.distillEnsureStart(c, space.spaceId, { sessionId: sid, sessionCreatedAt: ISO, startSeq: 10, source: 'test' })
    assert.equal(started.status, 'recorded')
    model.produce = (items) => ({ candidates: items.filter((i) => i.messageId === 'u10').map((i) => candidateFor(i.messageId, i.text)) })
    const result = await service.distillRun(c, space.spaceId, { sessionId: sid, sessionCreatedAt: ISO })
    assert.equal(result.status, 'ok')
    assert.equal(result.inserted, 1)
    assert.deepEqual(model.seen, [['u10', 'a11']], 'only new user and assistant events')
  } finally {
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('start boundary: existing successful progress is never reset by ensureStart', async () => {
  const { root, provider, service, src } = await newReal()
  try {
    const space = await makeSpace(service, 'start-existing')
    const c = grant(admin(), space.spaceId)
    const sid = 'sess-existing'
    await bind(provider, space, sid)
    src.events = [userEvent(1, 'u1', '正文一')]
    await service.distillEnsureStart(c, space.spaceId, { sessionId: sid, sessionCreatedAt: ISO, startSeq: 0, source: 'test' })
    await service.distillRun(c, space.spaceId, { sessionId: sid, sessionCreatedAt: ISO })
    const existing = await service.distillEnsureStart(c, space.spaceId, { sessionId: sid, sessionCreatedAt: ISO, startSeq: 0, source: 'test' })
    assert.equal(existing.status, 'exists')
    assert.equal(existing.progress.nextSeq, 2, 'successful cursor preserved')
    assert.equal(existing.progress.startSeq, 0)
  } finally {
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('start boundary: view callers cannot initialize or run', async () => {
  const { root, provider, service } = await newReal()
  try {
    const space = await makeSpace(service, 'start-view')
    await assertCode(service.distillEnsureStart(viewCaller(space.spaceId), space.spaceId, { sessionId: 's', sessionCreatedAt: ISO, startSeq: 0 }), ERROR_CODES.SPACE_VIEW_READONLY)
    assert.throws(() => service.assertManagementScope(viewCaller(space.spaceId)), (error) => error.code === ERROR_CODES.SPACE_UNBOUND)
  } finally {
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

// Auto trigger: build a minimal Cordis-like context with the real provider/service.
function makeAutoCtx({ provider, service, preset = 'fish' }) {
  const handlers = new Map()
  const ctx = {
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => { handlers.set(event, (handlers.get(event) || []).filter((x) => x !== fn)) }
    },
    emit(event, ...args) { const list = handlers.get(event) || []; for (const fn of list) fn(...args); return list.length },
    handlerCount(event) { return (handlers.get(event) || []).length },
    agents: { get(id) { return { id, ctx: {}, session: { header: { createdAt: ISO } } } } },
    agentPresets: { composedPreset() { return preset } },
    get(name) { return name === 'sessionQuery' ? {} : undefined }
  }
  return ctx
}

test('auto trigger: first new user is kept; assistant completion processes only new events', async () => {
  const { root, provider, service, src, model } = await newReal()
  const ctx = makeAutoCtx({ provider, service })
  const trigger = installDistillAutoTrigger({ ctx, getProvider: () => provider, getService: () => service })
  try {
    const space = await makeSpace(service, 'auto-first-user')
    await bind(provider, space, 'sess-auto-1')
    src.events = [userEvent(1, 'h1', '旧历史'), userEvent(10, 'u10', '新用户必须保留'), assistantEvent(11, 'a11', '新助手回复')]
    model.produce = (items) => ({ candidates: items.filter((i) => i.messageId === 'u10').map((i) => candidateFor(i.messageId, i.text)) })
    assert.equal(ctx.handlerCount('session/event'), 1, 'auto trigger must subscribe')
    const emitted = ctx.emit('session/event', { id: 'sess-auto-1' }, { type: 'user/message', seq: 10 })
    assert.equal(emitted, 1, 'handler invoked')
    ctx.emit('session/event', { id: 'sess-auto-1' }, { type: 'assistant/message', seq: 11 })
    await new Promise((r) => setTimeout(r, 700))
    assert.deepEqual(model.seen, [['u10', 'a11']], `only activation-time user and assistant, never old history; state=${JSON.stringify(trigger.state)}`)
    assert.equal(trigger.state.runs, 1)
    assert.equal(trigger.state.lastResult, 'ok')
  } finally {
    trigger.dispose()
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('auto trigger: unbound then bind starts at first new user; rebind to another space does not inherit', async () => {
  const { root, provider, service, src, model } = await newReal()
  const ctx = makeAutoCtx({ provider, service })
  const trigger = installDistillAutoTrigger({ ctx, getProvider: () => provider, getService: () => service })
  try {
    const spaceA = await makeSpace(service, 'auto-a')
    const spaceB = await makeSpace(service, 'auto-b')
    src.events = []
    ctx.emit('session/event', { id: 'sess-auto-2' }, { type: 'user/message', seq: 10 })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(trigger.state.runs, 0, 'unbound event must not run')
    await bind(provider, spaceA, 'sess-auto-2')
    src.events.push(userEvent(20, 'u20', 'A空间新增'), assistantEvent(21, 'a21', 'A空间回复'))
    ctx.emit('session/event', { id: 'sess-auto-2' }, { type: 'user/message', seq: 20 })
    ctx.emit('session/event', { id: 'sess-auto-2' }, { type: 'assistant/message', seq: 21 })
    await new Promise((r) => setTimeout(r, 700))
    assert.deepEqual(model.seen, [['u20', 'a21']])
    await provider.rebindSessionSpace({ sessionId: 'sess-auto-2', sessionCreatedAt: ISO, spaceId: spaceB.spaceId, expectedRevision: await provider.getRevision() })
    src.events.push(userEvent(30, 'u30', 'B空间新增'), assistantEvent(31, 'a31', 'B空间回复'))
    ctx.emit('session/event', { id: 'sess-auto-2' }, { type: 'user/message', seq: 30 })
    ctx.emit('session/event', { id: 'sess-auto-2' }, { type: 'assistant/message', seq: 31 })
    await new Promise((r) => setTimeout(r, 700))
    assert.deepEqual(model.seen[model.seen.length - 1], ['u30', 'a31'], 'B only sees its own new events')
  } finally {
    trigger.dispose()
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('auto trigger: standard preset never subscribes a run', async () => {
  const { root, provider, service, src, model } = await newReal()
  const ctx = makeAutoCtx({ provider, service, preset: 'standard' })
  const trigger = installDistillAutoTrigger({ ctx, getProvider: () => provider, getService: () => service })
  try {
    const space = await makeSpace(service, 'auto-standard')
    await bind(provider, space, 'sess-auto-3')
    src.events = [userEvent(1, 'u1', '正文')]
    ctx.emit('session/event', { id: 'sess-auto-3' }, { type: 'assistant/message', seq: 2 })
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(trigger.state.runs, 0)
    assert.equal(trigger.state.skippedPreset, 1)
    assert.deepEqual(model.seen, [])
  } finally {
    trigger.dispose()
    provider.close()
    await rm(root, { recursive: true, force: true })
  }
})
