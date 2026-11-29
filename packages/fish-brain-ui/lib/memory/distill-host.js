// Native host wiring for incremental distill.
//
// This module is the only place that touches live DSH services:
//   - source: ctx.sessionQuery (real SessionQueryEngine) + ctx.agents /
//     ctx.agentPresets for the live fish-preset, non-worker identity;
//   - model:  ctx.llm.stream with the exact provider/model already recorded in
//     the session's request/header (no new API client, no credentials, no
//     persona injection into standard sessions);
//   - trigger: ctx.on('session/event') for completed assistant messages, with a
//     minimal per-session debounce queue, cancellation and explicit release.
//
// Nothing here is imported by the browser bundle: adapter.js runs on the host.
// The module deliberately imports no @deepseek-ai/* package at top level so the
// fish-brain-ui package itself stays dependency-free and loadable in a stock
// DSH without those packages being resolvable from its own node_modules.
import { ERROR_CODES, fail, MemoryCoreError, sessionIdentity } from './core.js'

const AUTO_TRIGGER_DEBOUNCE_MS = 300
const MAX_PROMPT_ITEMS = 40
const MAX_PROMPT_TEXT = 4000

function serviceOf(ctx, name) {
  if (!ctx) return null
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value) return value
    } catch {}
  }
  try {
    const value = ctx[name]
    if (value) return value
  } catch {}
  return null
}

function normalizeHostTime(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return null
    return date.toISOString()
  }
  if (typeof value === 'string') {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return null
    return date.toISOString()
  }
  return null
}

function isNonWorkerHeader(header) {
  if (!header) return false
  if (header.isSeeded) return false
  if (header.parentSession) return false
  if (Number(header.delegationDepth ?? 0) !== 0) return false
  if (header.origin === 'subagent') return false
  return true
}

function messageIdOf(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type === 'user/message') return event.data?.id ?? null
  if (event.type === 'assistant/message') return event.data?.message?.id ?? event.data?.messageId ?? null
  return null
}

function contentOf(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type === 'user/message') return event.data?.content ?? null
  if (event.type === 'assistant/message') return event.data?.message?.content ?? null
  return null
}

// Map one real SessionEventRecord into the small event shape the pure
// distill rules consume. System/tool/attempt events are ignored here; the pure
// normalizer additionally rejects non-prose content blocks.
export function mapSessionEvent(event) {
  if (!event || typeof event !== 'object') return null
  const type = String(event.type || '')
  let role = null
  if (type === 'user/message') role = 'user'
  else if (type === 'assistant/message') role = 'assistant'
  else return null
  const messageId = messageIdOf(event)
  if (!messageId) return null
  const content = contentOf(event)
  if (content === null || content === undefined) return null
  return {
    seq: event.seq,
    messageId: String(messageId),
    role,
    content,
    time: event.time ?? null,
    type
  }
}

// Real source adapter. It refuses anything that is not a live fish-preset,
// non-worker session actively bound to the exact target space. A synthetic
// adapter injected through config remains usable for isolated tests.
export function createHostSessionQuerySourceAdapter({ ctx, getProvider }) {
  return {
    async readEvents({ spaceId, sessionId, sessionCreatedAt, signal } = {}) {
      if (signal && signal.aborted) {
        fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled before source read')
      }
      const agents = serviceOf(ctx, 'agents')
      if (!agents || typeof agents.get !== 'function') {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'host agents service is unavailable')
      }
      const agent = agents.get(sessionId)
      if (!agent) {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'session has no live agent', { sessionId })
      }
      const header = agent.session && agent.session.header ? agent.session.header : null
      if (!header) {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'session header is unavailable', { sessionId })
      }
      const liveCreatedAt = normalizeHostTime(header.createdAt)
      if (!liveCreatedAt || (sessionCreatedAt && liveCreatedAt !== sessionCreatedAt)) {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'session createdAt does not match the live header', {
          sessionId,
          expectedCreatedAt: sessionCreatedAt,
          actualCreatedAt: liveCreatedAt
        })
      }
      if (!isNonWorkerHeader(header)) {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'delegated or seeded session is not eligible for distill', {
          sessionId,
          delegationDepth: header.delegationDepth ?? 0,
          isSeeded: Boolean(header.isSeeded),
          parentSession: header.parentSession || null
        })
      }
      const presets = serviceOf(ctx, 'agentPresets')
      let composed = null
      try {
        if (presets && typeof presets.composedPreset === 'function') composed = presets.composedPreset(agent.ctx)
      } catch {}
      if (composed !== 'fish') {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'only a live fish-preset session may distill', {
          sessionId,
          preset: composed || null
        })
      }
      const provider = typeof getProvider === 'function' ? getProvider() : null
      if (!provider || typeof provider.findBinding !== 'function') {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'memory provider is not open')
      }
      const found = provider.findBinding(sessionId, liveCreatedAt)
      const binding = found && found.binding ? found.binding : null
      if (!binding || binding.status !== 'active') {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'session has no active space binding', { sessionId })
      }
      if (spaceId && found.spaceId !== spaceId) {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'target space does not match the active session binding', {
          requestedSpaceId: spaceId,
          boundSpaceId: found.spaceId
        })
      }
      const query = serviceOf(ctx, 'sessionQuery')
      if (!query || typeof query.observeSession !== 'function') {
        fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'host sessionQuery service is unavailable')
      }
      let observation = null
      try {
        observation = await query.observeSession(sessionId, signal ? { signal } : undefined)
      } catch (error) {
        if (signal && signal.aborted) {
          fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled while observing the session')
        }
        throw new MemoryCoreError(
          ERROR_CODES.DISTILL_SOURCE_INVALID,
          'sessionQuery failed to observe the session',
          { message: error && error.message ? error.message : String(error) }
        )
      }
      try {
        const observedCreatedAt = observation && observation.header ? normalizeHostTime(observation.header.createdAt) : null
        if (!observedCreatedAt || observedCreatedAt !== liveCreatedAt) {
          fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'observed session identity drifted from the live agent', {
            sessionId,
            liveCreatedAt,
            observedCreatedAt
          })
        }
        const events = Array.isArray(observation.events) ? observation.events : []
        return events.map(mapSessionEvent).filter(Boolean)
      } finally {
        try {
          if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
        } catch {}
      }
    }
  }
}

function buildPrompt({ items, existingContext }) {
  const bounded = items.slice(0, MAX_PROMPT_ITEMS).map((item) => {
    const text = String(item.text || '')
    const truncated = text.length > MAX_PROMPT_TEXT || item.textTruncatedForPrompt === true
    return {
      seq: item.seq,
      messageId: item.messageId,
      role: item.role,
      text: text.slice(0, MAX_PROMPT_TEXT),
      // Explicit coverage: the model can see it only received the prefix, and
      // the persisted candidate carries TEXT_TRUNCATED instead of pretending
      // the whole message was distilled.
      textLength: Number.isSafeInteger(item.sourceRef?.textLength) ? item.sourceRef.textLength : text.length,
      textTruncated: truncated,
      eventTime: item.eventTime ?? null
    }
  })
  const existing = Array.isArray(existingContext)
    ? existingContext.slice(0, 20).map((candidate) => ({
        title: candidate && candidate.title ? String(candidate.title).slice(0, 200) : '',
        status: candidate && candidate.status ? String(candidate.status) : ''
      }))
    : []
  return [
    '你是本地记忆提炼器。只根据输入 items 中的可见对话内容提炼可复核的记忆候选。',
    '只输出一个 JSON 对象，不要输出 markdown 代码围栏或解释。格式：',
    '{"candidates":[{"messageId":"string","sourceSeq":number,"originType":"system_extracted|model_inferred","title":"string","body":"string","reasonCodes":["SYSTEM_EXTRACTED"]}]}',
    '规则：',
    '1. messageId/sourceSeq 必须来自 items，不得编造或引用批次外消息。',
    '2. originType 按内容形成方式判定：对会话内容的摘要/压缩必须写 system_extracted；推断/归纳写 model_inferred；禁止写 user_stated（摘要不是原话）。',
    '3. title 最多 200 字，body 最多 4000 字；只写可见对话中的事实，不写凭据、系统提示、人格设定或工具内部数据。',
    '4. 若某条 textTruncated=true，表示你只看到该消息的前 4000 字；不得声称覆盖全文，reasonCodes 必须包含 TEXT_TRUNCATED。',
    '5. 没有值得记忆的内容时返回 {"candidates":[]}。',
    `输入：${JSON.stringify({ items: bounded, existingCandidates: existing })}`
  ].join('\n')
}

function parseModelJson(text) {
  let raw = String(text || '').trim()
  if (!raw) fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'model returned no visible text')
  if (raw.startsWith('```')) {
    raw = raw.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```$/, '').trim()
  }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'model output is not a JSON object')
  const slice = raw.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch (error) {
    fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'model output JSON could not be parsed', {
      message: error && error.message ? error.message : String(error)
    })
  }
}

// Real model adapter. It reuses the exact model route recorded by the session
// request header and consumes only visible text-deltas; reasoning/tool-call
// deltas are never turned into memory content. Cancellation is propagated both
// into ctx.llm.stream and checked after every chunk.
export function createHostLlmModelAdapter({ ctx }) {
  return {
    async refine({ items, existingContext, signal } = {}) {
      if (!Array.isArray(items) || items.length === 0) return { candidates: [] }
      if (signal && signal.aborted) fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled before model call')
      const sessionId = items[0] && items[0].sourceRef ? items[0].sourceRef.sessionId : null
      const agents = serviceOf(ctx, 'agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
      if (!agent || !agent.session) {
        fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'no live session to resolve the native model route', { sessionId })
      }
      let header = null
      try {
        header = typeof agent.session.requestHeader === 'function' ? agent.session.requestHeader() : null
      } catch (error) {
        fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'session request header is unavailable', {
          message: error && error.message ? error.message : String(error)
        })
      }
      const config = header && header.config ? header.config : null
      if (!config || !config.provider || !config.model) {
        fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'session has no recorded provider/model route', { sessionId })
      }
      const llm = serviceOf(ctx, 'llm')
      if (!llm || typeof llm.stream !== 'function') {
        fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'host llm service is unavailable')
      }
      const prompt = buildPrompt({ items, existingContext })
      const options = {
        provider: String(config.provider),
        model: String(config.model),
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        temperature: 0,
        maxTokens: 2048,
        signal,
        sessionId
      }
      if (config.reasoningEffort !== undefined) options.reasoningEffort = config.reasoningEffort
      let visible = ''
      let finish = null
      try {
        for await (const chunk of llm.stream(options)) {
          if (signal && signal.aborted) {
            fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled during model stream')
          }
          if (!chunk || typeof chunk !== 'object') continue
          if (chunk.type === 'text-delta') visible += String(chunk.text || '')
          else if (chunk.type === 'finish') finish = chunk.reason ?? null
        }
      } catch (error) {
        if (error instanceof MemoryCoreError) throw error
        if ((signal && signal.aborted) || (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))) {
          fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled by the host signal')
        }
        fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'llm.stream failed', {
          message: error && error.message ? error.message : String(error)
        })
      }
      if (signal && signal.aborted) fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled after model stream')
      if (finish === 'aborted') fail(ERROR_CODES.DISTILL_CANCELLED, 'model stream ended as aborted')
      if (finish === 'error') fail(ERROR_CODES.DISTILL_MODEL_FAILED, 'model stream ended with an error')
      return parseModelJson(visible)
    }
  }
}

// Minimal per-session auto trigger. The real host event is
// `session/event`, emitted for durable session events. Only completed
// assistant messages start a batch; user messages are included because the
// source adapter reads the session's durable log from the stored cursor.
export function installDistillAutoTrigger({ ctx, getProvider, getService }) {
  const state = {
    subscribed: false,
    triggers: 0,
    runs: 0,
    starts: 0,
    skippedPreset: 0,
    skippedWorker: 0,
    skippedBinding: 0,
    failures: 0,
    lastError: null,
    lastRunAt: null,
    lastResult: null,
    lastRemaining: 0
  }
  const queues = new Map()
  const observeChains = new Map()
  const disposers = []
  let disposed = false

  function recordFailure(error) {
    state.failures += 1
    state.lastError = error && error.message ? String(error.message) : String(error)
  }

  function queueEntry(key) {
    let entry = queues.get(key)
    if (!entry) {
      entry = {
        timer: null, running: false, pending: false, abort: null,
        startSeq: null, lastSeq: null, startPromise: null, startInit: false, spaceId: null
      }
      queues.set(key, entry)
    }
    return entry
  }

  function resetBoundary(entry) {
    entry.startSeq = null
    entry.lastSeq = null
    entry.startPromise = null
    entry.startInit = false
    entry.spaceId = null
  }

  // Resolve the live fish, non-worker session and its active binding, then
  // make sure an activation boundary exists before any model call. The
  // boundary is inserted once and never resets an existing successful cursor.
  async function prepareEntry(entry, sessionId, sessionCreatedAt) {
    let provider = typeof getProvider === 'function' ? getProvider() : null
    if (!provider) {
      try { await getService() } catch { /* lazy open failed; skip below */ }
      provider = typeof getProvider === 'function' ? getProvider() : null
    }
    if (!provider) return null
    const found = provider.findBinding(sessionId, sessionCreatedAt)
    const binding = found && found.binding ? found.binding : null
    const space = binding && typeof provider.getSpace === 'function' ? provider.getSpace(found.spaceId) : null
    if (!binding || binding.status !== 'active' || !space || space.status === 'archived') {
      state.skippedBinding += 1
      // A session observed while unbound must not carry that period into a
      // later fish binding. Start over on the next eligible event.
      resetBoundary(entry)
      return null
    }
    if (entry.spaceId && entry.spaceId !== space.spaceId) {
      // Rebinding to another space is a new activation boundary. Events from
      // the previous space must not become input for this one.
      entry.startSeq = entry.lastSeq
      entry.startPromise = null
      entry.startInit = false
    }
    entry.spaceId = space.spaceId
    const service = await getService()
    const caller = {
      trusted: true,
      role: 'owner',
      ownerId: space.ownerId || 'owner',
      canManageSpaces: true,
      allowedSpaces: [space.spaceId],
      scope: 'management'
    }
    if (entry.startSeq === null) return null
    if (!entry.startInit) {
      entry.startInit = true
      if (typeof service.distillEnsureStart === 'function') {
        entry.startPromise = service.distillEnsureStart(caller, space.spaceId, {
          sessionId, sessionCreatedAt, startSeq: entry.startSeq, source: 'auto'
        }).then((result) => {
          state.starts += 1
          return { service, space, caller, start: result }
        }).catch((error) => {
          recordFailure(error)
          entry.startPromise = null
          entry.startInit = false
          throw error
        })
      } else {
        // Only for tiny in-process fakes from older tests that do not model
        // the start boundary. Real hosts always expose distillEnsureStart.
        entry.startPromise = Promise.resolve({ service, space, caller, start: { status: 'unsupported' } })
      }
    }
    return entry.startPromise
  }

  // Persist the observed event's eligibility interval before any batch runs.
  // This is what makes a standard/Worker gap inside the same session a hard
  // exclusion rather than "unprocessed eligible history" when fish returns.
  async function observeEvent(sessionId, sessionCreatedAt, seq, eligible, reason) {
    if (!Number.isSafeInteger(seq)) return null
    let provider = typeof getProvider === 'function' ? getProvider() : null
    if (!provider) {
      try { await getService() } catch { return null }
      provider = typeof getProvider === 'function' ? getProvider() : null
    }
    if (!provider) return null
    const found = provider.findBinding(sessionId, sessionCreatedAt)
    const binding = found && found.binding ? found.binding : null
    if (!binding || !found.spaceId) return null
    const space = typeof provider.getSpace === 'function' ? provider.getSpace(found.spaceId) : null
    if (!space || space.status === 'archived') return null
    const service = await getService()
    const caller = {
      trusted: true, role: 'owner', ownerId: space.ownerId || 'owner',
      canManageSpaces: true, allowedSpaces: [space.spaceId], scope: 'management'
    }
    const finalEligible = Boolean(eligible) && binding.status === 'active'
    if (finalEligible && typeof service.distillEnsureStart === 'function') {
      await service.distillEnsureStart(caller, space.spaceId, {
        sessionId, sessionCreatedAt, startSeq: seq, source: 'auto'
      })
    }
    if (typeof service.distillObserveEvent === 'function') {
      await service.distillObserveEvent(caller, space.spaceId, {
        sessionId, sessionCreatedAt, seq, eligible: finalEligible,
        reason: finalEligible ? reason : 'excluded: inactive binding'
      })
    }
    // The same session may have historic bindings in other spaces. Record the
    // gap there too, otherwise the previous eligible interval would be widened
    // across an A->B->A switch and B events would leak back into A.
    const identity = sessionIdentity(sessionId, sessionCreatedAt)
    if (typeof provider.listSpaces === 'function' && typeof provider.recordDistillInterval === 'function') {
      for (const other of provider.listSpaces()) {
        if (other.spaceId === space.spaceId) continue
        if (!Array.isArray(other.bindings) || !other.bindings.some((item) => item.sessionKey === identity.sessionKey)) continue
        if (typeof provider.getProgress === 'function') {
          const otherProgress = await provider.getProgress(other.spaceId, identity.sessionKey)
          if (!otherProgress) continue
        }
        await provider.recordDistillInterval(other.spaceId, identity.sessionKey, seq, false, `excluded: other space ${space.spaceId}`)
      }
    }
    return space.spaceId
  }

  async function drain(key, entry, sessionId, sessionCreatedAt) {
    if (disposed) return
    if (entry.running) {
      entry.pending = true
      return
    }
    entry.running = true
    try {
      const prepared = await prepareEntry(entry, sessionId, sessionCreatedAt)
      if (!prepared) return
      const { service, space, caller } = prepared
      const controller = new AbortController()
      entry.abort = controller
      state.triggers += 1
      const result = await service.distillRun(
        caller,
        space.spaceId,
        { sessionId, sessionCreatedAt },
        controller.signal
      )
      state.runs += 1
      state.lastRunAt = new Date().toISOString()
      state.lastResult = result && result.status ? result.status : null
      state.lastRemaining = result && Number.isSafeInteger(result.remainingItems) ? result.remainingItems : 0
      // A batch limit is a continuation, not the end of the session. Keep
      // draining the same session even when no new session/event arrives.
      if (result && result.hasMore) entry.pending = true
    } catch (error) {
      recordFailure(error)
    } finally {
      entry.running = false
      entry.abort = null
      if (entry.pending && !disposed) {
        entry.pending = false
        void drain(key, entry, sessionId, sessionCreatedAt)
      }
    }
  }

  function scheduleDrain(entry, sessionId, sessionCreatedAt) {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = null
      void drain(entry.key || '', entry, sessionId, sessionCreatedAt)
    }, AUTO_TRIGGER_DEBOUNCE_MS)
    if (entry.timer.unref) entry.timer.unref()
  }

  async function noteEvent(session, event) {
    if (disposed || !session || !event) return
    const type = String(event.type || '')
    if (type !== 'user/message' && type !== 'assistant/message') return
    const sessionId = session.id
    const agents = serviceOf(ctx, 'agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    if (!agent || !agent.session) return
    const header = agent.session.header
    if (!isNonWorkerHeader(header)) {
      state.skippedWorker += 1
      return
    }
    const sessionCreatedAt = normalizeHostTime(header.createdAt)
    if (!sessionCreatedAt) return
    const key = `${sessionId}\u0000${sessionCreatedAt}`
    const existing = queues.get(key)
    const presets = serviceOf(ctx, 'agentPresets')
    let composed = null
    try {
      if (presets && typeof presets.composedPreset === 'function') composed = presets.composedPreset(agent.ctx)
    } catch {}
    const seq = Number.isSafeInteger(event.seq) ? event.seq : null
    const eligible = composed === 'fish'
    // Serialize observation per session so a fast assistant event can never
    // create the start boundary before its preceding user message is recorded.
    const previous = observeChains.get(key) || Promise.resolve()
    let task
    task = previous.then(() => observeEvent(sessionId, sessionCreatedAt, seq, eligible, eligible ? 'eligible' : `preset:${composed || 'unknown'}`))
      .catch((error) => { recordFailure(error); return null })
      .finally(() => { if (observeChains.get(key) === task) observeChains.delete(key) })
    observeChains.set(key, task)
    await task
    if (!eligible) {
      state.skippedPreset += 1
      // Leaving fish resets the in-memory queue so a later fish activation
      // starts at the next eligible event rather than replaying the gap.
      if (existing) resetBoundary(existing)
      return
    }
    const entry = existing || queueEntry(key)
    entry.key = key
    if (seq !== null) {
      entry.lastSeq = seq
      if (entry.startSeq === null) entry.startSeq = seq
    } else if (entry.startSeq === null) {
      entry.startSeq = 0
    }
    // Prepare on every event: a user event on an already-started session also
    // detects a space rebind early, so the first user in the new space becomes
    // the new boundary instead of being dropped behind it.
    void prepareEntry(entry, sessionId, sessionCreatedAt).catch((error) => {
      recordFailure(error)
      entry.startPromise = null
      entry.startInit = false
    })
    // A user message only establishes the boundary. The model call happens on
    // the completed assistant message, so the new user turn is included.
    if (type === 'assistant/message') scheduleDrain(entry, sessionId, sessionCreatedAt)
  }

  function schedule(session) {
    void noteEvent(session, { type: 'assistant/message' }).catch(recordFailure)
  }

  function onSessionEvent(session, event) {
    try {
      void noteEvent(session, event).catch(recordFailure)
    } catch (error) {
      recordFailure(error)
    }
  }

  try {
    if (typeof ctx.on !== 'function') throw new Error('ctx.on is unavailable')
    const off = ctx.on('session/event', onSessionEvent)
    if (typeof off === 'function') disposers.push(off)
    state.subscribed = true
  } catch (error) {
    recordFailure(error)
  }

  function dispose() {
    disposed = true
    for (const off of disposers) {
      try { off() } catch {}
    }
    for (const entry of queues.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.abort) {
        try { entry.abort.abort() } catch {}
      }
    }
    queues.clear()
  }

  return { state, dispose, schedule }
}
