// Pure rules for the built-in local memory core.
// No DSH / browser / filesystem dependency: only node:crypto is used.
// Storage lives in provider.js; HTTP + trust boundary lives in adapter.js.
import { createHash, randomUUID } from 'node:crypto'

export const CONTRACT_VERSION = 'memory-core-v1'
export const SOURCE_KINDS = Object.freeze(['user_stated', 'system_extracted', 'model_inferred'])
export const RETENTION = Object.freeze(['normal', 'pinned'])
export const MEMORY_STATUS = Object.freeze(['active', 'archived'])
export const CALLER_SCOPES = Object.freeze(['management', 'space-view', 'session'])
export const SOURCE_VERIFICATIONS = Object.freeze(['host', 'manual', 'unknown'])
export const BINDING_STATUS = Object.freeze(['active', 'unbound'])

export const ERROR_CODES = Object.freeze({
  SPACE_UNBOUND: 'SPACE_UNBOUND',
  SPACE_NOT_FOUND: 'SPACE_NOT_FOUND',
  SPACE_VIEW_READONLY: 'SPACE_VIEW_READONLY',
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  SESSION_UNBOUND: 'SESSION_UNBOUND',
  SESSION_QUERY_UNAVAILABLE: 'SESSION_QUERY_UNAVAILABLE',
  MEMORY_NOT_FOUND: 'MEMORY_NOT_FOUND',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  SOURCE_CONTENT_CONFLICT: 'SOURCE_CONTENT_CONFLICT',
  SOURCE_VERIFICATION_FAILED: 'SOURCE_VERIFICATION_FAILED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  STORAGE_CORRUPT: 'STORAGE_CORRUPT',
  STORAGE_PERMISSION: 'STORAGE_PERMISSION',
  CAPABILITY_DISABLED: 'CAPABILITY_DISABLED',
  CANDIDATE_NOT_FOUND: 'CANDIDATE_NOT_FOUND',
  CANDIDATE_CONFLICT: 'CANDIDATE_CONFLICT',
  DISTILL_SOURCE_INVALID: 'DISTILL_SOURCE_INVALID',
  DISTILL_START_REQUIRED: 'DISTILL_START_REQUIRED',
  DISTILL_MODEL_FAILED: 'DISTILL_MODEL_FAILED',
  DISTILL_MODEL_RESULT_INVALID: 'DISTILL_MODEL_RESULT_INVALID',
  DISTILL_CANCELLED: 'DISTILL_CANCELLED'
})

export class MemoryCoreError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'MemoryCoreError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

export function fail(code, message, detail) {
  throw new MemoryCoreError(code, message, detail)
}

export function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
}

// Stable internal key: never derived from a display name. A display name may
// change freely without moving the on-disk location.
export function stableKey(namespace, value) {
  if (!namespace || typeof namespace !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'namespace required')
  if (value === undefined || value === null || value === '') fail(ERROR_CODES.INVALID_ARGUMENT, 'stable key value required')
  const digest = sha256Hex(`${namespace}\u0000${String(value)}`)
  return `${digest.slice(0, 8)}-${digest.slice(8, 20)}`
}

export function generatedId(prefix) {
  return `${prefix}-${randomUUID()}`
}

export function normalizeScope(scope) {
  const value = scope === undefined || scope === null || scope === '' ? 'management' : scope
  if (!CALLER_SCOPES.includes(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `invalid caller scope: ${value}`)
  return value
}

// A space reference is a target identifier, never an authorization credential.
// Only the stable key +契约 version are accepted here; the caller's authority
// is resolved by the host adapter, not by these fields.
export function normalizeSpaceRef(ref) {
  if (!ref || typeof ref !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'space ref required')
  const category = ref.category
  if (category !== 'project' && category !== 'platform') fail(ERROR_CODES.INVALID_ARGUMENT, 'space category must be project|platform')
  const platformKey = ref.platformKey || null
  const accountKey = ref.accountKey || null
  const projectKey = ref.projectKey || null
  if (category === 'project' && !projectKey) fail(ERROR_CODES.INVALID_ARGUMENT, 'project space requires projectKey')
  if (category === 'platform' && (!platformKey || !accountKey)) fail(ERROR_CODES.INVALID_ARGUMENT, 'platform space requires platformKey + accountKey')
  const seed = category === 'project' ? `project:${projectKey}` : `platform:${platformKey}:${accountKey}`
  return Object.freeze({
    category,
    platformKey,
    accountKey,
    projectKey,
    externalSpaceId: ref.externalSpaceId || null,
    displayName: String(ref.displayName || '未命名空间'),
    spaceKey: stableKey('space', seed + '::' + (ref.externalSpaceId || '')),
    contractVersion: CONTRACT_VERSION
  })
}

export function validateSourceKind(kind) {
  if (!SOURCE_KINDS.includes(kind)) fail(ERROR_CODES.INVALID_ARGUMENT, `invalid source kind: ${kind}`)
  return kind
}

export function validateRetention(retention, participateInAnswers) {
  const value = retention === undefined || retention === null || retention === '' ? 'normal' : retention
  if (!RETENTION.includes(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `invalid retention: ${value}`)
  if (participateInAnswers !== undefined && typeof participateInAnswers !== 'boolean') {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'participateInAnswers must be boolean')
  }
  return { retention: value, participateInAnswers: participateInAnswers === undefined ? false : participateInAnswers }
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(ERROR_CODES.INVALID_ARGUMENT, `${label} required`)
  return value
}

function normalizeVerification(value) {
  const verification = value || 'unknown'
  if (!SOURCE_VERIFICATIONS.includes(verification)) fail(ERROR_CODES.INVALID_ARGUMENT, `invalid source verification: ${verification}`)
  return verification
}

// Session identity is id + creation time. A fork has a new id, and replayed
// headers with a different createdAt must not inherit the old binding/source.
export function sessionIdentity(sessionId, createdAt) {
  if (!sessionId || typeof sessionId !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'sessionId required')
  if (!createdAt || typeof createdAt !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'sessionCreatedAt required')
  const parsed = Date.parse(createdAt)
  if (!Number.isFinite(parsed)) fail(ERROR_CODES.INVALID_ARGUMENT, 'sessionCreatedAt must be an ISO timestamp')
  return Object.freeze({
    sessionId,
    sessionCreatedAt: createdAt,
    sessionKey: stableKey('session-identity', `${sessionId}\u0000${createdAt}`)
  })
}

export function normalizeSourceRef(input, options = {}) {
  if (input === undefined || input === null) return null
  if (typeof input !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'sourceRef must be an object')
  const sessionId = input.sessionId ? String(input.sessionId) : null
  const sessionCreatedAt = input.sessionCreatedAt ? String(input.sessionCreatedAt) : null
  const messageId = input.messageId ? String(input.messageId) : null
  // eventSeq may arrive as a string (DOM dataset / URL / postMessage). Accept a
  // canonical decimal string so host verification does not silently drop it.
  const seqValue = typeof input.eventSeq === 'string' && /^\d+$/.test(input.eventSeq.trim())
    ? Number(input.eventSeq.trim()) : input.eventSeq
  const eventSeq = Number.isSafeInteger(seqValue) ? seqValue : null
  const sessionKey = sessionId && sessionCreatedAt ? sessionIdentity(sessionId, sessionCreatedAt).sessionKey : null
  const claimedVerification = normalizeVerification(input.verification)
  // A browser-supplied "host" claim never becomes host evidence. Only the
  // adapter's server-resolved sourceRef is accepted as host verification.
  const verification = options.trustedSourceRef
    ? 'host'
    : claimedVerification === 'host' ? 'unknown' : claimedVerification
  // Any event time supplied by the caller is only a claim. Record it under a
  // dedicated field; it never becomes a verified event time. A verified event
  // time is available only on the trusted path, where the adapter has already
  // resolved it from the real host session event.
  const claimedEventTime = options.trustedSourceRef
    ? (input.claimedEventTime ? String(input.claimedEventTime) : null)
    : (input.claimedEventTime || input.eventTime ? String(input.claimedEventTime || input.eventTime) : null)
  const eventTime = options.trustedSourceRef && input.eventTime ? String(input.eventTime) : null
  // capturedAt/verifiedAt are server-generated timestamps. Values arriving in
  // sourceRef input are never accepted as overrides.
  const now = new Date().toISOString()
  return Object.freeze({
    sessionId,
    sessionCreatedAt,
    sessionKey,
    eventSeq,
    messageId,
    role: input.role ? String(input.role) : null,
    eventTime,
    claimedEventTime,
    capturedAt: now,
    verifiedAt: options.trustedSourceRef ? now : null,
    verification,
    claimedVerification: claimedVerification === 'host' && verification !== 'host' ? 'host' : null
  })
}

export function validateSourceEvidence(kind, sourceRef) {
  if (!sourceRef) return
  if (sourceRef.role && sourceRef.role !== 'user' && kind === 'user_stated') {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'non-user message cannot be upgraded to a user statement', {
      role: sourceRef.role,
      verification: sourceRef.verification
    })
  }
  if (sourceRef.verification === 'host' && (!sourceRef.sessionId || !sourceRef.sessionCreatedAt)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'host sourceRef requires session identity')
  }
}

// Compute a source identity. An external stable message id (with its namespace)
// is honoured; otherwise an id is generated. The content hash is always derived
// from source text, never from a caller-supplied claim. When a session sourceRef
// is present, the session identity hash is part of the namespace so two forks
// using the same messageId never share a sourceId.
export function computeSourceIdentity(input, options = {}) {
  if (!input || typeof input !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'source input required')
  const text = nonEmpty(input.text, 'source text')
  const kind = validateSourceKind(input.kind)
  const contentHash = sha256Hex(text)
  const sourceRef = normalizeSourceRef(input.sourceRef || null, options)
  validateSourceEvidence(kind, sourceRef)
  const externalId = input.externalMessageId ? String(input.externalMessageId)
    : sourceRef && sourceRef.messageId ? sourceRef.messageId : null
  const baseNamespace = input.sourceNamespace ? String(input.sourceNamespace) : 'local'
  const sourceNamespace = sourceRef && sourceRef.sessionKey
    ? `${baseNamespace}:${sourceRef.sessionKey}`
    : baseNamespace
  const sourceId = externalId ? `${sourceNamespace}:${externalId}` : generatedId('src')
  return Object.freeze({
    sourceId,
    sourceNamespace,
    externalMessageId: externalId,
    kind,
    recorder: input.recorder ? String(input.recorder) : 'local-core',
    claimedAuthor: input.claimedAuthor ? String(input.claimedAuthor) : null,
    text,
    contentHash,
    // Event time is only ever sourced from the verified sourceRef. A bare
    // browser-supplied input.eventTime is a claim, never a verified time.
    eventTime: sourceRef && sourceRef.eventTime ? sourceRef.eventTime : null,
    capturedAt: new Date().toISOString(),
    sourceRef
  })
}

// Idempotency decision for a source identity that already exists in a space.
// - 'same': identical content hash -> reuse the existing memory (no new version)
// - 'conflict': same source id, different content -> caller must decide; never
//   silently overwrite or drop the new evidence
export function sourceIdempotency(existing, incomingIdentity) {
  if (!existing) return 'new'
  if (existing.contentHash === incomingIdentity.contentHash) return 'same'
  return 'conflict'
}

export function assertExpectedRevision(expectedRevision, currentRevision) {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'expectedRevision must be a positive integer')
  }
  if (expectedRevision !== currentRevision) {
    fail(ERROR_CODES.REVISION_CONFLICT, `expected revision ${expectedRevision} but current is ${currentRevision}`, {
      expectedRevision,
      currentRevision
    })
  }
}

export function nextRevision(currentRevision) {
  return currentRevision + 1
}

export function assertRegistryRevision(expectedRevision, currentRevision) {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'expectedRevision must be a non-negative integer')
  }
  if (expectedRevision !== currentRevision) {
    fail(ERROR_CODES.REVISION_CONFLICT, `expected registry revision ${expectedRevision} but current is ${currentRevision}`, {
      expectedRevision,
      currentRevision
    })
  }
}

export function assertSpaceWritable(space) {
  if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found')
  if (space.status === 'archived' || space.archivedAt) {
    fail(ERROR_CODES.SPACE_UNBOUND, 'space is archived', { spaceId: space.spaceId })
  }
}

export function normalizeTopicLabel(value) {
  if (typeof value !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'topic label must be a string')
  const label = value.trim().replace(/^#+/, '').replace(/\s+/g, ' ').toLocaleLowerCase()
  if (!label) fail(ERROR_CODES.INVALID_ARGUMENT, 'topic label required')
  return label
}

export function normalizeTopics(values) {
  if (values === undefined || values === null) return []
  if (!Array.isArray(values)) fail(ERROR_CODES.INVALID_ARGUMENT, 'topics must be an array')
  const out = []
  const seen = new Set()
  for (const value of values) {
    const label = normalizeTopicLabel(value)
    if (seen.has(label)) continue
    seen.add(label)
    out.push(label)
  }
  return out
}

export function normalizePersonRef(input, options = {}) {
  if (typeof input === 'string') {
    const displayName = input.trim()
    if (!displayName) fail(ERROR_CODES.INVALID_ARGUMENT, 'person displayName required')
    return Object.freeze({
      personId: options.personId || generatedId('person'),
      displayName,
      aliases: [],
      providedId: Boolean(options.personId)
    })
  }
  if (!input || typeof input !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'personRef must be a string or object')
  const displayName = String(input.displayName || input.name || '').trim()
  if (!displayName) fail(ERROR_CODES.INVALID_ARGUMENT, 'person displayName required')
  const personId = input.personId ? String(input.personId) : generatedId('person')
  const aliases = Array.isArray(input.aliases)
    ? input.aliases.map((alias) => String(alias).trim()).filter(Boolean)
    : []
  return Object.freeze({ personId, displayName, aliases, providedId: Boolean(input.personId) })
}

export function normalizePersonRefs(values) {
  if (values === undefined || values === null) return []
  if (!Array.isArray(values)) fail(ERROR_CODES.INVALID_ARGUMENT, 'peopleRefs must be an array')
  return values.map((value) => normalizePersonRef(value))
}

// Build the memory record that is stored as the current pointer.
export function buildMemoryRecord(input, sourceIdentity, revision) {
  if (!input || typeof input !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'memory input required')
  const title = nonEmpty(input.title, 'title')
  const body = input.body !== undefined ? String(input.body) : sourceIdentity.text
  const { retention, participateInAnswers } = validateRetention(input.retention, input.participateInAnswers)
  const peopleRefs = input.peopleRefs || []
  const topicRefs = input.topicRefs || []
  return Object.freeze({
    memoryId: input.memoryId || generatedId('mem'),
    revision,
    title,
    body,
    contentType: input.contentType || 'text/plain',
    sourceKind: sourceIdentity.kind,
    sourceId: sourceIdentity.sourceId,
    people: peopleRefs.length ? peopleRefs.map((ref) => ref.displayName) : (Array.isArray(input.people) ? input.people.map(String) : []),
    peopleRefs,
    topics: topicRefs.length ? topicRefs.map((ref) => ref.label) : (Array.isArray(input.topics) ? input.topics.map(String) : []),
    topicRefs,
    status: input.status || 'active',
    retention,
    participateInAnswers,
    formedAt: input.formedAt || null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  })
}

export function buildHistoryEntry(memory, source, reason, operation) {
  return Object.freeze({
    memoryId: memory.memoryId,
    revision: memory.revision,
    title: memory.title,
    body: memory.body,
    sourceId: source.sourceId,
    contentHash: source.contentHash,
    operation: operation || 'create',
    reason: reason || '',
    recordedAt: new Date().toISOString(),
    peopleRefs: memory.peopleRefs || [],
    topics: memory.topicRefs || (memory.topics || []).map((label) => ({ label })),
    sourceRef: source.sourceRef || null
  })
}

// Search stays within one space and is deterministic. No ranking model here.
export function matchesMemory(memory, source, query) {
  if (!query || !query.trim()) return true
  const needle = query.trim().toLowerCase()
  const haystack = [memory.title, memory.body, (memory.topics || []).join(' '), (memory.people || []).join(' ')]
    .join(' ')
    .toLowerCase()
  return haystack.includes(needle)
}

export function filterMemories(rows, filters = {}) {
  let out = rows
  if (filters.kind) out = out.filter((row) => row.memory.sourceKind === filters.kind)
  if (filters.status) out = out.filter((row) => row.memory.status === filters.status)
  if (filters.time && filters.time !== 'all') {
    const now = Date.now()
    const span = { h1: 3600e3, d1: 86400e3, d7: 604800e3 }[filters.time]
    if (span) out = out.filter((row) => {
      const t = Date.parse(row.memory.formedAt || row.memory.createdAt)
      return Number.isFinite(t) && (now - t) <= span
    })
  }
  if (filters.personIds && filters.personIds.length) {
    const ids = new Set(filters.personIds.map(String))
    out = out.filter((row) => (row.memory.peopleRefs || []).some((ref) => ids.has(ref.personId)))
  }
  if (filters.topicIds && filters.topicIds.length) {
    const ids = new Set(filters.topicIds.map(String))
    out = out.filter((row) => (row.memory.topicRefs || []).some((ref) => ids.has(ref.topicId)))
  }
  if (filters.topics && filters.topics.length) {
    const labels = new Set(filters.topics.map(normalizeTopicLabel))
    out = out.filter((row) => (row.memory.topics || []).some((label) => labels.has(normalizeTopicLabel(label))))
  }
  if (filters.query) out = out.filter((row) => matchesMemory(row.memory, row.source, filters.query))
  return out
}

export function memoryFacets(rows) {
  const people = new Map()
  const topics = new Map()
  for (const row of rows) {
    for (const ref of row.memory.peopleRefs || []) {
      const current = people.get(ref.personId) || { personId: ref.personId, displayName: ref.displayName, count: 0 }
      current.count += 1
      people.set(ref.personId, current)
    }
    for (const ref of row.memory.topicRefs || []) {
      const key = ref.topicId || normalizeTopicLabel(ref.label || '')
      const current = topics.get(key) || { topicId: ref.topicId || null, label: ref.label, count: 0 }
      current.count += 1
      topics.set(key, current)
    }
  }
  return {
    people: [...people.values()].sort((a, b) => b.count - a.count || a.displayName.localeCompare(b.displayName)),
    topics: [...topics.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
  }
}
