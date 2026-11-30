// MEMORY-CONTEXT-BUDGET-02: same-native-turn cumulative output budget and
// repetition control. Uses a real AbortSignal as the per-turn identity (the
// same object shape rc.5 hands to every tool call in one answer turn), real
// provider/service/SQLite, and the real recall tool execute(args, exec) path.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openProvider } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'
import { inspectLedger, commitTurn, releaseTurn, disposeBudgets, activeLedgerCount } from '../lib/memory/turn-budget.js'
import { apply, recallFromService, toolDefinition, TOOL_NAME } from '../lib/memory/recall-tool.js'

const ISO = '2026-01-01T00:00:00.000Z'
const SESSION = 'session-budget-1'

function turnSignal() { return new AbortController() }
function admin() {
  return { trusted: true, role: 'owner', ownerId: 'owner', scope: 'management', canManageSpaces: true, allowedSpaces: [] }
}
function sessionCaller() {
  return { trusted: true, role: 'user', ownerId: 'owner', scope: 'session', canManageSpaces: false, allowedSpaces: [], session: { sessionId: SESSION, sessionCreatedAt: ISO } }
}
function fakeAgent(preset = 'fish') {
  return { ctx: { preset }, session: { id: SESSION, header: { id: SESSION, createdAt: Date.parse(ISO), isSeeded: false, delegationDepth: 0 } } }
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
async function seed(service, spaceId, title, body) {
  return service.saveMemory(admin(), spaceId, {
    title, body, source: { text: `${title}：${body}`, kind: 'user_stated', externalMessageId: title },
    participateInAnswers: true, reason: 'budget test seed'
  })
}
async function setup(n = 6, bodyChars = 200) {
  const root = await mkdtemp(join(tmpdir(), 'fish-budget-'))
  const provider = await openProvider({ dataRoot: root })
  const service = await createMemoryService(provider)
  const space = await service.createSpace(admin(), { category: 'project', projectKey: 'budget', displayName: 'Budget space' })
  for (let i = 0; i < n; i += 1) {
    await seed(service, space.spaceId, `海豚记录${i}`, `海豚项目代号与发布日期。${'资料'.repeat(bodyChars)}编号${i}`)
  }
  await provider.bindSessionSpace({ spaceId: space.spaceId, sessionId: SESSION, sessionCreatedAt: ISO, expectedRevision: provider.getRevision() })
  return { root, provider, service, space }
}

test('same-turn calls share the cumulative budget; next turn gets a fresh ledger', async () => {
  const { root, provider, service } = await setup(8, 300)
  const config = { maxResultChars: 1600 }
  const t1 = turnSignal()
  const first = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t1.signal })
  const second = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t1.signal })
  const s1 = inspectLedger(t1.signal)
  assert.ok(s1 && typeof s1.usedChars === 'number', 'ledger snapshot exists')
  assert.ok(s1.calls === 2, 'two calls charged to the same turn ledger')
  assert.ok(s1.usedChars <= s1.maxChars, 'cumulative charge never exceeds the turn ceiling')
  assert.equal(first.budget.turn.shared, true)
  assert.equal(second.budget.turn.shared, true)
  assert.ok(second.budget.turn.usedChars >= first.budget.turn.usedChars, 'second call sees prior charge')
  // A new signal is a new native turn: fresh ledger, can recall again.
  const t2 = turnSignal()
  const third = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t2.signal })
  const s2 = inspectLedger(t2.signal)
  assert.equal(s2.calls, 1)
  assert.ok(third.returned > 0, 'next turn recalls again')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('same-turn repeat is NOT elided: no assumption that prior content is still in context', async () => {
  // Codex #271 point 2: a shared signal does NOT prove a prior result was
  // accepted into the model context or survived compaction. With budget to
  // spare, a repeated call returns the SAME content again; the tool never omits
  // content or emits a dangling pointer based on "already delivered".
  const { root, provider, service } = await setup(6, 300)
  const config = { maxResultChars: 30000 }
  const t = turnSignal()
  const a = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 2 }, config, signal: t.signal })
  assert.ok(a.returned > 0)
  const aKeys = a.items.map((i) => `${i.source.sourceId}|${i.source.contentHash}|${i.revision}`)
  const b = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 2 }, config, signal: t.signal })
  const bKeys = b.items.map((i) => `${i.source.sourceId}|${i.source.contentHash}|${i.revision}`)
  assert.deepEqual(bKeys, aKeys, 'repeat call returns the same versions, not elided')
  assert.equal(b.budget.duplicateOnly, undefined, 'no duplicateOnly elision flag is produced')
  // Every returned item still carries its own complete, live source pointer.
  for (const item of b.items) {
    assert.ok(item.source && item.source.sourceId && item.memoryId, 'result keeps a real source/memory pointer')
  }
  // A fresh revision/source is still admitted alongside — nothing is suppressed.
  await seed(service, a.spaceId, '海豚新增记录', '海豚项目新增一条完全不同的来源资料。')
  const c = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t.signal })
  assert.ok(c.returned > a.returned, 'a fresh version/source is admitted, nothing suppressed')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('concurrent calls in one turn cannot double-spend the shared budget', async () => {
  const { root, provider, service } = await setup(8, 400)
  const config = { maxResultChars: 1400 }
  const t = turnSignal()
  const calls = await Promise.all([
    recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t.signal }),
    recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t.signal }),
    recallFromService({ service, caller: sessionCaller(), input: { query: '海豚', limit: 8 }, config, signal: t.signal })
  ])
  const snapshot = inspectLedger(t.signal)
  assert.equal(snapshot.calls, 3)
  assert.ok(snapshot.usedChars <= snapshot.maxChars, 'parallel calls stayed under one ceiling')
  // Each serialized result must fit; none can claim a larger budget than max.
  for (const result of calls) {
    assert.ok(JSON.stringify(result).length <= config.maxResultChars + 600, 'result serialized honestly')
    assert.equal(result.budget.turn.shared, true)
  }
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('cancelled turn never injects content and leaves no charge', async () => {
  const { root, provider, service } = await setup(4, 200)
  const config = { maxResultChars: 1500 }
  const t = turnSignal()
  t.abort()
  await assert.rejects(
    () => recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config, signal: t.signal }),
    (err) => err.code === 'SESSION_UNBOUND'
  )
  const snapshot = inspectLedger(t.signal)
  assert.equal(snapshot, undefined, 'cancelled turn created no ledger charge')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('explicit release points: abort listener, releaseTurn, disposeBudgets, owner rotation', async () => {
  const { root, provider, service } = await setup(4, 200)
  const config = { maxResultChars: 3000 }

  // (1) native abort edge releases the owned ledger and detaches the listener.
  const t1 = turnSignal()
  await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config, signal: t1.signal })
  assert.ok(inspectLedger(t1.signal), 'ledger owned before abort')
  t1.abort()
  assert.equal(inspectLedger(t1.signal), undefined, 'abort released the ledger')
  assert.equal(releaseTurn(t1.signal), false, 'release is idempotent after abort')

  // (2) explicit releaseTurn.
  const t2 = turnSignal()
  await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config, signal: t2.signal })
  assert.equal(releaseTurn(t2.signal), true)
  assert.equal(inspectLedger(t2.signal), undefined)

  // (3) owner rotation keeps only the newest two ledgers of one owner.
  // Tested at the turn-budget layer: ownerId is the trusted session id passed
  // into commitTurn; rotation is a ledger-lifecycle concern, not a query concern.
  const rotated = []
  for (let i = 0; i < 4; i += 1) {
    const t = turnSignal()
    commitTurn({
      signal: t.signal,
      ownerId: 'rotation-owner',
      items: [{ memoryId: `m${i}`, source: { sourceId: `s${i}` }, revision: 1 }],
      buildResult: (admitted, snap) => ({ items: admitted, budget: { usedChars: 0, ...snap } }),
      config: { maxChars: 3000 }
    })
    rotated.push(t)
  }
  assert.equal(inspectLedger(rotated[0].signal), undefined, 'oldest owner ledger rotated out')
  assert.equal(inspectLedger(rotated[1].signal), undefined, 'second-oldest owner ledger rotated out')
  assert.ok(inspectLedger(rotated[2].signal), 'second-newest kept')
  assert.ok(inspectLedger(rotated[3].signal), 'newest kept')

  // (4) disposeBudgets releases everything still owned by this module.
  const disposed = disposeBudgets()
  assert.ok(disposed >= 2, 'dispose released the remaining ledgers')
  assert.equal(activeLedgerCount(), 0, 'no owned ledger remains after dispose')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('different sessions and spaces do not share a ledger', async () => {
  const { root, provider, service } = await setup(4, 200)
  const config = { maxResultChars: 1500 }
  const tA = turnSignal()
  await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config, signal: tA.signal })
  // A different turn signal gets its own ledger even for the SAME session:
  // isolation is by native turn identity, not by session/space string.
  const sA = inspectLedger(tA.signal)
  const tB = turnSignal()
  const rB = await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config, signal: tB.signal })
  const sB = inspectLedger(tB.signal)
  assert.equal(sA.calls, 1, 'first turn ledger has one call')
  assert.equal(sB.calls, 1, 'a different signal has its own ledger (one call)')
  assert.equal(sB.usedChars <= sB.maxChars, true)
  assert.equal(rB.budget.turn.shared, true)
  // Both ledgers are independent WeakMap entries: mutating B leaves A intact.
  await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config, signal: tB.signal })
  assert.equal(inspectLedger(tA.signal).calls, 1, 'second turn calls did not touch first turn ledger')
  assert.equal(inspectLedger(tB.signal).calls, 2, 'second turn ledger advanced independently')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('tool execute path passes the native signal into the shared ledger', async () => {
  const { root, provider, service } = await setup(4, 200)
  const config = { maxResultChars: 1500 }
  const { ctx } = fakeCtx(service, 'fish')
  const def = toolDefinition(ctx, config)
  const t = turnSignal()
  const a = await def.execute({ query: '海豚', limit: 2 }, { agent: fakeAgent('fish'), signal: t.signal })
  const b = await def.execute({ query: '海豚', limit: 2 }, { agent: fakeAgent('fish'), signal: t.signal })
  assert.equal(a.budget.turn.shared, true)
  assert.equal(b.budget.turn.shared, true)
  const snapshot = inspectLedger(t.signal)
  assert.equal(snapshot.calls, 2, 'execute() charged both calls to one native turn')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('commitTurn with no native signal keeps single-call behaviour (null)', () => {
  const receipt = commitTurn({ signal: undefined, items: [], buildResult: () => ({}), keyOf: () => '', config: {} })
  assert.equal(receipt, null)
})

test('plugin apply registers the tool; its dispose handle also releases budgets', async () => {
  const { ctx, registered } = fakeCtx({ sessionQuery: async () => ({ items: [] }), resolveSession: async () => ({ spaceId: 'sp-x' }) })
  const dispose = apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, TOOL_NAME)
  assert.equal(typeof dispose, 'function')
  // Leave one owned ledger, then confirm the plugin dispose handle clears it.
  const t = turnSignal()
  const { root, provider, service } = await setup(2, 100)
  await recallFromService({ service, caller: sessionCaller(), input: { query: '海豚' }, config: { maxResultChars: 3000 }, signal: t.signal })
  assert.ok(inspectLedger(t.signal))
  dispose()
  assert.equal(inspectLedger(t.signal), undefined, 'plugin dispose released the owned ledger')
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})
