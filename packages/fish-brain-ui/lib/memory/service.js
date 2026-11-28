// Memory service: binds pure core rules to the SQLite provider and enforces
// the space scope on every operation. No HTTP / DSH dependency here.
// The host adapter passes a trusted caller context; spaceId is only a target.
import {
  ERROR_CODES, fail, computeSourceIdentity, sourceIdempotency, assertExpectedRevision,
  nextRevision, buildMemoryRecord, buildHistoryEntry, filterMemories, memoryFacets,
  normalizeScope, normalizeTopics, normalizePersonRefs, normalizeSourceRef,
  assertSpaceWritable, sessionIdentity, sha256Hex
} from './core.js'

export async function createMemoryService(provider) {
  if (!provider) fail(ERROR_CODES.INVALID_ARGUMENT, 'provider required')

  function scopeOf(caller) {
    return normalizeScope(caller && caller.scope)
  }

  function assertBound(caller, spaceId) {
    // caller.allowedSpaces comes from a trusted host context, never from
    // request body / URL / headers. Two ways to be bound:
    //  1. the space belongs to this caller (ownerId recorded at creation), or
    //  2. the caller holds an explicit grant for this exact spaceId.
    if (!caller || caller.trusted !== true || scopeOf(caller) === 'session') {
      fail(ERROR_CODES.SPACE_UNBOUND, 'caller has no trusted management context', { spaceId })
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

  function assertManagement(caller) {
    if (!caller || caller.trusted !== true || scopeOf(caller) !== 'management') {
      fail(ERROR_CODES.SPACE_UNBOUND, 'management scope requires a trusted management caller')
    }
  }

  function assertView(caller, spaceId) {
    if (!caller || caller.trusted !== true || scopeOf(caller) !== 'space-view') {
      fail(ERROR_CODES.SPACE_UNBOUND, 'space-view scope requires a trusted read-only caller', { spaceId })
    }
    const space = provider.getSpace(spaceId)
    if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId })
    const owned = space.ownerId !== undefined && space.ownerId === caller.ownerId
    const granted = Array.isArray(caller.allowedSpaces) && caller.allowedSpaces.includes(spaceId)
    if (!owned && !granted) fail(ERROR_CODES.SPACE_UNBOUND, 'caller has no trusted grant for this space', { spaceId })
    return space
  }

  // session spaceId comes ONLY from a server-resolved binding. A requested
  // spaceId is accepted only when it matches the bound space; anything else is
  // rejected instead of silently selecting another/recent space.
  function resolveSession(caller, requestedSpaceId) {
    if (!caller || caller.trusted !== true || scopeOf(caller) !== 'session') {
      fail(ERROR_CODES.SESSION_UNBOUND, 'session scope requires a trusted server-resolved session caller')
    }
    const session = caller.session || null
    if (!session || !session.sessionId || !session.sessionCreatedAt) {
      fail(ERROR_CODES.SESSION_UNBOUND, 'server-resolved session identity missing')
    }
    sessionIdentity(session.sessionId, session.sessionCreatedAt)
    const found = provider.findBinding(session.sessionId, session.sessionCreatedAt)
    if (!found || found.binding.status !== 'active') {
      fail(ERROR_CODES.SPACE_UNBOUND, 'session has no active space binding', {
        sessionId: session.sessionId,
        sessionCreatedAt: session.sessionCreatedAt
      })
    }
    assertSpaceWritable(found.space)
    if (requestedSpaceId && requestedSpaceId !== found.spaceId) {
      fail(ERROR_CODES.SPACE_UNBOUND, 'requested space conflicts with server session binding', {
        requestedSpaceId,
        boundSpaceId: found.spaceId
      })
    }
    return { spaceId: found.spaceId, space: found.space, binding: found.binding }
  }

  function sourceRefFor(input, session) {
    const explicit = input && input.source && input.source.sourceRef ? input.source.sourceRef : null
    if (session && session.verifiedSourceRef) return session.verifiedSourceRef
    if (explicit) return normalizeSourceRef(explicit, { trustedSourceRef: Boolean(session && session.hostVerified) })
    return normalizeSourceRef({ verification: session ? 'unknown' : 'manual' })
  }

  function resolvePersonRefs(spaceId, tx, input) {
    const refs = input.peopleRefs !== undefined ? normalizePersonRefs(input.peopleRefs)
      : (Array.isArray(input.people) ? normalizePersonRefs(input.people.map((name) => ({ displayName: name }))) : [])
    if (!refs.length) return []
    if (!tx.extendedSchema) fail(ERROR_CODES.CAPABILITY_DISABLED, 'person identifiers require the extended schema')
    return refs.map((ref) => {
      if (ref.providedId) {
        const existing = tx.getPerson(spaceId, ref.personId)
        if (!existing) fail(ERROR_CODES.INVALID_ARGUMENT, 'personId does not belong to this space', {
          spaceId,
          personId: ref.personId
        })
        // A memory save references an existing person; it never renames it.
        // Renames are explicit person operations with expectedRevision.
        return { ...ref, displayName: existing.display_name }
      }
      tx.upsertPerson(spaceId, ref)
      return ref
    })
  }

  function resolveTopicRefs(spaceId, tx, input) {
    const labels = input.topicRefs !== undefined
      ? input.topicRefs.map((ref) => typeof ref === 'string' ? ref : ref.label)
      : (Array.isArray(input.topics) ? input.topics : [])
    const normalized = normalizeTopics(labels)
    if (!normalized.length) return []
    if (!tx.extendedSchema) fail(ERROR_CODES.CAPABILITY_DISABLED, 'topic identifiers require the extended schema')
    return normalized.map((label) => {
      const existing = tx.getTopicByLabel(spaceId, label)
      const ref = existing
        ? { topicId: existing.topic_id, label: existing.label }
        : { topicId: `topic-${stableTopicId(spaceId, label)}`, label }
      tx.upsertTopic(spaceId, ref)
      return ref
    })
  }

  function stableTopicId(spaceId, label) {
    // Full sha256 over contract + space + normalized label. Equal-length labels
    // must never collide; the id stays stable for this space and label.
    return sha256Hex(`${provider.contractVersion || 'memory-core-v1'}\u0000${spaceId}\u0000${label}`)
  }

  function buildInputWithRefs(spaceId, tx, input, sourceIdentity) {
    const peopleRefs = input.peopleRefs !== undefined || input.people !== undefined
      ? resolvePersonRefs(spaceId, tx, input)
      : []
    const topicRefs = input.topicRefs !== undefined || input.topics !== undefined
      ? resolveTopicRefs(spaceId, tx, input)
      : []
    return buildMemoryRecord({ ...input, peopleRefs, topicRefs }, sourceIdentity, 1)
  }

  // Save one sourced memory. Idempotency/contract semantics:
  //  same sourceId + same contentHash -> return existing memory (no new version)
  //  same sourceId + different content -> SOURCE_CONTENT_CONFLICT, new evidence
  //    is NOT silently dropped (caller may re-save as a new correction source)
  async function saveMemory(caller, spaceId, input, options = {}) {
    assertBound(caller, spaceId)
    const session = options.session || null
    const identity = computeSourceIdentity({ ...input.source, sourceRef: sourceRefFor(input, session) }, {
      trustedSourceRef: Boolean(session && session.hostVerified)
    })
    return provider.save(spaceId, (tx) => {
      const existingBySource = tx.getSource(identity.sourceId)
      const decision = sourceIdempotency(existingBySource, identity)
      if (decision === 'same') {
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
      tx.insertSourceRef(identity)
      const record = buildInputWithRefs(spaceId, tx, input, identity)
      const entry = buildHistoryEntry(record, identity, input.reason || 'initial save', 'create')
      tx.upsertCurrent(record, identity)
      tx.upsertMemoryRefs(record.memoryId, record.peopleRefs, record.topicRefs)
      tx.insertHistory(entry)
      return { status: 'created', memory: record }
    })
  }

  // Correct an existing memory. expectedRevision gates optimistic concurrency:
  // two callers on the same old revision cannot both succeed silently.
  async function correctMemory(caller, spaceId, input, options = {}) {
    assertBound(caller, spaceId)
    if (!input || !input.memoryId) fail(ERROR_CODES.INVALID_ARGUMENT, 'memoryId required')
    const session = options.session || null
    const identity = computeSourceIdentity({ ...input.source, sourceRef: sourceRefFor(input, session) }, {
      trustedSourceRef: Boolean(session && session.hostVerified)
    })
    return provider.save(spaceId, (tx) => {
      const current = tx.getMemory(input.memoryId)
      if (!current) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId: input.memoryId })
      assertExpectedRevision(input.expectedRevision, current.revision)
      const revision = nextRevision(current.revision)
      tx.insertSource(identity)
      tx.insertSourceRef(identity)
      const inherited = {
        peopleRefs: current.peopleRefs,
        topicRefs: current.topicRefs
      }
      const refInput = {
        ...input,
        peopleRefs: input.peopleRefs === undefined ? inherited.peopleRefs : input.peopleRefs,
        topicRefs: input.topicRefs === undefined ? inherited.topicRefs : input.topicRefs
      }
      const peopleRefs = refInput.peopleRefs && refInput.peopleRefs.length ? resolvePersonRefs(spaceId, tx, refInput) : []
      const topicRefs = refInput.topicRefs && refInput.topicRefs.length ? resolveTopicRefs(spaceId, tx, refInput) : []
      const record = buildMemoryRecord({
        memoryId: current.memoryId,
        title: input.title || current.title,
        body: input.body === undefined ? current.body : input.body,
        contentType: input.contentType || current.contentType,
        retention: input.retention === undefined ? current.retention : input.retention,
        participateInAnswers: input.participateInAnswers === undefined ? current.participateInAnswers : input.participateInAnswers,
        people: peopleRefs.length ? undefined : (input.people === undefined ? current.people : input.people),
        peopleRefs,
        topics: topicRefs.length ? undefined : (input.topics === undefined ? current.topics : input.topics),
        topicRefs,
        status: current.status,
        formedAt: current.formedAt
      }, identity, revision)
      const entry = buildHistoryEntry(record, identity, input.reason || '', 'correction')
      tx.upsertCurrent(record, identity)
      tx.upsertMemoryRefs(record.memoryId, record.peopleRefs, record.topicRefs)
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

  async function queryMemories({ caller, spaceId, filters = {}, scope = 'management' } = {}) {
    if (scope === 'space-view') assertView(caller, spaceId)
    else if (scope === 'session') {
      const resolved = resolveSession(caller, spaceId)
      spaceId = resolved.spaceId
    } else assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      const rows = tx.listMemories().map((memory) => ({ memory, source: tx.getSource(memory.sourceId, memory.sourceHash) }))
      const filtered = filterMemories(rows, filters)
      return {
        items: filtered.map((row) => ({ memory: row.memory, source: row.source })),
        facets: memoryFacets(rows)
      }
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

  async function viewGetMemory(caller, spaceId, memoryId) {
    assertView(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      const memory = tx.getMemory(memoryId)
      if (!memory) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId })
      return { memory, source: tx.getSource(memory.sourceId, memory.sourceHash) }
    })
  }

  async function viewGetHistory(caller, spaceId, memoryId) {
    assertView(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      if (!tx.getMemory(memoryId)) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId })
      return tx.getHistory(memoryId)
    })
  }

  async function viewGetSource(caller, spaceId, sourceId, contentHash) {
    assertView(caller, spaceId)
    return provider.read(spaceId, (tx) => {
      const source = tx.getSource(sourceId, contentHash)
      if (!source) fail(ERROR_CODES.SOURCE_NOT_FOUND, 'source not found', { sourceId })
      return source
    })
  }

  async function sessionGetMemory(caller, memoryId, requestedSpaceId) {
    const { spaceId } = resolveSession(caller, requestedSpaceId)
    return provider.read(spaceId, (tx) => {
      const memory = tx.getMemory(memoryId)
      if (!memory) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId })
      return { memory, source: tx.getSource(memory.sourceId, memory.sourceHash) }
    })
  }

  async function sessionGetHistory(caller, memoryId, requestedSpaceId) {
    const { spaceId } = resolveSession(caller, requestedSpaceId)
    return provider.read(spaceId, (tx) => {
      if (!tx.getMemory(memoryId)) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId })
      return tx.getHistory(memoryId)
    })
  }

  async function sessionGetSource(caller, sourceId, contentHash, requestedSpaceId) {
    const { spaceId } = resolveSession(caller, requestedSpaceId)
    return provider.read(spaceId, (tx) => {
      const source = tx.getSource(sourceId, contentHash)
      if (!source) fail(ERROR_CODES.SOURCE_NOT_FOUND, 'source not found', { sourceId })
      return source
    })
  }

  async function sessionSaveMemory(caller, input) {
    const resolved = resolveSession(caller, input.spaceId)
    return saveMemory({ ...caller, trusted: true, scope: 'management', ownerId: resolved.space.ownerId }, resolved.spaceId, input, {
      session: caller.session
    })
  }

  async function sessionCorrectMemory(caller, input) {
    const resolved = resolveSession(caller, input.spaceId)
    return correctMemory({ ...caller, trusted: true, scope: 'management', ownerId: resolved.space.ownerId }, resolved.spaceId, input, {
      session: caller.session
    })
  }

  // Real binding facts for a trusted caller. Unlike resolveSession() this does
  // not require an active binding or the session scope: the memory drawer must
  // be able to show "unbound"/"none" while viewing another space or before any
  // bind. Only the trusted gate is enforced, and no filesystem path is exposed.
  // A session identity with a different createdAt yields a different sessionKey
  // and therefore reads as "none" (no fabricated stale state).
  function getSessionBindingFacts(caller) {
    if (!caller || caller.trusted !== true) {
      fail(ERROR_CODES.SESSION_UNBOUND, 'binding facts require a trusted caller')
    }
    const session = caller.session || null
    if (!session || !session.sessionId || !session.sessionCreatedAt) {
      fail(ERROR_CODES.SESSION_UNBOUND, 'server-resolved session identity missing')
    }
    const identity = sessionIdentity(session.sessionId, session.sessionCreatedAt)
    const revision = provider.getRevision()
    let active = null
    let unbound = null
    for (const space of provider.listSpaces()) {
      for (const binding of space.bindings || []) {
        if (binding.sessionKey !== identity.sessionKey) continue
        if (binding.status === 'active' && !active) {
          active = { space, binding }
        } else if (binding.status === 'unbound') {
          const at = Date.parse(binding.unboundAt || binding.boundAt || '')
          const best = unbound ? Date.parse(unbound.binding.unboundAt || unbound.binding.boundAt || '') : NaN
          if (!unbound || (Number.isFinite(at) && (!Number.isFinite(best) || at > best))) unbound = { space, binding }
        }
      }
    }
    const chosen = active || unbound
    if (!chosen) {
      return {
        status: 'none',
        spaceId: null,
        spaceName: null,
        bindingId: null,
        revision,
        boundAt: null,
        unboundAt: null,
        createdAt: null
      }
    }
    return {
      status: active ? 'active' : 'unbound',
      spaceId: chosen.space.spaceId,
      spaceName: chosen.space.displayName || null,
      bindingId: chosen.binding.bindingId || null,
      revision,
      boundAt: chosen.binding.boundAt || null,
      unboundAt: chosen.binding.unboundAt || null,
      createdAt: chosen.binding.createdAt || null
    }
  }

  function assertBindingOwner(caller) {
    assertManagement(caller)
    if (caller.canManageSpaces !== true) {
      fail(ERROR_CODES.SPACE_UNBOUND, 'binding management requires canManageSpaces')
    }
  }

  function bindSpace(caller, input) {
    assertBindingOwner(caller)
    const space = provider.getSpace(input.spaceId)
    if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId: input.spaceId })
    if (space.ownerId !== caller.ownerId) fail(ERROR_CODES.SPACE_UNBOUND, 'binding requires space ownership')
    return provider.bindSessionSpace(input)
  }

  function rebindSpace(caller, input) {
    assertBindingOwner(caller)
    return provider.rebindSessionSpace(input)
  }

  function unbindSpace(caller, input) {
    assertBindingOwner(caller)
    return provider.unbindSessionSpace(input)
  }

  function archiveSpace(caller, spaceId) {
    assertBindingOwner(caller)
    const space = provider.getSpace(spaceId)
    if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId })
    if (space.ownerId !== caller.ownerId) fail(ERROR_CODES.SPACE_UNBOUND, 'archive requires space ownership')
    return provider.archiveSpace({ ...caller, expectedRevision: inputExpectedRevision(caller) }, spaceId)
  }

  function inputExpectedRevision(caller) {
    if (!Number.isInteger(caller.expectedRevision) || caller.expectedRevision < 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'expectedRevision required for archive')
    }
    return caller.expectedRevision
  }

  function listPeople(caller, spaceId) {
    assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => tx.listPeople(spaceId))
  }

  function createPerson(caller, spaceId, input) {
    assertBound(caller, spaceId)
    return provider.createPerson(spaceId, input)
  }

  function updatePerson(caller, spaceId, input) {
    assertBound(caller, spaceId)
    return provider.updatePerson(spaceId, input)
  }

  function getPersonHistory(caller, spaceId, personId) {
    assertBound(caller, spaceId)
    return provider.getPersonHistory(spaceId, personId)
  }

  function listTopics(caller, spaceId) {
    assertBound(caller, spaceId)
    return provider.read(spaceId, (tx) => tx.listTopics(spaceId))
  }

  return Object.freeze({
    listSpaces: (caller) => {
      const all = provider.listSpaces()
      if (!caller || caller.trusted !== true) return []
      return all.filter((space) => space.ownerId === caller.ownerId
        || (Array.isArray(caller.allowedSpaces) && caller.allowedSpaces.includes(space.spaceId)))
    },
    getSpace: (spaceId) => provider.getSpace(spaceId),
    getRevision: () => provider.getRevision(),
    createSpace: (caller, ref) => {
      if (!caller || caller.trusted !== true || scopeOf(caller) !== 'management' || caller.canManageSpaces !== true) {
        fail(ERROR_CODES.SPACE_UNBOUND, 'space creation requires a trusted management identity')
      }
      return provider.createSpace(ref, { ownerId: caller.ownerId })
    },
    saveMemory, correctMemory, listMemories, queryMemories, getMemory, getHistory, getSource,
    viewQuery: (caller, spaceId, filters) => queryMemories({ caller, spaceId, filters, scope: 'space-view' }),
    viewGetMemory, viewGetHistory, viewGetSource,
    sessionQuery: (caller, filters, requestedSpaceId) => {
      const resolved = resolveSession(caller, requestedSpaceId)
      return queryMemories({ caller: { ...caller, scope: 'session', session: caller.session }, spaceId: resolved.spaceId, filters, scope: 'session' })
    },
    sessionGetMemory, sessionGetHistory, sessionGetSource,
    sessionSaveMemory, sessionCorrectMemory,
    resolveSession, getSessionBindingFacts,
    bindSpace, rebindSpace, unbindSpace, archiveSpace,
    listPeople, createPerson, updatePerson, getPersonHistory, listTopics
  })
}
