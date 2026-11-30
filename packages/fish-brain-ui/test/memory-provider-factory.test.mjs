import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_BACKEND_ID,
  createProvider,
  getProviderCapabilities,
  runProviderUpgrade,
  registerProviderFactoryForTest,
  listRegisteredBackends
} from '../lib/memory/provider-factory.js'
import { ERROR_CODES } from '../lib/memory/core.js'

async function tempRoot(prefix = 'provider-factory-') {
  return mkdtemp(join(tmpdir(), prefix))
}

function assertCode(error, code) {
  assert.ok(error, 'expected an error')
  assert.equal(error.code || error.name, code)
}

// --- declared capabilities (no driver access, no I/O) -----------------------

test('[factory1] 默认后端为 builtin-sqlite，能力声明分层且未实现项为 false', () => {
  const caps = getProviderCapabilities({})
  assert.equal(caps.provider.backendId, DEFAULT_BACKEND_ID)
  assert.equal(caps.schema, 'memory-core-v1')
  assert.equal(caps.write, true)
  assert.deepEqual([...caps.scopes], ['management', 'space-view', 'session'])
  assert.equal(caps.provider.callbackMode, 'sync')
  assert.equal(caps.provider.transactionalRevision, true)
  assert.equal(caps.optional.importExport, false)
  assert.equal(caps.optional.migration, false)
  assert.equal(caps.optional.externalSwitching, false)
  assert.equal(caps.optional.remoteAsyncTransaction, false)
  assert.equal(caps.schemaUpgrade.available, true)
})

test('[factory2] 未知后端明确拒绝，不静默回退到内置实现', () => {
  assert.throws(() => getProviderCapabilities({ backendId: 'no-such-backend' }), (e) => {
    assertCode(e, ERROR_CODES.CAPABILITY_DISABLED)
    return true
  })
  assert.throws(() => getProviderCapabilities({ backendId: 'PowerContext' }), (e) => {
    assertCode(e, ERROR_CODES.CAPABILITY_DISABLED)
    return true
  })
  // Declaring capabilities for the unknown backend must not register it.
  assert.equal(listRegisteredBackends().includes('no-such-backend'), false)
})

// --- real builtin factory persists through the standard seam ----------------

test('[factory3] 真实内置工厂经接缝创建 provider，控制层与内容层共享同一实例', async () => {
  const root = await tempRoot()
  try {
    const provider = await createProvider({ dataRoot: root })
    try {
      assert.equal(typeof provider.createSpace, 'function')
      assert.equal(typeof provider.save, 'function')
      assert.equal(typeof provider.read, 'function')
      assert.equal(provider.contractVersion, 'memory-core-v1')

      const space = await provider.createSpace({ category: 'project', projectKey: 'factory-p1' })
      assert.equal(space.backendId, 'builtin-sqlite')
      const before = provider.getRevision()
      await provider.bindSessionSpace({ spaceId: space.spaceId, sessionId: 's-factory-1', sessionCreatedAt: '2026-12-01T00:00:00.000Z', expectedRevision: before })
      const found = provider.findBinding('s-factory-1', '2026-12-01T00:00:00.000Z')
      assert.equal(found.spaceId, space.spaceId)
      assert.equal(found.binding.status, 'active')
    } finally {
      provider.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('[factory4] runProviderUpgrade 走 factory，schema/distill 升级声明真实范围', async () => {
  const root = await tempRoot()
  try {
    const schema = await runProviderUpgrade('schema', { dataRoot: root })
    assert.equal(schema.scope.allSpaces, true)
    assert.deepEqual(schema.upgraded, [])
    const distill = await runProviderUpgrade('distillSchema', { dataRoot: root })
    assert.equal(distill.scope.allSpaces, true)
    assert.deepEqual(distill.upgraded, [])
    await assert.rejects(() => runProviderUpgrade('bogus', { dataRoot: root }), (e) => {
      assertCode(e, ERROR_CODES.INVALID_ARGUMENT)
      return true
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- test seam only: a double verifies routing, is not a second plugin -------

test('[factory5] 测试接缝可注册替身并还原，仅验证路由不改真实注册表', () => {
  const before = listRegisteredBackends()
  let createCalls = 0
  const dispose = registerProviderFactoryForTest('test-double', {
    create: async (config) => { createCalls += 1; return { marker: config.marker } },
    capabilities: () => ({ contract: 'test', schema: 'test', write: false, scopes: [], provider: { backendId: 'test-double', callbackMode: 'sync' }, optional: {}, schemaUpgrade: {} })
  })
  try {
    assert.equal(listRegisteredBackends().includes('test-double'), true)
    const caps = getProviderCapabilities({ backendId: 'test-double' })
    assert.equal(caps.provider.backendId, 'test-double')
  } finally {
    dispose()
  }
  assert.deepEqual(listRegisteredBackends(), before)
  assert.equal(listRegisteredBackends().includes('test-double'), false)
})

test('[factory6] 替身工厂的 create 被路由调用，backendId 不泄漏进实现选项', async () => {
  let received = null
  const dispose = registerProviderFactoryForTest('route-double', {
    create: async (config) => { received = config; return { ok: true } },
    capabilities: () => ({})
  })
  try {
    const result = await createProvider({ backendId: 'route-double', dataRoot: '/tmp/x', marker: 'm1' })
    assert.equal(result.ok, true)
    assert.equal(received.marker, 'm1')
    assert.equal(received.dataRoot, '/tmp/x')
    assert.equal(Object.hasOwn(received, 'backendId'), false, 'routing-only backendId must not leak into provider config')
  } finally {
    dispose()
  }
})

test('[factory7] 测试接缝拒绝无 create() 的非法替身', () => {
  assert.throws(() => registerProviderFactoryForTest('bad-double', { capabilities: () => ({}) }), (e) => {
    assertCode(e, ERROR_CODES.INVALID_ARGUMENT)
    return true
  })
})
