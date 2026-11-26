// Helper executed as an independent process to prove a second process can
// reopen the same data root. Not a test file (no .test.mjs suffix).
import { openProvider } from '../lib/memory/provider.js'
import { createMemoryService } from '../lib/memory/service.js'

const [root, spaceId, memoryId] = process.argv.slice(2)
if (!root || !spaceId || !memoryId) {
  console.error('PROBE_ARGS_MISSING')
  process.exit(2)
}
try {
  const provider = await openProvider({ dataRoot: root })
  const service = await createMemoryService(provider)
  const caller = { trusted: true, role: 'admin', allowedSpaces: [spaceId] }
  const found = await service.getMemory(caller, spaceId, memoryId)
  console.log('PROBE_OK', found.memory.memoryId, found.memory.revision, found.memory.body)
  provider.close()
} catch (error) {
  console.error('PROBE_FAIL', error?.code, error?.message)
  process.exit(3)
}
