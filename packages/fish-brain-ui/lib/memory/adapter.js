// Host adapter: HTTP routes + trust boundary for the built-in memory core.
// Contract:
//  - spaceId in body/URL/header is ONLY a target identifier, never authority.
//  - Trusted caller (allowedSpaces, role) must be resolved by the host via
//    config.resolveTrustedCaller(request). If none is supplied, all data
//    routes return SPACE_UNBOUND. Browser-supplied sessionId/role NEVER grants.
//  - The feature is OFF by default. When disabled, no provider is opened and
//    node:sqlite is never imported, so read-only installs on hosts without the
//    built-in module keep working.
import { ERROR_CODES, fail, MemoryCoreError } from './core.js'
import { openProvider } from './provider.js'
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

// Resolve a trusted caller. The host callback receives the raw Request and is
// the ONLY place allowed to establish identity. Without it, no data route works.
async function trustedCaller(config, request) {
  if (typeof config.resolveTrustedCaller === 'function') {
    const caller = await config.resolveTrustedCaller(request)
    if (caller && Array.isArray(caller.allowedSpaces)) return caller
  }
  return { trusted: false, allowedSpaces: [], role: 'untrusted' }
}

// Synchronous registration; provider/service initialization is deferred into a
// promise resolved on first data request. This keeps apply() synchronous and
// never touches node:sqlite when the feature is disabled.
export function applyMemoryApi(ctx, config = {}) {
  const enabled = config.enabled === true
  let provider = null
  let servicePromise = null

  function getService() {
    if (!enabled) return Promise.reject(new MemoryCoreError(ERROR_CODES.CAPABILITY_DISABLED, 'memory disabled'))
    if (!servicePromise) {
      servicePromise = openProvider({ dataRoot: config.dataRoot, sqliteModule: config.sqliteModule })
        .then((p) => { provider = p; return createMemoryService(p) })
    }
    return servicePromise
  }
  ctx.effect(() => () => { if (provider) provider.close() })

  const capabilities = enabled
    ? { enabled: true, contract: 'built-in-local-memory', backend: 'builtin-sqlite', schema: 'memory-core-v1', write: true }
    : CAP_DISABLED

  registerRoute(ctx, `${ROUTE}/capabilities`, ['GET', 'HEAD'], (request) => Promise.resolve(jsonResponse(request, capabilities)))

  const routes = {
    '/spaces': {
      methods: ['GET', 'HEAD'],
      run: async (service, caller, query) => {
        if (!caller.trusted) fail(ERROR_CODES.SPACE_UNBOUND, 'no trusted caller context')
        const all = service.listSpaces()
        return { ok: true, spaces: all.filter((space) => caller.allowedSpaces.includes(space.spaceId)) }
      }
    },
    '/spaces/create': {
      methods: ['POST'],
      run: async (service, caller, body) => {
        if (!caller.trusted || caller.role !== 'admin') fail(ERROR_CODES.SPACE_UNBOUND, 'space creation requires trusted admin context')
        const space = await service.createSpace(body.ref)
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

  for (const [suffix, route] of Object.entries(routes)) {
    registerRoute(ctx, `${ROUTE}${suffix}`, route.methods, async (request) => {
      if (!enabled) return jsonResponse(request, { ...CAP_DISABLED, ok: false })
      try {
        const service = await getService()
        const caller = await trustedCaller(config, request)
        const url = new URL(request.url)
        const query = Object.fromEntries(url.searchParams.entries())
        const payload = route.methods.includes('POST') ? await readJson(request) : {}
        const input = { ...query, ...payload }
        const result = await route.run(service, caller, input)
        return jsonResponse(request, result)
      } catch (error) {
        return errorResponse(request, error)
      }
    })
  }

  return { enabled, routes: Object.keys(routes), base: ROUTE, getService }
}

applyMemoryApi.inject = ['connection']
