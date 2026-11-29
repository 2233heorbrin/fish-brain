// Native host wiring tests for incremental distill.
//
// These tests use only in-process fakes for the cordis services
// (agents/agentPresets/sessionQuery/llm). They verify the real interface
// contracts this module relies on: exact session identity, fish preset
// gating, non-worker gating, active space binding, llm.stream option shape,
// visible-text-only parsing, cancellation, and session/event auto triggering.
// No real model call is made and no production data is touched.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  mapSessionEvent,
  createHostSessionQuerySourceAdapter,
  createHostLlmModelAdapter,
  installDistillAutoTrigger
} from '../lib/memory/distill-host.js'
import { planBatch, validateRefinement } from '../lib/memory/distill.js'
import { ERROR_CODES } from '../lib/memory/core.js'

const ISO = '2026-01-01T00:00:00.000Z'

function expectedCode(code) {
  return (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
    return true
  }
}

function userEvent(seq, id, text) {
  return {
    seq,
    type: 'user/message',
    time: 1767225600000 + seq * 1000,
    data: { id, content: [{ type: 'text', text }] }
  }
}
function assistantEvent(seq, id, text) {
  return {
    seq,
    type: 'assistant/message',
    time: 1767225600000 + seq * 1000,
    data: { message: { id, content: [{ type: 'text', text }] } }
  }
}

function header(overrides = {}) {
  return {
    version: 1,
    id: 'session-1',
    createdAt: 1767225600000,
    cwd: '/tmp',
    isSeeded: false,
    delegationDepth: 0,
    ...overrides
  }
}

function fakeAgent({ preset = 'fish', headerOverrides = {}, requestHeader } = {}) {
  return {
    id: 'session-1',
    ctx: { preset },
    session: {
      id: 'session-1',
      header: header(headerOverrides),
      requestHeader: () => requestHeader
    }
  }
}

function fakeCtx({ agent, observeSession, llmStream, preset, on } = {}) {
  const services = {
    agents: { get: (id) => (id === 'session-1' ? agent : undefined) },
    agentPresets: { composedPreset: () => preset || (agent && agent.ctx ? agent.ctx.preset : undefined) },
    sessionQuery: { observeSession },
    llm: { stream: llmStream }
  }
  const ctx = {
    get: (name) => services[name],
    on: on || (() => () => {})
  }
  for (const [name, value] of Object.entries(services)) {
    if (value) ctx[name] = value
  }
  return ctx
}

test('mapSessionEvent maps real user/message and assistant/message shapes only', () => {
  const user = mapSessionEvent(userEvent(1, 'm1', 'hello'))
  assert.deepEqual(user, {
    seq: 1,
    messageId: 'm1',
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    time: 1767225601000,
    type: 'user/message'
  })
  const assistant = mapSessionEvent(assistantEvent(2, 'm2', 'hi'))
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.messageId, 'm2')
  assert.equal(mapSessionEvent({ seq: 3, type: 'system/message', data: {} }), null)
  assert.equal(mapSessionEvent({ seq: 4, type: 'tool/call', data: {} }), null)
  assert.equal(mapSessionEvent({ seq: 5, type: 'assistant/message', data: { message: { content: [] } } }), null)
})

test('native source adapter accepts a live fish session bound to the target space', async () => {
  let disposed = 0
  const agent = fakeAgent()
  const observed = [userEvent(1, 'm1', '这个项目周五发布。'), assistantEvent(2, 'm2', '好的，我记下了。')]
  const ctx = fakeCtx({
    agent,
    observeSession: async (sessionId, options) => {
      assert.equal(sessionId, 'session-1')
      assert.equal(options, undefined)
      return {
        header: header(),
        events: observed,
        [Symbol.dispose]: () => { disposed += 1 }
      }
    }
  })
  const provider = { findBinding: () => ({ spaceId: 'sp-1', binding: { status: 'active' } }) }
  const adapter = createHostSessionQuerySourceAdapter({ ctx, getProvider: () => provider })
  const events = await adapter.readEvents({ spaceId: 'sp-1', sessionId: 'session-1', sessionCreatedAt: ISO })
  assert.equal(events.length, 2)
  assert.equal(events[0].messageId, 'm1')
  assert.equal(events[1].role, 'assistant')
  assert.equal(disposed, 1)
})

test('native source adapter rejects non-fish, worker, drifted identity and unbound slots', async () => {
  const observe = async () => ({ header: header(), events: [], [Symbol.dispose]: () => {} })
  const provider = { findBinding: () => ({ spaceId: 'sp-1', binding: { status: 'active' } }) }

  await assert.rejects(
    createHostSessionQuerySourceAdapter({
      ctx: fakeCtx({ agent: fakeAgent({ preset: 'standard' }), observeSession: observe }),
      getProvider: () => provider
    }).readEvents({ spaceId: 'sp-1', sessionId: 'session-1', sessionCreatedAt: ISO }),
    expectedCode(ERROR_CODES.DISTILL_SOURCE_INVALID)
  )
  await assert.rejects(
    createHostSessionQuerySourceAdapter({
      ctx: fakeCtx({ agent: fakeAgent({ headerOverrides: { delegationDepth: 1 } }), observeSession: observe }),
      getProvider: () => provider
    }).readEvents({ spaceId: 'sp-1', sessionId: 'session-1', sessionCreatedAt: ISO }),
    expectedCode(ERROR_CODES.DISTILL_SOURCE_INVALID)
  )
  await assert.rejects(
    createHostSessionQuerySourceAdapter({
      ctx: fakeCtx({ agent: fakeAgent(), observeSession: observe }),
      getProvider: () => provider
    }).readEvents({ spaceId: 'sp-1', sessionId: 'session-1', sessionCreatedAt: '2026-01-02T00:00:00.000Z' }),
    expectedCode(ERROR_CODES.DISTILL_SOURCE_INVALID)
  )
  await assert.rejects(
    createHostSessionQuerySourceAdapter({
      ctx: fakeCtx({ agent: fakeAgent(), observeSession: observe }),
      getProvider: () => ({ findBinding: () => ({ spaceId: 'sp-2', binding: { status: 'active' } }) })
    }).readEvents({ spaceId: 'sp-1', sessionId: 'session-1', sessionCreatedAt: ISO }),
    expectedCode(ERROR_CODES.DISTILL_SOURCE_INVALID)
  )
  await assert.rejects(
    createHostSessionQuerySourceAdapter({
      ctx: fakeCtx({ agent: fakeAgent(), observeSession: observe }),
      getProvider: () => ({ findBinding: () => null })
    }).readEvents({ spaceId: 'sp-1', sessionId: 'session-1', sessionCreatedAt: ISO }),
    expectedCode(ERROR_CODES.DISTILL_SOURCE_INVALID)
  )
})

test('native model adapter uses the recorded route, visible text only, and parses JSON', async () => {
  let captured = null
  const agent = fakeAgent({ requestHeader: { config: { provider: 'prov-x', model: 'model-y', reasoningEffort: 'high' } } })
  const ctx = fakeCtx({
    agent,
    llmStream: async function* (options) {
      captured = options
      yield { type: 'reasoning-delta', index: 0, text: 'internal reasoning must be ignored' }
      yield { type: 'text-delta', index: 1, text: '{"candidates":[{"messageId":"m1",' }
      yield { type: 'text-delta', index: 1, text: '"sourceSeq":1,"originType":"system_extracted","title":"t","body":"b","reasonCodes":[]}]}' }
      yield { type: 'finish', reason: 'stop' }
    }
  })
  const adapter = createHostLlmModelAdapter({ ctx })
  const result = await adapter.refine({
    items: [{ seq: 1, messageId: 'm1', role: 'user', text: '原文', sourceRef: { sessionId: 'session-1' } }],
    existingContext: []
  })
  assert.equal(captured.provider, 'prov-x')
  assert.equal(captured.model, 'model-y')
  assert.equal(captured.reasoningEffort, 'high')
  assert.equal(captured.temperature, 0)
  assert.equal(captured.messages[0].role, 'user')
  assert.match(captured.messages[0].content[0].text, /messageId/)
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].messageId, 'm1')
})

test('native model adapter propagates cancellation and refuses a missing route', async () => {
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    createHostLlmModelAdapter({
      ctx: fakeCtx({ agent: fakeAgent({ requestHeader: { config: { provider: 'p', model: 'm' } } }) })
    }).refine({ items: [{ sourceRef: { sessionId: 'session-1' } }], signal: aborted.signal }),
    expectedCode(ERROR_CODES.DISTILL_CANCELLED)
  )
  await assert.rejects(
    createHostLlmModelAdapter({
      ctx: fakeCtx({ agent: fakeAgent({ requestHeader: undefined }) })
    }).refine({ items: [{ sourceRef: { sessionId: 'session-1' } }] }),
    expectedCode(ERROR_CODES.DISTILL_MODEL_FAILED)
  )
})

test('origin semantics: verbatim user text keeps user_stated; summaries and inferences do not', () => {
  const batch = planBatch({
    events: [
      { seq: 1, messageId: 'm1', role: 'user', content: '原文一句话。' },
      { seq: 2, messageId: 'm2', role: 'assistant', content: '助手回复。' }
    ],
    sinceSeq: 1,
    spaceId: 'sp-1',
    sessionKey: 'sk-1',
    sessionId: 'session-1',
    sessionCreatedAt: ISO
  })
  const validated = validateRefinement({
    items: batch.items,
    batch,
    result: {
      candidates: [
        { messageId: 'm1', sourceSeq: 1, originType: 'user_stated', title: '原文', body: '原文一句话。' },
        { messageId: 'm2', sourceSeq: 2, originType: 'user_stated', title: '摘要', body: '助手回复的概括。' }
      ]
    }
  })
  const first = validated.accepted.find((entry) => entry.messageId === 'm1')
  const second = validated.accepted.find((entry) => entry.messageId === 'm2')
  assert.equal(first.originType, 'user_stated')
  assert.equal(second.originType, 'model_inferred')
  assert.ok(second.reasonCodes.includes('ROLE_DOWNGRADED'))

  const summarized = validateRefinement({
    items: batch.items,
    batch,
    result: {
      candidates: [
        { messageId: 'm1', sourceSeq: 1, originType: 'user_stated', title: '摘要', body: '这是对原文的改写摘要。' }
      ]
    }
  })
  const rewritten = summarized.accepted.find((entry) => entry.messageId === 'm1')
  assert.equal(rewritten.originType, 'system_extracted')
  assert.ok(rewritten.reasonCodes.includes('ORIGIN_NOT_VERBATIM'))
})

test('auto trigger runs only for a live fish session with an active binding and releases cleanly', async () => {
  let handler = null
  let offCalls = 0
  const agent = fakeAgent()
  const ctx = fakeCtx({
    agent,
    on: (name, fn) => {
      assert.equal(name, 'session/event')
      handler = fn
      return () => { offCalls += 1 }
    }
  })
  const provider = {
    findBinding: () => ({ spaceId: 'sp-1', binding: { status: 'active' } }),
    getSpace: () => ({ spaceId: 'sp-1', ownerId: 'owner', status: 'active' })
  }
  let runs = 0
  const service = {
    distillRun: async (caller, spaceId, input, signal) => {
      runs += 1
      assert.equal(spaceId, 'sp-1')
      assert.equal(input.sessionId, 'session-1')
      assert.equal(input.sessionCreatedAt, ISO)
      assert.equal(caller.trusted, true)
      assert.equal(signal.aborted, false)
      return { status: 'completed' }
    }
  }
  const trigger = installDistillAutoTrigger({ ctx, getProvider: () => provider, getService: async () => service })
  assert.equal(trigger.state.subscribed, true)
  assert.equal(typeof handler, 'function')

  handler({ id: 'session-1' }, { type: 'assistant/message' })
  handler({ id: 'session-1' }, { type: 'assistant/message' })
  await new Promise((resolve) => setTimeout(resolve, 450))
  assert.equal(runs, 1)
  assert.equal(trigger.state.runs, 1)
  assert.equal(trigger.state.lastResult, 'completed')

  trigger.dispose()
  assert.equal(offCalls, 1)
  handler({ id: 'session-1' }, { type: 'assistant/message' })
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(runs, 1)
})

test('auto trigger continues a batch with hasMore without new session events', async () => {
  let handler = null
  const agent = fakeAgent()
  const ctx = fakeCtx({
    agent,
    on: (name, fn) => {
      assert.equal(name, 'session/event')
      handler = fn
      return () => {}
    }
  })
  const provider = {
    findBinding: () => ({ spaceId: 'sp-1', binding: { status: 'active' } }),
    getSpace: () => ({ spaceId: 'sp-1', ownerId: 'owner', status: 'active' })
  }
  let runs = 0
  const results = [
    { status: 'ok', hasMore: true, remaining: 1, remainingItems: 1 },
    { status: 'ok', hasMore: false, remaining: 0, remainingItems: 0 }
  ]
  const service = {
    distillRun: async () => {
      runs += 1
      return results.shift() || { status: 'no-op', hasMore: false, remaining: 0, remainingItems: 0 }
    }
  }
  const trigger = installDistillAutoTrigger({ ctx, getProvider: () => provider, getService: async () => service })
  handler({ id: 'session-1' }, { type: 'assistant/message' })
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(runs, 2)
  assert.equal(trigger.state.runs, 2)
  assert.equal(trigger.state.lastRemaining, 0)
  trigger.dispose()
})

test('auto trigger skips standard sessions and worker sessions', async () => {
  let handler = null
  const standardCtx = fakeCtx({
    agent: fakeAgent({ preset: 'standard' }),
    on: (name, fn) => { handler = fn; return () => {} }
  })
  const provider = {
    findBinding: () => ({ spaceId: 'sp-1', binding: { status: 'active' } }),
    getSpace: () => ({ spaceId: 'sp-1', ownerId: 'owner', status: 'active' })
  }
  let runs = 0
  const standardTrigger = installDistillAutoTrigger({
    ctx: standardCtx,
    getProvider: () => provider,
    getService: async () => ({ distillRun: async () => { runs += 1; return { status: 'completed' } } })
  })
  handler({ id: 'session-1' }, { type: 'assistant/message' })
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(runs, 0)
  assert.equal(standardTrigger.state.skippedPreset, 1)
  standardTrigger.dispose()

  const workerCtx = fakeCtx({
    agent: fakeAgent({ headerOverrides: { isSeeded: true } }),
    on: (name, fn) => { handler = fn; return () => {} }
  })
  const workerTrigger = installDistillAutoTrigger({
    ctx: workerCtx,
    getProvider: () => provider,
    getService: async () => ({ distillRun: async () => { runs += 1; return { status: 'completed' } } })
  })
  handler({ id: 'session-1' }, { type: 'assistant/message' })
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(runs, 0)
  assert.equal(workerTrigger.state.skippedWorker, 1)
  workerTrigger.dispose()
})
