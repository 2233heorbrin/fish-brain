// Memory service: binds pure core rules to the SQLite provider and enforces
// the space scope on every operation. No HTTP / DSH dependency here.
// The host adapter passes a trusted caller context; spaceId is only a target.
import {
  ERROR_CODES, fail, computeSourceIdentity, sourceIdempotency, assertExpectedRevision,
  nextRevision, buildMemoryRecord, buildHistoryEntry, filterMemories
} from './core.js'

export async function createMemoryService(provider) {
  if (!provider) fail(ERROR_CODES.INVALID_ARGUMENT, 'provider required')

  function assertBound(caller, spaceId) {
    // caller.allowedSpaces comes from a trusted host context, never from
    // request body / URL / headers. Two ways to be bound:
    //  1. the space belongs to this caller (ownerId recorded at creation), or
    //  2. the caller holds an explicit grant for this exact spaceId.
    if (!caller || caller.trusted !== true) {
      fail(ERROR_CODES.SPACE_UNBOUND, 'caller has no trusted host context', { spaceId })
    }
    const space = provider.getSpace(spaceId)
    if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId })
    const owned = space.ownerId !== undefined && space.ownerId === caller.ownerId
    const granted = Array.isArray(caller.allowedSpaces) && caller.allowedSpaces.includes(spaceId)
    if (!owned && !granted) {
      fail(ERROR_CODES.SPACE_UNBOUND, 'caller has no trusted grant for this space', { spaceId })
    }
    return space
  }

  // Save one sourced memory. Idempotency/contract semantics:
  //  same sourceId + same contentHash -> return existing memory (no new version)
  //  same sourceId + different content -> SOURCE_CONTENT_CONFLICT, new evidence
  //    is NOT silently dropped (caller may re-save as a new correction source)
  async function saveMemory(caller, spaceId, input) {
    assertBound(caller, spaceId)
    const identity = computeSourceIdentity(input.source)
    return provider.save(spaceId, (tx) => {
      // Look up by sourceId alone (latest captured) so that "same id, different
      // content" is detected as a conflict rather than silently treated as new.
      const existingBySource = tx.getSource(identity.sourceId)
      const decision = sourceIdempotency(existingBySource, identity)
      if (decision === 'same') {
        // Same source id + same content hash -> reuse the existing current memory.
        const match = tx.listMemories().find((m) => m.sourceId === identity.sourceId && m.sourceHash === identity.contentHash)
        if (match) return { status: 'idempotent', memory: match }
      }
      if (decision === 'conflict') {
        fail(ERROR_CODES.SOURCE_CONTENT_CONFLICT,
          'same source id already carries different content; supply a distinct source or a correction',
          { sourceId: identity.sourceId }
        )
      }
      tx.insertSource(identity)
      const memoryId = input.memoryId || undefined
      const record = buildMemoryRecord({ ...input, memoryId }, identity, 1)
      const entry = buildHistoryEntry(record, identity, input.reason || 'initial save', 'create')
      tx.upsertCurrent(record, identity)
      tx.insertHistory(entry)
      return { status: 'created', memory: record }
    })
  }

  // Correct an existing memory. expectedRevision gates optimistic concurrency:
  // two callers on the same old revision cannot both succeed silently.
  async function correctMemory(caller, spaceId, input) {
    assertBound(caller, spaceId)
    if (!input || !input.memoryId) fail(ERROR_CODES.INVALID_ARGUMENT, 'memoryId required')
    const identity = computeSourceIdentity(input.source)
    return provider.save(spaceId, (tx) => {
      const current = tx.getMemory(input.memoryId)
      if (!current) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId: input.memoryId })
      assertExpectedRevision(input.expectedRevision, current.revision)
      const revision = nextRevision(current.revision)
      tx.insertSource(identity)
      const record = buildMemoryRecord({
        memoryId: current.memoryId,
        title: input.title || current.title,
        body: input.body,
        contentType: input.contentType || current.contentType,
        retention: input.retention === undefined ? current.retention : input.retention,
        participateInAnswers: input.participateInAnswers === undefined ? current.participateInAnswers : input.participateInAnswers,
        people: input.people === undefined ? current.people : input.people,
        topics: input.topics === undefined ? current.topics : input.topics,
        status: current.status,
        formedAt: current.formedAt
      }, identity, revision)
      const entry = buildHistoryEntry(record, identity, input.reason || '', 'correction')
      tx.upsertCurrent(record, identity)
      tx.insertHistory(entry)
      return { status: 'corrected', memory: record, previousRevision: current.revision }
    })
  }

  async function listMemories(caller, spaceId, filters = {}) {
    assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      const rows = tx.listMemories().map((memory) => ({ memory, source: tx.getSource(memory.sourceId, memory.sourceHash) }))
      return filterMemories(rows, filters).map((row) => ({ memory: row.memory, source: row.source }))
    })
  }

  async function getMemory(caller, spaceId, memoryId) {
    assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      const memory = tx.getMemory(memoryId)
      if (!memory) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId })
      return { memory, source: tx.getSource(memory.sourceId, memory.sourceHash) }
    })
  }

  async function getHistory(caller, spaceId, memoryId) {
    assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      if (!tx.getMemory(memoryId)) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId })
      return tx.getHistory(memoryId)
    })
  }

  async function getSource(caller, spaceId, sourceId, contentHash) {
    assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      const source = tx.getSource(sourceId, contentHash)
      if (!source) fail(ERROR_CODES.SOURCE_NOT_FOUND, 'source not found', { sourceId })
      return source
    })
  }

  return Object.freeze({
    listSpaces: (caller) => {
      const all = provider.listSpaces()
      if (!caller || caller.trusted !== true) return []
      return all.filter((space) => space.ownerId === caller.ownerId
        || (Array.isArray(caller.allowedSpaces) && caller.allowedSpaces.includes(space.spaceId)))
    },
    getSpace: (spaceId) => provider.getSpace(spaceId),
    createSpace: (caller, ref) => {
      if (!caller || caller.trusted !== true || caller.canManageSpaces !== true) {
        fail(ERROR_CODES.SPACE_UNBOUND, 'space creation requires a trusted management identity')
      }
      return provider.createSpace(ref, { ownerId: caller.ownerId })
    },
    saveMemory, correctMemory, listMemories, getMemory, getHistory, getSource
  })
}
