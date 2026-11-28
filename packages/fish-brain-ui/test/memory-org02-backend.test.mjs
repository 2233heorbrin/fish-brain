// MEMORY-ORG-02 backend acceptance tests.
// These exercise the real adapter -> service -> provider -> node:sqlite chain,
// plus the installed host sessionQuery module in-process where available.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { applyMemoryApi } from '../lib/memory/adapter.js'
import {
  ERROR_CODES, computeSourceIdentity, normalizeSourceRef,
  normalizeTopicLabel, sessionIdentity
} from '../lib/memory/core.js'
import { openProvider, providerCapabilities, upgradeSchema } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'

const BASE = '/api/fish-brain/memory'
const T1 = '2026-11-27T01:00:00.000Z'
const T2 = '2026-11-28T01:00:00.000Z'

async function tempRoot(prefix = 'memorg02-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function rmEventually(root) {
  let lastError
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true })
      return
    } catch (error) {
      if (error && error.code !== 'EBUSY' && error && error.code !== 'EPERM') throw error
      lastError = error
      await delay(50)
    }
  }
  // Windows may keep WAL/SHM files mapped briefly after DatabaseSync.close().
  // Leaving a temp directory behind is preferable to failing an acceptance test.
  void lastError
}

function admin() {
  return {
    trusted: true, role: 'owner', ownerId: 'owner', scope: 'management',
    canManageSpaces: true, allowedSpaces: []
  }
}

function caller(...spaceIds) {
  return {
    trusted: true, role: 'admin', ownerId: 'owner', scope: 'management',
    canManageSpaces: false, allowedSpaces: spaceIds
  }
}

function sessionCaller(sessionId, createdAt) {
  return {
    trusted: true, role: 'user', ownerId: 'owner', scope: 'session',
    canManageSpaces: false, allowedSpaces: [],
    session: { sessionId, sessionCreatedAt: createdAt }
  }
}

function source(text, externalMessageId, extra = {}) {
  return {
    text, kind: 'user_stated', externalMessageId,
    sourceNamespace: 'org02', ...extra
  }
}

async function expectCode(fn, code) {
  try {
    await fn()
  } catch (error) {
    assert.equal(error && error.code, code, `expected ${code}, got ${error && error.code}: ${error && error.message}`)
    return error
  }
  assert.fail(`expected ${code}, but call succeeded`)
}

function makeHost(options = {}) {
  const routes = new Map()
  const effectDisposers = []
  const ctx = {
    connection: {
      fetch: {
        register: (route) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        }
      }
    },
    effect: (fn) => {
      const disposer = fn()
      effectDisposers.push(disposer)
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
    dispose: async () => {
      for (const disposer of effectDisposers) {
        if (typeof disposer === 'function') await disposer()
      }
    }
  }
}

async function sqliteModule() {
  return import('node:sqlite')
}

// --- 1. Real persistent-layer scope isolation --------------------------------
test('[验收1] real SQLite scope isolation survives close/reopen', async () => {
  const root = await tempRoot('memorg02-scope-')
  try {
    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const a = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-scope-a', displayName: 'A' })
    const b = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-scope-b', displayName: 'B' })
    const saved = await service.saveMemory(caller(a.spaceId), a.spaceId, {
      title: '仅 A 可见', body: 'A 的正文', source: source('仅 A 可见', 'scope-1')
    })
    assert.equal(saved.status, 'created')
    provider.close()

    const reopened = await openProvider({ dataRoot: root })
    const service2 = await createMemoryService(reopened)
    const fromA = await service2.getMemory(caller(a.spaceId), a.spaceId, saved.memory.memoryId)
    assert.equal(fromA.memory.body, 'A 的正文')
    await expectCode(() => service2.getMemory(caller(b.spaceId), b.spaceId, saved.memory.memoryId), ERROR_CODES.MEMORY_NOT_FOUND)
    const outsider = { ...caller(), ownerId: 'outsider' }
    await expectCode(() => service2.getMemory(outsider, a.spaceId, saved.memory.memoryId), ERROR_CODES.SPACE_UNBOUND)
    reopened.close()
  } finally {
    await rmEventually(root)
  }
})

// --- 2. Binding lifecycle ----------------------------------------------------
test('[验收2] bind/rebind/unbind/stale/fork/archive use registry revisions', async () => {
  const root = await tempRoot('memorg02-binding-')
  try {
    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const a = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-bind-a', displayName: 'A' })
    const b = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-bind-b', displayName: 'B' })

    const beforeBind = service.getRevision()
    const bound = await service.bindSpace(admin(), {
      spaceId: a.spaceId, sessionId: 's-bind', sessionCreatedAt: T1,
      createdAt: T1, expectedRevision: beforeBind
    })
    assert.equal(bound.result.spaceId, a.spaceId)
    assert.equal(bound.result.binding.status, 'active')

    await expectCode(() => service.bindSpace(admin(), {
      spaceId: b.spaceId, sessionId: 's-bind', sessionCreatedAt: T1,
      expectedRevision: beforeBind
    }), ERROR_CODES.REVISION_CONFLICT)

    const beforeRebind = service.getRevision()
    const rebound = await service.rebindSpace(admin(), {
      spaceId: b.spaceId, sessionId: 's-bind', sessionCreatedAt: T1,
      expectedRevision: beforeRebind, expectedCreatedAt: bound.result.binding.createdAt
    })
    assert.equal(rebound.result.spaceId, b.spaceId)
    assert.equal(rebound.result.binding.status, 'active')

    await expectCode(() => service.rebindSpace(admin(), {
      spaceId: a.spaceId, sessionId: 's-bind', sessionCreatedAt: T1,
      expectedRevision: service.getRevision(), expectedCreatedAt: T1
    }), ERROR_CODES.REVISION_CONFLICT)

    const sessionB = sessionCaller('s-bind', T1)
    const resolved = service.resolveSession(sessionB)
    assert.equal(resolved.spaceId, b.spaceId)

    const fork = sessionCaller('s-bind', T2)
    await expectCode(() => service.resolveSession(fork), ERROR_CODES.SPACE_UNBOUND)

    const beforeUnbind = service.getRevision()
    await expectCode(() => service.unbindSpace(admin(), {
      sessionId: 's-bind', sessionCreatedAt: T1,
      expectedRevision: beforeUnbind, expectedCreatedAt: T1
    }), ERROR_CODES.REVISION_CONFLICT)

    const unbound = await service.unbindSpace(admin(), {
      sessionId: 's-bind', sessionCreatedAt: T1,
      expectedRevision: beforeUnbind, expectedCreatedAt: rebound.result.binding.createdAt
    })
    assert.equal(unbound.result.binding.status, 'unbound')
    await expectCode(() => service.resolveSession(sessionB), ERROR_CODES.SPACE_UNBOUND)

    const beforeArchive = service.getRevision()
    await service.archiveSpace({ ...admin(), expectedRevision: beforeArchive }, b.spaceId)
    assert.equal(provider.getSpace(b.spaceId).status, 'archived')
    await expectCode(() => service.resolveSession(sessionB), ERROR_CODES.SPACE_UNBOUND)
    provider.close()
  } finally {
    await rmEventually(root)
  }
})

// --- 3. Concurrent registry revision ----------------------------------------
test('[验收3] concurrent bind with same expectedRevision: one wins, one conflicts', async () => {
  const root = await tempRoot('memorg02-concurrency-')
  try {
    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-race', displayName: 'race' })
    const expectedRevision = service.getRevision()
    const results = await Promise.allSettled([
      service.bindSpace(admin(), {
        spaceId: space.spaceId, sessionId: 'race-a', sessionCreatedAt: T1,
        createdAt: T1, expectedRevision
      }),
      service.bindSpace(admin(), {
        spaceId: space.spaceId, sessionId: 'race-b', sessionCreatedAt: T1,
        createdAt: T1, expectedRevision
      })
    ])
    assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1)
    const rejected = results.find((item) => item.status === 'rejected')
    assert.ok(rejected)
    assert.equal(rejected.reason.code, ERROR_CODES.REVISION_CONFLICT)
    assert.equal(service.getRevision(), expectedRevision + 1)
    provider.close()
  } finally {
    await rmEventually(root)
  }
})

// --- 4. Management / space-view semantics ------------------------------------
test('[验收4] management keeps read/write; space-view is read only', async () => {
  const root = await tempRoot('memorg02-scopes-')
  let spaceId = null
  const config = {
    enabled: true,
    dataRoot: root,
    resolveTrustedCaller: async (request) => {
      const scope = request.headers.get('x-test-scope') || 'management'
      if (scope === 'space-view' && spaceId) {
        return {
          trusted: true, role: 'viewer', ownerId: 'owner', scope,
          canManageSpaces: false, allowedSpaces: [spaceId]
        }
      }
      return {
        trusted: true, role: 'owner', ownerId: 'owner', scope: 'management',
        canManageSpaces: true, allowedSpaces: []
      }
    }
  }
  const host = makeHost({ config })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'org02-scopes', displayName: 'scope' } }
    })
    assert.equal(created.status, 200)
    spaceId = created.json.space.spaceId

    const saved = await host.call('/save', {
      method: 'POST',
      body: {
        spaceId,
        title: '旧管理路径写入', body: 'management正文',
        source: source('旧管理路径写入', 'scope-save-1')
      }
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.status, 'created')

    const managementList = await host.call('/list', { query: { spaceId } })
    assert.equal(managementList.status, 200)
    assert.equal(managementList.json.items.length, 1)

    const viewList = await host.call('/view/list', {
      query: { spaceId }, headers: { 'x-test-scope': 'space-view' }
    })
    assert.equal(viewList.status, 200)
    assert.equal(viewList.json.items.length, 1)

    const viewSave = await host.call('/view/save', {
      method: 'POST', headers: { 'x-test-scope': 'space-view' },
      body: { spaceId, title: 'x', source: source('x', 'x-1') }
    })
    assert.equal(viewSave.status, 400)
    assert.equal(viewSave.json.code, ERROR_CODES.SPACE_VIEW_READONLY)

    const viewCorrect = await host.call('/view/correct', {
      method: 'POST', headers: { 'x-test-scope': 'space-view' },
      body: { spaceId, memoryId: saved.json.memory.memoryId, expectedRevision: 1, title: 'y', source: source('y', 'y-1') }
    })
    assert.equal(viewCorrect.status, 400)
    assert.equal(viewCorrect.json.code, ERROR_CODES.SPACE_VIEW_READONLY)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 5. People / topics ------------------------------------------------------
test('[验收5] same name keeps distinct personIds; rename keeps ID; facets and filters', async () => {
  const root = await tempRoot('memorg02-people-')
  try {
    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const a = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-people-a', displayName: 'A' })
    const b = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-people-b', displayName: 'B' })

    const first = await service.saveMemory(caller(a.spaceId), a.spaceId, {
      title: '人物甲', body: '甲正文', source: source('人物甲', 'person-1'),
      peopleRefs: [{ displayName: '张伟', aliases: ['小张'] }],
      topics: ['#设计  评审', '设计 评审']
    })
    const second = await service.saveMemory(caller(a.spaceId), a.spaceId, {
      title: '人物乙', body: '乙正文', source: source('人物乙', 'person-2'),
      peopleRefs: [{ displayName: '张伟' }],
      topics: ['设计 评审']
    })
    const personA = first.memory.peopleRefs[0].personId
    const personB = second.memory.peopleRefs[0].personId
    assert.notEqual(personA, personB)

    const topicLabel = normalizeTopicLabel('#设计  评审')
    assert.equal(topicLabel, '设计 评审')
    const peopleBefore = await service.listPeople(caller(a.spaceId), a.spaceId)
    assert.equal(peopleBefore.length, 2)

    // A memory save only references an existing personId; it must not rename it.
    const corrected = await service.correctMemory(caller(a.spaceId), a.spaceId, {
      memoryId: first.memory.memoryId, expectedRevision: 1,
      title: '人物甲修正', source: source('人物甲修正', 'person-3'),
      peopleRefs: [{ personId: personA, displayName: '张伟（产品）' }]
    })
    assert.equal(corrected.memory.peopleRefs[0].personId, personA)
    assert.equal(corrected.memory.peopleRefs[0].displayName, '张伟')

    const peopleUnchanged = await service.listPeople(caller(a.spaceId), a.spaceId)
    assert.equal(peopleUnchanged.find((item) => item.person_id === personA).display_name, '张伟')

    // Renames are explicit person operations with revision control.
    const renamed = await service.updatePerson(caller(a.spaceId), a.spaceId, {
      personId: personA, displayName: '张伟（产品）', aliases: ['小张', '张产品'], expectedRevision: 1
    })
    assert.equal(renamed.person_id, personA)
    assert.equal(renamed.display_name, '张伟（产品）')
    await expectCode(() => service.updatePerson(caller(a.spaceId), a.spaceId, {
      personId: personA, displayName: '再次改名', expectedRevision: 1
    }), ERROR_CODES.REVISION_CONFLICT)

    const peopleAfter = await service.listPeople(caller(a.spaceId), a.spaceId)
    assert.equal(peopleAfter.length, 2)
    assert.deepEqual(peopleAfter.map((item) => item.person_id).sort(), [personA, personB].sort())
    assert.equal(peopleAfter.find((item) => item.person_id === personA).display_name, '张伟（产品）')
    const personHistory = await service.getPersonHistory(caller(a.spaceId), a.spaceId, personA)
    assert.deepEqual(personHistory.map((item) => item.displayName), ['张伟', '张伟（产品）'])

    const history = await service.getHistory(caller(a.spaceId), a.spaceId, first.memory.memoryId)
    assert.equal(history[0].peopleRefs[0].displayName, '张伟')
    assert.equal(history[1].peopleRefs[0].displayName, '张伟')

    const result = await service.queryMemories({
      caller: caller(a.spaceId), spaceId: a.spaceId,
      filters: { personIds: [personA], topics: ['设计 评审'] }
    })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].memory.memoryId, first.memory.memoryId)
    assert.ok(result.facets.people.some((item) => item.personId === personA))
    assert.ok(result.facets.topics.some((item) => item.label === '设计 评审'))

    await expectCode(() => service.saveMemory(caller(b.spaceId), b.spaceId, {
      title: '跨空间人物', body: 'x', source: source('跨空间人物', 'person-cross'),
      peopleRefs: [{ personId: personA, displayName: '张伟（产品）' }]
    }), ERROR_CODES.INVALID_ARGUMENT)
    provider.close()
  } finally {
    await rmEventually(root)
  }
})

// --- 6. Legacy v1 downgrade + explicit additive upgrade ----------------------
test('[验收6] v1 database degrades; explicit upgrade is additive, rollback-safe, idempotent', async () => {
  const root = await tempRoot('memorg02-upgrade-')
  try {
    const sqlite = await sqliteModule()
    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-upgrade', displayName: 'upgrade' })
    const legacy = await service.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '旧库正文', body: '旧库正文', source: source('旧库正文', 'legacy-1'), topics: ['旧主题']
    })
    provider.close()

    const dbPath = join(root, 'spaces', space.spaceKey, 'memory.sqlite3')
    const db = new sqlite.DatabaseSync(dbPath)
    for (const table of providerCapabilities.extendedTables) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.close()

    const degradedProvider = await openProvider({ dataRoot: root })
    const degradedService = await createMemoryService(degradedProvider)
    assert.equal(await degradedProvider.read(space.spaceId, (tx) => tx.extendedSchema), false)
    assert.deepEqual(await degradedService.listPeople(caller(space.spaceId), space.spaceId), [])
    const legacyRead = await degradedService.getMemory(caller(space.spaceId), space.spaceId, legacy.memory.memoryId)
    assert.equal(legacyRead.memory.body, '旧库正文')
    await expectCode(() => degradedService.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '新人物', body: 'x', source: source('新人物', 'legacy-2'),
      peopleRefs: [{ displayName: '李四' }]
    }), ERROR_CODES.CAPABILITY_DISABLED)
    degradedProvider.close()

    class FailingDatabase extends sqlite.DatabaseSync {
      exec(sql) {
        if (sql === 'COMMIT') throw new Error('synthetic upgrade failure')
        if (sql === 'ROLLBACK') FailingDatabase.rollbacks += 1
        return super.exec(sql)
      }
    }
    FailingDatabase.rollbacks = 0
    const failingSqlite = { DatabaseSync: FailingDatabase }
    const failure = await expectCode(() => upgradeSchema({ dataRoot: root, sqliteModule: failingSqlite }), ERROR_CODES.STORAGE_UNAVAILABLE)
    assert.match(failure.message, /synthetic upgrade failure/)
    assert.ok(FailingDatabase.rollbacks >= 1, 'rollback must run after failed upgrade')

    const afterFailure = await openProvider({ dataRoot: root })
    assert.equal(await afterFailure.read(space.spaceId, (tx) => tx.extendedSchema), false)
    afterFailure.close()

    const upgraded = await upgradeSchema({ dataRoot: root, sqliteModule: sqlite })
    assert.deepEqual(upgraded.upgraded, [space.spaceId])
    const upgradedAgain = await upgradeSchema({ dataRoot: root, sqliteModule: sqlite })
    assert.deepEqual(upgradedAgain.upgraded, [])

    const freshProvider = await openProvider({ dataRoot: root })
    const freshService = await createMemoryService(freshProvider)
    assert.equal(await freshProvider.read(space.spaceId, (tx) => tx.extendedSchema), true)
    const withPerson = await freshService.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '升级后人物', body: 'x', source: source('升级后人物', 'legacy-3'),
      peopleRefs: [{ displayName: '王五' }]
    })
    assert.equal(withPerson.memory.peopleRefs[0].displayName, '王五')
    const checkDb = new sqlite.DatabaseSync(dbPath)
    const memoryColumns = checkDb.prepare('PRAGMA table_info(memories)').all().map((row) => row.name)
    checkDb.close()
    assert.deepEqual(memoryColumns, [
      'memory_id', 'revision', 'title', 'body', 'content_type', 'source_kind',
      'source_id', 'source_hash', 'people', 'topics', 'status', 'retention',
      'participate', 'formed_at', 'created_at', 'updated_at'
    ])
    freshProvider.close()
  } finally {
    await rmEventually(root)
  }
})

// --- 7. Source verification and fork-safe identity ---------------------------
test('[验收7] manual/unknown/host sourceRefs and fork-safe sourceId', async () => {
  const root = await tempRoot('memorg02-source-')
  try {
    const manual = computeSourceIdentity({
      text: '手工', kind: 'user_stated', sourceNamespace: 't',
      sourceRef: { verification: 'manual' }
    })
    assert.equal(manual.sourceRef.verification, 'manual')

    const forged = computeSourceIdentity({
      text: '伪造', kind: 'user_stated', sourceNamespace: 't',
      sourceRef: { verification: 'host', sessionId: 's', sessionCreatedAt: T1, role: 'user' }
    })
    assert.equal(forged.sourceRef.verification, 'unknown')
    assert.equal(forged.sourceRef.claimedVerification, 'host')

    const trusted = computeSourceIdentity({
      text: '宿主', kind: 'user_stated', sourceNamespace: 't',
      sourceRef: { verification: 'host', sessionId: 's', sessionCreatedAt: T1, role: 'user', messageId: 'm-host' }
    }, { trustedSourceRef: true })
    assert.equal(trusted.sourceRef.verification, 'host')

    assert.throws(() => computeSourceIdentity({
      text: '助手原话', kind: 'user_stated', sourceNamespace: 't',
      sourceRef: { verification: 'host', sessionId: 's', sessionCreatedAt: T1, role: 'assistant' }
    }, { trustedSourceRef: true }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT)

    const forkA = computeSourceIdentity({
      text: '同一条消息', kind: 'user_stated', sourceNamespace: 't', externalMessageId: 'm-1',
      sourceRef: { verification: 'host', sessionId: 'fork', sessionCreatedAt: T1, role: 'user' }
    }, { trustedSourceRef: true })
    const forkB = computeSourceIdentity({
      text: '同一条消息', kind: 'user_stated', sourceNamespace: 't', externalMessageId: 'm-1',
      sourceRef: { verification: 'host', sessionId: 'fork', sessionCreatedAt: T2, role: 'user' }
    }, { trustedSourceRef: true })
    assert.notEqual(forkA.sourceId, forkB.sourceId)

    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), { category: 'project', projectKey: 'org02-source', displayName: 'source' })
    const expectedRevision = service.getRevision()
    await service.bindSpace(admin(), {
      spaceId: space.spaceId, sessionId: 's-source', sessionCreatedAt: T1,
      createdAt: T1, expectedRevision
    })

    const hostRef = normalizeSourceRef({
      verification: 'host', sessionId: 's-source', sessionCreatedAt: T1,
      messageId: 'm-service', role: 'user', eventSeq: 7, capturedAt: T1
    }, { trustedSourceRef: true })
    const hostSession = sessionCaller('s-source', T1)
    hostSession.session.hostVerified = true
    hostSession.session.verifiedSourceRef = hostRef
    const saved = await service.sessionSaveMemory(hostSession, {
      spaceId: space.spaceId, title: '宿主来源', body: '宿主正文',
      source: { text: '宿主正文', kind: 'user_stated', sourceNamespace: 'org02', externalMessageId: 'm-service', sourceRef: hostRef }
    })
    const stored = await service.getSource(caller(space.spaceId), space.spaceId, saved.memory.sourceId, saved.memory.sourceHash)
    assert.equal(stored.sourceRef.verification, 'host')
    assert.equal(stored.sourceRef.role, 'user')
    assert.equal(stored.sourceRef.eventSeq, 7)
    assert.equal(stored.namespace.includes(sessionIdentity('s-source', T1).sessionKey), true)
    provider.close()
  } finally {
    await rmEventually(root)
  }
})

// --- 8. Installed host sessionQuery module in-process ------------------------
test('[验收8] installed host sessionQuery module loads and drives adapter session scope', async () => {
  const queryPath = 'C:/Users/ACER/AppData/Roaming/DSH/data/versions/0.2.1-rc.5/node_modules/@deepseek-ai/dsh-session-query/lib/index.js'
  let module
  try {
    module = await import(pathToFileURL(queryPath).href)
  } catch (error) {
    assert.fail(`installed sessionQuery module did not load: ${error && error.message}`)
  }
  assert.equal(typeof module.SessionQueryEngine, 'function')

  const header = {
    id: 's-real-host', createdAt: T1, cwd: 'D:/deepseek框架/git/开源/fish-brain',
    parentSession: null, isSeeded: false, delegationDepth: 0
  }
  const liveSession = { id: header.id, header, seq: 0, events: [] }
  const provided = new Map()
  const hostCtx = {
    reflect: {
      provide: (name, value) => { provided.set(name, value) }
    },
    inject: (names, callback) => {
      const child = {
        effect: () => () => {},
        sessions: { get: () => undefined, list: () => [], prepare: () => { throw new Error('not used') } },
        get: () => undefined
      }
      callback(child)
      return { dispose: () => {} }
    },
    effect: (fn) => {
      const disposer = typeof fn === 'function' ? fn() : undefined
      return () => { if (typeof disposer === 'function') disposer() }
    },
    sessions: {
      get: (id) => id === header.id ? liveSession : undefined,
      list: () => [liveSession],
      prepare: () => { throw new Error('not used') }
    },
    get: () => undefined
  }

  const realQuery = new module.SessionQueryEngine(hostCtx)
  const records = await realQuery.listSessions()
  assert.equal(records.length, 1)
  assert.equal(records[0].header.id, header.id)
  assert.equal(provided.has('sessionQuery'), true)

  const root = await tempRoot('memorg02-sessionquery-')
  let spaceId = null
  const config = {
    enabled: true,
    dataRoot: root,
    sessionQuery: realQuery,
    remoteAccess: {
      allows: ({ kind, id }) => kind === 'session' && id === header.id
    },
    resolveTrustedCaller: async (request) => {
      const scope = request.headers.get('x-test-scope') || 'management'
      return {
        trusted: true,
        role: scope === 'session' ? 'user' : 'owner',
        ownerId: 'owner',
        scope,
        canManageSpaces: scope === 'management',
        allowedSpaces: scope === 'space-view' && spaceId ? [spaceId] : [],
        session: null
      }
    }
  }
  const host = makeHost({ config })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'org02-sessionquery', displayName: 'session' } }
    })
    assert.equal(created.status, 200)
    spaceId = created.json.space.spaceId

    const bound = await host.call('/bind', {
      method: 'POST',
      body: {
        spaceId, sessionId: header.id, sessionCreatedAt: header.createdAt,
        createdAt: header.createdAt, expectedRevision: 1
      }
    })
    assert.equal(bound.status, 200)

    const context = await host.call('/session/context', {
      headers: {
        'x-test-scope': 'session',
        'x-dsh-session-id': header.id
      }
    })
    assert.equal(context.status, 200)
    assert.equal(context.json.session.sessionId, header.id)

    const denied = await host.call('/session/context', {
      headers: {
        'x-test-scope': 'session',
        'x-dsh-session-id': 'not-allowed'
      }
    })
    assert.equal(denied.status, 400)
    assert.equal(denied.json.code, ERROR_CODES.SESSION_UNBOUND)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 9. Boundary check B1: eventSeq arriving as a decimal string ------------
test('[边界B1] string eventSeq is parsed to number and survives source identity', () => {
  const base = { sessionId: 's', sessionCreatedAt: T1, verification: 'manual', role: 'user' }
  assert.equal(normalizeSourceRef({ ...base, eventSeq: '7' }).eventSeq, 7)
  assert.equal(normalizeSourceRef({ ...base, eventSeq: '9007199254740993' }).eventSeq, null)
  const identity = computeSourceIdentity({
    text: '字符串序号', kind: 'user_stated', sourceNamespace: 't',
    sourceRef: { ...base, eventSeq: '42' }
  })
  assert.equal(identity.sourceRef.eventSeq, 42)
  assert.equal(typeof identity.sourceRef.eventSeq, 'number')
})

// --- Synthetic rc.5 host sessionQuery fixture --------------------------------
function syntheticSession(overrides = {}) {
  const header = {
    id: 'synthetic-session', createdAt: T1, cwd: 'D:/deepseek框架/git/开源/fish-brain',
    parentSession: null, isSeeded: false, delegationDepth: 0, ...overrides.header
  }
  const events = overrides.events || [{
    seq: 5, type: 'assistant/message', time: 1002,
    data: {
      turn: 1,
      message: {
        id: 'actual-assistant-message', role: 'assistant',
        content: [{ type: 'text', text: '真实助手原文' }]
      }
    }
  }]
  return { header, events, formatStatus: overrides.formatStatus || 'current' }
}

function syntheticQuery(sessions = [syntheticSession()]) {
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

function makeLifecycleHost(config = {}) {
  const routes = new Map()
  const effectDisposers = []
  let currentService = null
  let currentRemote = null
  const childCtx = { effect: () => () => {} }
  const ctx = {
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) } } },
    effect: (fn) => {
      const disposer = fn()
      effectDisposers.push(disposer)
      return () => {}
    },
    inject: (names, callback) => {
      callback(childCtx)
      return { dispose: () => {} }
    },
    get: (name) => {
      if (name === 'sessionQuery') return currentService
      if (name === 'remoteAccess') return currentRemote
      return null
    }
  }
  const api = applyMemoryApi(ctx, config)
  return {
    api, routes,
    setService: (service) => { currentService = service },
    setRemoteAccess: (value) => { currentRemote = value },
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
    dispose: async () => {
      for (const disposer of effectDisposers) {
        if (typeof disposer === 'function') await disposer()
      }
    }
  }
}

// --- 修复1: default install wires session/view without a custom resolver -----
test('[修复1] default owner install resolves session and space-view scopes by route', async () => {
  const root = await tempRoot('memorg02-fix1-')
  const query = syntheticQuery()
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix1-default', displayName: 'default' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId

    const bound = await host.call('/bind', {
      method: 'POST',
      body: {
        spaceId, sessionId: 'synthetic-session', sessionCreatedAt: T1,
        createdAt: T1, expectedRevision: 1
      }
    })
    assert.equal(bound.status, 200, JSON.stringify(bound.json))

    const context = await host.call('/session/context', { query: { sessionId: 'synthetic-session' } })
    assert.equal(context.status, 200, JSON.stringify(context.json))
    assert.equal(context.json.session.sessionId, 'synthetic-session')

    const view = await host.call('/view/list', { query: { spaceId } })
    assert.equal(view.status, 200, JSON.stringify(view.json))
    assert.ok(Array.isArray(view.json.items))

    const denied = await host.call('/view/save', {
      method: 'POST', body: { spaceId, title: '只读', body: 'x', source: source('只读', 'fix1') }
    })
    assert.equal(denied.status, 400)
    assert.equal(denied.json.code, ERROR_CODES.SPACE_VIEW_READONLY)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 修复2: bind/rebind require a live ordinary session -----------------------
test('[修复2] bind/rebind reject nonexistent, seeded, archived, delegated and createdAt-mismatched sessions', async () => {
  const root = await tempRoot('memorg02-fix2-')
  const query = syntheticQuery()
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix2-bind', displayName: 'bind' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId
    const bindBody = (sessionId, sessionCreatedAt = T1, expectedRevision = 1) => ({
      spaceId, sessionId, sessionCreatedAt, createdAt: sessionCreatedAt, expectedRevision
    })

    for (const [label, sessionId, sessionCreatedAt] of [
      ['nonexistent', 'nonexistent-session', T1],
      ['wrong-createdAt', 'synthetic-session', T2]
    ]) {
      const res = await host.call('/bind', { method: 'POST', body: bindBody(sessionId, sessionCreatedAt) })
      assert.equal(res.status, 400, label)
      assert.equal(res.json.code, ERROR_CODES.SESSION_NOT_FOUND, label)
    }
    assert.equal((await host.call('/revision')).json.revision, 1)

    query.state.sessions = [
      syntheticSession({ header: { id: 'seeded-session', isSeeded: true } }),
      syntheticSession({ header: { id: 'archived-session' }, formatStatus: 'archived' }),
      syntheticSession({ header: { id: 'delegated-session', delegationDepth: 1 } })
    ]
    for (const sessionId of ['seeded-session', 'archived-session', 'delegated-session']) {
      const res = await host.call('/bind', { method: 'POST', body: bindBody(sessionId) })
      assert.equal(res.status, 400, sessionId)
      assert.equal(res.json.code, ERROR_CODES.SESSION_NOT_FOUND, sessionId)
    }
    assert.equal((await host.call('/revision')).json.revision, 1)

    query.state.sessions = [syntheticSession()]
    const valid = await host.call('/bind', { method: 'POST', body: bindBody('synthetic-session') })
    assert.equal(valid.status, 200, JSON.stringify(valid.json))
    assert.equal(valid.json.result.binding.status, 'active')

    const rebind = await host.call('/rebind', {
      method: 'POST',
      body: { spaceId, sessionId: 'nonexistent-session', sessionCreatedAt: T1, expectedRevision: 2 }
    })
    assert.equal(rebind.status, 400)
    assert.equal(rebind.json.code, ERROR_CODES.SESSION_NOT_FOUND)

    // Dead sessions stay unbindable: liveness is not required for teardown.
    query.state.sessions = []
    const unbound = await host.call('/unbind', {
      method: 'POST',
      body: { spaceId, sessionId: 'synthetic-session', sessionCreatedAt: T1, expectedRevision: 2 }
    })
    assert.equal(unbound.status, 200, JSON.stringify(unbound.json))
    assert.equal(unbound.json.result.binding.status, 'unbound')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 修复3: host source claims are checked against the real event ------------
test('[修复3] forged host sourceRef fails and real rc.5 message data verifies', async () => {
  const root = await tempRoot('memorg02-fix3-')
  const query = syntheticQuery()
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix3-source', displayName: 'source' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId
    const bound = await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'synthetic-session', sessionCreatedAt: T1, createdAt: T1, expectedRevision: 1 }
    })
    assert.equal(bound.status, 200, JSON.stringify(bound.json))

    const forged = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '伪造来源', body: '伪造正文',
        source: {
          text: '伪造正文', kind: 'system_extracted', sourceNamespace: 'org02',
          externalMessageId: 'forged',
          sourceRef: {
            verification: 'host', sessionId: 'synthetic-session', sessionCreatedAt: T1,
            eventSeq: '5', messageId: 'wrong-message-id', role: 'user'
          }
        }
      },
      query: { sessionId: 'synthetic-session' }
    })
    assert.equal(forged.status, 400, JSON.stringify(forged.json))
    assert.equal(forged.json.code, ERROR_CODES.SOURCE_VERIFICATION_FAILED)

    const before = await host.call('/session/list', {
      query: { spaceId, sessionId: 'synthetic-session' }
    })
    assert.equal(before.status, 200, JSON.stringify(before.json))
    assert.equal(before.json.items.length, 0)

    const valid = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '真实助手来源', body: '真实助手原文',
        source: {
          text: '真实助手原文', kind: 'system_extracted', sourceNamespace: 'org02',
          externalMessageId: 'actual-assistant-message',
          sourceRef: {
            verification: 'host', sessionId: 'synthetic-session', sessionCreatedAt: T1,
            eventSeq: '5', messageId: 'actual-assistant-message', role: 'assistant'
          }
        }
      },
      query: { sessionId: 'synthetic-session' }
    })
    assert.equal(valid.status, 200, JSON.stringify(valid.json))

    const detail = await host.call('/session/detail', {
      query: {
        spaceId, sessionId: 'synthetic-session', memoryId: valid.json.memory.memoryId
      }
    })
    assert.equal(detail.status, 200, JSON.stringify(detail.json))
    assert.equal(detail.json.source.sourceRef.verification, 'host')
    assert.equal(detail.json.source.sourceRef.messageId, 'actual-assistant-message')
    assert.equal(detail.json.source.sourceRef.role, 'assistant')
    assert.equal(detail.json.source.sourceRef.eventSeq, 5)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 修复4: explicit host mismatch fails; manual/management paths remain -----
test('[修复4] unmatched host reference writes nothing; manual and management paths remain', async () => {
  const root = await tempRoot('memorg02-fix4-')
  const query = syntheticQuery()
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix4-manual', displayName: 'manual' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId
    const bound = await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'synthetic-session', sessionCreatedAt: T1, createdAt: T1, expectedRevision: 1 }
    })
    assert.equal(bound.status, 200, JSON.stringify(bound.json))

    const unmatched = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '失配', body: '失配正文',
        source: {
          text: '失配正文', kind: 'system_extracted', sourceNamespace: 'org02',
          externalMessageId: 'unmatched',
          sourceRef: {
            verification: 'host', sessionId: 'synthetic-session', sessionCreatedAt: T1,
            eventSeq: 999, messageId: 'missing-message-id', role: 'assistant'
          }
        }
      },
      query: { sessionId: 'synthetic-session' }
    })
    assert.equal(unmatched.status, 400, JSON.stringify(unmatched.json))
    assert.equal(unmatched.json.code, ERROR_CODES.SOURCE_VERIFICATION_FAILED)
    assert.equal((await host.call('/session/list', { query: { spaceId, sessionId: 'synthetic-session' } })).json.items.length, 0)

    const manual = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '手填', body: '手填正文',
        source: {
          text: '手填正文', kind: 'user_stated', sourceNamespace: 'org02',
          externalMessageId: 'manual-1',
          sourceRef: {
            verification: 'manual', sessionId: 'synthetic-session', sessionCreatedAt: T1,
            messageId: 'hand-written', role: 'user'
          }
        }
      },
      query: { sessionId: 'synthetic-session' }
    })
    assert.equal(manual.status, 200, JSON.stringify(manual.json))
    const manualDetail = await host.call('/session/detail', {
      query: { spaceId, sessionId: 'synthetic-session', memoryId: manual.json.memory.memoryId }
    })
    assert.equal(manualDetail.json.source.sourceRef.verification, 'manual')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }

  const noSessionRoot = await tempRoot('memorg02-fix4-nosession-')
  const noSessionHost = makeHost({ config: { enabled: true, dataRoot: noSessionRoot } })
  try {
    const created = await noSessionHost.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix4-legacy', displayName: 'legacy' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId
    const legacySave = await noSessionHost.call('/save', {
      method: 'POST',
      body: {
        spaceId, title: '旧路径', body: '旧路径正文',
        source: { text: '旧路径正文', kind: 'user_stated', sourceNamespace: 'org02', externalMessageId: 'legacy-manual' }
      }
    })
    assert.equal(legacySave.status, 200, JSON.stringify(legacySave.json))
    const sessionRoute = await noSessionHost.call('/session/context', { query: { sessionId: 'synthetic-session' } })
    assert.equal(sessionRoute.status, 400)
    assert.equal(sessionRoute.json.code, ERROR_CODES.SESSION_QUERY_UNAVAILABLE)
  } finally {
    await noSessionHost.dispose()
    await rmEventually(noSessionRoot)
  }
})

// --- 修复5: equal-length topic labels no longer collide -----------------------
test('[修复5] equal-length topic labels get distinct stable topicIds', async () => {
  const root = await tempRoot('memorg02-fix5-topics-')
  const host = makeHost({ config: { enabled: true, dataRoot: root } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix5-topic', displayName: 'topic' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId

    const saved = await host.call('/save', {
      method: 'POST',
      body: {
        spaceId, title: '两个等长标签', body: '正文',
        source: source('两个等长标签', 'fix5-1'), topics: ['猫咪', '狗狗']
      }
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    assert.equal(saved.json.memory.topicRefs.length, 2)
    const catId = saved.json.memory.topicRefs.find((ref) => ref.label === '猫咪').topicId
    const dogId = saved.json.memory.topicRefs.find((ref) => ref.label === '狗狗').topicId
    assert.notEqual(catId, dogId)

    const detail = await host.call('/detail', { query: { spaceId, memoryId: saved.json.memory.memoryId } })
    assert.equal(detail.status, 200)
    assert.equal(detail.json.memory.topicRefs.length, 2)
    assert.deepEqual(detail.json.memory.topicRefs.map((ref) => ref.label).sort(), ['狗狗', '猫咪'])

    const catalog = await host.call('/topics', { query: { spaceId } })
    assert.equal(catalog.json.topics.length, 2)
    assert.deepEqual(catalog.json.topics.map((item) => item.label).sort(), ['狗狗', '猫咪'])

    const query = await host.call('/query', { query: { spaceId } })
    assert.equal(query.json.facets.topics.length, 2)

    const catOnly = await host.call('/query', { query: { spaceId, topicIds: catId } })
    assert.equal(catOnly.json.items.length, 1)
    assert.equal(catOnly.json.items[0].memory.memoryId, saved.json.memory.memoryId)
    const dogOnly = await host.call('/query', { query: { spaceId, topicIds: dogId } })
    assert.equal(dogOnly.json.items.length, 1)
    assert.equal(dogOnly.json.items[0].memory.memoryId, saved.json.memory.memoryId)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 修复6: explicit person create/update/alias/revision via adapter ----------
test('[修复6] people have independent create/update/alias/history and revision conflict', async () => {
  const root = await tempRoot('memorg02-fix6-people-')
  const host = makeHost({ config: { enabled: true, dataRoot: root } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'fix6-people', displayName: 'people' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId

    const first = await host.call('/people/create', {
      method: 'POST', body: { spaceId, displayName: '同名', aliases: ['旧昵称'] }
    })
    const second = await host.call('/people/create', {
      method: 'POST', body: { spaceId, displayName: '同名' }
    })
    assert.equal(first.status, 200, JSON.stringify(first.json))
    assert.equal(second.status, 200, JSON.stringify(second.json))
    assert.notEqual(first.json.person.person_id, second.json.person.person_id)

    const updated = await host.call('/people/update', {
      method: 'POST',
      body: {
        spaceId, personId: first.json.person.person_id, displayName: '改名',
        aliases: ['新昵称'], expectedRevision: 1
      }
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.json))
    assert.equal(updated.json.person.display_name, '改名')

    const conflict = await host.call('/people/update', {
      method: 'POST',
      body: {
        spaceId, personId: first.json.person.person_id, displayName: '再次改名', expectedRevision: 1
      }
    })
    assert.equal(conflict.status, 400)
    assert.equal(conflict.json.code, ERROR_CODES.REVISION_CONFLICT)

    const history = await host.call('/people/history', {
      query: { spaceId, personId: first.json.person.person_id }
    })
    assert.equal(history.status, 200)
    assert.deepEqual(history.json.history.map((item) => item.displayName), ['同名', '改名'])

    const saved = await host.call('/save', {
      method: 'POST',
      body: {
        spaceId, title: '旧表单名', body: '正文',
        source: source('旧表单名', 'fix6-1'),
        peopleRefs: [{ personId: first.json.person.person_id, displayName: '旧表单名' }]
      }
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    assert.equal(saved.json.memory.peopleRefs[0].displayName, '改名')
    const people = await host.call('/people', { query: { spaceId } })
    assert.equal(people.json.people.find((item) => item.person_id === first.json.person.person_id).display_name, '改名')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 修复7: sessionQuery is resolved live across inject/withdraw -------------
test('[修复7] late-injected and withdrawn sessionQuery is resolved live', async () => {
  const root = await tempRoot('memorg02-fix7-live-')
  const host = makeLifecycleHost({ enabled: true, dataRoot: root })
  try {
    const missing = await host.call('/session/context', { query: { sessionId: 'synthetic-session' } })
    assert.equal(missing.status, 400)
    assert.equal(missing.json.code, ERROR_CODES.SESSION_QUERY_UNAVAILABLE)

    host.setService(syntheticQuery())
    const present = await host.call('/session/context', { query: { sessionId: 'synthetic-session' } })
    assert.equal(present.status, 200, JSON.stringify(present.json))
    assert.equal(present.json.session.sessionId, 'synthetic-session')

    host.setService(null)
    const withdrawn = await host.call('/session/context', { query: { sessionId: 'synthetic-session' } })
    assert.equal(withdrawn.status, 400)
    assert.equal(withdrawn.json.code, ERROR_CODES.SESSION_QUERY_UNAVAILABLE)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 收口1: 来源时间由服务端生成，浏览器时间降为 claimed ---------------------
test('[收口1] host eventTime 取真实消息时间，capturedAt/verifiedAt 服务端生成，浏览器时间降为 claimed', async () => {
  const root = await tempRoot('memorg02-col1-time-')
  const REAL = 1795741201000
  const FORGED = '1900-01-01T00:00:00Z'
  const events = [{
    seq: 1, type: 'user/message', time: REAL,
    data: { message: { id: 'm-real', role: 'user', content: [{ type: 'text', text: '周五发布' }] } }
  }]
  const query = syntheticQuery([syntheticSession({ header: { id: 'time-session' }, events })])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST', body: { ref: { category: 'project', projectKey: 'col1-time', displayName: 'time' } }
    })
    assert.equal(created.status, 200)
    const spaceId = created.json.space.spaceId
    const bound = await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'time-session', sessionCreatedAt: T1, createdAt: T1, expectedRevision: 1 }
    })
    assert.equal(bound.status, 200, JSON.stringify(bound.json))

    const before = Date.now()
    const saved = await host.call('/session/save', {
      method: 'POST',
      body: {
        spaceId, title: '时间', body: '周五发布',
        source: {
          text: '周五发布', kind: 'system_extracted', sourceNamespace: 'col1', externalMessageId: 'm-real',
          eventTime: FORGED, capturedAt: FORGED, verifiedAt: FORGED,
          sourceRef: {
            verification: 'host', sessionId: 'time-session', sessionCreatedAt: T1,
            eventSeq: 1, messageId: 'm-real', role: 'user',
            eventTime: FORGED, capturedAt: FORGED, verifiedAt: FORGED
          }
        }
      },
      query: { sessionId: 'time-session' }
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    const detail = await host.call('/session/detail', {
      query: { spaceId, sessionId: 'time-session', memoryId: saved.json.memory.memoryId }
    })
    assert.equal(detail.status, 200, JSON.stringify(detail.json))
    const src = detail.json.source
    assert.equal(src.sourceRef.verification, 'host')
    assert.equal(String(src.eventTime), String(REAL), 'source eventTime must be the real host message time')
    assert.equal(String(src.sourceRef.eventTime), String(REAL), 'sourceRef eventTime must be the real host message time')
    assert.notEqual(src.sourceRef.eventTime, FORGED)
    assert.notEqual(src.sourceRef.capturedAt, FORGED)
    assert.notEqual(src.sourceRef.verifiedAt, FORGED)
    assert.equal(src.sourceRef.claimedEventTime, FORGED, 'browser-supplied time retained as claim only')
    const cap = Date.parse(src.sourceRef.capturedAt)
    assert.ok(cap >= before - 2000 && cap <= Date.now() + 2000, 'capturedAt must be a server timestamp')
    const ver = Date.parse(src.sourceRef.verifiedAt)
    assert.ok(ver >= before - 2000 && ver <= Date.now() + 2000, 'verifiedAt must be a server timestamp')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 收口1b: 浏览器声称的 host 时间不得顶替未知事件时间 ----------------------
test('[收口1b] browser-supplied host time never becomes a verified event time', async () => {
  const FORGED = '1900-01-01T00:00:00Z'
  const forged = computeSourceIdentity({
    text: '伪造', kind: 'user_stated', sourceNamespace: 't',
    sourceRef: {
      verification: 'host', sessionId: 's', sessionCreatedAt: T1, role: 'user',
      eventTime: FORGED, capturedAt: FORGED, verifiedAt: FORGED
    }
  })
  assert.equal(forged.sourceRef.verification, 'unknown')
  assert.equal(forged.sourceRef.claimedVerification, 'host')
  assert.equal(forged.sourceRef.eventTime, null, 'untrusted path never stores a verified event time')
  assert.equal(forged.eventTime, null)
  assert.equal(forged.sourceRef.claimedEventTime, FORGED)
  assert.notEqual(forged.sourceRef.capturedAt, FORGED)
  assert.equal(forged.sourceRef.verifiedAt, null)
})

// --- 收口1c: 原文摘录严格一致，空格有语义 -----------------------------------
test('[收口1c] host excerpt must match strictly; stripping whitespace is rejected', async () => {
  const root = await tempRoot('memorg02-col1-excerpt-')
  const events = [
    {
      seq: 1, type: 'user/message', time: 1001,
      data: { message: { id: 'm-spaced', role: 'user', content: [{ type: 'text', text: 'a b 测试' }] } }
    }
  ]
  const query = syntheticQuery([syntheticSession({ header: { id: 'excerpt-session' }, events })])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const created = await host.call('/spaces/create', {
      method: 'POST', body: { ref: { category: 'project', projectKey: 'col1-excerpt', displayName: 'excerpt' } }
    })
    const spaceId = created.json.space.spaceId
    const bound = await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'excerpt-session', sessionCreatedAt: T1, createdAt: T1, expectedRevision: 1 }
    })
    assert.equal(bound.status, 200, JSON.stringify(bound.json))

    const build = (text) => ({
      spaceId, title: '摘录', body: text,
      source: {
        text, kind: 'system_extracted', sourceNamespace: 'col1', externalMessageId: 'm-spaced',
        sourceRef: {
          verification: 'host', sessionId: 'excerpt-session', sessionCreatedAt: T1,
          eventSeq: 1, messageId: 'm-spaced', role: 'user'
        }
      }
    })
    const squeezed = await host.call('/session/save', {
      method: 'POST', body: build('ab测试'), query: { sessionId: 'excerpt-session' }
    })
    assert.equal(squeezed.status, 400, JSON.stringify(squeezed.json))
    assert.equal(squeezed.json.code, ERROR_CODES.SOURCE_VERIFICATION_FAILED)

    const exact = await host.call('/session/save', {
      method: 'POST', body: build('a b 测试'), query: { sessionId: 'excerpt-session' }
    })
    assert.equal(exact.status, 200, JSON.stringify(exact.json))
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 收口2: 有界消息预览，仅宿主真实能力内 ----------------------------------
function previewQuery(events) {
  const session = syntheticSession({ header: { id: 'preview-session' }, events })
  const query = syntheticQuery([session])
  query.listEvents = async (sessionId) => events.map((event) => ({
    sessionId, seq: event.seq, type: event.type, time: event.time, surface: 'current'
  }))
  query.readEvent = async ({ sessionId, seq, before, after }) => {
    const idx = events.findIndex((event) => event.seq === seq)
    if (idx < 0) return null
    const target = events[idx]
    const start = Math.max(0, idx - (before || 0))
    const end = Math.min(events.length, idx + (after || 0) + 1)
    return {
      session: session.header, target,
      events: events.slice(start, end),
      startSeq: events[start].seq, endSeq: events[end - 1].seq
    }
  }
  return query
}

test('[收口2] /session/messages returns bounded message preview with cursor', async () => {
  const root = await tempRoot('memorg02-col2-preview-')
  const events = [
    { seq: 1, type: 'user/message', time: 1001, data: { message: { id: 'p1', role: 'user', content: [{ type: 'text', text: '消息一' }] } } },
    { seq: 2, type: 'tool/call', time: 1002, data: { tool: 'noop' } },
    { seq: 3, type: 'assistant/message', time: 1003, data: { message: { id: 'p3', role: 'assistant', content: [{ type: 'text', text: '消息三' }] } } },
    { seq: 4, type: 'user/message', time: 1004, data: { message: { id: 'p4', role: 'user', content: [{ type: 'text', text: '消息四' }] } } }
  ]
  const query = previewQuery(events)
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const caps = await host.call('/capabilities')
    assert.equal(caps.status, 200)
    assert.equal(caps.json.session.messagePreview, true)

    const created = await host.call('/spaces/create', {
      method: 'POST', body: { ref: { category: 'project', projectKey: 'col2-preview', displayName: 'preview' } }
    })
    const spaceId = created.json.space.spaceId
    await host.call('/bind', {
      method: 'POST',
      body: { spaceId, sessionId: 'preview-session', sessionCreatedAt: T1, createdAt: T1, expectedRevision: 1 }
    })

    const page1 = await host.call('/session/messages', {
      query: { sessionId: 'preview-session', limit: 2 }
    })
    assert.equal(page1.status, 200, JSON.stringify(page1.json))
    assert.equal(page1.json.sessionId, 'preview-session')
    assert.equal(page1.json.limit, 2)
    assert.deepEqual(page1.json.messages.map((m) => m.seq), [4, 3], 'newest first, non-message events excluded')
    assert.deepEqual(page1.json.messages.map((m) => m.messageId), ['p4', 'p3'])
    assert.equal(page1.json.messages[0].role, 'user')
    assert.equal(page1.json.messages[0].time, 1004)
    assert.equal(page1.json.messages[0].excerpt, '消息四')
    assert.equal(page1.json.hasMore, true)
    assert.equal(page1.json.nextBeforeSeq, 3)

    const page2 = await host.call('/session/messages', {
      query: { sessionId: 'preview-session', limit: 2, beforeSeq: 3 }
    })
    assert.equal(page2.status, 200, JSON.stringify(page2.json))
    assert.deepEqual(page2.json.messages.map((m) => m.seq), [1])
    assert.equal(page2.json.hasMore, false)

    const clamped = await host.call('/session/messages', {
      query: { sessionId: 'preview-session', limit: 999 }
    })
    assert.equal(clamped.status, 200, JSON.stringify(clamped.json))
    assert.equal(clamped.json.limit, 50, 'limit is clamped to the bounded maximum')

    const badLimit = await host.call('/session/messages', {
      query: { sessionId: 'preview-session', limit: 0 }
    })
    assert.equal(badLimit.status, 400)
    assert.equal(badLimit.json.code, ERROR_CODES.INVALID_ARGUMENT)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

test('[收口2b] /session/messages unavailable when host lacks bounded read', async () => {
  const root = await tempRoot('memorg02-col2b-')
  const query = syntheticQuery() // only listSessions + readSession
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const caps = await host.call('/capabilities')
    assert.equal(caps.json.session.messagePreview, false)
    const res = await host.call('/session/messages', { query: { sessionId: 'synthetic-session' } })
    assert.equal(res.status, 400)
    assert.equal(res.json.code, ERROR_CODES.SESSION_QUERY_UNAVAILABLE)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- 修复8: /upgrade reports real data-root scope ----------------------------
test('[修复8] /upgrade states data-root scope and upgraded spaceIds', async () => {
  const root = await tempRoot('memorg02-fix8-upgrade-')
  try {
    const sqlite = await sqliteModule()
    const provider = await openProvider({ dataRoot: root })
    const service = await createMemoryService(provider)
    const space = await service.createSpace(admin(), {
      category: 'project', projectKey: 'fix8-upgrade', displayName: 'upgrade'
    })
    await service.saveMemory(caller(space.spaceId), space.spaceId, {
      title: '旧库', body: '旧库正文', source: source('旧库', 'fix8-1')
    })
    provider.close()

    const dbPath = join(root, 'spaces', space.spaceKey, 'memory.sqlite3')
    const db = new sqlite.DatabaseSync(dbPath)
    for (const table of providerCapabilities.extendedTables) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.close()

    const host = makeHost({ config: { enabled: true, dataRoot: root } })
    try {
      const upgraded = await host.call('/upgrade', { method: 'POST', body: {} })
      assert.equal(upgraded.status, 200, JSON.stringify(upgraded.json))
      assert.equal(upgraded.json.scope.type, 'data-root')
      assert.equal(upgraded.json.scope.allSpaces, true)
      assert.deepEqual(upgraded.json.scope.scannedSpaceIds, [space.spaceId])
      assert.deepEqual(upgraded.json.scope.upgradedSpaceIds, [space.spaceId])
      assert.deepEqual(upgraded.json.upgraded, [space.spaceId])
      assert.ok(!JSON.stringify(upgraded.json).includes('single-space'), 'must not claim single-space upgrade')

      const again = await host.call('/upgrade', { method: 'POST', body: {} })
      assert.equal(again.status, 200)
      assert.deepEqual(again.json.scope.upgradedSpaceIds, [])
    } finally {
      await host.dispose()
    }
  } finally {
    await rmEventually(root)
  }
})

// --- 收口3: 会话绑定状态事实与解绑后重绑另一空间 ----------------------------
test('[收口3] 解绑后绑定到另一空间成功，历史 unbound 保留，过期 revision 仍冲突', async () => {
  const root = await tempRoot('memorg02-close3-')
  try {
    const mod = await sqliteModule()
    const provider = await openProvider({ dataRoot: root, sqliteModule: mod })
    const service = await createMemoryService(provider)
    const a = await service.createSpace(admin(), { category: 'project', projectKey: 'close3-a', displayName: 'A空间' })
    const b = await service.createSpace(admin(), { category: 'project', projectKey: 'close3-b', displayName: 'B空间' })
    const sid = 'close3-session'

    const bindA = await service.bindSpace(admin(), {
      spaceId: a.spaceId, sessionId: sid, sessionCreatedAt: T1,
      createdAt: T1, expectedRevision: service.getRevision()
    })
    assert.equal(bindA.result.spaceId, a.spaceId)
    assert.equal(provider.findBinding(sid, T1).binding.status, 'active')

    const staleRevision = service.getRevision()
    const unbound = await service.unbindSpace(admin(), {
      sessionId: sid, sessionCreatedAt: T1,
      expectedRevision: staleRevision, expectedCreatedAt: bindA.result.binding.createdAt
    })
    assert.equal(unbound.result.binding.status, 'unbound')

    // 旧实现用 unbound fallback 误判跨空间冲突；修复后只看 draft 中的 active 绑定。
    const bindB = await service.bindSpace(admin(), {
      spaceId: b.spaceId, sessionId: sid, sessionCreatedAt: T1,
      expectedRevision: service.getRevision()
    })
    assert.equal(bindB.result.spaceId, b.spaceId)
    const active = provider.findBinding(sid, T1)
    assert.equal(active.spaceId, b.spaceId)
    assert.equal(active.binding.status, 'active')

    // 历史绑定不删除。
    const spaceA = provider.getSpace(a.spaceId)
    assert.equal(spaceA.bindings.length, 1)
    assert.equal(spaceA.bindings[0].status, 'unbound')
    assert.ok(spaceA.bindings[0].unboundAt)

    // expectedRevision 语义保留。
    await expectCode(() => service.bindSpace(admin(), {
      spaceId: a.spaceId, sessionId: sid, sessionCreatedAt: T1,
      expectedRevision: staleRevision
    }), ERROR_CODES.REVISION_CONFLICT)

    provider.close()
  } finally {
    await rmEventually(root)
  }
})

test('[收口3b] 多次往返后单一 active 绑定，unbound 复用，重开 provider 读回持久', async () => {
  const root = await tempRoot('memorg02-close3b-')
  try {
    const mod = await sqliteModule()
    let provider = await openProvider({ dataRoot: root, sqliteModule: mod })
    let service = await createMemoryService(provider)
    const a = await service.createSpace(admin(), { category: 'project', projectKey: 'close3b-a', displayName: 'A' })
    const b = await service.createSpace(admin(), { category: 'project', projectKey: 'close3b-b', displayName: 'B' })
    const sid = 'close3b-session'
    const activeCount = () => provider.listSpaces()
      .reduce((count, space) => count + space.bindings.filter((binding) => binding.status === 'active').length, 0)

    await service.bindSpace(admin(), { spaceId: a.spaceId, sessionId: sid, sessionCreatedAt: T1, expectedRevision: service.getRevision() })
    assert.equal(activeCount(), 1)
    await service.rebindSpace(admin(), { spaceId: b.spaceId, sessionId: sid, sessionCreatedAt: T1, expectedRevision: service.getRevision() })
    assert.equal(activeCount(), 1)
    await service.rebindSpace(admin(), { spaceId: a.spaceId, sessionId: sid, sessionCreatedAt: T1, expectedRevision: service.getRevision() })
    assert.equal(activeCount(), 1)

    const bUnbound = provider.getSpace(b.spaceId).bindings.find((binding) => binding.status === 'unbound')
    assert.ok(bUnbound, 'B 应有 rebind 留下的历史 unbound 绑定')
    await service.unbindSpace(admin(), { sessionId: sid, sessionCreatedAt: T1, expectedRevision: service.getRevision() })
    assert.equal(activeCount(), 0)

    const reused = await service.bindSpace(admin(), {
      spaceId: b.spaceId, sessionId: sid, sessionCreatedAt: T1, expectedRevision: service.getRevision()
    })
    assert.equal(reused.result.binding.bindingId, bUnbound.bindingId, '应复用 B 的 unbound 绑定并置 active')
    assert.equal(reused.result.binding.status, 'active')
    assert.equal(activeCount(), 1)

    provider.close()
    provider = await openProvider({ dataRoot: root, sqliteModule: mod })
    service = await createMemoryService(provider)
    assert.equal(activeCount(), 1)
    const reopened = provider.findBinding(sid, T1)
    assert.equal(reopened.spaceId, b.spaceId)
    assert.equal(reopened.binding.status, 'active')
    provider.close()
  } finally {
    await rmEventually(root)
  }
})

test('[收口3c] /session/context 三态绑定事实正确且不含绝对路径', async () => {
  const root = await tempRoot('memorg02-close3c-')
  const query = syntheticQuery([
    syntheticSession({ header: { id: 'ctx-session', createdAt: T1, cwd: 'D:/NEVER-EXPOSE/PATH' } })
  ])
  const host = makeHost({ config: { enabled: true, dataRoot: root, sessionQuery: query } })
  try {
    const service = await host.api.getService()
    const space = await service.createSpace(admin(), {
      category: 'project', projectKey: 'close3c-space', displayName: '上下文空间'
    })
    const sid = 'ctx-session'

    let res = await host.call('/session/context', { query: { sessionId: sid } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionId, sid)
    assert.equal(res.json.session.sessionCreatedAt, T1)
    assert.equal(res.json.binding.status, 'none')
    assert.equal(res.json.binding.spaceId, null)
    assert.equal(typeof res.json.binding.revision, 'number')

    await service.bindSpace(admin(), {
      spaceId: space.spaceId, sessionId: sid, sessionCreatedAt: T1,
      expectedRevision: service.getRevision()
    })
    res = await host.call('/session/context', { query: { sessionId: sid } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.binding.status, 'active')
    assert.equal(res.json.binding.spaceId, space.spaceId)
    assert.equal(res.json.binding.spaceName, '上下文空间')
    assert.ok(res.json.binding.bindingId)
    assert.ok(res.json.binding.boundAt)

    await service.unbindSpace(admin(), {
      sessionId: sid, sessionCreatedAt: T1, expectedRevision: service.getRevision()
    })
    res = await host.call('/session/context', { query: { sessionId: sid } })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.binding.status, 'unbound')
    assert.equal(res.json.binding.spaceId, space.spaceId)
    assert.ok(res.json.binding.unboundAt)

    const serialized = JSON.stringify(res.json)
    assert.ok(!serialized.includes(root), '响应不得含 dataRoot 绝对路径')
    assert.ok(!serialized.includes('NEVER-EXPOSE'), '响应不得含会话 cwd 绝对路径')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

test('[收口3d] management 可信调用方可读绑定事实，sessionId 不匹配按 SESSION_NOT_FOUND 拒绝', async () => {
  const root = await tempRoot('memorg02-close3d-')
  const host = makeHost({ config: {
    enabled: true,
    dataRoot: root,
    resolveTrustedCaller: async () => ({
      trusted: true, role: 'owner', ownerId: 'owner', scope: 'management',
      canManageSpaces: true, allowedSpaces: [],
      session: {
        sessionId: 'mgmt-session', sessionCreatedAt: T1,
        cwd: 'D:/NEVER-EXPOSE-MGMT/PATH', raw: { token: 'do-not-leak' }
      }
    })
  } })
  try {
    const res = await host.call('/session/context')
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.session.sessionId, 'mgmt-session')
    assert.equal(res.json.binding.status, 'none')
    const serialized = JSON.stringify(res.json)
    assert.ok(!serialized.includes('NEVER-EXPOSE-MGMT'), '响应不得含会话 cwd')
    assert.ok(!serialized.includes('do-not-leak'), '响应不得含原始会话记录')

    const mismatch = await host.call('/session/context', {
      headers: { 'x-dsh-session-id': 'different-session' }
    })
    assert.equal(mismatch.status, 400)
    assert.equal(mismatch.json.code, ERROR_CODES.SESSION_NOT_FOUND)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

// --- Cordis 可选服务接线：严格的容器夹具 -----------------------------------
// childCtx 用 Proxy 复刻真实 Cordis 的代理语义：只声明该 inject 列表内的服务名，
// 读取任何未声明属性抛 `cannot get property "..." without inject`。这样旧实现
// （从 sessionQuery 的 childCtx 读 remoteAccess）会在这里真实抛错，而读取各自
// 声明上下文的新实现不会。服务值取自共享 services，读取时求值，支持晚到/撤下/
// 重注入；adapter.js 本身使用仓库真实模块。
function makeStrictCtx() {
  const routes = new Map()
  const effectDisposers = []
  const fiberDisposeCalls = []
  const services = { sessionQuery: null, remoteAccess: null }
  const ctx = {
    connection: {
      fetch: {
        register: (route) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        }
      }
    },
    effect: (fn) => {
      const disposer = fn()
      effectDisposers.push(disposer)
      return () => {}
    },
    // ctx.get 是安全读：缺席返回 undefined，绝不因未声明而抛错。
    get: (name) => {
      if (name === 'sessionQuery') return services.sessionQuery || undefined
      if (name === 'remoteAccess') return services.remoteAccess || undefined
      return undefined
    },
    inject: (names, callback) => {
      const declared = new Set(names)
      const childCtx = new Proxy({}, {
        get(_target, prop) {
          if (typeof prop !== 'string') return undefined
          if (!declared.has(prop)) throw new Error(`cannot get property "${prop}" without inject`)
          return services[prop] || undefined
        }
      })
      callback(childCtx)
      const fiber = { dispose: () => { fiberDisposeCalls.push([...names]) } }
      return fiber
    }
  }
  return {
    ctx, routes, fiberDisposeCalls,
    setService: (name, value) => { services[name] = value },
    call: async (path, { method = 'GET', body, query = {} } = {}) => {
      const registered = routes.get(BASE + path)
      if (!registered) throw new Error(`route not registered: ${BASE}${path}`)
      const url = new URL(`http://127.0.0.1${BASE}${path}`)
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
      const requestHeaders = {}
      if (body !== undefined) requestHeaders['content-type'] = 'application/json'
      const response = await registered.fetch(new Request(url, {
        method, headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
      }))
      const text = await response.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      return { status: response.status, json }
    },
    dispose: async () => {
      for (const disposer of effectDisposers) {
        if (typeof disposer === 'function') await disposer()
      }
    }
  }
}

test('[cordis接线1] 严格容器下 remoteAccess 与 sessionQuery 注入上下文分离，缺 remoteAccess 时 capabilities 不抛错且 management 正常', async () => {
  const root = await tempRoot('memorg02-cordis1-')
  const host = makeStrictCtx()
  applyMemoryApi(host.ctx, { enabled: true, dataRoot: root })
  try {
    // 两服务都缺：capabilities 正常，session 不可用，management 可写。
    const absent = await host.call('/capabilities')
    assert.equal(absent.status, 200)
    assert.equal(absent.json.session.available, false)
    assert.equal(absent.json.session.remoteAccess, false)
    const created = await host.call('/spaces/create', {
      method: 'POST',
      body: { ref: { category: 'project', projectKey: 'cordis-sep', displayName: '分离验证' } }
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))

    // 只注入 sessionQuery、缺 remoteAccess：这正是旧实现会从 sessionQuery 的
    // childCtx 读 remoteAccess 并抛 cannot get property 的确切场景。新实现降级
    // remoteAccess=false，capabilities 不抛错，session 变为 available。
    host.setService('sessionQuery', syntheticQuery())
    const queryOnly = await host.call('/capabilities')
    assert.equal(queryOnly.status, 200)
    assert.equal(queryOnly.json.session.available, true)
    assert.equal(queryOnly.json.session.remoteAccess, false)

    // 再注入 remoteAccess：两路各自独立生效，management 仍正常。
    host.setService('remoteAccess', { kind: 'test-remote' })
    const both = await host.call('/capabilities')
    assert.equal(both.status, 200)
    assert.equal(both.json.session.available, true)
    assert.equal(both.json.session.remoteAccess, true)
    const listed = await host.call('/spaces')
    assert.equal(listed.status, 200)
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

test('[cordis接线2] 严格容器下 sessionQuery 晚到/撤下/重注入 live 生效，不缓存服务值', async () => {
  const root = await tempRoot('memorg02-cordis2-')
  const host = makeStrictCtx()
  applyMemoryApi(host.ctx, { enabled: true, dataRoot: root })
  const available = async () => (await host.call('/capabilities')).json.session.available
  try {
    assert.equal(await available(), false, '初始无服务')
    host.setService('sessionQuery', syntheticQuery())
    assert.equal(await available(), true, '晚到注入生效')
    host.setService('sessionQuery', null)
    assert.equal(await available(), false, '撤下生效')
    host.setService('sessionQuery', syntheticQuery())
    assert.equal(await available(), true, '重新注入生效')
    const listed = await host.call('/spaces')
    assert.equal(listed.status, 200, 'management 全程可用')
  } finally {
    await host.dispose()
    await rmEventually(root)
  }
})

test('[cordis接线3] 严格容器 dispose 清理全部 inject fiber 与路由', async () => {
  const root = await tempRoot('memorg02-cordis3-')
  const host = makeStrictCtx()
  applyMemoryApi(host.ctx, { enabled: true, dataRoot: root })
  try {
    assert.ok(host.routes.size > 0, 'apply 后已注册路由')
  } finally {
    await host.dispose()
  }
  assert.equal(host.routes.size, 0, 'dispose 后路由清零')
  assert.equal(host.fiberDisposeCalls.length, 2, '两个 inject fiber 均被清理')
  assert.ok(host.fiberDisposeCalls.some((names) => names.includes('sessionQuery')))
  assert.ok(host.fiberDisposeCalls.some((names) => names.includes('remoteAccess')))
  await rmEventually(root)
})
