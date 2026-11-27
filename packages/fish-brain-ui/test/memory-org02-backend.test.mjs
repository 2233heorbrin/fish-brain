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

    const renamed = await service.correctMemory(caller(a.spaceId), a.spaceId, {
      memoryId: first.memory.memoryId, expectedRevision: 1,
      title: '人物甲改名', source: source('人物甲改名', 'person-3'),
      peopleRefs: [{ personId: personA, displayName: '张伟（产品）' }]
    })
    assert.equal(renamed.memory.peopleRefs[0].personId, personA)
    assert.equal(renamed.memory.peopleRefs[0].displayName, '张伟（产品）')

    const peopleAfter = await service.listPeople(caller(a.spaceId), a.spaceId)
    assert.equal(peopleAfter.length, 2)
    assert.deepEqual(peopleAfter.map((item) => item.person_id).sort(), [personA, personB].sort())
    assert.equal(peopleAfter.find((item) => item.person_id === personA).display_name, '张伟（产品）')

    const history = await service.getHistory(caller(a.spaceId), a.spaceId, first.memory.memoryId)
    assert.equal(history[0].peopleRefs[0].displayName, '张伟')
    assert.equal(history[1].peopleRefs[0].displayName, '张伟（产品）')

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
