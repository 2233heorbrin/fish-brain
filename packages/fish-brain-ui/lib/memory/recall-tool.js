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
  if (header.isSeeded === true || header.parentSession || header.origin === 'subagent' || header.delegationDepth !== 0) {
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
  let omitted = 0
  let usedChars = 0
  for (const entry of eligible) {
    if (items.length >= limit) { omitted += 1; continue }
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
    usedChars = candidate.length
  }
  return {
    items,
    total: eligible.length,
    returned: items.length,
    truncated: eligible.length > items.length,
    omitted,
    usedChars
  }
}

export async function recallFromService({ service, caller, input, config = {} } = {}) {
  if (!service || typeof service.sessionQuery !== 'function') {
    fail(ERROR_CODES.STORAGE_UNAVAILABLE, 'built-in memory recall service unavailable')
  }
  const normalized = normalizeInput(input, config)
  const resolved = await service.resolveSession(caller, null)
  const page = await service.sessionQuery(caller, { status: 'active' }, null)
  const rows = Array.isArray(page) ? page : (page && Array.isArray(page.items) ? page.items : [])
  const selected = selectRecallItems({
    rows,
    query: normalized.query,
    limit: normalized.limit,
    maxResultChars: config.maxResultChars || DEFAULT_MAX_RESULT_CHARS,
    maxExcerptChars: config.maxExcerptChars || DEFAULT_MAX_EXCERPT_CHARS
  })
  return {
    schema: 'fish-memory-recall-result-v1',
    spaceId: resolved.spaceId,
    query: normalized.query,
    total: selected.total,
    returned: selected.returned,
    truncated: selected.truncated,
    budget: {
      maxChars: config.maxResultChars || DEFAULT_MAX_RESULT_CHARS,
      usedChars: selected.usedChars,
      truncated: selected.truncated,
      omitted: selected.omitted
    },
    items: selected.items
  }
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
      return recallFromService({ service, caller: sessionCaller(identity), input: args, config })
    },
    presentCall: () => ({ card: 'generic', title: 'Recall fish memory', kind: 'read' }),
    presentResult: () => ({ card: 'generic', title: 'Fish memory recall' })
  }
}

export function apply(ctx, config = {}) {
  const definition = toolDefinition(ctx, config)
  const dispose = ctx.tools.register(definition)
  return typeof dispose === 'function' ? dispose : () => {}
}

export const name = 'fish-memory-recall-tools'
export const inject = ['tools', 'fishBrainMemory', 'agentPresets']
