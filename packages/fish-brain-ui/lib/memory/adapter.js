// Host adapter: HTTP routes + trust boundary for the built-in memory core.
// Contract:
//  - spaceId/sessionId in body/URL/header is ONLY a target identifier, never authority.
//  - Trusted caller (allowedSpaces, role, scope, session) is resolved by the host.
//    Browser identity fields in body/URL/header never grant authority.
//  - management: v0.0.1 owner path, explicit spaceId, read/write.
//  - space-view: read only; write routes fail explicitly.
//  - session: spaceId comes from a server-resolved session binding. A requested
//    sessionId only selects among host-listed sessions; it never grants access.
//  - The feature is OFF by default. When disabled, no provider is opened and
//    node:sqlite is never imported.
import { ERROR_CODES, fail, MemoryCoreError, normalizeScope } from './core.js'
import { createProvider, getProviderCapabilities, runProviderUpgrade } from './provider-factory.js'
import { createMemoryService } from './service.js'
import { createHostSessionQuerySourceAdapter, createHostLlmModelAdapter, installDistillAutoTrigger } from './distill-host.js'

const ROUTE = '/api/fish-brain/memory'

const CAP_DISABLED = Object.freeze({
  enabled: false,
  code: ERROR_CODES.CAPABILITY_DISABLED,
  contract: 'built-in-local-memory',
  reason: 'memory core is not enabled for this installation'
})

function jsonResponse(request, value, status = 200) {
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(value), {
    status: request.method === 'HEAD' ? 200 : status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
  })
}

function errorResponse(request, error) {
  const code = error instanceof MemoryCoreError ? error.code : ERROR_CODES.INVALID_ARGUMENT
  const body = { ok: false, code, message: String(error?.message ?? error) }
  if (error?.detail !== undefined) body.detail = error.detail
  return jsonResponse(request, body, 400)
}

function registerRoute(ctx, path, methods, fetch) {
  ctx.effect(() => ctx.connection.fetch.register({ path, methods, requestBody: 'buffered', fetch }))
}

async function readJson(request) {
  if (request.method === 'GET' || request.method === 'HEAD') return {}
  const text = await request.text()
  if (!text) return {}
  try { return JSON.parse(text) } catch { fail(ERROR_CODES.INVALID_ARGUMENT, 'invalid JSON body') }
}

function scopeOf(caller) {
  return caller && caller.scope ? normalizeScope(caller.scope) : 'management'
}

function defaultScopeFor(suffix) {
  if (String(suffix).startsWith('/session/')) return 'session'
  if (String(suffix).startsWith('/view/')) return 'space-view'
  return 'management'
}

// Default (no config): trust the HOST's native owner admission. Every exact
// Fetch route receives the request only after the connection plugin enforced
// Host/Origin fence + signed credential + owner principal. Browser identity
// fields in body/URL/header are discarded. The route itself supplies the scope:
// session/view work even in a stock install, without a custom resolver.
const HOST_OWNER_CALLER = Object.freeze({
  trusted: true,
  role: 'owner',
  ownerId: 'owner',
  canManageSpaces: true,
  allowedSpaces: Object.freeze([])
})

async function trustedCaller(config, request, suffix) {
  const routeDefault = defaultScopeFor(suffix)
  if (typeof config.resolveTrustedCaller === 'function') {
    const caller = await config.resolveTrustedCaller(request)
    if (caller && caller.trusted === true) {
      const explicit = caller.scope ? normalizeScope(caller.scope) : null
      // Explicit scope may narrow management routes; it may never widen a
      // session or view route into management.
      const allowed = routeDefault === 'management'
        ? ['management', 'space-view', 'session']
        : [routeDefault]
      const scope = explicit && allowed.includes(explicit) ? explicit : routeDefault
      return {
        trusted: true,
        role: caller.role || 'owner',
        ownerId: caller.ownerId || 'owner',
        scope,
        canManageSpaces: caller.canManageSpaces === true && scope === 'management',
        allowedSpaces: Array.isArray(caller.allowedSpaces) ? caller.allowedSpaces : [],
        session: caller.session || null
      }
    }
    return { trusted: false, allowedSpaces: [], role: 'untrusted', ownerId: null, scope: routeDefault, canManageSpaces: false, session: null }
  }
  return { ...HOST_OWNER_CALLER, scope: routeDefault, session: null }
}

// Live accessor: the host may inject sessionQuery after apply(), replace it on
// Fiber restart, or withdraw it. Never cache the service value itself.
//
// Each optional service is declared through its OWN inject fiber. A real Cordis
// child context only declares the names in that inject list: reading any other
// property goes through the proxy and throws `cannot get property "..." without
// inject`. Therefore the two contexts must be kept separate and a getter must
// only ever read the property that its own child context declared. Reading
// remoteAccess off the sessionQuery child context (or the other way round) is
// exactly the bug this replaces.
function sessionQueryFromContext(ctx, config) {
  const disposers = []
  if (config.sessionQuery) {
    return {
      service: config.sessionQuery,
      remoteAccess: config.remoteAccess || null,
      dispose: () => {}
    }
  }
  let queryCtx = null
  let accessCtx = null
  if (typeof ctx.inject === 'function') {
    const queryFiber = ctx.inject(['sessionQuery'], (childCtx) => { queryCtx = childCtx })
    if (queryFiber && typeof queryFiber.dispose === 'function') disposers.push(() => queryFiber.dispose())
    const accessFiber = ctx.inject(['remoteAccess'], (childCtx) => { accessCtx = childCtx })
    if (accessFiber && typeof accessFiber.dispose === 'function') disposers.push(() => accessFiber.dispose())
  }
  // ctx.get(name) is the safe accessor: it reads the store without the inject
  // requirement and returns undefined when the provider is absent or inactive.
  // Prefer it. The declared child context is a fallback for runtimes where the
  // parent get is unavailable; each getter reads only the property that its own
  // context declared. Any absence or throw degrades to null so a missing
  // remoteAccess can never break /capabilities, management reads or writes.
  const safeGet = (name, declaredCtx) => {
    if (typeof ctx.get === 'function') {
      try { const value = ctx.get(name); if (value) return value } catch {}
    }
    if (declaredCtx) {
      try { const value = declaredCtx[name]; if (value) return value } catch {}
    }
    return null
  }
  return {
    get service() { return safeGet('sessionQuery', queryCtx) },
    get remoteAccess() { return config.remoteAccess || safeGet('remoteAccess', accessCtx) },
    dispose: () => disposers.forEach((fn) => { try { fn() } catch {} })
  }
}

// rc.5 SessionHeader.createdAt is a non-negative safe-integer Unix epoch in
// milliseconds (see @deepseek-ai/dsh-session types). Memory identity and the
// storage schema speak ISO strings, so normalize ONLY at this host boundary.
// A valid millisecond number becomes its exact ISO instant; 0 is a legitimate
// epoch value and must not be dropped by truthiness. A genuine ISO string is
// preserved verbatim so existing sessionKeys/bindings stay stable. Anything
// else (NaN, Infinity, negatives, out-of-Date-range numbers, numeric strings,
// non-ISO strings, null/undefined) yields null and cannot form a trusted
// session identity. core.sessionIdentity stays strict.
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function normalizeHostTime(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return null
    return date.toISOString()
  }
  if (typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value))) {
    return value
  }
  return null
}

function sessionRecordIdentity(record) {
  if (!record) return null
  const header = record.header || record.session || record
  const sessionId = header.id || header.sessionId || record.sessionId
  // Prefer the authoritative header value; only fall back when it is absent.
  // Do not let an invalid header value be masked by a record-level fallback.
  const rawCreatedAt = header.createdAt !== undefined && header.createdAt !== null
    ? header.createdAt
    : record.createdAt
  const sessionCreatedAt = normalizeHostTime(rawCreatedAt)
  if (!sessionId || sessionCreatedAt === null) return null
  return {
    sessionId: String(sessionId),
    sessionCreatedAt,
    cwd: header.cwd || null,
    parentSession: header.parentSession || null,
    delegationDepth: header.delegationDepth ?? 0,
    isSeeded: Boolean(header.isSeeded),
    raw: record
  }
}

function isArchivedRecord(record, identity) {
  const header = record?.header || record?.session || record || {}
  return Boolean(record?.archivedAt || header.archivedAt || header.status === 'archived'
    || record?.status === 'archived' || record?.formatStatus === 'archived')
}

function isOrdinaryRecord(record, identity) {
  if (!identity) return false
  if (identity.isSeeded) return false
  if (Number(identity.delegationDepth ?? 0) !== 0) return false
  if (isArchivedRecord(record, identity)) return false
  return true
}

function sessionAllowed(remoteAccess, identity) {
  if (!remoteAccess || typeof remoteAccess.allows !== 'function') return true
  return Boolean(identity && remoteAccess.allows({ kind: 'session', id: identity.sessionId }))
}

async function resolveSessionCaller(config, caller, request, binding) {
  if (scopeOf(caller) !== 'session') return caller
  if (caller.session) return caller
  const resolver = config.resolveSessionContext
  if (typeof resolver === 'function') {
    const found = sessionRecordIdentity(await resolver(request))
    if (!found || !isOrdinaryRecord(found.raw, found)) fail(ERROR_CODES.SESSION_UNBOUND, 'host session context unavailable')
    return { ...caller, session: found }
  }
  if (!binding.service || typeof binding.service.listSessions !== 'function') {
    fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'sessionQuery service unavailable')
  }
  try {
    const records = await binding.service.listSessions()
    const allowed = records.filter((record) => {
      const identity = sessionRecordIdentity(record)
      return isOrdinaryRecord(record, identity) && sessionAllowed(binding.remoteAccess, identity)
    })
    const requested = request.headers.get('x-dsh-session-id') || new URL(request.url).searchParams.get('sessionId')
    const chosen = requested ? allowed.find((record) => sessionRecordIdentity(record)?.sessionId === requested) : null
    if (!chosen) fail(ERROR_CODES.SESSION_UNBOUND, 'no host-authorized session selected')
    return { ...caller, session: sessionRecordIdentity(chosen) }
  } finally {
    // binding.dispose belongs to apply() lifetime; never dispose per request.
  }
}

async function assertBindTarget(binding, input) {
  if (!binding.service || typeof binding.service.listSessions !== 'function') {
    fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'sessionQuery service unavailable')
  }
  const records = await binding.service.listSessions()
  const chosen = records.find((record) => sessionRecordIdentity(record)?.sessionId === input.sessionId)
  if (!chosen) fail(ERROR_CODES.SESSION_NOT_FOUND, 'session does not exist in host sessionQuery', { sessionId: input.sessionId })
  const identity = sessionRecordIdentity(chosen)
  if (!isOrdinaryRecord(chosen, identity)) {
    fail(ERROR_CODES.SESSION_NOT_FOUND, 'session is seeded, archived or delegated', { sessionId: input.sessionId })
  }
  if (input.sessionCreatedAt && input.sessionCreatedAt !== identity.sessionCreatedAt) {
    fail(ERROR_CODES.SESSION_NOT_FOUND, 'session createdAt does not match host record', {
      sessionId: input.sessionId,
      expectedCreatedAt: input.sessionCreatedAt,
      actualCreatedAt: identity.sessionCreatedAt
    })
  }
  if (!sessionAllowed(binding.remoteAccess, identity)) {
    fail(ERROR_CODES.SESSION_NOT_FOUND, 'host remoteAccess denies this session', { sessionId: input.sessionId })
  }
  return identity
}

function eventContentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (!block) return ''
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      if (typeof block.text === 'string' && block.type !== 'thinking' && block.type !== 'reasoning') return block.text
      return ''
    }).filter(Boolean).join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (typeof content.content === 'string') return content.content
  }
  return ''
}

function eventEvidence(event) {
  const data = event && event.data && typeof event.data === 'object' ? event.data : {}
  const message = data.message && typeof data.message === 'object' ? data.message : {}
  const type = String(event?.type || '')
  const text = eventContentText(message.content ?? data.content ?? event?.content)
  const messageId = message.id ?? data.messageId ?? data.id ?? event?.messageId ?? null
  const role = message.role ?? data.role ?? event?.role
    ?? (type.startsWith('user/') ? 'user' : type.startsWith('assistant/') ? 'assistant' : null)
  return {
    seq: event?.seq ?? event?.eventSeq ?? null,
    messageId: messageId == null ? null : String(messageId),
    role: role == null ? null : String(role),
    text,
    time: event?.time ?? event?.eventTime ?? null
  }
}

// Only normalize newline encodings (CRLF/CR -> LF). Whitespace, including
// spaces between words, is semantic: stripping it would verify "a b" against
// "ab". Host excerpts must match the real message text strictly.
function normalizedText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n')
}

async function verifySessionSource(config, binding, session, sourceRef, claimedText) {
  if (!sourceRef || sourceRef.verification !== 'host') return null
  if (!session) fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'host source claim without a resolved session')

  if (sourceRef.sessionId && sourceRef.sessionId !== session.sessionId) {
    fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'sourceRef.sessionId does not match the host session')
  }
  if (sourceRef.sessionCreatedAt && sourceRef.sessionCreatedAt !== session.sessionCreatedAt) {
    fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'sourceRef.sessionCreatedAt does not match the host session')
  }

  // Custom hook may add checks, but never replaces the mandatory structural checks.
  if (typeof config.verifySessionSource === 'function') {
    const extra = await config.verifySessionSource({ session, sourceRef, claimedText })
    if (!extra) fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'custom host source verifier rejected the reference')
  }

  if (!binding.service || typeof binding.service.readSession !== 'function') {
    fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'sessionQuery service unavailable for host source verification')
  }
  const snapshot = await binding.service.readSession(session.sessionId)
  const snapshotIdentity = sessionRecordIdentity(snapshot?.session)
  if (!snapshotIdentity || snapshotIdentity.sessionId !== session.sessionId
      || snapshotIdentity.sessionCreatedAt !== session.sessionCreatedAt) {
    fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'session snapshot does not match the host session')
  }

  const seq = typeof sourceRef.eventSeq === 'string' && /^\d+$/.test(sourceRef.eventSeq.trim())
    ? Number(sourceRef.eventSeq.trim()) : sourceRef.eventSeq
  if (!Number.isSafeInteger(seq)) fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'host sourceRef requires a valid eventSeq')
  const events = Array.isArray(snapshot.events) ? snapshot.events : []
  const found = events.find((event) => (event?.seq ?? event?.eventSeq) === seq)
  if (!found) fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'eventSeq not found in host session', { eventSeq: seq })

  const evidence = eventEvidence(found)
  if (!evidence.messageId || !sourceRef.messageId || evidence.messageId !== String(sourceRef.messageId)) {
    fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'messageId does not match the host event', { eventSeq: seq })
  }
  if (!evidence.role || !sourceRef.role || evidence.role !== String(sourceRef.role)) {
    fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'role does not match the host event', { eventSeq: seq })
  }
  const excerpt = normalizedText(claimedText)
  if (!excerpt || !normalizedText(evidence.text).includes(excerpt)) {
    fail(ERROR_CODES.SOURCE_VERIFICATION_FAILED, 'claimed text is not an exact excerpt of the host event', { eventSeq: seq })
  }
  // Build the verified reference from server-held evidence only. Never spread
  // the browser-supplied sourceRef: its eventTime/capturedAt/verifiedAt are
  // unverified claims. The event time is the real time of the host message;
  // a browser claim is retained separately as claimedEventTime. Server-side
  // timestamps (capturedAt/verifiedAt) are added by normalizeSourceRef.
  return {
    verification: 'host',
    sessionId: session.sessionId,
    sessionCreatedAt: session.sessionCreatedAt,
    eventSeq: seq,
    messageId: evidence.messageId,
    role: evidence.role,
    eventTime: evidence.time ?? null,
    claimedEventTime: sourceRef.eventTime ? String(sourceRef.eventTime) : null
  }
}

function sessionCallerForSave(caller, verified) {
  return {
    ...caller,
    session: verified
      ? { ...caller.session, verifiedSourceRef: verified, hostVerified: true }
      : caller.session
  }
}

// Synchronous registration; provider/service initialization is deferred into a
// promise resolved on first data request. This keeps apply() synchronous and
// never touches node:sqlite when the feature is disabled.
export function applyMemoryApi(ctx, config = {}) {
  const enabled = config.enabled === true
  let provider = null
  let servicePromise = null
  let autoTrigger = null
  const sessionBinding = sessionQueryFromContext(ctx, config)
  // Native host wiring is created lazily/defensively: a stock DSH may not have
  // every optional service, and an explicit injected adapter always wins.
  let hostSourceAdapter = null
  let hostModelAdapter = null
  if (enabled) {
    try {
      hostSourceAdapter = createHostSessionQuerySourceAdapter({ ctx, getProvider: () => provider })
    } catch { hostSourceAdapter = null }
    try {
      hostModelAdapter = createHostLlmModelAdapter({ ctx })
    } catch { hostModelAdapter = null }
  }
  ctx.effect(() => () => {
    sessionBinding.dispose()
    if (autoTrigger) autoTrigger.dispose()
    if (provider) provider.close()
  })

  function distillAdapterInfo() {
    const sourceAdapter = config.sourceAdapter || hostSourceAdapter || null
    const modelAdapter = config.modelAdapter || hostModelAdapter || null
    return {
      sourceAdapter,
      modelAdapter,
      sourceMode: config.sourceAdapter ? 'injected' : (hostSourceAdapter ? 'host-sessionQuery' : 'none'),
      modelMode: config.modelAdapter ? 'injected' : (hostModelAdapter ? 'host-llm' : 'none')
    }
  }

  function getService() {
    if (!enabled) return Promise.reject(new MemoryCoreError(ERROR_CODES.CAPABILITY_DISABLED, 'memory disabled'))
    if (!servicePromise) {
      // sourceAdapter/modelAdapter are injected by the trusted host only. They
      // are never read from the browser request. Without an explicit injection
      // the native host adapters above are used (real sessionQuery + llm.stream).
      const info = distillAdapterInfo()
      const distillAdapters = { sourceAdapter: info.sourceAdapter, modelAdapter: info.modelAdapter }
      // Provider creation goes through the single factory registry. No config
      // means the built-in default backend; an unknown backend id is rejected
      // explicitly by the factory (no silent fallback, no raw sqlite import).
      servicePromise = createProvider({ backendId: config.backendId, dataRoot: config.dataRoot, sqliteModule: config.sqliteModule })
        .then((p) => { provider = p; return createMemoryService(p, distillAdapters) })
    }
    return servicePromise
  }

  // Expose the same lazy service to the fish-only recall tool plugin. The
  // getter is a controlled internal service, not a browser route.
  if (enabled && typeof ctx.provide === 'function') {
    try {
      ctx.provide('fishBrainMemory', Object.freeze({
        getService: () => getService(),
        getProvider: () => provider
      }))
    } catch { /* older host without provide: recall tool simply stays unmounted */ }
  }

  if (enabled && typeof ctx.on === 'function') {
    try {
      autoTrigger = installDistillAutoTrigger({ ctx, getProvider: () => provider, getService })
    } catch { autoTrigger = null }
  }

  function currentBinding() {
    return { service: sessionBinding.service, remoteAccess: sessionBinding.remoteAccess }
  }

  function makeCapabilities() {
    if (!enabled) return CAP_DISABLED
    const binding = currentBinding()
    // Declared capabilities come from the single provider factory. The fields
    // are constants (no driver access, no I/O) and are never inferred from a
    // SQLite/backend object. Top-level fields are kept for existing callers.
    const declared = getProviderCapabilities({ backendId: config.backendId })
    return {
      enabled: true,
      contract: declared.contract,
      backend: declared.provider.backendId,
      schema: declared.schema,
      write: declared.write,
      scopes: [...declared.scopes],
      provider: declared.provider,
      optional: declared.optional,
      session: {
        available: Boolean(binding.service),
        remoteAccess: Boolean(binding.remoteAccess),
        contract: binding.service ? 'host-sessionQuery' : 'unavailable',
        messagePreview: Boolean(
          binding.service
          && typeof binding.service.listEvents === 'function'
          && typeof binding.service.readEvent === 'function'
        )
      },
      schemaUpgrade: { ...declared.schemaUpgrade },
      distill: (() => {
        const info = distillAdapterInfo()
        return {
          available: true,
          sourceAdapter: Boolean(info.sourceAdapter),
          modelAdapter: Boolean(info.modelAdapter),
          sourceMode: info.sourceMode,
          modelMode: info.modelMode,
          autoTrigger: Boolean(autoTrigger && autoTrigger.state.subscribed),
          runnable: Boolean(info.sourceAdapter && info.modelAdapter),
          routes: ['/distill/candidates', '/distill/run', '/distill/confirm', '/distill/reject', '/distill/status', '/distill/progress', '/distill/upgrade']
        }
      })()
    }
  }

  registerRoute(ctx, `${ROUTE}/capabilities`, ['GET', 'HEAD'], (request) => Promise.resolve(jsonResponse(request, makeCapabilities())))

  const routes = {
    '/spaces': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller) => {
        if (!caller.trusted || scopeOf(caller) !== 'management') fail(ERROR_CODES.SPACE_UNBOUND, 'no trusted management caller')
        return { ok: true, spaces: service.listSpaces(caller) }
      }
    },
    '/spaces/create': {
      methods: ['POST'],
      run: async (service, caller, body) => {
        if (!caller.trusted || scopeOf(caller) !== 'management') fail(ERROR_CODES.SPACE_UNBOUND, 'no trusted management caller')
        const space = await service.createSpace(caller, body.ref)
        return { ok: true, space }
      }
    },
    '/list': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, items: await service.listMemories(caller, query.spaceId, query) })
    },
    '/detail': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.getMemory(caller, query.spaceId, query.memoryId)) })
    },
    '/history': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, history: await service.getHistory(caller, query.spaceId, query.memoryId) })
    },
    '/source': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, source: await service.getSource(caller, query.spaceId, query.sourceId, query.contentHash || undefined) })
    },
    '/save': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, ...(await service.saveMemory(caller, body.spaceId, body)) })
    },
    '/correct': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, ...(await service.correctMemory(caller, body.spaceId, body)) })
    },
    '/participation': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, ...(await service.setParticipation(caller, body.spaceId, body)) })
    }
  }

  const extraRoutes = enabled ? {
    '/query': {
      methods: ['GET', 'HEAD', 'POST'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.queryMemories({ caller, spaceId: query.spaceId, filters: query })) })
    },
    '/people': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, people: await service.listPeople(caller, query.spaceId) })
    },
    '/people/create': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, person: await service.createPerson(caller, body.spaceId, body) })
    },
    '/people/update': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, person: await service.updatePerson(caller, body.spaceId, body) })
    },
    '/people/history': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, history: await service.getPersonHistory(caller, query.spaceId, query.personId) })
    },
    '/topics': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, topics: await service.listTopics(caller, query.spaceId) })
    },
    '/revision': {
      methods: ['GET', 'HEAD'],
      run: async (service) => ({ ok: true, revision: service.getRevision() })
    },
    '/bind': {
      methods: ['POST'],
      run: async (service, caller, body, request, binding) => {
        await assertBindTarget(binding, body)
        return { ok: true, ...(await service.bindSpace(caller, body)) }
      }
    },
    '/rebind': {
      methods: ['POST'],
      run: async (service, caller, body, request, binding) => {
        await assertBindTarget(binding, body)
        return { ok: true, ...(await service.rebindSpace(caller, body)) }
      }
    },
    '/unbind': {
      methods: ['POST'],
      // A dead/archive/seeded session may still be unbound; no liveness check.
      run: async (service, caller, body) => ({ ok: true, ...(await service.unbindSpace(caller, body)) })
    },
    '/archive': {
      methods: ['POST'],
      run: async (service, caller, body) => {
        const space = await service.archiveSpace({ ...caller, expectedRevision: body.expectedRevision }, body.spaceId)
        return { ok: true, space }
      }
    },
    '/upgrade': {
      methods: ['POST'],
      // Data-root schema migration: re-check the real management contract even
      // though the host resolver routed this call to a management URL.
      run: async (service, caller) => {
        service.assertManagementScope(caller)
        return { ok: true, ...(await runProviderUpgrade('schema', { backendId: config.backendId, dataRoot: config.dataRoot, sqliteModule: config.sqliteModule })) }
      }
    },
    // ---- incremental distill ---------------------------------------------
    // Candidates are NEVER formal memories. They stay in the candidates table
    // until an explicit /distill/confirm reuses the formal save path.
    '/distill/upgrade': {
      methods: ['POST'],
      // Explicit additive schema upgrade for legacy DBs. Never automatic.
      // It writes all spaces, so space-view/session callers must be rejected
      // before any table is created.
      run: async (service, caller) => {
        service.assertManagementScope(caller)
        return { ok: true, ...(await runProviderUpgrade('distillSchema', { backendId: config.backendId, dataRoot: config.dataRoot, sqliteModule: config.sqliteModule })) }
      }
    },
    '/distill/candidates': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({
        ok: true,
        candidates: await service.distillList(caller, query.spaceId, query.status || undefined)
      })
    },
    '/distill/run': {
      methods: ['POST'],
      // space-view is refused by service.assertDistillWritable. source/session
      // identity comes from the body only as a TARGET; event truth is resolved
      // by the injected, trusted sourceAdapter.
      run: async (service, caller, body, request) => ({
        ok: true,
        ...(await service.distillRun(caller, body.spaceId, body, request.signal))
      })
    },
    '/distill/confirm': {
      methods: ['POST'],
      run: async (service, caller, body) => ({
        ok: true,
        ...(await service.distillConfirm(caller, body.spaceId, body))
      })
    },
    '/distill/reject': {
      methods: ['POST'],
      run: async (service, caller, body) => ({
        ok: true,
        ...(await service.distillReject(caller, body.spaceId, body))
      })
    },
    '/distill/status': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({
        ok: true,
        status: await service.distillStatus(caller, query.spaceId, query.sessionId, query.sessionCreatedAt),
        autoTrigger: autoTrigger ? autoTrigger.state : null
      })
    },
    '/distill/progress': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({
        ok: true,
        progress: await service.distillStatus(caller, query.spaceId, query.sessionId, query.sessionCreatedAt)
      })
    },
    '/view/list': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.viewQuery(caller, query.spaceId, query)) })
    },
    '/view/detail': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.viewGetMemory(caller, query.spaceId, query.memoryId)) })
    },
    '/view/history': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, history: await service.viewGetHistory(caller, query.spaceId, query.memoryId) })
    },
    '/view/source': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, source: await service.viewGetSource(caller, query.spaceId, query.sourceId, query.contentHash || undefined) })
    },
    '/view/save': {
      methods: ['POST'],
      run: async () => fail(ERROR_CODES.SPACE_VIEW_READONLY, 'space-view is read only')
    },
    '/view/correct': {
      methods: ['POST'],
      run: async () => fail(ERROR_CODES.SPACE_VIEW_READONLY, 'space-view is read only')
    },
    // Binding facts for the host-authorized session. The trusted caller may be
    // in any scope (the drawer must work while unbound or while viewing another
    // space); only the trusted gate and server-resolved session identity are
    // required. The identity is sanitized: no cwd / raw host record is returned.
    '/session/context': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query, request, binding) => {
        if (!caller.trusted) {
          fail(ERROR_CODES.SESSION_UNBOUND, 'no trusted caller')
        }
        const identity = caller.session
        if (!identity || !identity.sessionId) {
          fail(ERROR_CODES.SESSION_UNBOUND, 'no resolved host session')
        }
        const requestedId = query.sessionId || request.headers.get('x-dsh-session-id')
        if (requestedId && requestedId !== identity.sessionId) {
          fail(ERROR_CODES.SESSION_NOT_FOUND, 'requested session does not match the host-authorized session', {
            sessionId: requestedId
          })
        }
        if (!sessionAllowed(binding.remoteAccess, identity)) {
          fail(ERROR_CODES.SESSION_NOT_FOUND, 'host remoteAccess denies this session', { sessionId: identity.sessionId })
        }
        return {
          ok: true,
          session: {
            sessionId: identity.sessionId,
            sessionCreatedAt: identity.sessionCreatedAt || null,
            parentSession: identity.parentSession || null,
            delegationDepth: identity.delegationDepth ?? 0,
            isSeeded: Boolean(identity.isSeeded)
          },
          binding: await service.getSessionBindingFacts(caller)
        }
      }
    },
    // Bounded message preview for the host-authorized session. It reads only
    // the selected session, never the platform-wide corpus, and returns a
    // capped page of message excerpts for source selection. Browser input is
    // coordinates only: it never grants access or becomes authority.
    '/session/messages': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query, request, binding) => {
        if (!caller.trusted || scopeOf(caller) !== 'session') {
          fail(ERROR_CODES.SESSION_UNBOUND, 'no trusted session caller')
        }
        const identity = caller.session
        if (!identity || !identity.sessionId) {
          fail(ERROR_CODES.SESSION_UNBOUND, 'no resolved host session')
        }
        const requestedId = query.sessionId || request.headers.get('x-dsh-session-id')
        if (requestedId && requestedId !== identity.sessionId) {
          fail(ERROR_CODES.SESSION_NOT_FOUND, 'requested session does not match the host-authorized session', {
            sessionId: requestedId
          })
        }
        if (!sessionAllowed(binding.remoteAccess, identity)) {
          fail(ERROR_CODES.SESSION_NOT_FOUND, 'host remoteAccess denies this session', { sessionId: identity.sessionId })
        }
        const sq = binding.service
        if (!sq || typeof sq.listEvents !== 'function' || typeof sq.readEvent !== 'function') {
          fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'host sessionQuery has no bounded message read capability')
        }
        const rawLimit = query.limit === undefined || query.limit === '' ? 20 : Number(query.limit)
        if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
          fail(ERROR_CODES.INVALID_ARGUMENT, 'limit must be a positive integer')
        }
        const limit = Math.min(rawLimit, 50)
        const rawBefore = query.beforeSeq === undefined || query.beforeSeq === '' ? null : Number(query.beforeSeq)
        if (rawBefore !== null && (!Number.isSafeInteger(rawBefore) || rawBefore < 0)) {
          fail(ERROR_CODES.INVALID_ARGUMENT, 'beforeSeq must be a non-negative integer')
        }
        const records = await sq.listEvents(identity.sessionId)
        const candidates = (Array.isArray(records) ? records : [])
          .filter((record) => {
            const type = String(record?.type || '')
            const seq = record?.seq ?? record?.eventSeq
            return Number.isSafeInteger(seq)
              && (type.startsWith('user/') || type.startsWith('assistant/'))
              && (rawBefore === null || seq < rawBefore)
          })
          .sort((a, b) => b.seq - a.seq)
        const page = candidates.slice(0, limit)
        const messages = []
        for (const record of page) {
          const seq = record.seq
          const window = await sq.readEvent({ sessionId: identity.sessionId, seq, before: 0, after: 0 })
          const target = window?.target
            || (Array.isArray(window?.events) ? window.events.find((event) => (event?.seq ?? event?.eventSeq) === seq) : null)
          if (!target) continue
          const evidence = eventEvidence(target)
          if (!evidence.messageId) continue
          messages.push({
            seq,
            messageId: evidence.messageId,
            role: evidence.role,
            time: evidence.time ?? record.time ?? null,
            excerpt: evidence.text.length > 200 ? evidence.text.slice(0, 200) : evidence.text,
            surface: record.surface ?? 'current'
          })
        }
        const lastSeq = page.length ? page[page.length - 1].seq : null
        return {
          ok: true,
          sessionId: identity.sessionId,
          sessionCreatedAt: identity.sessionCreatedAt,
          limit,
          beforeSeq: rawBefore,
          messages,
          nextBeforeSeq: candidates.length > page.length ? lastSeq : null,
          hasMore: candidates.length > page.length
        }
      }
    },
    '/session/list': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.sessionQuery(caller, query, query.spaceId)) })
    },
    '/session/detail': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.sessionGetMemory(caller, query.memoryId, query.spaceId)) })
    },
    '/session/history': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, history: await service.sessionGetHistory(caller, query.memoryId, query.spaceId) })
    },
    '/session/source': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, source: await service.sessionGetSource(caller, query.sourceId, query.contentHash || undefined, query.spaceId) })
    },
    '/session/save': {
      methods: ['POST'],
      run: async (service, caller, body, request, binding) => {
        const sourceRef = body.source && body.source.sourceRef
        const verified = await verifySessionSource(config, binding, caller.session, sourceRef, body.source && body.source.text)
        return { ok: true, ...(await service.sessionSaveMemory(sessionCallerForSave(caller, verified), body)) }
      }
    },
    '/session/correct': {
      methods: ['POST'],
      run: async (service, caller, body, request, binding) => {
        const sourceRef = body.source && body.source.sourceRef
        const verified = await verifySessionSource(config, binding, caller.session, sourceRef, body.source && body.source.text)
        return { ok: true, ...(await service.sessionCorrectMemory(sessionCallerForSave(caller, verified), body)) }
      }
    },
    '/session/participation': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, ...(await service.sessionSetParticipation(caller, body)) })
    }
  } : {}

  const allRoutes = { ...routes, ...extraRoutes }

  for (const [suffix, route] of Object.entries(allRoutes)) {
    registerRoute(ctx, `${ROUTE}${suffix}`, route.methods, async (request) => {
      if (!enabled) return jsonResponse(request, { ...CAP_DISABLED, ok: false }, 400)
      try {
        const service = await getService()
        const binding = currentBinding()
        let caller = await trustedCaller(config, request, suffix)
        if (scopeOf(caller) === 'session') caller = await resolveSessionCaller(config, caller, request, binding)
        const url = new URL(request.url)
        const query = Object.fromEntries(url.searchParams.entries())
        for (const key of ['topicIds', 'personIds', 'topics']) {
          if (typeof query[key] === 'string' && query[key].length) query[key] = query[key].split(',').map((v) => v.trim()).filter(Boolean)
        }
        const payload = route.methods.includes('POST') ? await readJson(request) : {}
        const input = { ...query, ...payload }
        const result = await route.run(service, caller, input, request, binding)
        return jsonResponse(request, result)
      } catch (error) {
        return errorResponse(request, error)
      }
    })
  }

  return { enabled, routes: Object.keys(routes), base: ROUTE, getService, sessionQueryAvailable: Boolean(sessionBinding.service) }
}

applyMemoryApi.inject = ['connection']
