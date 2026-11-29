// Memory adapter tests: exercise the REAL candidate package chain
// adapter.applyMemoryApi -> service -> provider -> node:sqlite.
//
// Trust model under test (matches the host's native gate):
//  - Default caller = host-admitted owner (the exact Fetch route is only reached
//    after dsh-client-connection enforced Host fence + signed credential +
//    principal.kind === 'owner'), so plugins need no JS config to work.
//  - An explicit config.resolveTrustedCaller MAY narrow authority; when it
//    reports untrusted, every data route refuses.
//  - Space ownership is recorded at creation; another owner cannot read/write it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyMemoryApi } from '../lib/memory/adapter.js'

const BASE = '/api/fish-brain/memory'

// Minimal host context: only what the adapter contract uses.
function makeHost(options = {}) {
  const routes = new Map()
  const effectDisposers = []
  const ctx = {
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) } } },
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
    call: async (path, { method = 'GET', body, query = {} } = {}) => {
      const registered = routes.get(BASE + path)
      if (!registered) throw new Error(`route not registered: ${BASE}${path}`)
      const url = new URL(`http://127.0.0.1${BASE}${path}`)
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v))
      const request = new Request(url, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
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

// A poisoned sqlite module: touching it at all must fail the test.
function poisonedSqlite() {
  return {
    DatabaseSync: new Proxy({}, { get() { throw new Error('sqlite must not be opened') }, construct() { throw new Error('sqlite must not be opened') } })
  }
}

test('disabled feature serves disabled capabilities and never opens SQLite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-off-'))
  const host = makeHost({ config: { enabled: false, dataRoot: dir, sqliteModule: poisonedSqlite() } })
  const caps = await host.call('/capabilities')
  assert.equal(caps.status, 200)
  assert.equal(caps.json.enabled, false)
  const list = await host.call('/list', { query: { spaceId: 'sp-whatever' } })
  assert.equal(list.status, 400)
  assert.equal(list.json.code, 'CAPABILITY_DISABLED')
  assert.equal(host.routes.size, 10, 'all ten routes (including /participation) register synchronously')
  await host.dispose()
  assert.equal(host.routes.size, 0, 'dispose unregisters every route')
})

test('default caller is the host-admitted owner; forged body identity is ignored', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-default-'))
  const host = makeHost({ config: { enabled: true, dataRoot: dir } })
  // Forged identity in the body must not grant anything beyond the host owner.
  const created = await host.call('/spaces/create', {
    method: 'POST',
    body: { ref: { category: 'project', projectKey: 'p-default', displayName: '默认' }, role: 'admin', trusted: true, allowedSpaces: ['*'], sessionId: 'forged' }
  })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  const spaceId = created.json.space.spaceId
  assert.equal(created.json.space.ownerId, 'owner', 'ownership recorded from trusted caller, not from body')
  const list = await host.call('/spaces')
  assert.equal(list.status, 200)
  assert.equal(list.json.spaces.length, 1)
  const saved = await host.call('/save', {
    method: 'POST',
    body: { spaceId, title: '默认空间记忆', body: '正文', source: { kind: 'user_stated', text: '正文', externalMessageId: 'm-1' }, participateInAnswers: true }
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.json))
  await host.dispose()
})

test('explicit resolveTrustedCaller can refuse: no trusted context means every data route refuses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-untrusted-'))
  const host = makeHost({
    config: { enabled: true, dataRoot: dir, resolveTrustedCaller: async () => ({ trusted: false, allowedSpaces: [] }) }
  })
  const list = await host.call('/list', { query: { spaceId: 'sp-x' } })
  assert.equal(list.status, 400)
  assert.equal(list.json.code, 'SPACE_UNBOUND')
  const create = await host.call('/spaces/create', { method: 'POST', body: { ref: { category: 'project', projectKey: 'p' } } })
  assert.equal(create.json.code, 'SPACE_UNBOUND')
  const spaces = await host.call('/spaces')
  assert.equal(spaces.json.code, 'SPACE_UNBOUND')
  await host.dispose()
})

test('space ownership: another owner cannot list, read or write it after reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-owner-'))
  let me = 'owner-a'
  const host = makeHost({
    config: {
      enabled: true,
      dataRoot: dir,
      resolveTrustedCaller: async () => ({ trusted: true, ownerId: me, canManageSpaces: true })
    }
  })
  const created = await host.call('/spaces/create', { method: 'POST', body: { ref: { category: 'project', projectKey: 'p-own', displayName: 'A 的空间' } } })
  const spaceId = created.json.space.spaceId
  assert.equal(created.json.space.ownerId, 'owner-a')
  const saved = await host.call('/save', {
    method: 'POST',
    body: { spaceId, title: 'A 的记忆', body: 'A 正文', source: { kind: 'user_stated', text: 'A 正文', externalMessageId: 'a-1' } }
  })
  assert.equal(saved.status, 200, JSON.stringify(saved.json))

  // Switch to another owner: everything about A's space must be refused.
  me = 'owner-b'
  for (const path of ['/list', '/detail', '/history', '/source']) {
    const res = await host.call(path, { query: { spaceId, memoryId: 'mem-x', sourceId: 'src-x' } })
    assert.equal(res.status, 400, `${path} must refuse another owner`)
    assert.equal(res.json.code, 'SPACE_UNBOUND', `${path} code`)
  }
  const write = await host.call('/save', {
    method: 'POST',
    body: { spaceId, title: 'B 越权', body: 'x', source: { kind: 'user_stated', text: 'x', externalMessageId: 'b-1' } }
  })
  assert.equal(write.json.code, 'SPACE_UNBOUND')
  const correct = await host.call('/correct', { method: 'POST', body: { spaceId, memoryId: saved.json.memory.memoryId, expectedRevision: 1, body: 'x', source: { kind: 'user_stated', text: 'x2', externalMessageId: 'b-2' } } })
  assert.equal(correct.json.code, 'SPACE_UNBOUND')
  const spacesB = await host.call('/spaces')
  assert.equal(spacesB.json.spaces.length, 0, 'owner B sees none of owner A spaces')

  // Reopen (fresh provider over the same dataRoot): ownership persists.
  await host.dispose()
  const reopened = makeHost({
    config: { enabled: true, dataRoot: dir, resolveTrustedCaller: async () => ({ trusted: true, ownerId: 'owner-a', canManageSpaces: true }) }
  })
  const spacesA = await reopened.call('/spaces')
  assert.equal(spacesA.json.spaces.length, 1, 'ownership survives reopen')
  assert.equal(spacesA.json.spaces[0].ownerId, 'owner-a')
  const detailA = await reopened.call('/detail', { query: { spaceId, memoryId: saved.json.memory.memoryId } })
  assert.equal(detailA.status, 200, JSON.stringify(detailA.json))
  assert.equal(detailA.json.memory.title, 'A 的记忆')
  await reopened.dispose()
})

test('two callers on the same revision: exactly one correction wins, history keeps both', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-concurrent-'))
  const host = makeHost({ config: { enabled: true, dataRoot: dir } })
  const created = await host.call('/spaces/create', { method: 'POST', body: { ref: { category: 'project', projectKey: 'p-race' } } })
  const spaceId = created.json.space.spaceId
  const saved = await host.call('/save', {
    method: 'POST',
    body: { spaceId, title: '竞争', body: '初始', source: { kind: 'user_stated', text: '初始', externalMessageId: 'c-1' } }
  })
  const memoryId = saved.json.memory.memoryId

  const attempt = (text, ext) => host.call('/correct', {
    method: 'POST',
    body: { spaceId, memoryId, expectedRevision: 1, body: text, source: { kind: 'user_stated', text, externalMessageId: ext } }
  })
  const results = await Promise.all([attempt('竞争者甲', 'c-2'), attempt('竞争者乙', 'c-3')])
  const codes = results.map((r) => (r.json.ok ? 'ok' : r.json.code)).sort()
  assert.deepEqual(codes, ['REVISION_CONFLICT', 'ok'], `exactly one conflict: ${JSON.stringify(codes)}`)
  const winner = results.find((r) => r.json.ok)
  assert.equal(winner.json.memory.revision, 2)

  const history = await host.call('/history', { query: { spaceId, memoryId } })
  assert.equal(history.json.history.length, 2, 'both revisions retained')
  assert.deepEqual(history.json.history.map((h) => h.revision).sort(), [1, 2])
  await host.dispose()
})

test('dispose then reopen on the same root keeps data intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-reopen-'))
  const first = makeHost({ config: { enabled: true, dataRoot: dir } })
  const created = await first.call('/spaces/create', { method: 'POST', body: { ref: { category: 'project', projectKey: 'p-reopen' } } })
  const spaceId = created.json.space.spaceId
  await first.call('/save', {
    method: 'POST',
    body: { spaceId, title: '重开可读', body: '正文', source: { kind: 'user_stated', text: '正文', externalMessageId: 'r-1' } }
  })
  await first.dispose()
  assert.equal(first.routes.size, 0)

  const second = makeHost({ config: { enabled: true, dataRoot: dir } })
  const list = await second.call('/list', { query: { spaceId } })
  assert.equal(list.status, 200)
  assert.equal(list.json.items.length, 1)
  assert.equal(list.json.items[0].memory.title, '重开可读')
  await second.dispose()
})

test('participation route flips a memory and writes a real history revision', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-participation-'))
  const host = makeHost({ config: { enabled: true, dataRoot: dir } })
  const created = await host.call('/spaces/create', { method: 'POST', body: { ref: { category: 'project', projectKey: 'p-participation' } } })
  const spaceId = created.json.space.spaceId
  const saved = await host.call('/save', {
    method: 'POST',
    body: { spaceId, title: '参与开关', body: '默认不参与', source: { kind: 'user_stated', text: '默认不参与', externalMessageId: 'p-1' } }
  })
  const memoryId = saved.json.memory.memoryId
  assert.equal(saved.json.memory.participateInAnswers, false)
  const toggled = await host.call('/participation', {
    method: 'POST',
    body: { spaceId, memoryId, expectedRevision: 1, participateInAnswers: true, reason: '开启参与回答' }
  })
  assert.equal(toggled.status, 200, JSON.stringify(toggled.json))
  assert.equal(toggled.json.memory.participateInAnswers, true)
  assert.equal(toggled.json.memory.revision, 2)
  const history = await host.call('/history', { query: { spaceId, memoryId } })
  assert.ok(history.json.history.some((entry) => entry.operation === 'participation'))
  const stopped = await host.call('/participation', {
    method: 'POST',
    body: { spaceId, memoryId, expectedRevision: 2, participateInAnswers: false, reason: '停止参与回答' }
  })
  assert.equal(stopped.json.memory.participateInAnswers, false)
  assert.equal(stopped.json.memory.revision, 3)
  await host.dispose()
})

test('space-view caller cannot write participation through the reachable route', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-adapter-view-write-'))
  const first = makeHost({ config: { enabled: true, dataRoot: dir } })
  const created = await first.call('/spaces/create', { method: 'POST', body: { ref: { category: 'project', projectKey: 'p-view-write' } } })
  const spaceId = created.json.space.spaceId
  const saved = await first.call('/save', {
    method: 'POST',
    body: { spaceId, title: '只读参与', body: '默认不参与', source: { kind: 'user_stated', text: '默认不参与', externalMessageId: 'vw-1' } }
  })
  const memoryId = saved.json.memory.memoryId
  await first.dispose()

  const viewHost = makeHost({
    config: {
      enabled: true,
      dataRoot: dir,
      resolveTrustedCaller: async () => ({
        trusted: true, role: 'viewer', ownerId: 'viewer', scope: 'space-view',
        canManageSpaces: false, allowedSpaces: [spaceId]
      })
    }
  })
  const denied = await viewHost.call('/participation', {
    method: 'POST',
    body: { spaceId, memoryId, expectedRevision: 1, participateInAnswers: true, reason: '只读越权' }
  })
  assert.equal(denied.status, 400)
  assert.equal(denied.json.code, 'SPACE_UNBOUND')
  const read = await viewHost.call('/detail', { query: { spaceId, memoryId } })
  assert.equal(read.status, 200)
  assert.equal(read.json.memory.revision, 1)
  assert.equal(read.json.memory.participateInAnswers, false)
  await viewHost.dispose()
})
