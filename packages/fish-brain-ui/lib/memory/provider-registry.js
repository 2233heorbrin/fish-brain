// Control-plane registry for the built-in local memory core.
// Single owner of spaces.json: space identity, registry revision, session
// bindings and archive state. This module deliberately owns ONLY control
// metadata — no memory bodies, no source/history/participation content and no
// SQLite connection. Per-space content storage stays in provider.js.
//
// Extracted from provider.js so that "control metadata has one owner" is a
// code-level fact, not just a comment. A real external backend (future block)
// delegates these control methods here instead of duplicating a registry.
// No global singleton: each createProviderRegistry() owns one dataRoot, and
// applyMemoryApi keeps exactly one provider (therefore one registry) per host.
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  CONTRACT_VERSION, ERROR_CODES, fail, normalizeSpaceRef,
  assertRegistryRevision, assertSpaceWritable, sessionIdentity
} from './core.js'

const REGISTRY_FILE = 'spaces.json'

// Kept private to the control plane. The content layer in provider.js uses
// registry.getSpace() (a clone) only for read-only space->spaceKey addressing.
function normalizeRegistry(input) {
  const registry = input && typeof input === 'object' ? input : {}
  const spaces = Array.isArray(registry.spaces) ? registry.spaces : []
  return {
    ...registry,
    schema: registry.schema || CONTRACT_VERSION,
    revision: Number.isSafeInteger(registry.revision) && registry.revision >= 0 ? registry.revision : 0,
    spaces: spaces.map((space) => ({
      ...space,
      status: space.status || 'active',
      bindings: Array.isArray(space.bindings) ? space.bindings : []
    }))
  }
}

async function readRegistry(root) {
  const path = join(root, REGISTRY_FILE)
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (!parsed || !Array.isArray(parsed.spaces)) throw new Error('registry missing spaces')
    return normalizeRegistry(parsed)
  } catch (error) {
    if (/ENOENT/i.test(String(error?.message ?? error))) return { schema: CONTRACT_VERSION, revision: 0, spaces: [] }
    fail(ERROR_CODES.STORAGE_CORRUPT, `registry unreadable: ${String(error?.message ?? error)}`)
  }
}

async function writeRegistry(root, registry) {
  await mkdir(root, { recursive: true })
  const path = join(root, REGISTRY_FILE)
  const tmp = `${path}.tmp`
  await writeFile(tmp, JSON.stringify(registry, null, 2), 'utf8')
  await rename(tmp, path)
}

function bindingKey(input) {
  return sessionIdentity(input.sessionId, input.sessionCreatedAt).sessionKey
}

// Read-only full-registry scan used by the explicit additive schema upgrades.
// Never writes; returns the normalized space metadata list.
export async function listRegistrySpaces(dataRoot) {
  const root = resolve(dataRoot)
  const registry = await readRegistry(root)
  return registry.spaces.map((space) => structuredClone(space))
}

export async function createProviderRegistry({ dataRoot, backendId = 'builtin-sqlite' } = {}) {
  if (!dataRoot || typeof dataRoot !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'dataRoot required')
  const root = resolve(dataRoot)
  const ownedBackendId = String(backendId || 'builtin-sqlite')
  let registry = await readRegistry(root)
  // All control writes share one promise chain inside one process. Every
  // caller must pass expectedRevision; a stale caller gets REVISION_CONFLICT.
  let registryQueue = Promise.resolve()

  function mutateRegistry(expectedRevision, mutator) {
    const run = async () => {
      const before = registry.revision
      assertRegistryRevision(expectedRevision, before)
      const draft = normalizeRegistry(structuredClone(registry))
      const result = await mutator(draft)
      draft.revision = before + 1
      await writeRegistry(root, draft)
      registry = draft
      return { result, revision: registry.revision }
    }
    const next = registryQueue.then(run, run)
    registryQueue = next.catch(() => {})
    return next
  }

  async function createSpace(refInput, options = {}) {
    const ref = normalizeSpaceRef(refInput)
    const existing = registry.spaces.find((space) => space.spaceKey === ref.spaceKey)
    if (existing) return existing
    const ownerId = String(options.ownerId || 'owner')
    const meta = {
      ...ref,
      spaceId: `sp-${ref.spaceKey}`,
      // backendId is injected by the caller, never hardcoded here: the content
      // implementation chosen for this space is control metadata decided by
      // the core, not a fact the registry invents for every backend.
      backendId: ownedBackendId,
      ownerId,
      status: 'active',
      createdAt: new Date().toISOString(),
      revision: 0,
      bindings: []
    }
    await mutateRegistry(registry.revision, (draft) => { draft.spaces.push(meta) })
    return meta
  }

  function listSpaces() {
    return registry.spaces.map((space) => structuredClone(space))
  }

  function getSpace(spaceId) {
    const found = registry.spaces.find((space) => space.spaceId === spaceId)
    return found ? structuredClone(found) : null
  }

  function getRevision() {
    return registry.revision
  }

  function getBinding(spaceId, sessionId, sessionCreatedAt) {
    const space = getSpace(spaceId)
    if (!space) return null
    const key = bindingKey({ sessionId, sessionCreatedAt })
    return space.bindings.find((binding) => binding.sessionKey === key) || null
  }

  function findBinding(sessionId, sessionCreatedAt) {
    const key = bindingKey({ sessionId, sessionCreatedAt })
    let fallback = null
    for (const space of registry.spaces) {
      for (const binding of space.bindings) {
        if (binding.sessionKey !== key) continue
        if (binding.status === 'active') {
          return { spaceId: space.spaceId, binding: structuredClone(binding), space: structuredClone(space) }
        }
        if (!fallback) fallback = { spaceId: space.spaceId, binding: structuredClone(binding), space: structuredClone(space) }
      }
    }
    return fallback
  }

  async function bindSessionSpace(input) {
    const identity = sessionIdentity(input.sessionId, input.sessionCreatedAt)
    const spaceId = String(input.spaceId || '')
    // The cross-space guard runs inside the same serialized registry transaction
    // that performs the bind, reading from the draft. Only an ACTIVE binding on
    // another space is a real conflict; a historical unbound record is not.
    return mutateRegistry(input.expectedRevision, (draft) => {
      const activeElsewhere = draft.spaces.find((item) => item.spaceId !== spaceId
        && item.bindings.some((binding) => binding.sessionKey === identity.sessionKey && binding.status === 'active'))
      if (activeElsewhere) {
        fail(ERROR_CODES.REVISION_CONFLICT, 'session already bound to another space; use rebind', {
          currentSpaceId: activeElsewhere.spaceId,
          requestedSpaceId: spaceId
        })
      }
      const space = draft.spaces.find((item) => item.spaceId === spaceId)
      if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId })
      assertSpaceWritable(space)
      const existing = space.bindings.find((binding) => binding.sessionKey === identity.sessionKey)
      if (existing) {
        if (existing.status === 'unbound') {
          existing.status = 'active'
          existing.boundAt = new Date().toISOString()
          existing.unboundAt = null
          existing.archivedAt = null
        }
        return { spaceId, binding: structuredClone(existing) }
      }
      const binding = {
        bindingId: `bind-${identity.sessionKey}`,
        sessionId: identity.sessionId,
        sessionCreatedAt: identity.sessionCreatedAt,
        sessionKey: identity.sessionKey,
        spaceId,
        status: 'active',
        boundAt: new Date().toISOString(),
        createdAt: input.createdAt || new Date().toISOString()
      }
      space.bindings.push(binding)
      return { spaceId, binding: structuredClone(binding) }
    })
  }

  async function rebindSessionSpace(input) {
    const identity = sessionIdentity(input.sessionId, input.sessionCreatedAt)
    const targetSpaceId = String(input.spaceId || '')
    return mutateRegistry(input.expectedRevision, (draft) => {
      const target = draft.spaces.find((item) => item.spaceId === targetSpaceId)
      if (!target) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId: targetSpaceId })
      assertSpaceWritable(target)
      let current = null
      for (const space of draft.spaces) {
        const found = space.bindings.find((binding) => binding.sessionKey === identity.sessionKey && binding.status === 'active')
        if (found) { current = found; break }
      }
      if (!current) fail(ERROR_CODES.SESSION_UNBOUND, 'session has no active binding')
      if (input.expectedCreatedAt && current.createdAt !== input.expectedCreatedAt) {
        fail(ERROR_CODES.REVISION_CONFLICT, 'binding createdAt is stale', {
          expectedCreatedAt: input.expectedCreatedAt,
          currentCreatedAt: current.createdAt
        })
      }
      if (current.spaceId !== targetSpaceId) {
        current.status = 'unbound'
        current.unboundAt = new Date().toISOString()
        const next = {
          bindingId: `bind-${identity.sessionKey}-${draft.revision + 1}`,
          sessionId: identity.sessionId,
          sessionCreatedAt: identity.sessionCreatedAt,
          sessionKey: identity.sessionKey,
          spaceId: targetSpaceId,
          status: 'active',
          boundAt: new Date().toISOString(),
          createdAt: new Date().toISOString()
        }
        target.bindings.push(next)
        current = next
      }
      return { spaceId: targetSpaceId, binding: structuredClone(current) }
    })
  }

  async function unbindSessionSpace(input) {
    const identity = sessionIdentity(input.sessionId, input.sessionCreatedAt)
    return mutateRegistry(input.expectedRevision, (draft) => {
      let updated = null
      for (const space of draft.spaces) {
        for (const binding of space.bindings) {
          if (binding.sessionKey !== identity.sessionKey || binding.status !== 'active') continue
          if (input.expectedCreatedAt && binding.createdAt !== input.expectedCreatedAt) {
            fail(ERROR_CODES.REVISION_CONFLICT, 'binding createdAt is stale', {
              expectedCreatedAt: input.expectedCreatedAt,
              currentCreatedAt: binding.createdAt
            })
          }
          binding.status = 'unbound'
          binding.unboundAt = new Date().toISOString()
          updated = structuredClone(binding)
        }
      }
      if (!updated) fail(ERROR_CODES.SESSION_UNBOUND, 'session has no active binding')
      return { binding: updated }
    })
  }

  async function archiveSpace(caller, spaceId) {
    return mutateRegistry(caller.expectedRevision, (draft) => {
      const space = draft.spaces.find((item) => item.spaceId === spaceId)
      if (!space) fail(ERROR_CODES.SPACE_NOT_FOUND, 'space not found', { spaceId })
      space.status = 'archived'
      space.archivedAt = new Date().toISOString()
      for (const binding of space.bindings) {
        if (binding.status === 'active') {
          binding.status = 'unbound'
          binding.unboundAt = space.archivedAt
          binding.archivedAt = space.archivedAt
        }
      }
      return structuredClone(space)
    })
  }

  // Frozen control API. Delegated verbatim by the provider facade so that
  // service.js keeps its exact dependency surface and there is exactly one
  // registry owner per provider instance.
  const api = Object.freeze({
    createSpace,
    listSpaces,
    getSpace,
    getRevision,
    getBinding,
    findBinding,
    bindSessionSpace,
    rebindSessionSpace,
    unbindSessionSpace,
    archiveSpace
  })

  return Object.freeze({
    backendId: ownedBackendId,
    dataRoot: root,
    api
  })
}
