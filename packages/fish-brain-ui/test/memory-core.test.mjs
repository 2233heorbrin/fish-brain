import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { openProvider } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'
import { ERROR_CODES, stableKey, validateRetention } from '../lib/memory/core.js'

async function tempRoot(prefix = 'memcore-') {
  return mkdtemp(join(tmpdir(), prefix))
}

function caller(...spaceIds) {
  return { trusted: true, role: 'admin', allowedSpaces: spaceIds }
}

// Management caller for space creation. Ownership is recorded from this
// trusted identity; data isolation in these tests still uses explicit grants.
function admin() {
  return { trusted: true, role: 'owner', ownerId: 'owner', canManageSpaces: true, allowedSpaces: [] }
}

function source(text, externalMessageId) {
  return { text, kind: 'user_stated', externalMessageId, sourceNamespace: 'test' }
}

test('stable keys never use display names and are deterministic', () => {
  const a = stableKey('space', 'project:p1::')
  const b = stableKey('space', 'project:p1::')
  const c = stableKey('space', 'project:p2::')
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.doesNotMatch(a, /[\u3400-\u9fff]/)
})

test('retention / participation are independent; pinned+normal are exclusive values', () => {
  assert.deepEqual(validateRetention('pinned', true), { retention: 'pinned', participateInAnswers: true })
  assert.deepEqual(validateRetention('normal', false), { retention: 'normal', participateInAnswers: false })
  assert.throws(() => validateRetention('archived', false), /invalid retention/)
})

test('A space persists across close/reopen; A cannot read or correct B; unbound fails', async () => {
  const root = await tempRoot()
  try {
    let provider = await openProvider({ dataRoot: root })
    let service = await createMemoryService(provider)
    const spaceA = await service.createSpace(admin(), { category: 'project', projectKey: 'proj-a', displayName: '甲项目' })
    const spaceB = await service.createSpace(admin(), { category: 'project', projectKey: 'proj-b', displayName: '乙项目' })

    const saved = await service.saveMemory(caller(spaceA.spaceId), spaceA.spaceId, {
      title: '重要决定先讨论再执行', body: '老板确认过的正文', source: source('重要决定先讨论再执行', 'msg-1'),
      retention: 'pinned', participateInAnswers: false, topics: ['流程']
    })
    assert.equal(saved.status, 'created')
    assert.equal(saved.memory.revision, 1)

    // Space A cannot touch space B with caller that only has A.
    await assert.rejects(
      () => service.saveMemory(caller(spaceA.spaceId), spaceB.spaceId, { title: 'x', body: 'x', source: source('x', 'msg-x') }),
      (e) => e.code === ERROR_CODES.SPACE_UNBOUND
    )
    await assert.rejects(
      () => service.getMemory(caller(spaceA.spaceId), spaceB.spaceId, saved.memory.memoryId),
      (e) => e.code === ERROR_CODES.SPACE_UNBOUND
    )

    const before = await service.getMemory(caller(spaceA.spaceId), spaceA.spaceId, saved.memory.memoryId)
    assert.equal(before.memory.body, '老板确认过的正文')

    // Close and reopen the persistent layer (simulates restart).
    provider.close()
    provider = await openProvider({ dataRoot: root })
    service = await createMemoryService(provider)
    const after = await service.getMemory(caller(spaceA.spaceId), spaceA.spaceId, saved.memory.memoryId)
    assert.deepEqual(after.memory, before.memory)
    assert.deepEqual(after.source, before.source)

    // Independent process can reopen the same data root and read the record.
    const probe = fileURLToPath(new URL('./memory-core-reopen-probe.mjs', import.meta.url))
    const run = spawnSync(process.execPath, [probe, root, spaceA.spaceId, saved.memory.memoryId], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /PROBE_OK/)

    provider.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('idempotent same content; same source id with different content conflicts', async () => {
  const root = await tempRoot()
  let provider
  try {
    provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'idem', displayName: '幂等' })

    const first = await service.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '长期知识共用同一知识库', body: '正文A', source: source('正文A', 'stable-1')
    })
    const second = await service.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '长期知识共用同一知识库', body: '正文A', source: source('正文A', 'stable-1')
    })
    assert.equal(second.status, 'idempotent')
    assert.equal(second.memory.memoryId, first.memory.memoryId)

    await assert.rejects(
      () => service.saveMemory(caller(space.spaceId), space.spaceId, {
        title: '长期知识共用同一知识库', body: '正文B', source: source('正文B', 'stable-1')
      }),
      (e) => e.code === ERROR_CODES.SOURCE_CONTENT_CONFLICT
    )
  } finally {
    if (provider) provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('correction keeps history; stale expectedRevision conflicts; old source traceable', async () => {
  const root = await tempRoot()
  let provider
  try {
    provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'rev', displayName: '纠错' })

    const saved = await service.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '记忆支持来源追溯与纠错', body: '原始正文', source: source('原始正文', 'rev-msg-1')
    })
    const memId = saved.memory.memoryId

    const corrected = await service.correctMemory(caller(space.spaceId), space.spaceId, {
      memoryId: memId, expectedRevision: 1, body: '纠正后的正文', reason: '来源更正',
      source: source('纠正后的正文', 'rev-msg-2'), retention: 'pinned', participateInAnswers: true
    })
    assert.equal(corrected.status, 'corrected')
    assert.equal(corrected.memory.revision, 2)
    assert.equal(corrected.memory.memoryId, memId)
    assert.equal(corrected.memory.retention, 'pinned')
    assert.equal(corrected.memory.participateInAnswers, true)

    const history = await service.getHistory(caller(space.spaceId), space.spaceId, memId)
    assert.equal(history.length, 2)
    assert.deepEqual(history.map((h) => h.revision), [1, 2])
    assert.equal(history[0].body, '原始正文')
    assert.equal(history[1].body, '纠正后的正文')

    // Stale revision from another caller must conflict, not silently overwrite.
    await assert.rejects(
      () => service.correctMemory(caller(space.spaceId), space.spaceId, {
        memoryId: memId, expectedRevision: 1, body: '并发覆盖', source: source('并发覆盖', 'rev-msg-3')
      }),
      (e) => e.code === ERROR_CODES.REVISION_CONFLICT
    )

    const final = await service.getMemory(caller(space.spaceId), space.spaceId, memId)
    assert.equal(final.memory.body, '纠正后的正文')
    const oldSource = await service.getSource(caller(space.spaceId), space.spaceId, saved.memory.sourceId)
    assert.equal(oldSource.text, '原始正文')
  } finally {
    if (provider) provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('unknown space fails explicitly; empty result does not expand scope', async () => {
  const root = await tempRoot()
  let provider
  try {
    provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'empty', displayName: '空空间' })
    const empty = await service.listMemories(caller(space.spaceId), space.spaceId, { query: '不存在' })
    assert.equal(empty.length, 0)
    // Caller with a grant to a space that does not exist -> explicit not found.
    await assert.rejects(
      () => service.listMemories(caller('sp-does-not-exist'), 'sp-does-not-exist'),
      (e) => e.code === ERROR_CODES.SPACE_NOT_FOUND
    )
    // Caller without a grant to an existing space -> explicit unbound.
    await assert.rejects(
      () => service.listMemories(caller('sp-other'), space.spaceId),
      (e) => e.code === ERROR_CODES.SPACE_UNBOUND
    )
  } finally {
    if (provider) provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

