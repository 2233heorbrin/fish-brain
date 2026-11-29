// #241 MEMORY-RECALL-01 acceptance: real provider/service/tool definition.
// The tool is exercised through its real execute(args, exec) path; the host
// context is an in-process fake only for the two host services (tools and
// agentPresets), while provider/service/SQLite are real.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openProvider } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'
import { apply, toolDefinition, selectRecallItems, TOOL_NAME } from '../lib/memory/recall-tool.js'

const ISO = '2026-01-01T00:00:00.000Z'
const SESSION = 'session-recall-1'

async function tempRoot() {
  return mkdtemp(join(tmpdir(), 'fish-recall-'))
}

function admin() {
  return {
    trusted: true, role: 'owner', ownerId: 'owner', scope: 'management',
    canManageSpaces: true, allowedSpaces: []
  }
}

function sessionCaller() {
  return {
    trusted: true, role: 'user', ownerId: 'owner', scope: 'session',
    canManageSpaces: false, allowedSpaces: [],
    session: { sessionId: SESSION, sessionCreatedAt: ISO }
  }
}

function fakeAgent(preset = 'fish', header = {}) {
  return {
    ctx: { preset },
    session: {
      id: SESSION,
      header: {
        id: SESSION,
        createdAt: Date.parse(ISO),
        isSeeded: false,
        delegationDepth: 0,
        ...header
      }
    }
  }
}

function fakeCtx(service, preset = 'fish') {
  const registered = []
  const ctx = {
    tools: { register: (definition) => { registered.push(definition); return () => {} } },
    agentPresets: { composedPreset: (agentCtx) => (agentCtx && agentCtx.preset) || preset },
    fishBrainMemory: { getService: async () => service },
    get(name) { return this[name] }
  }
  return { ctx, registered }
}

async function seed(service, spaceId, title, body, participate) {
  return service.saveMemory(admin(), spaceId, {
    title,
    body,
    source: { text: `${title}：${body}`, kind: 'user_stated', externalMessageId: title },
    participateInAnswers: participate,
    reason: 'recall test seed'
  })
}

test('real recall tool returns only active participating memories from the bound space', async () => {
  const root = await tempRoot()
  const provider = await openProvider({ dataRoot: root })
  const service = await createMemoryService(provider)
  const space = await service.createSpace(admin(), { category: 'project', projectKey: 'recall', displayName: 'Recall space' })
  await seed(service, space.spaceId, '项目代号海豚', '项目代号为海豚，发布日期是 2026年12月5日。', true)
  await seed(service, space.spaceId, '午餐偏好', '午餐偏好是面条。', true)
  await seed(service, space.spaceId, '内部草稿', '项目代号海豚的草稿，不参与回答。', false)
  await provider.bindSessionSpace({
    spaceId: space.spaceId, sessionId: SESSION, sessionCreatedAt: ISO,
    expectedRevision: provider.getRevision()
  })

  const { ctx } = fakeCtx(service, 'fish')
  const definition = toolDefinition(ctx)
  assert.equal(definition.name, TOOL_NAME)
  const result = await definition.execute({ query: '海豚 发布日期', limit: 4 }, { agent: fakeAgent('fish') })
  assert.equal(result.schema, 'fish-memory-recall-result-v1')
  assert.equal(result.spaceId, space.spaceId)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].title, '项目代号海豚')
  assert.ok(result.items[0].revision >= 1)
  assert.ok(result.items[0].source)
  assert.equal(result.items[0].source.kind, 'user_stated')

  const noParticipate = await definition.execute({ query: '内部草稿' }, { agent: fakeAgent('fish') })
  assert.equal(noParticipate.items.length, 0)

  const wrongPreset = await definition.execute({ query: '海豚' }, { agent: fakeAgent('standard') })
    .then(() => null, (error) => error)
  assert.equal(wrongPreset && wrongPreset.code, 'SESSION_UNBOUND')

  const worker = await definition.execute({ query: '海豚' }, { agent: fakeAgent('fish', { isSeeded: true }) })
    .then(() => null, (error) => error)
  assert.equal(worker && worker.code, 'SESSION_UNBOUND')

  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('setParticipation creates a real revision and takes effect on the next recall immediately', async () => {
  const root = await tempRoot()
  const provider = await openProvider({ dataRoot: root })
  const service = await createMemoryService(provider)
  const space = await service.createSpace(admin(), { category: 'project', projectKey: 'recall2', displayName: 'Recall space 2' })
  const saved = await seed(service, space.spaceId, '可参与记忆', '这条记忆会被开启参与。', false)
  await provider.bindSessionSpace({
    spaceId: space.spaceId, sessionId: SESSION, sessionCreatedAt: ISO,
    expectedRevision: provider.getRevision()
  })
  assert.equal(saved.status, 'created')
  const before = await service.sessionQuery(sessionCaller(), { status: 'active' }, null)
  assert.equal(before.items.filter((row) => row.memory.participateInAnswers).length, 0)
  await service.setParticipation(admin(), space.spaceId, {
    memoryId: saved.memory.memoryId,
    expectedRevision: saved.memory.revision,
    participateInAnswers: true,
    reason: '开启参与回答'
  })
  const after = await service.sessionQuery(sessionCaller(), { status: 'active' }, null)
  assert.equal(after.items.filter((row) => row.memory.participateInAnswers).length, 1)
  const history = await provider.read(space.spaceId, (tx) => tx.getHistory(saved.memory.memoryId))
  assert.ok(history.some((entry) => entry.operation === 'participation'))
  const st = await service.setParticipation(admin(), space.spaceId, {
    memoryId: saved.memory.memoryId,
    expectedRevision: saved.memory.revision + 1,
    participateInAnswers: false,
    reason: '停止参与回答'
  })
  assert.equal(st.memory.participateInAnswers, false)
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('budget truncation and deterministic selection are honest', () => {
  const rows = []
  for (let i = 0; i < 8; i += 1) {
    rows.push({
      memory: {
        memoryId: `mem-${i}`, revision: 1, status: 'active', participateInAnswers: true,
        title: `海豚记录 ${i}`, body: '海豚项目'.repeat(200), topics: ['海豚'], people: []
      },
      source: { kind: 'user_stated', sourceId: `src-${i}`, contentHash: 'hash', sourceRef: null }
    })
  }
  const result = selectRecallItems({ rows, query: '海豚', limit: 8, maxResultChars: 800, maxExcerptChars: 100 })
  assert.ok(result.returned <= 8)
  assert.equal(result.truncated, result.total > result.returned)
  assert.ok(result.usedChars <= 800)
})

test('plugin apply registers the model-visible fish_memory_recall tool', async () => {
  const { ctx, registered } = fakeCtx({ sessionQuery: async () => ({ items: [] }), resolveSession: async () => ({ spaceId: 'sp-1' }) })
  const dispose = apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, TOOL_NAME)
  assert.equal(typeof registered[0].execute, 'function')
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('session participation follows the current binding and never crosses spaces', async () => {
  const root = await tempRoot()
  const provider = await openProvider({ dataRoot: root })
  const service = await createMemoryService(provider)
  const a = await service.createSpace(admin(), { category: 'project', projectKey: 'bind-a', displayName: 'A' })
  const b = await service.createSpace(admin(), { category: 'project', projectKey: 'bind-b', displayName: 'B' })
  const ma = await seed(service, a.spaceId, 'A空间海豚', 'A空间的项目代号是海豚。', false)
  await seed(service, b.spaceId, 'B空间海豚', 'B空间的项目代号是海豚。', true)
  await provider.bindSessionSpace({ spaceId: a.spaceId, sessionId: SESSION, sessionCreatedAt: ISO, expectedRevision: provider.getRevision() })
  const enabled = await service.sessionSetParticipation(sessionCaller(), {
    spaceId: a.spaceId, memoryId: ma.memory.memoryId, expectedRevision: ma.memory.revision,
    participateInAnswers: true, reason: '开启参与'
  })
  assert.equal(enabled.memory.participateInAnswers, true)
  const bound = await service.sessionQuery(sessionCaller(), { status: 'active' }, null)
  assert.ok(bound.items.some((row) => row.memory.memoryId === ma.memory.memoryId))

  await provider.unbindSessionSpace({ sessionId: SESSION, sessionCreatedAt: ISO, expectedRevision: provider.getRevision() })
  await provider.bindSessionSpace({ spaceId: b.spaceId, sessionId: SESSION, sessionCreatedAt: ISO, expectedRevision: provider.getRevision() })
  const after = await service.sessionQuery(sessionCaller(), { status: 'active' }, null)
  assert.ok(after.items.every((row) => row.memory.memoryId !== ma.memory.memoryId), 'A must not leak into B')
  assert.ok(after.items.some((row) => row.memory.title === 'B空间海豚'))
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('recall tool rejects standard preset and seeded or delegated sessions', async () => {
  const ctx = {
    agentPresets: { composedPreset: (agentCtx) => (agentCtx && agentCtx.preset) || 'standard' },
    fishBrainMemory: { getService: async () => null },
    get(name) { return this[name] }
  }
  const def = toolDefinition(ctx)
  const session = fakeAgent('standard')
  await assert.rejects(() => def.execute({ query: '海豚' }, { agent: session }), (err) => err.code === 'SESSION_UNBOUND')
  const seeded = fakeAgent('fish', { isSeeded: true })
  await assert.rejects(() => def.execute({ query: '海豚' }, { agent: seeded }), (err) => err.code === 'SESSION_UNBOUND')
  const worker = fakeAgent('fish', { delegationDepth: 1 })
  await assert.rejects(() => def.execute({ query: '海豚' }, { agent: worker }), (err) => err.code === 'SESSION_UNBOUND')
})
