// MEMORY-CONTEXT-BUDGET-02 / Codex #273 ("native wrapper path"):
// Verify the native per-turn AbortSignal identity/concurrency/cancellation
// THROUGH THE REAL rc.5 @deepseek-ai/dsh-tools ToolRuntime.createExecution
// entry point — not by reading source lines. We load the real installed rc.5
// packages, drive the real createExecution (which fixes the exact signal the
// tool body receives), then hand that real execution to our real recall tool's
// execute() with a synthetic agent and a real SQLite memory store. No real
// model, no profile start/stop, no production mutation. If the real wrapper
// shape is unavailable, the test fails loudly rather than guessing a contract.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openProvider } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'
import { toolDefinition, TOOL_NAME } from '../lib/memory/recall-tool.js'
import { inspectLedger, disposeBudgets } from '../lib/memory/turn-budget.js'

const RC5_TOOLS = 'file:///C:/Users/ACER/AppData/Roaming/DSH/data/versions/0.2.1-rc.5/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
const RC5_CORDIS = 'file:///C:/Users/ACER/AppData/Roaming/DSH/data/versions/0.2.1-rc.5/node_modules/@deepseek-ai/cordis/lib/index.js'
const ISO = '2026-01-01T00:00:00.000Z'
const SESSION = 'session-runtime-wrapper'

function fakeAgent(preset = 'fish') {
  return { ctx: { preset }, session: { id: SESSION, header: { id: SESSION, createdAt: Date.parse(ISO), isSeeded: false, delegationDepth: 0 } } }
}
function makeCtx(service) {
  return {
    tools: { register: () => () => {} },
    agentPresets: { composedPreset: (agentCtx) => (agentCtx && agentCtx.preset) || 'fish' },
    fishBrainMemory: { getService: async () => service },
    get(name) { return this[name] }
  }
}
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'fish-runtime-wrap-'))
  const provider = await openProvider({ dataRoot: root })
  const service = await createMemoryService(provider)
  const admin = { trusted: true, role: 'owner', ownerId: 'owner', scope: 'management', canManageSpaces: true, allowedSpaces: [] }
  const space = await service.createSpace(admin, { category: 'project', projectKey: 'wrap', displayName: 'Wrap space' })
  await service.saveMemory(admin, space.spaceId, {
    title: '包装路径海豚', body: '海豚项目代号海蓝，发布日 12 月。',
    source: { text: '海豚项目代号海蓝，发布日 12 月。', kind: 'user_stated', externalMessageId: 'wrap-1' },
    participateInAnswers: true, reason: 'runtime wrapper test'
  })
  await provider.bindSessionSpace({ spaceId: space.spaceId, sessionId: SESSION, sessionCreatedAt: ISO, expectedRevision: provider.getRevision() })
  return { root, provider, service }
}

async function loadRuntime() {
  const mod = await import(RC5_TOOLS)
  const cordis = await import(RC5_CORDIS)
  assert.equal(typeof mod.ToolRuntime, 'function', 'real rc.5 dsh-tools ToolRuntime must be importable')
  assert.equal(typeof cordis.Context, 'function', 'real rc.5 cordis Context must be importable')
  return { mod, cordis }
}

// Build the REAL ToolRuntime with a REAL cordis Context; only the prompt
// service is stubbed (a pure prompt-text sink, not part of the execute path).
// createExecution is the genuine rc.5 entry that fixes exec.signal.
function makeRuntime(mod, cordis) {
  const ctx = new cordis.Context()
  ctx.provide('systemPrompt', { tools: () => {}, section: () => {} })
  return new mod.ToolRuntime(ctx)
}
function execution(rt, callId, signal, name = TOOL_NAME) {
  const wrapper = rt.createExecution({ callId, name, agent: fakeAgent('fish'), signal })
  // Both ready and final-result executions carry the caller's signal on
  // wrapper.exec (rc.5 L3263-3268 / L3313 base is spread in both branches).
  assert.ok(wrapper.exec && wrapper.exec.signal, 'createExecution execution carries the tool signal')
  return wrapper.exec
}

test('real rc.5 dsh-tools wrapper exposes the native execute entry points', async () => {
  const { mod } = await loadRuntime()
  const proto = mod.ToolRuntime.prototype
  for (const method of ['register', 'createExecution', 'execute', 'callerCancelled', 'dispatchToolBody']) {
    assert.equal(typeof proto[method], 'function', `ToolRuntime.${method} exists in real rc.5 package`)
  }
  assert.equal(typeof mod.defineTool, 'function')
})

test('real createExecution fixes the SAME signal object across a turn and a fresh one across turns', async () => {
  const { mod, cordis } = await loadRuntime()
  const rt = makeRuntime(mod, cordis)
  const turnA = new AbortController()
  const execA1 = execution(rt, 'a1', turnA.signal)
  const execA2 = execution(rt, 'a2', turnA.signal)
  const turnB = new AbortController()
  const execB = execution(rt, 'b1', turnB.signal)
  assert.strictEqual(execA1.signal, turnA.signal, 'first call carries the caller signal object')
  assert.strictEqual(execA2.signal, turnA.signal, 'second call in same turn carries the SAME object')
  assert.strictEqual(execA1.signal, execA2.signal)
  assert.strictEqual(execB.signal, turnB.signal, 'next turn carries the fresh signal object')
  assert.notStrictEqual(execA2.signal, execB.signal, 'turn boundary swaps the signal object')
})

test('real exec.signal drives one shared ledger: cumulative budget per turn, fresh next turn', async () => {
  const { mod, cordis } = await loadRuntime()
  const { root, provider, service } = await setup()
  const def = toolDefinition(makeCtx(service), { maxResultChars: 8000 })
  const rt = makeRuntime(mod, cordis)
  rt.register(def)

  const turnA = new AbortController()
  const r1 = await def.execute({ query: '海豚', limit: 2 }, execution(rt, 'a1', turnA.signal))
  const r2 = await def.execute({ query: '海豚', limit: 2 }, execution(rt, 'a2', turnA.signal))
  const sA = inspectLedger(turnA.signal)
  assert.ok(sA && sA.calls === 2, 'same-turn executions share one ledger with 2 charged calls')
  assert.ok(r1.budget.turn.shared === true && r2.budget.turn.shared === true, 'envelope reports a shared turn')
  // The second call sees the first call's charge in its snapshot.
  assert.ok(r2.budget.turn.usedChars >= r1.budget.usedChars, 'second snapshot includes first-call charge')
  // A serial total equals the final ledger charge (no free metadata stream).
  const totalJson = JSON.stringify(r1).length + JSON.stringify(r2).length
  assert.ok(sA.usedChars <= totalJson + r1.budget.usedChars + 64, 'ledger charge is bounded by the real emitted JSON')
  assert.ok(sA.usedChars <= 8000, 'trusted turn ceiling respected')

  const turnB = new AbortController()
  await def.execute({ query: '海豚', limit: 2 }, execution(rt, 'b1', turnB.signal))
  const sB = inspectLedger(turnB.signal)
  assert.ok(sB && sB.calls === 1 && sB !== sA, 'next turn gets a fresh ledger')

  disposeBudgets()
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})

test('real aborted signal fails closed at the tool body and leaves no charge', async () => {
  const { mod, cordis } = await loadRuntime()
  const { root, provider, service } = await setup()
  const def = toolDefinition(makeCtx(service), { maxResultChars: 8000 })
  const rt = makeRuntime(mod, cordis)
  rt.register(def)
  const turn = new AbortController()
  const exec = execution(rt, 'cancel', turn.signal)
  turn.abort()
  await assert.rejects(() => def.execute({ query: '海豚' }, exec))
  assert.equal(inspectLedger(turn.signal), undefined, 'aborted turn left no charge')
  disposeBudgets()
  provider.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
})
