// Provider factory registry.
//
// The memory service talks to one provider instance object. This module is the
// single place that maps a backend id to a concrete factory and publishes the
// *declared* capabilities of each backend. It does not implement a second
// engine: today the only real registered backend is `builtin-sqlite`, whose
// implementation lives in provider.js and whose control plane lives in
// provider-registry.js.
//
// Rules enforced here:
//   - no config  -> use the built-in default (existing contract, no behavior change)
//   - unknown backend id -> explicit CAPABILITY_DISABLED, never silent fallback
//   - capabilities are declared constants, never inferred from driver fields
//   - unimplemented features (import/export, migration, live switching, remote
//     async transactions) are declared false/null; no fake success
//   - this module never imports node:sqlite; merely declaring capabilities or
//     inspecting them must not load or touch a SQLite driver.

import { CONTRACT_VERSION, ERROR_CODES, fail } from './core.js'
import { openProvider, upgradeSchema, upgradeDistillSchema, providerCapabilities } from './provider.js'

export const DEFAULT_BACKEND_ID = 'builtin-sqlite'

// Capabilities are split into layers so callers never confuse "the core memory
// contract is available" with "this particular deployment has a live backend".
// Fields mirror the existing /capabilities response plus a provider layer and a
// callbackMode marker used by the standard接入 contract.
function capabilitiesForBuiltin() {
  return Object.freeze({
    // contract layer (stable, independent of backend)
    contract: 'built-in-local-memory',
    schema: CONTRACT_VERSION,
    write: true,
    scopes: Object.freeze(['management', 'space-view', 'session']),
    // provider layer (real declared abilities of builtin-sqlite)
    provider: Object.freeze({
      backendId: DEFAULT_BACKEND_ID,
      contractVersion: CONTRACT_VERSION,
      nodeSqlite: providerCapabilities.nodeSqlite,
      perSpaceDatabase: providerCapabilities.perSpaceDatabase,
      transactionalRevision: providerCapabilities.transactionalRevision,
      registryBindings: providerCapabilities.registryBindings,
      personRevisionHistory: providerCapabilities.personRevisionHistory,
      schemaVersion: providerCapabilities.schemaVersion,
      // callback contract: builtin is synchronous-callback only. A remote
      // asynchronous provider must be designed later against its own contract.
      callbackMode: 'sync'
    }),
    // schema upgrade is real but explicit (never auto-run)
    schemaUpgrade: Object.freeze({
      available: true,
      mode: 'additive-tables-only',
      scope: 'data-root',
      allSpaces: true
    }),
    // capabilities that are deliberately NOT implemented yet
    // (declared false so no caller can mistake them for supported)
    optional: Object.freeze({
      importExport: false,
      migration: false,
      externalSwitching: false,
      remoteAsyncTransaction: false
    })
  })
}

// Internal registry. Only builtin-sqlite is registered in this release.
const factories = new Map([
  [DEFAULT_BACKEND_ID, Object.freeze({
    id: DEFAULT_BACKEND_ID,
    // The factory takes the same options object openProvider has always taken.
    create: (config) => openProvider(config),
    capabilities: capabilitiesForBuiltin,
    upgradeSchema: (config) => upgradeSchema(config),
    upgradeDistillSchema: (config) => upgradeDistillSchema(config)
  })]
])

function resolveBackendId(config) {
  const requested = config && typeof config === 'object' ? config.backendId : undefined
  if (requested === undefined || requested === null || requested === '') return DEFAULT_BACKEND_ID
  return String(requested)
}

function requireFactory(config) {
  const backendId = resolveBackendId(config)
  const factory = factories.get(backendId)
  if (!factory) {
    fail(ERROR_CODES.CAPABILITY_DISABLED, `memory backend is not available: ${backendId}`, {
      backendId,
      available: Array.from(factories.keys())
    })
  }
  return factory
}

/** Create a provider instance for the configured backend (or the built-in default). */
export async function createProvider(config = {}) {
  const factory = requireFactory(config)
  // Never pass the routing-only `backendId` into the built-in implementation,
  // which does not know about it. All other options (dataRoot, sqliteModule)
  // are forwarded unchanged.
  const { backendId: _routingOnly, ...providerConfig } = config
  return factory.create(providerConfig)
}

/** Declared capabilities for the configured backend (no driver access, no I/O). */
export function getProviderCapabilities(config = {}) {
  const factory = requireFactory(config)
  return factory.capabilities()
}

/** Run an explicit additive schema upgrade through the configured backend. */
export async function runProviderUpgrade(kind, config = {}) {
  const factory = requireFactory(config)
  const { backendId: _routingOnly, ...providerConfig } = config
  if (kind === 'schema') return factory.upgradeSchema(providerConfig)
  if (kind === 'distillSchema') return factory.upgradeDistillSchema(providerConfig)
  fail(ERROR_CODES.INVALID_ARGUMENT, `unknown upgrade kind: ${kind}`, { kind })
}

/**
 * Test seam only. Register a provider factory for contract/routing tests.
 * Production code never calls this; a test double is not a second real plugin.
 * Returns a disposer that restores the previous registration.
 */
export function registerProviderFactoryForTest(backendId, factory) {
  const id = String(backendId)
  const previous = factories.get(id)
  if (!factory || typeof factory.create !== 'function') {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'test factory must expose create()', { backendId: id })
  }
  factories.set(id, Object.freeze(factory))
  return () => {
    if (previous === undefined) factories.delete(id)
    else factories.set(id, previous)
  }
}

/** List registered backend ids (for diagnostics / tests only). */
export function listRegisteredBackends() {
  return Object.freeze(Array.from(factories.keys()))
}
