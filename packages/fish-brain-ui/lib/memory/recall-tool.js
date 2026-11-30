// Fish-only on-demand recall over the new built-in SQLite memory store.
//
// This module is the real host tool plugin (not a pure function stub):
// - it registers a model-visible tool through ctx.tools.register;
// - it resolves the live agent session from exec.agent.session;
// - it requires the fish agent preset, a non-worker/non-seeded session and an
//   active space binding through the memory service;
// - it only returns active memories marked participateInAnswers === true from
//   that single bound space, never candidates and never the old Documents
//   source.
import { ERROR_CODES, fail } from './core.js'
import { commitTurn, convergeCharge, disposeBudgets } from './turn-budget.js'

export const TOOL_NAME = 'fish_memory_recall'
export const DEFAULT_LIMIT = 4
export const MAX_LIMIT = 8
export const MAX_QUERY_CHARACTERS = 512
export const DEFAULT_MAX_RESULT_CHARS = 3000
export const DEFAULT_MAX_EXCERPT_CHARS = 800

function serviceOf(ctx, name) {
  if (!ctx) return undefined
  const fromGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined
  return fromGet !== undefined ? fromGet : ctx[name]
}

function normalizeHostTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

function assertEligibleAgent(ctx, exec, config) {
  const agent = exec && exec.agent
  if (!agent || !agent.session || !agent.session.header) {
    fail(ERROR_CODES.SESSION_UNBOUND, 'fish_memory_recall requires a live agent session')
  }
  const header = agent.session.header
  // rc.5 SessionHeader.delegationDepth is optional: a root session may omit it
  // entirely, and delegationDepthOf() treats that as 0. Only a positive depth
  // (or a malformed value) is a subagent.
  const delegationDepth = header.delegationDepth
  const invalidDepth = delegationDepth !== undefined
    && (!Number.isSafeInteger(delegationDepth) || delegationDepth < 0)
  const hasPositiveDepth = typeof delegationDepth === 'number' && delegationDepth > 0
  if (header.isSeeded === true || header.parentSession || header.origin === 'subagent' || invalidDepth || hasPositiveDepth) {
    fail(ERROR_CODES.SESSION_UNBOUND, 'fish_memory_recall is unavailable to subagent or seeded sessions')
  }
  const sessionId = String(header.id || (agent.session.id || '')).trim()
  const sessionCreatedAt = normalizeHostTime(header.createdAt)
  if (!sessionId || !sessionCreatedAt) {
    fail(ERROR_CODES.SESSION_UNBOUND, 'fish_memory_recall requires the live session identity')
  }
  const presets = serviceOf(ctx, 'agentPresets')
  const preset = presets && typeof presets.composedPreset === 'function'
    ? presets.composedPreset(agent.ctx)
    : undefined
  const allow = Array.isArray(config && config.allowedPresets) && config.allowedPresets.length
    ? config.allowedPresets
    : ['fish']
  if (!preset || !allow.includes(preset)) {
    fail(ERROR_CODES.SESSION_UNBOUND, 'fish_memory_recall is only available to the fish preset')
  }
  return { sessionId, sessionCreatedAt }
}

function sessionCaller(identity) {
  return {
    trusted: true,
    role: 'user',
    ownerId: 'session-caller',
    canManageSpaces: false,
    allowedSpaces: [],
    scope: 'session',
    session: {
      sessionId: identity.sessionId,
      sessionCreatedAt: identity.sessionCreatedAt
    }
  }
}

function normalizeInput(input, config) {
  const query = typeof input?.query === 'string' ? input.query.trim() : ''
  if (!query) fail(ERROR_CODES.INVALID_ARGUMENT, 'query required')
  const maxQuery = Number.isSafeInteger(config?.maxQueryCharacters) && config.maxQueryCharacters > 0
    ? config.maxQueryCharacters
    : MAX_QUERY_CHARACTERS
  if (query.length > maxQuery) fail(ERROR_CODES.INVALID_ARGUMENT, 'query too long', { max: maxQuery })
  const requested = Number.isSafeInteger(input?.limit) ? input.limit : DEFAULT_LIMIT
  const maxLimit = Number.isSafeInteger(config?.maxLimit) && config.maxLimit > 0 ? config.maxLimit : MAX_LIMIT
  return { query, limit: Math.max(1, Math.min(requested, maxLimit)) }
}

function words(text) {
  const source = String(text || '').toLocaleLowerCase()
  const out = []
  const latin = source.match(/[a-z0-9_]+/g) || []
  out.push(...latin)
  const cjkRuns = source.match(/[\u3400-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    const chars = [...run]
    if (chars.length === 1) out.push(chars[0])
    for (let index = 0; index + 1 < chars.length; index += 1) out.push(chars[index] + chars[index + 1])
  }
  return [...new Set(out.filter(Boolean))]
}

function scoreMemory(memory, query) {
  const tokens = words(query)
  if (!tokens.length) return 0
  const title = String(memory.title || '').toLocaleLowerCase()
  const body = String(memory.body || '').toLocaleLowerCase()
  const topics = (memory.topics || []).join(' ').toLocaleLowerCase()
  const people = (memory.people || []).join(' ').toLocaleLowerCase()
  let score = 0
  for (const token of tokens) {
    if (title.includes(token)) score += 8
    if (topics.includes(token)) score += 4
    if (people.includes(token)) score += 2
    if (body.includes(token)) score += 1
  }
  const whole = String(query || '').trim().toLocaleLowerCase()
  if (whole && title.includes(whole)) score += 20
  if (whole && body.includes(whole)) score += 10
  return score
}

function compactSource(source) {
  if (!source) return null
  return {
    kind: source.kind || null,
    sourceId: source.sourceId || null,
    contentHash: source.contentHash || null,
    sourceRef: source.sourceRef || null
  }
}

function excerpt(text, maxChars) {
  const value = String(text || '')
  if (value.length <= maxChars) return value
  return value.slice(0, Math.max(0, maxChars - 1)) + '…'
}

function evidenceKey(row) {
  const memory = (row && row.memory) || {}
  const source = (row && row.source) || {}
  const sourceRef = source.sourceRef || {}
  const sourceId = source.sourceId || sourceRef.sourceId || ''
  const contentHash = source.contentHash || sourceRef.contentHash || ''
  if (!sourceId && !contentHash) return `memory:${memory.memoryId}`
  const revision = memory.revision !== undefined ? memory.revision : sourceRef.revision
  return `${sourceId}|${contentHash}|${revision === undefined ? '' : revision}`
}

export function selectRecallItems({ rows, query, limit, maxResultChars = DEFAULT_MAX_RESULT_CHARS, maxExcerptChars = DEFAULT_MAX_EXCERPT_CHARS } = {}) {
  const eligible = []
  for (const row of rows || []) {
    const memory = row && row.memory
    if (!memory || memory.status !== 'active' || memory.participateInAnswers !== true) continue
    const score = scoreMemory(memory, query)
    if (score <= 0) continue
    eligible.push({ row, score })
  }
  eligible.sort((a, b) => b.score - a.score || String(a.row.memory.memoryId).localeCompare(String(b.row.memory.memoryId)))
  const items = []
  const seen = new Set()
  let omitted = 0
  let deduped = 0
  let usedChars = 0
  for (const entry of eligible) {
    if (items.length >= limit) { omitted += 1; continue }
    const key = evidenceKey(entry.row)
    if (seen.has(key)) { deduped += 1; continue }
    const memory = entry.row.memory
    const item = {
      memoryId: memory.memoryId,
      revision: memory.revision,
      title: memory.title,
      body: excerpt(memory.body, maxExcerptChars),
      topics: memory.topics || [],
      people: memory.people || [],
      source: compactSource(entry.row.source),
      score: entry.score
    }
    const candidate = JSON.stringify({ items: [...items, item] })
    if (candidate.length > maxResultChars) {
      omitted += 1
      continue
    }
    items.push(item)
    seen.add(key)
    usedChars = candidate.length
  }
  return {
    items,
    total: eligible.length,
    returned: items.length,
    truncated: eligible.length > items.length,
    omitted,
    deduped,
    usedChars
  }
}

export async function recallFromService({ service, caller, input, config = {}, signal } = {}) {
  if (!service || typeof service.sessionQuery !== 'function') {
    fail(ERROR_CODES.STORAGE_UNAVAILABLE, 'built-in memory recall service unavailable')
  }
  const normalized = normalizeInput(input, config)
  const maxChars = Number.isSafeInteger(config.maxResultChars) && config.maxResultChars > 0
    ? config.maxResultChars
    : DEFAULT_MAX_RESULT_CHARS
  const resolved = await service.resolveSession(caller, null)
  const page = await service.sessionQuery(caller, { status: 'active' }, null)
  const rows = Array.isArray(page) ? page : (page && Array.isArray(page.items) ? page.items : [])
  const selected = selectRecallItems({
    rows,
    query: normalized.query,
    limit: normalized.limit,
    maxResultChars: maxChars,
    maxExcerptChars: config.maxExcerptChars || DEFAULT_MAX_EXCERPT_CHARS
  })

  // buildResult folds the native-turn snapshot into the envelope. It leaves
  // `budget.usedChars` at 0; commitTurn's convergeCharge sets the single
  // authoritative value (priorUsed + final serialized length) so that empty /
  // exhausted / budget-only envelopes are charged by the same rule as content
  // (Codex #273 point 3). No delivered-version elision: every repeat gets the
  // same items while budget remains; no dangling pointer is emitted.
  const buildResult = (items, turn) => {
    const omitted = Math.max(0, selected.total - items.length - selected.deduped)
    return {
      schema: 'fish-memory-recall-result-v1',
      spaceId: resolved.spaceId,
      query: normalized.query,
      total: selected.total,
      returned: items.length,
      truncated: selected.total > items.length,
      budget: {
        maxChars,
        usedChars: 0,
        truncated: selected.total > items.length,
        omitted,
        deduped: selected.deduped,
        turn: turn ? {
          shared: true,
          maxChars: turn.maxChars,
          usedChars: turn.usedChars,
          calls: turn.calls
        } : { shared: false }
      },
      items
    }
  }

  let result
  // ownerId is the trusted, native-resolved session id — a per-session owner
  // for ledger rotation, never a turn identity (the signal remains that).
  const committed = commitTurn({
    signal,
    ownerId: caller && caller.session && caller.session.sessionId,
    items: selected.items,
    buildResult,
    config: { maxChars }
  })
  if (committed && committed.stats.cancelled) {
    fail(ERROR_CODES.SESSION_UNBOUND, 'recall turn was cancelled')
  }
  if (committed && committed.stats.budgetTooSmall) {
    // Bounded stop: the trusted ceiling cannot fit even a minimal honest
    // envelope. Fail closed with no model-visible content. No free metadata
    // stream, no uncharged repeated response, no report of a strict total cap
    // the host cannot enforce. The caller may retry next turn (fresh signal).
    fail(ERROR_CODES.INVALID_ARGUMENT, 'recall turn budget exhausted: no room for a minimal response', {
      maxChars,
      usedChars: committed.stats.usedChars,
      remainingChars: committed.stats.remainingChars,
      exhausted: true,
      nextTurn: 'a new answer turn gets a fresh budget'
    })
  }
  if (committed) {
    result = committed.result
  } else {
    // No trustworthy native turn signal (direct/from a non-agent caller): the
    // host contract is that a real agent loop ALWAYS supplies exec.signal, so
    // this branch is a single-call compatibility path, NOT the shared-turn
    // budget. budget.turn.shared=false makes that explicit to the model — no
    // silent bypass while claiming a same-turn limit. Converge the same way so
    // usedChars is the true serialized length of the single call.
    let items = selected.items.slice()
    while (true) {
      result = buildResult(items, null)
      const converged = convergeCharge(result, 0)
      result = converged.result
      if (converged.totalUsed <= maxChars) break
      if (items.length === 0) {
        fail(ERROR_CODES.INVALID_ARGUMENT, 'maxResultChars is too small for the result envelope', {
          maxChars,
          actualChars: converged.renderedChars
        })
      }
      items = items.slice(0, -1)
    }
  }

  const finalBinding = await service.resolveSession(caller, null)
  const bindingKey = (value) => {
    const binding = value && value.binding
    return `${(value && value.spaceId) || ''}|${(binding && binding.bindingId) || ''}|${(binding && binding.revision) || ''}|${(binding && binding.boundAt) || ''}`
  }
  if (!finalBinding || bindingKey(finalBinding) !== bindingKey(resolved)) {
    fail(ERROR_CODES.SESSION_UNBOUND, 'session space binding changed during recall', {
      startedSpaceId: resolved.spaceId,
      finalSpaceId: finalBinding && finalBinding.spaceId
    })
  }
  return result
}

export function toolDefinition(ctx, config = {}) {
  return {
    name: TOOL_NAME,
    description: 'Recall active memories that the owner marked to participate in answers, only from the current bound space. Read-only; returns source and revision. Use when the question depends on prior fish memory.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARACTERS },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }
      }
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    async execute(args, exec) {
      const identity = assertEligibleAgent(ctx, exec, config)
      const memory = serviceOf(ctx, 'fishBrainMemory')
      if (!memory || typeof memory.getService !== 'function') {
        fail(ERROR_CODES.STORAGE_UNAVAILABLE, 'fish brain memory service is not mounted')
      }
      const service = await memory.getService()
      // exec.signal is the native per-answer-turn AbortSignal: same object for
      // every tool call in the turn, fresh object next turn. It is the only
      // trustworthy same-turn identity for the shared budget ledger.
      const result = await recallFromService({ service, caller: sessionCaller(identity), input: args, config, signal: exec && exec.signal })
      // Re-check after every await: preset/session identity may change while
      // the service is being resolved or the query is in flight.
      assertEligibleAgent(ctx, exec, config)
      return result
    },
    presentCall: () => ({ card: 'generic', title: 'Recall fish memory', kind: 'read' }),
    presentResult: () => ({ card: 'generic', title: 'Fish memory recall' })
  }
}

export function apply(ctx, config = {}) {
  const definition = toolDefinition(ctx, config)
  const dispose = ctx.tools.register(definition)
  return () => {
    // Explicit release point (Codex #271): on plugin dispose, release every
    // owned ledger and detach every native abort listener. No timer, no GC
    // assumption.
    disposeBudgets()
    if (typeof dispose === 'function') dispose()
  }
}

export const name = 'fish-memory-recall-tools'
export const inject = ['tools', 'fishBrainMemory', 'agentPresets']
