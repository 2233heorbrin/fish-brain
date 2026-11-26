// Pure rules for the built-in local memory core.
// No DSH / browser / filesystem dependency: only node:crypto is used.
// Storage lives in provider.js; HTTP + trust boundary lives in adapter.js.
import { createHash, randomUUID } from 'node:crypto'

export const CONTRACT_VERSION = 'memory-core-v1'
export const SOURCE_KINDS = Object.freeze(['user_stated', 'system_extracted', 'model_inferred'])
export const RETENTION = Object.freeze(['normal', 'pinned'])
export const MEMORY_STATUS = Object.freeze(['active', 'archived'])

export const ERROR_CODES = Object.freeze({
  SPACE_UNBOUND: 'SPACE_UNBOUND',
  SPACE_NOT_FOUND: 'SPACE_NOT_FOUND',
  MEMORY_NOT_FOUND: 'MEMORY_NOT_FOUND',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  SOURCE_CONTENT_CONFLICT: 'SOURCE_CONTENT_CONFLICT',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
  STORAGE_CORRUPT: 'STORAGE_CORRUPT',
  STORAGE_PERMISSION: 'STORAGE_PERMISSION',
  CAPABILITY_DISABLED: 'CAPABILITY_DISABLED'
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

// Compute a source identity. An external stable message id (with its namespace)
// is honoured; otherwise an id is generated. The content hash is always derived
// from source text, never from a caller-supplied claim.
export function computeSourceIdentity(input) {
  if (!input || typeof input !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'source input required')
  const text = nonEmpty(input.text, 'source text')
  const kind = validateSourceKind(input.kind)
  const contentHash = sha256Hex(text)
  const externalId = input.externalMessageId ? String(input.externalMessageId) : null
  const sourceNamespace = input.sourceNamespace ? String(input.sourceNamespace) : 'local'
  const sourceId = externalId
    ? `${sourceNamespace}:${externalId}`
    : generatedId('src')
  return Object.freeze({
    sourceId,
    sourceNamespace,
    externalMessageId: externalId,
    kind,
    recorder: input.recorder ? String(input.recorder) : 'local-core',
    claimedAuthor: input.claimedAuthor ? String(input.claimedAuthor) : null,
    text,
    contentHash,
    eventTime: input.eventTime || null,
    capturedAt: input.capturedAt || new Date().toISOString()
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

// Build the memory record that is stored as the current pointer.
export function buildMemoryRecord(input, sourceIdentity, revision) {
  if (!input || typeof input !== 'object') fail(ERROR_CODES.INVALID_ARGUMENT, 'memory input required')
  const title = nonEmpty(input.title, 'title')
  const body = input.body !== undefined ? String(input.body) : sourceIdentity.text
  const { retention, participateInAnswers } = validateRetention(input.retention, input.participateInAnswers)
  return Object.freeze({
    memoryId: input.memoryId || generatedId('mem'),
    revision,
    title,
    body,
    contentType: input.contentType || 'text/plain',
    sourceKind: sourceIdentity.kind,
    sourceId: sourceIdentity.sourceId,
    people: Array.isArray(input.people) ? input.people.map(String) : [],
    topics: Array.isArray(input.topics) ? input.topics.map(String) : [],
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
    recordedAt: new Date().toISOString()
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
  if (filters.query) out = out.filter((row) => matchesMemory(row.memory, row.source, filters.query))
  return out
}
