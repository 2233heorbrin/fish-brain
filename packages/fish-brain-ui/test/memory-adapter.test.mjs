// Real-adapter integration test for the built-in local memory core.
// Uses the candidate package's actual applyMemoryApi -> service -> provider ->
// SQLite chain. The host boundary is simulated only at ctx (connection.fetch.register
// + effect), mirroring the exact interface lib/index.js uses. No HTTP mock with a
// hard-coded admin: trust is resolved solely by config.resolveTrustedCaller over
// a simulated host-injected header, so forged body/URL identity cannot escalate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applyMemoryApi } from '../lib/memory/adapter.js'

const BASE = '/api/fish-brain/memory'

function makeHost() {
  const routes = new Map()
  const cleanups = []
  const ctx = {
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path) // unregister cleanup
        }
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    }
  }
  const dispose = () => { for (const c of cleanups.splice(0)) { try { c() } catch {} } }
  return { ctx, routes, dispose }
}

// Host-injected trusted caller: the ONLY identity source. Reads a host header,
// never the request body, URL query or browser-supplied fields.
function hostResolve(request) {
  const raw = request.headers.get('x-test-trusted-caller')
  if (!raw) return { trusted: false, allowedSpaces: [], role: 'untrusted' }
  try {
    const parsed = JSON.parse(raw)
    if (parsed && Array.isArray(parsed.allowedSpaces)) return parsed
  } catch {}
  return { trusted: false, allowedSpaces: [], role: 'untrusted' }
}

function callerHeader(caller) {
  return { 'x-test-trusted-caller': JSON.stringify(caller) }
}

async function call(routes, path, { method = 'GET', headers = {}, body } = {}) {
  const qIndex = path.indexOf('?')
  const routePath = qIndex === -1 ? path : path.slice(0, qIndex)
  const spec = routes.get(routePath)
  assert.ok(spec, `route not registered: ${routePath}`)
  const url = `http://memory.test${path}`
  const req = new Request(url, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const res = await spec.fetch(req)
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = text }
  return { status: res.status, json }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mem-adapter-'))
  const host = makeHost()
  const config = { enabled: true, dataRoot: root, resolveTrustedCaller: hostResolve }
  const api = applyMemoryApi(host.ctx, config)
  const admin = { trusted: true, role: 'admin', allowedSpaces: [] }
  const created = await call(host.routes, `${BASE}/spaces/create`, {
    method: 'POST',
    headers: callerHeader(admin),
    body: { ref: { category: 'project', projectKey: 'proj-A', externalSpaceId: 'space-A', displayName: '项目 A' } }
  })
  assert.equal(created.status, 200)
  assert.equal(created.json.ok, true)
  const spaceA = created.json.space.spaceId
  const spaceBRef = { ref: { category: 'project', projectKey: 'proj-B', externalSpaceId: 'space-B', displayName: '项目 B' } }
  const createdB = await call(host.routes, `${BASE}/spaces/create`, {
    method: 'POST', headers: callerHeader(admin), body: spaceBRef
  })
  assert.equal(createdB.json.ok, true)
  const spaceB = createdB.json.space.spaceId
  return { root, host, api, spaceA, spaceB, admin }
}

const SRC = (text, extra = {}) => ({ text, kind: 'user_stated', sourceNamespace: 'test', ...extra })

test('default-off: capabilities disabled, data routes refuse, provider never opens sqlite', async () => {
  const host = makeHost()
  // A sqliteModule whose every access throws: enabled=false must never touch it.
  const poison = new Proxy({}, { get() { throw new Error('sqlite touched while disabled') } })
  const api = applyMemoryApi(host.ctx, { enabled: false, dataRoot: join(tmpdir(), 'never-used'), sqliteModule: poison })
  assert.equal(api.enabled, false)
  const cap = await call(host.routes, `${BASE}/capabilities`)
  assert.equal(cap.json.enabled, false)
  assert.equal(cap.json.code, 'CAPABILITY_DISABLED')
  const list = await call(host.routes, `${BASE}/list`, { headers: callerHeader({ trusted: true, role: 'admin', allowedSpaces: ['sp-x'] }) })
  assert.equal(list.json.ok, false)
  assert.equal(list.json.code, 'CAPABILITY_DISABLED')
  assert.equal(host.routes.size, 9) // capabilities + 8 data routes registered synchronously
  host.dispose()
  assert.equal(host.routes.size, 0)
})

test('unauthenticated and forged identity cannot read or write', async () => {
  const f = await fixture()
  try {
    const anonList = await call(f.host.routes, `${BASE}/list`)
    assert.equal(anonList.json.code, 'SPACE_UNBOUND')
    // Forge role/trusted/allowedSpaces/sessionId in body; header still absent.
    const forged = await call(f.host.routes, `${BASE}/save`, {
      method: 'POST',
      body: { spaceId: f.spaceA, role: 'admin', trusted: true, allowedSpaces: [f.spaceA], sessionId: 'owner', userId: '2132', title: '伪造', source: SRC('伪造来源') }
    })
    assert.equal(forged.json.code, 'SPACE_UNBOUND')
    const forgedSpaces = await call(f.host.routes, `${BASE}/spaces`)
    assert.equal(forgedSpaces.json.code, 'SPACE_UNBOUND')
    const forgedCreate = await call(f.host.routes, `${BASE}/spaces/create`, {
      method: 'POST', body: { role: 'admin', trusted: true, ref: { category: 'project', projectKey: 'evil' } }
    })
    assert.equal(forgedCreate.json.code, 'SPACE_UNBOUND')
  } finally { f.host.dispose(); await rm(f.root, { recursive: true, force: true }) }
})

test('trusted admin creates space; trusted user sees only granted space', async () => {
  const f = await fixture()
  try {
    const userA = { trusted: true, role: 'user', allowedSpaces: [f.spaceA] }
    const spaces = await call(f.host.routes, `${BASE}/spaces`, { headers: callerHeader(userA) })
    assert.equal(spaces.json.ok, true)
    assert.deepEqual(spaces.json.spaces.map((s) => s.spaceId), [f.spaceA])
    const badCreate = await call(f.host.routes, `${BASE}/spaces/create`, {
      method: 'POST', headers: callerHeader(userA), body: { ref: { category: 'project', projectKey: 'no-perm' } }
    })
    assert.equal(badCreate.json.code, 'SPACE_UNBOUND') // create needs admin role
    const listA = await call(f.host.routes, `${BASE}/list?spaceId=${f.spaceA}`, { headers: callerHeader(userA) })
    assert.equal(listA.json.ok, true)
  } finally { f.host.dispose(); await rm(f.root, { recursive: true, force: true }) }
})

test('caller A is refused on space B for every data route', async () => {
  const f = await fixture()
  try {
    const userA = { trusted: true, role: 'user', allowedSpaces: [f.spaceA] }
    const saved = await call(f.host.routes, `${BASE}/save`, {
      method: 'POST', headers: callerHeader(userA),
      body: { spaceId: f.spaceA, title: 'A 的记忆', contentType: 'text/plain', sourceKind: 'user_stated', source: SRC('A 来源正文') }
    })
    assert.equal(saved.json.status, 'created')
    const mid = saved.json.memory.memoryId
    const sid = saved.json.memory.sourceId
    const attempts = [
      ['GET', `${BASE}/list?spaceId=${f.spaceB}`],
      ['GET', `${BASE}/list?spaceId=${f.spaceB}&query=${encodeURIComponent('A 的记忆')}`], // search stays space-scoped
      ['GET', `${BASE}/detail?spaceId=${f.spaceB}&memoryId=${mid}`],
      ['GET', `${BASE}/history?spaceId=${f.spaceB}&memoryId=${mid}`],
      ['GET', `${BASE}/source?spaceId=${f.spaceB}&sourceId=${sid}`]
    ]
    for (const [method, path] of attempts) {
      const res = await call(f.host.routes, path, { method, headers: callerHeader(userA) })
      assert.equal(res.json.code, 'SPACE_UNBOUND', `${path} must refuse`)
    }
    for (const path of [`${BASE}/save`, `${BASE}/correct`]) {
      const res = await call(f.host.routes, path, {
        method: 'POST', headers: callerHeader(userA),
        body: { spaceId: f.spaceB, memoryId: mid, expectedRevision: 1, title: '越权', body: '越权', source: SRC('越权来源 B') }
      })
      assert.equal(res.json.code, 'SPACE_UNBOUND', `${path} must refuse`)
    }
  } finally { f.host.dispose(); await rm(f.root, { recursive: true, force: true }) }
})

test('concurrent corrections from same revision: one wins, one REVISION_CONFLICT, no loss', async () => {
  const f = await fixture()
  try {
    const userA = { trusted: true, role: 'user', allowedSpaces: [f.spaceA] }
    const saved = await call(f.host.routes, `${BASE}/save`, {
      method: 'POST', headers: callerHeader(userA),
      body: { spaceId: f.spaceA, title: '版本竞争', source: SRC('原始正文') }
    })
    const mid = saved.json.memory.memoryId
    const [r1, r2] = await Promise.all([
      call(f.host.routes, `${BASE}/correct`, {
        method: 'POST', headers: callerHeader({ ...userA, callerId: 'c1' }),
        body: { spaceId: f.spaceA, memoryId: mid, expectedRevision: 1, title: '版本竞争', body: '调用者1修正', reason: 'c1', source: SRC('来源 c1') }
      }),
      call(f.host.routes, `${BASE}/correct`, {
        method: 'POST', headers: callerHeader({ ...userA, callerId: 'c2' }),
        body: { spaceId: f.spaceA, memoryId: mid, expectedRevision: 1, title: '版本竞争', body: '调用者2修正', reason: 'c2', source: SRC('来源 c2') }
      })
    ])
    const codes = [r1.json.code, r2.json.code].filter(Boolean)
    assert.deepEqual(codes, ['REVISION_CONFLICT']) // exactly one loser
    const winner = r1.json.status === 'corrected' ? r1 : r2
    assert.equal(winner.json.status, 'corrected')
    assert.equal(winner.json.memory.revision, 2)
    const hist = await call(f.host.routes, `${BASE}/history?spaceId=${f.spaceA}&memoryId=${mid}`, { headers: callerHeader(userA) })
    assert.equal(hist.json.history.length, 2) // create + one correction, no lost write
    assert.deepEqual(hist.json.history.map((h) => h.revision), [1, 2])
  } finally { f.host.dispose(); await rm(f.root, { recursive: true, force: true }) }
})

test('lifecycle: dispose unregisters routes and closes provider', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mem-lifecycle-'))
  const host = makeHost()
  const api = applyMemoryApi(host.ctx, { enabled: true, dataRoot: root, resolveTrustedCaller: hostResolve })
  assert.equal(api.enabled, true)
  const saved = await call(host.routes, `${BASE}/save`, {
    method: 'POST', headers: callerHeader({ trusted: true, role: 'admin', allowedSpaces: [] }),
    body: { spaceId: 'sp-unbound', title: 'x', source: SRC('x') }
  })
  assert.equal(saved.json.code, 'SPACE_UNBOUND') // prove provider/service opened and trust enforced
  assert.ok(host.routes.size > 0)
  host.dispose()
  assert.equal(host.routes.size, 0, 'all routes unregistered on dispose')
  // Re-register a fresh host on the same data root: data root is reusable, proving close did not corrupt.
  const host2 = makeHost()
  applyMemoryApi(host2.ctx, { enabled: true, dataRoot: root, resolveTrustedCaller: hostResolve })
  const created = await call(host2.routes, `${BASE}/spaces/create`, {
    method: 'POST', headers: callerHeader({ trusted: true, role: 'admin', allowedSpaces: [] }),
    body: { ref: { category: 'project', projectKey: 'reuse' } }
  })
  assert.equal(created.json.ok, true)
  host2.dispose()
  await rm(root, { recursive: true, force: true })
})
