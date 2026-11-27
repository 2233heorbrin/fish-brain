// Host adapter: HTTP routes + trust boundary for the built-in memory core.
// Contract:
//  - spaceId in body/URL/header is ONLY a target identifier, never authority.
//  - Trusted caller (allowedSpaces, role, scope, session) must be resolved by
//    the host via config.resolveTrustedCaller(request). Browser-supplied
//    sessionId/role/trusted/owner/provenance NEVER grants authority.
//  - management: v0.0.1 owner path, explicit spaceId, read/write.
//  - space-view: read only; write routes fail explicitly.
//  - session: spaceId comes from a server-resolved session binding. A requested
//    spaceId may only confirm the bound space, never replace it.
//  - The feature is OFF by default. When disabled, no provider is opened and
//    node:sqlite is never imported.
import { ERROR_CODES, fail, MemoryCoreError, normalizeScope } from './core.js'
import { openProvider, upgradeSchema } from './provider.js'
import { createMemoryService } from './service.js'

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

// Default (no config): trust the HOST's native owner admission. Every exact
// Fetch route receives the request only after the connection plugin enforced
// Host/Origin fence + signed credential + owner principal. Browser identity
// fields in body/URL/header are discarded.
const HOST_OWNER_CALLER = Object.freeze({
  trusted: true,
  role: 'owner',
  ownerId: 'owner',
  scope: 'management',
  canManageSpaces: true,
  allowedSpaces: Object.freeze([])
})

async function trustedCaller(config, request) {
  if (typeof config.resolveTrustedCaller === 'function') {
    const caller = await config.resolveTrustedCaller(request)
    if (caller && caller.trusted === true) {
      return {
        trusted: true,
        role: caller.role || 'owner',
        ownerId: caller.ownerId || 'owner',
        scope: normalizeScope(caller.scope),
        canManageSpaces: caller.canManageSpaces === true,
        allowedSpaces: Array.isArray(caller.allowedSpaces) ? caller.allowedSpaces : [],
        session: caller.session || null
      }
    }
    return { trusted: false, allowedSpaces: [], role: 'untrusted', ownerId: null, scope: 'management', canManageSpaces: false, session: null }
  }
  return HOST_OWNER_CALLER
}

function sessionQueryFromContext(ctx, config) {
  if (config.sessionQuery) return { service: config.sessionQuery, remoteAccess: config.remoteAccess || null, dispose: () => {} }
  let service = null
  let remoteAccess = config.remoteAccess || null
  const disposers = []
  if (typeof ctx.inject === 'function') {
    const queryFiber = ctx.inject(['sessionQuery'], (childCtx) => {
      if (!service) service = childCtx.sessionQuery || null
    })
    if (queryFiber && typeof queryFiber.dispose === 'function') disposers.push(() => queryFiber.dispose())
    const accessFiber = ctx.inject(['remoteAccess'], (childCtx) => {
      if (!remoteAccess) remoteAccess = childCtx.remoteAccess || null
    })
    if (accessFiber && typeof accessFiber.dispose === 'function') disposers.push(() => accessFiber.dispose())
  } else if (typeof ctx.get === 'function') {
    // Only used by lightweight embedded hosts/Cordis contexts; this is a
    // capability lookup, never a browser-supplied credential.
    try { service = ctx.get('sessionQuery') || null } catch { service = null }
    try { remoteAccess = remoteAccess || ctx.get('remoteAccess') || null } catch { remoteAccess = null }
  }
  return { service, remoteAccess, dispose: () => disposers.forEach((fn) => fn()) }
}

function sessionRecordIdentity(record) {
  if (!record) return null
  const header = record.header || record.session || record
  const sessionId = header.id || header.sessionId || record.sessionId
  const sessionCreatedAt = header.createdAt || record.createdAt
  if (!sessionId || !sessionCreatedAt) return null
  return {
    sessionId: String(sessionId),
    sessionCreatedAt: String(sessionCreatedAt),
    cwd: header.cwd || null,
    parentSession: header.parentSession || null,
    delegationDepth: header.delegationDepth ?? 0,
    isSeeded: Boolean(header.isSeeded),
    raw: record
  }
}

async function resolveSessionCaller(config, caller, request) {
  if (scopeOf(caller) !== 'session') return caller
  if (caller.session) return caller
  const resolver = config.resolveSessionContext
  if (typeof resolver === 'function') {
    const found = sessionRecordIdentity(await resolver(request))
    if (!found) fail(ERROR_CODES.SESSION_UNBOUND, 'host session context unavailable')
    return { ...caller, session: found }
  }
  const query = sessionQueryFromContext(request.__memoryCtx || {}, config)
  if (!query.service || typeof query.service.listSessions !== 'function') {
    query.dispose()
    fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'sessionQuery service unavailable')
  }
  try {
    const records = await query.service.listSessions()
    const allowed = records.filter((record) => {
      if (!query.remoteAccess || typeof query.remoteAccess.allows !== 'function') return true
      const identity = sessionRecordIdentity(record)
      return Boolean(identity && query.remoteAccess.allows({ kind: 'session', id: identity.sessionId }))
    })
    const requested = request.headers.get('x-dsh-session-id') || new URL(request.url).searchParams.get('sessionId')
    const chosen = requested ? allowed.find((record) => sessionRecordIdentity(record)?.sessionId === requested) : null
    if (!chosen) fail(ERROR_CODES.SESSION_UNBOUND, 'no host-authorized session selected')
    return { ...caller, session: sessionRecordIdentity(chosen) }
  } finally {
    query.dispose()
  }
}

function scopeOf(caller) {
  return caller && caller.scope ? normalizeScope(caller.scope) : 'management'
}

async function verifySessionSource(config, sessionQuery, session, sourceRef) {
  if (!sourceRef || !session || typeof config.verifySessionSource === 'function') {
    if (typeof config.verifySessionSource === 'function' && sourceRef && session) {
      const verified = await config.verifySessionSource({ session, sourceRef })
      return verified ? { ...sourceRef, verification: 'host', ...verified } : null
    }
    return null
  }
  if (!sessionQuery || typeof sessionQuery.readSession !== 'function') return null
  const snapshot = await sessionQuery.readSession(session.sessionId)
  // eventSeq can cross the wire as a decimal string; normalize before strict compare.
  const seq = typeof sourceRef.eventSeq === 'string' && /^\d+$/.test(sourceRef.eventSeq.trim())
    ? Number(sourceRef.eventSeq.trim()) : sourceRef.eventSeq
  const needle = sourceRef.messageId || String(sourceRef.eventSeq ?? seq ?? '')
  const events = Array.isArray(snapshot.events) ? snapshot.events : []
  const found = events.find((event) => {
    if (seq !== null && seq !== undefined && event && (event.seq === seq || event.eventSeq === seq)) return true
    if (!needle) return false
    const text = JSON.stringify(event)
    return text.includes(String(needle))
  })
  if (!found) return null
  const role = found.role || found.message?.role || found.payload?.role || sourceRef.role || null
  if (role && sourceRef.role && role !== sourceRef.role) return null
  return {
    ...sourceRef,
    verification: 'host',
    role: role || sourceRef.role,
    eventTime: found.eventTime || found.time || sourceRef.eventTime || null
  }
}

// Synchronous registration; provider/service initialization is deferred into a
// promise resolved on first data request. This keeps apply() synchronous and
// never touches node:sqlite when the feature is disabled.
export function applyMemoryApi(ctx, config = {}) {
  const enabled = config.enabled === true
  let provider = null
  let servicePromise = null
  const sessionBinding = sessionQueryFromContext(ctx, config)
  const sessionQuery = sessionBinding.service
  const remoteAccess = sessionBinding.remoteAccess
  ctx.effect(() => () => {
    sessionBinding.dispose()
    if (provider) provider.close()
  })

  function getService() {
    if (!enabled) return Promise.reject(new MemoryCoreError(ERROR_CODES.CAPABILITY_DISABLED, 'memory disabled'))
    if (!servicePromise) {
      servicePromise = openProvider({ dataRoot: config.dataRoot, sqliteModule: config.sqliteModule })
        .then((p) => { provider = p; return createMemoryService(p) })
    }
    return servicePromise
  }

  const capabilities = enabled
    ? {
        enabled: true,
        contract: 'built-in-local-memory',
        backend: 'builtin-sqlite',
        schema: 'memory-core-v1',
        write: true,
        scopes: ['management', 'space-view', 'session'],
        session: {
          available: Boolean(sessionQuery),
          remoteAccess: Boolean(remoteAccess),
          contract: sessionQuery ? 'host-sessionQuery' : 'unavailable'
        },
        schemaUpgrade: { available: true, mode: 'additive-tables-only' }
      }
    : CAP_DISABLED

  registerRoute(ctx, `${ROUTE}/capabilities`, ['GET', 'HEAD'], (request) => Promise.resolve(jsonResponse(request, capabilities)))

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
    }
  }

  const extraRoutes = enabled ? {
    '/query': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, ...(await service.queryMemories({ caller, spaceId: query.spaceId, filters: query })) })
    },
    '/people': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => ({ ok: true, people: await service.listPeople(caller, query.spaceId) })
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
      run: async (service, caller, body) => ({ ok: true, ...(await service.bindSpace(caller, body)) })
    },
    '/rebind': {
      methods: ['POST'],
      run: async (service, caller, body) => ({ ok: true, ...(await service.rebindSpace(caller, body)) })
    },
    '/unbind': {
      methods: ['POST'],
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
      run: async () => ({ ok: true, ...(await upgradeSchema({ dataRoot: config.dataRoot, sqliteModule: config.sqliteModule })) })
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
    '/session/context': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller) => ({ ok: true, session: caller.session || null })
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
      run: async (service, caller, body, request) => {
        if (!sessionQuery && typeof config.verifySessionSource !== 'function') {
          fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'sessionQuery service unavailable')
        }
        const verified = await verifySessionSource(config, sessionQuery, caller.session, body.source && body.source.sourceRef)
        const session = verified ? { ...caller.session, verifiedSourceRef: verified, hostVerified: true } : caller.session
        return { ok: true, ...(await service.sessionSaveMemory({ ...caller, session }, body)) }
      }
    },
    '/session/correct': {
      methods: ['POST'],
      run: async (service, caller, body) => {
        if (!sessionQuery && typeof config.verifySessionSource !== 'function') {
          fail(ERROR_CODES.SESSION_QUERY_UNAVAILABLE, 'sessionQuery service unavailable')
        }
        const verified = await verifySessionSource(config, sessionQuery, caller.session, body.source && body.source.sourceRef)
        const session = verified ? { ...caller.session, verifiedSourceRef: verified, hostVerified: true } : caller.session
        return { ok: true, ...(await service.sessionCorrectMemory({ ...caller, session }, body)) }
      }
    }
  } : {}

  const allRoutes = { ...routes, ...extraRoutes }

  for (const [suffix, route] of Object.entries(allRoutes)) {
    registerRoute(ctx, `${ROUTE}${suffix}`, route.methods, async (request) => {
      if (!enabled) return jsonResponse(request, { ...CAP_DISABLED, ok: false }, 400)
      try {
        const service = await getService()
        let caller = await trustedCaller(config, request)
        if (scopeOf(caller) === 'session') {
          request.__memoryCtx = ctx
          caller = await resolveSessionCaller(config, caller, request)
        }
        const url = new URL(request.url)
        const query = Object.fromEntries(url.searchParams.entries())
        const payload = route.methods.includes('POST') ? await readJson(request) : {}
        const input = { ...query, ...payload }
        const result = await route.run(service, caller, input, request)
        return jsonResponse(request, result)
      } catch (error) {
        return errorResponse(request, error)
      }
    })
  }

  return { enabled, routes: Object.keys(routes), base: ROUTE, getService, sessionQueryAvailable: Boolean(sessionQuery) }
}

applyMemoryApi.inject = ['connection']
