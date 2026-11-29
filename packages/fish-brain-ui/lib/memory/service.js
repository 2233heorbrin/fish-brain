// Memory service: binds pure core rules to the SQLite provider and enforces
// the space scope on every operation. No HTTP / DSH dependency here.
// The host adapter passes a trusted caller context; spaceId is only a target.
import {
  ERROR_CODES, fail, computeSourceIdentity, sourceIdempotency, assertExpectedRevision,
  nextRevision, buildMemoryRecord, buildHistoryEntry, filterMemories, memoryFacets,
  normalizeScope, normalizeTopics, normalizePersonRefs, normalizeSourceRef,
  assertSpaceWritable, sessionIdentity, sha256Hex, MemoryCoreError
} from './core.js'
import {
  planBatch, validateRefinement, buildCandidates, DISTILL_LIMITS
} from './distill.js'

// Optional adapters are injected by the trusted host adapter, never by a
// browser request. sourceAdapter.readEvents({sessionId, sessionCreatedAt,
// sinceSeq, signal}) -> {events}|events[]. modelAdapter.refine({items,
// existingContext, signal}) -> {candidates}. Both may be async.
export async function createMemoryService(provider, options = {}) {
  if (!provider) fail(ERROR_CODES.INVALID_ARGUMENT, 'provider required')
  const sourceAdapter = options.sourceAdapter || null
  const modelAdapter = options.modelAdapter || null
  // Faults are last-known diagnostics, kept in-process (not persisted): a
  // failed batch never advances the cursor, so a later successful run repairs.
  const distillFaults = new Map()

  function faultKey(spaceId, sessionKey) {
    return `${spaceId}\u0000${sessionKey}`
  }

  function recordFault(spaceId, sessionKey, error) {
    const entry = {
      code: error && error.code ? error.code : ERROR_CODES.DISTILL_MODEL_FAILED,
      message: error && error.message ? error.message : String(error),
      at: new Date().toISOString()
    }
    distillFaults.set(faultKey(spaceId, sessionKey), entry)
  }

  function clearFault(spaceId, sessionKey) {
    distillFaults.delete(faultKey(spaceId, sessionKey))
  }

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

  // Explicit management gate for data-root schema operations. A space-view or
  // session caller may be routed to the management URL by the host resolver, so
  // the route must re-check the real caller contract instead of assuming the
  // connection owner gate is enough.
  function assertManagementScope(caller) {
    assertManagement(caller)
    return true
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

  // Toggle answer participation without changing the memory's source identity
  // or body. This is a real revision write (history operation
  // "participation") so the change is auditable and the next recall query sees
  // it immediately.
  async function setParticipation(caller, spaceId, input, options = {}) {
    let targetSpaceId = spaceId
    if (options.session) {
      const resolved = resolveSession(caller, targetSpaceId)
      targetSpaceId = resolved.spaceId
    } else {
      // Participation is a real write: a space-view read grant must never be
      // accepted here, even when allowedSpaces contains the target.
      assertManagement(caller)
      assertBound(caller, targetSpaceId)
    }
    if (!input || !input.memoryId) fail(ERROR_CODES.INVALID_ARGUMENT, 'memoryId required')
    if (typeof input.participateInAnswers !== 'boolean') {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'participateInAnswers must be a boolean')
    }
    return provider.save(targetSpaceId, (tx) => {
      const current = tx.getMemory(input.memoryId)
      if (!current) fail(ERROR_CODES.MEMORY_NOT_FOUND, 'memory not found', { memoryId: input.memoryId })
      assertExpectedRevision(input.expectedRevision, current.revision)
      const source = tx.getSource(current.sourceId, current.sourceHash)
      const sourceRef = source ? source.sourceRef : null
      const parseArray = (value) => {
        try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
      }
      const people = Array.isArray(current.people) ? current.people : parseArray(current.people)
      const topics = Array.isArray(current.topics) ? current.topics : parseArray(current.topics)
      const revision = nextRevision(current.revision)
      const record = {
        ...current,
        revision,
        people,
        topics,
        peopleRefs: people.map((displayName) => ({ displayName })),
        topicRefs: topics.map((label) => ({ label })),
        participateInAnswers: input.participateInAnswers,
        updatedAt: new Date().toISOString()
      }
      const entry = buildHistoryEntry(
        record,
        source ? { ...source, sourceRef } : { sourceId: current.sourceId, contentHash: current.sourceHash, text: current.body, sourceRef },
        input.reason || (input.participateInAnswers ? '参与回答' : '停止参与回答'),
        'participation'
      )
      tx.upsertCurrent(record, { contentHash: current.sourceHash, sourceRef })
      tx.insertHistory(entry)
      return { status: 'updated', memory: record, previousRevision: current.revision }
    })
  }

  async function sessionSetParticipation(caller, input) {
    return setParticipation(caller, input && input.spaceId, input, { session: caller && caller.session })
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

  // ---- incremental distill -------------------------------------------------
  // The target space and the source session are fixed once, at the start of a
  // batch. Async model results are written ONLY into this captured spaceId;
  // a rebinding that happens mid-flight never redirects a batch.
  function assertDistillWritable(caller, spaceId) {
    if (scopeOf(caller) === 'space-view') {
      fail(ERROR_CODES.SPACE_VIEW_READONLY, 'space-view is read-only for distill', { spaceId })
    }
    return assertBound(caller, spaceId)
  }

  async function assertDistillCapability(spaceId) {
    if (typeof provider.distillAvailable === 'function' && !(await provider.distillAvailable(spaceId))) {
      fail(ERROR_CODES.CAPABILITY_DISABLED, 'distill schema is not installed for this space', { spaceId })
    }
  }

  function distillReaderScope(caller, spaceId) {
    // management/view/session can read candidates, but only within a space the
    // caller is actually bound to. session scope is pinned to its own binding.
    if (scopeOf(caller) === 'space-view') {
      assertView(caller, spaceId)
      return spaceId
    }
    if (scopeOf(caller) === 'session') {
      const resolved = resolveSession(caller, spaceId)
      return resolved.spaceId
    }
    assertBound(caller, spaceId)
    return spaceId
  }

  function distillerAdapters() {
    if (!sourceAdapter || !modelAdapter) {
      fail(ERROR_CODES.CAPABILITY_DISABLED, 'distill requires an injected sourceAdapter and modelAdapter')
    }
    return { sourceAdapter, modelAdapter }
  }

  // Record the activation boundary for a session. This is deliberately not a
  // successful distill: it only says "events before startSeq are history that
  // must not be scanned". A later distillRun still needs a real model batch; if
  // it fails or is cancelled, nextSeq stays at startSeq.
  async function distillEnsureStart(caller, spaceId, input = {}) {
    assertDistillWritable(caller, spaceId)
    await assertDistillCapability(spaceId)
    if (!input || !input.sessionId || !input.sessionCreatedAt) {
      fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'sessionId and sessionCreatedAt are required')
    }
    if (!Number.isSafeInteger(input.startSeq) || input.startSeq < 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'startSeq must be a non-negative safe integer')
    }
    const targetSpaceId = spaceId
    const identity = sessionIdentity(input.sessionId, input.sessionCreatedAt)
    const result = await provider.ensureDistillStart(
      targetSpaceId, identity.sessionKey, input.startSeq, input.source || 'auto'
    )
    return {
      status: result.inserted ? 'recorded' : 'exists',
      sessionKey: identity.sessionKey,
      startSeq: result.progress ? result.progress.startSeq : input.startSeq,
      nextSeq: result.progress ? result.progress.nextSeq : input.startSeq,
      progress: result.progress
    }
  }

  // Record one live event's eligibility interval. The auto-trigger calls this
  // for both fish and excluded (standard/Worker) stretches so a later fish run
  // can filter out the gap that happened while the same session was not fish.
  async function distillObserveEvent(caller, spaceId, input = {}) {
    assertDistillWritable(caller, spaceId)
    await assertDistillCapability(spaceId)
    if (!input || !input.sessionId || !input.sessionCreatedAt) {
      fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'sessionId and sessionCreatedAt are required')
    }
    if (!Number.isSafeInteger(input.seq) || input.seq < 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'seq must be a non-negative safe integer')
    }
    const identity = sessionIdentity(input.sessionId, input.sessionCreatedAt)
    const result = await provider.recordDistillInterval(
      spaceId, identity.sessionKey, input.seq, input.eligible === true, input.reason || ''
    )
    return {
      status: result.recorded ? 'recorded' : 'ignored',
      sessionKey: identity.sessionKey,
      seq: input.seq,
      eligible: input.eligible === true,
      progress: result.progress
    }
  }

  async function distillRun(caller, spaceId, input = {}, signal) {
    assertDistillWritable(caller, spaceId)
    await assertDistillCapability(spaceId)
    const adapters = distillerAdapters()
    if (!input || !input.sessionId || !input.sessionCreatedAt) {
      fail(ERROR_CODES.DISTILL_SOURCE_INVALID, 'sessionId and sessionCreatedAt are required')
    }
    // Validate the session identity shape. The actual event truth (preset,
    // role, seq, messageId) comes from the injected, host-resolved sourceAdapter.
    const identity = sessionIdentity(input.sessionId, input.sessionCreatedAt)
    const targetSpaceId = spaceId // fixed for the whole batch, including async result

    if (signal && signal.aborted) {
      fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled before start')
    }

    const progress = await provider.getProgress(targetSpaceId, identity.sessionKey)
    if (!progress) {
      // No activation boundary and no successful cursor. Never fall back to 0:
      // that would send the session's entire pre-activation history to a model.
      fail(ERROR_CODES.DISTILL_START_REQUIRED,
        'no distill start boundary or successful progress exists for this session; initialize a start position before running',
        { spaceId: targetSpaceId, sessionKey: identity.sessionKey })
    }
    const sinceSeq = Math.max(
      Number.isSafeInteger(progress.nextSeq) ? progress.nextSeq : 0,
      Number.isSafeInteger(progress.startSeq) ? progress.startSeq : 0
    )
    let rawEvents
    try {
      rawEvents = await adapters.sourceAdapter.readEvents({
        spaceId: targetSpaceId,
        sessionId: identity.sessionId,
        sessionCreatedAt: identity.sessionCreatedAt,
        sessionKey: identity.sessionKey,
        sinceSeq,
        signal
      })
    } catch (error) {
      recordFault(targetSpaceId, identity.sessionKey, error)
      if (error && error.code === ERROR_CODES.DISTILL_SOURCE_INVALID) throw error
      fail(ERROR_CODES.DISTILL_SOURCE_INVALID,
        'sourceAdapter failed to resolve verified session events',
        { message: error && error.message ? error.message : String(error) })
    }
    if (signal && signal.aborted) {
      fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled after source read')
    }
    const events = Array.isArray(rawEvents) ? rawEvents
      : (rawEvents && Array.isArray(rawEvents.events) ? rawEvents.events : [])
    const eligibleIntervals = Array.isArray(progress.intervals)
      ? progress.intervals.filter((interval) => interval && interval.kind === 'eligible')
      : []

    // When the live trigger has recorded identity intervals, only events inside
    // an eligible fish interval may enter a batch. A standard/Worker/unbound
    // stretch in the same session is a hard gap, not "unprocessed history".
    const eligibleEvents = eligibleIntervals.length
      ? events.filter((event) => eligibleIntervals.some((interval) =>
          event.seq >= interval.startSeq && event.seq <= interval.endSeq))
      : events
    const batch = planBatch({
      events: eligibleEvents,
      sinceSeq,
      spaceId: targetSpaceId,
      sessionKey: identity.sessionKey,
      sessionId: identity.sessionId,
      sessionCreatedAt: identity.sessionCreatedAt
    })

    // No new events: an explicit no-op result. The cursor stays where it is
    // (batch.nextSeq === sinceSeq), and no candidate is written.
    if (batch.consumed === 0) {
      clearFault(targetSpaceId, identity.sessionKey)
      return {
        status: 'no-op', inserted: 0, skipped: 0,
        nextSeq: sinceSeq, candidates: [],
        hasMore: false, remaining: 0, remainingItems: 0
      }
    }

    let result
    try {
      result = await adapters.modelAdapter.refine({
        items: batch.items.map((item) => ({ ...item })),
        existingContext: await provider.listCandidates(targetSpaceId),
        signal
      })
    } catch (error) {
      recordFault(targetSpaceId, identity.sessionKey, error)
      if (error instanceof MemoryCoreError && error.code === ERROR_CODES.DISTILL_CANCELLED) throw error
      fail(ERROR_CODES.DISTILL_MODEL_FAILED,
        'modelAdapter failed',
        { message: error && error.message ? error.message : String(error) })
    }
    if (signal && signal.aborted) {
      fail(ERROR_CODES.DISTILL_CANCELLED, 'distill cancelled after model refine')
    }

    let validated
    try {
      validated = validateRefinement({ result, items: batch.items, batch })
    } catch (error) {
      recordFault(targetSpaceId, identity.sessionKey, error)
      throw error
    }
    const candidates = buildCandidates({ validated, batch })

    // Persist candidates and advance the cursor in ONE transaction. A failure
    // here rolls back both: no partial candidate, no advanced cursor.
    const inserted = await provider.save(targetSpaceId, (tx) => {
      let count = 0
      for (const candidate of candidates) {
        if (tx.insertCandidate(candidate) > 0) count += 1
      }
      tx.advanceProgress(identity.sessionKey, batch.nextSeq, targetSpaceId)
      return count
    })
    clearFault(targetSpaceId, identity.sessionKey)
    return {
      status: 'ok',
      inserted,
      skipped: batch.skipped.length,
      nextSeq: batch.nextSeq,
      candidates: candidates.map((candidate) => candidate.candidateId),
      // The caller/auto-trigger can immediately continue the remaining
      // eligible messages even when no new session event arrives.
      hasMore: Boolean(batch.hasMore),
      remaining: batch.remaining,
      remainingItems: batch.remainingItems
    }
  }

  async function distillList(caller, spaceId, status) {
    const target = distillReaderScope(caller, spaceId)
    await assertDistillCapability(target)
    if (status !== undefined && status !== null && status !== '' && !['pending', 'confirmed', 'rejected'].includes(status)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'invalid candidate status', { status })
    }
    return provider.listCandidates(target, status || undefined)
  }

  async function distillConfirm(caller, spaceId, input = {}) {
    assertDistillWritable(caller, spaceId)
    await assertDistillCapability(spaceId)
    if (!input || !input.candidateId) fail(ERROR_CODES.INVALID_ARGUMENT, 'candidateId required')
    const candidate = await provider.getCandidate(spaceId, input.candidateId)
    if (!candidate || candidate.spaceId !== spaceId) {
      fail(ERROR_CODES.CANDIDATE_NOT_FOUND, 'candidate not found in this space', { candidateId: input.candidateId })
    }
    if (candidate.status === 'rejected') {
      fail(ERROR_CODES.CANDIDATE_CONFLICT, 'a rejected candidate cannot be confirmed', { candidateId: candidate.candidateId })
    }
    if (candidate.status === 'confirmed' && candidate.confirmedMemoryId) {
      return { status: 'idempotent', memoryId: candidate.confirmedMemoryId, candidate }
    }

    const edits = input.edits && typeof input.edits === 'object' ? input.edits : {}
    const title = edits.title !== undefined ? edits.title : candidate.title
    const body = edits.body !== undefined ? edits.body : candidate.body
    if (!title || !body) fail(ERROR_CODES.INVALID_ARGUMENT, 'confirmed candidate needs a title and body')

    // The source kind describes how the FINAL body was formed, not just what
    // the model claimed at candidate time. A user-stated candidate stays
    // user_stated only while the confirmed body is still the verbatim user
    // text and the stored excerpt covers the whole message. Any edit that
    // rephrases/summarises it is downgraded to system_extracted; an inference
    // is never upgraded by confirmation. The original candidate row keeps its
    // original originType and the memory history keeps the confirmation reason.
    const sourceRef = candidate.sourceRef || {}
    const excerpt = typeof sourceRef.excerpt === 'string' ? sourceRef.excerpt : ''
    const excerptLengthKnown = Number.isSafeInteger(sourceRef.textLength)
    const excerptTruncated = sourceRef.excerptTruncated === true ||
      (excerptLengthKnown && sourceRef.textLength > excerpt.length)
    let finalSourceKind = candidate.originType
    let originNote = null
    if (finalSourceKind === 'user_stated') {
      const verbatim = sourceRef.role === 'user' && !excerptTruncated && String(body).trim() === excerpt.trim()
      if (!verbatim) {
        finalSourceKind = 'system_extracted'
        originNote = 'ORIGIN_NOT_VERBATIM: confirmed body is not the verbatim user text'
      }
    }
    const baseReason = input.reason || 'confirmed from distill candidate'
    const reason = originNote ? `${baseReason}; ${originNote}` : baseReason

    // Reuse the formal memory write path: a confirmed candidate becomes a real
    // memory with its verified sourceRef and a history entry. The source is
    // keyed by the real messageId + namespace so a repeat confirm is idempotent.
    const saved = await saveMemory(caller, spaceId, {
      title,
      body,
      contentType: 'distill-candidate',
      reason,
      source: {
        kind: finalSourceKind,
        text: body,
        sourceNamespace: 'distill',
        externalMessageId: candidate.messageId,
        sourceRef: candidate.sourceRef
      }
    }, {
      session: { hostVerified: true, verifiedSourceRef: candidate.sourceRef }
    })
    let finalCandidate
    try {
      finalCandidate = await provider.setCandidateStatus(
        spaceId, candidate.candidateId, 'confirmed', saved.memory.memoryId, candidate.revision
      )
    } catch (error) {
      // A concurrent confirm may have already flipped the row. The memory
      // write itself is idempotent; report idempotent if the row now says so.
      const latest = await provider.getCandidate(spaceId, candidate.candidateId)
      if (latest && latest.status === 'confirmed' && latest.confirmedMemoryId) {
        return { status: 'idempotent', memoryId: latest.confirmedMemoryId, candidate: latest }
      }
      throw error
    }
    return {
      status: saved.status === 'idempotent' ? 'idempotent' : 'confirmed',
      memoryId: saved.memory.memoryId,
      candidate: finalCandidate,
      sourceKind: saved.memory.sourceKind,
      originAdjusted: finalSourceKind !== candidate.originType
    }
  }

  async function distillReject(caller, spaceId, input = {}) {
    assertDistillWritable(caller, spaceId)
    await assertDistillCapability(spaceId)
    if (!input || !input.candidateId) fail(ERROR_CODES.INVALID_ARGUMENT, 'candidateId required')
    const candidate = await provider.getCandidate(spaceId, input.candidateId)
    if (!candidate || candidate.spaceId !== spaceId) {
      fail(ERROR_CODES.CANDIDATE_NOT_FOUND, 'candidate not found in this space', { candidateId: input.candidateId })
    }
    if (candidate.status === 'confirmed') {
      fail(ERROR_CODES.CANDIDATE_CONFLICT, 'a confirmed candidate cannot be rejected', { candidateId: candidate.candidateId })
    }
    if (candidate.status === 'rejected') return { status: 'idempotent', candidate }
    const updated = await provider.setCandidateStatus(spaceId, candidate.candidateId, 'rejected', null, candidate.revision)
    return { status: 'rejected', candidate: updated }
  }

  async function distillStatus(caller, spaceId, sessionId, sessionCreatedAt) {
    const target = distillReaderScope(caller, spaceId)
    await assertDistillCapability(target)
    let sessionKey = null
    if (sessionId && sessionCreatedAt) sessionKey = sessionIdentity(sessionId, sessionCreatedAt).sessionKey
    const progress = sessionKey ? await provider.getProgress(target, sessionKey) : null
    return {
      available: true,
      adapters: { source: Boolean(sourceAdapter), model: Boolean(modelAdapter) },
      progress,
      start: progress ? {
        startSeq: progress.startSeq,
        initializedAt: progress.startInitializedAt,
        source: progress.startSource
      } : null,
      boundaryOnly: Boolean(progress && progress.nextSeq === progress.startSeq),
      fault: sessionKey ? distillFaults.get(faultKey(target, sessionKey)) || null : null
    }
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
    saveMemory, correctMemory, setParticipation, sessionSetParticipation, listMemories, queryMemories, getMemory, getHistory, getSource,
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
    listPeople, createPerson, updatePerson, getPersonHistory, listTopics,
    assertManagementScope,
    distillRun, distillEnsureStart, distillObserveEvent, distillList, distillConfirm, distillReject, distillStatus
  })
}
