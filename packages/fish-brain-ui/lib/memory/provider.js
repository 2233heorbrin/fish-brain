// SQLite storage provider for the built-in local memory core.
// node:sqlite is imported lazily: merely loading this module never opens a
// database or requires the built-in module on hosts that lack it.
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  CONTRACT_VERSION, ERROR_CODES, fail, normalizeSpaceRef, stableKey
} from './core.js'

const REGISTRY_FILE = 'spaces.json'
const SPACE_DIR = 'spaces'
const DB_FILE = 'memory.sqlite3'

function mapSqliteError(error, fallback) {
  const message = String(error?.message ?? error)
  if (/SQLITE_CORRUPT|malformed|not a database/i.test(message)) return fail(ERROR_CODES.STORAGE_CORRUPT, message)
  if (/EACCES|EPERM|permission/i.test(message)) return fail(ERROR_CODES.STORAGE_PERMISSION, message)
  if (/unable to open|cannot open|ENOENT|no such/i.test(message)) return fail(ERROR_CODES.STORAGE_UNAVAILABLE, message)
  return fail(fallback, message)
}

async function loadSqlite() {
  try {
    const mod = await import('node:sqlite')
    if (typeof mod.DatabaseSync !== 'function') fail(ERROR_CODES.CAPABILITY_DISABLED, 'node:sqlite DatabaseSync unavailable')
    return mod
  } catch (error) {
    if (error?.code === ERROR_CODES.CAPABILITY_DISABLED) throw error
    fail(ERROR_CODES.CAPABILITY_DISABLED, `node:sqlite unavailable: ${String(error?.message ?? error)}`)
  }
}

function ensureDataRoot(dataRoot) {
  if (!dataRoot || typeof dataRoot !== 'string') fail(ERROR_CODES.INVALID_ARGUMENT, 'dataRoot required')
  return resolve(dataRoot)
}

// The registry holds only space metadata (no memory bodies). Memory bodies,
// sources and revision history live exclusively in each space's SQLite file.
async function readRegistry(dataRoot) {
  const path = join(dataRoot, REGISTRY_FILE)
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (!parsed || !Array.isArray(parsed.spaces)) throw new Error('registry missing spaces')
    return parsed
  } catch (error) {
    if (/ENOENT/i.test(String(error?.message ?? error))) return { schema: CONTRACT_VERSION, spaces: [] }
    fail(ERROR_CODES.STORAGE_CORRUPT, `registry unreadable: ${String(error?.message ?? error)}`)
  }
}

async function writeRegistry(dataRoot, registry) {
  await mkdir(dataRoot, { recursive: true })
  const path = join(dataRoot, REGISTRY_FILE)
  const tmp = `${path}.tmp`
  await writeFile(tmp, JSON.stringify(registry, null, 2), 'utf8')
  const { rename } = await import('node:fs/promises')
  await rename(tmp, path)
}

function json(value) {
  return JSON.stringify(value ?? null)
}

function parse(value) {
  if (value === null || value === undefined) return null
  try { return JSON.parse(value) } catch { return null }
}

class SpaceDb {
  constructor({ DatabaseSync, dir }) {
    this.dir = dir
    this.db = new DatabaseSync(join(dir, DB_FILE))
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        source_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        namespace TEXT,
        external_id TEXT,
        kind TEXT NOT NULL,
        recorder TEXT,
        claimed_author TEXT,
        text TEXT NOT NULL,
        event_time TEXT,
        captured_at TEXT NOT NULL,
        PRIMARY KEY (source_id, content_hash)
      );
      CREATE TABLE IF NOT EXISTS memories (
        memory_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        content_type TEXT,
        source_kind TEXT,
        source_id TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        people TEXT,
        topics TEXT,
        status TEXT,
        retention TEXT,
        participate INTEGER NOT NULL DEFAULT 0,
        formed_at TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS history (
        memory_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload TEXT NOT NULL,
        reason TEXT,
        operation TEXT,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_mem_source ON memories(source_id);
      CREATE INDEX IF NOT EXISTS idx_hist_mem ON history(memory_id);
    `)
    this.tx = this.db.exec.bind(this.db)
  }

  getSource(sourceId, contentHash) {
    if (contentHash) return this.db.prepare('SELECT * FROM sources WHERE source_id=? AND content_hash=?').get(sourceId, contentHash)
    return this.db.prepare('SELECT * FROM sources WHERE source_id=? ORDER BY captured_at DESC LIMIT 1').get(sourceId)
  }

  getMemory(memoryId) {
    return this.db.prepare('SELECT * FROM memories WHERE memory_id=?').get(memoryId)
  }

  listMemories() {
    return this.db.prepare('SELECT * FROM memories ORDER BY created_at DESC').all()
  }

  getHistory(memoryId) {
    return this.db.prepare('SELECT payload, reason, operation, recorded_at FROM history WHERE memory_id=? ORDER BY revision ASC').all(memoryId)
  }

  insertSource(identity) {
    this.db.prepare(`INSERT OR IGNORE INTO sources
      (source_id,content_hash,namespace,external_id,kind,recorder,claimed_author,text,event_time,captured_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      identity.sourceId, identity.contentHash, identity.sourceNamespace, identity.externalMessageId,
      identity.kind, identity.recorder, identity.claimedAuthor, identity.text, identity.eventTime, identity.capturedAt)
  }

  upsertCurrent(record, identity) {
    this.db.prepare(`INSERT INTO memories
      (memory_id,revision,title,body,content_type,source_kind,source_id,source_hash,people,topics,status,retention,participate,formed_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(memory_id) DO UPDATE SET
        revision=excluded.revision,title=excluded.title,body=excluded.body,content_type=excluded.content_type,
        source_kind=excluded.source_kind,source_id=excluded.source_id,source_hash=excluded.source_hash,
        people=excluded.people,topics=excluded.topics,status=excluded.status,retention=excluded.retention,
        participate=excluded.participate,formed_at=excluded.formed_at,updated_at=excluded.updated_at`).run(
      record.memoryId, record.revision, record.title, record.body, record.contentType, record.sourceKind,
      record.sourceId, identity.contentHash, json(record.people), json(record.topics), record.status,
      record.retention, record.participateInAnswers ? 1 : 0, record.formedAt, record.createdAt, record.updatedAt)
  }

  insertHistory(entry) {
    this.db.prepare(`INSERT OR REPLACE INTO history (memory_id,revision,payload,reason,operation,recorded_at)
      VALUES (?,?,?,?,?,?)`).run(entry.memoryId, entry.revision, json(entry), entry.reason, entry.operation, entry.recordedAt)
  }

  // One SQLite transaction: source + current pointer + immutable history.
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  close() {
    try { this.db.close() } catch {}
  }
}

function rowToMemory(row) {
  if (!row) return null
  return {
    memoryId: row.memory_id,
    revision: row.revision,
    title: row.title,
    body: row.body,
    contentType: row.content_type,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceHash: row.source_hash,
    people: parse(row.people) || [],
    topics: parse(row.topics) || [],
    status: row.status,
    retention: row.retention,
    participateInAnswers: row.participate === 1,
    formedAt: row.formed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToSource(row) {
  if (!row) return null
  return {
    sourceId: row.source_id,
    contentHash: row.content_hash,
    namespace: row.namespace,
    externalMessageId: row.external_id,
    kind: row.kind,
    recorder: row.recorder,
    claimedAuthor: row.claimed_author,
    text: row.text,
    eventTime: row.event_time,
    capturedAt: row.captured_at
  }
}

export async function openProvider({ dataRoot, sqliteModule } = {}) {
  const root = ensureDataRoot(dataRoot)
  const mod = sqliteModule || await loadSqlite()
  const registry = await readRegistry(root)
  const cache = new Map()

  async function dbFor(spaceId, { create = false } = {}) {
    if (cache.has(spaceId)) return cache.get(spaceId)
    const meta = registry.spaces.find((space) => space.spaceId === spaceId)
    if (!meta) {
      if (!create) fail(ERROR_CODES.SPACE_NOT_FOUND, `space not found: ${spaceId}`)
      return null
    }
    const dir = join(root, SPACE_DIR, meta.spaceKey)
    await mkdir(dir, { recursive: true })
    const spaceDb = new SpaceDb({ DatabaseSync: mod.DatabaseSync, dir })
    cache.set(spaceId, spaceDb)
    return spaceDb
  }

  async function createSpace(refInput, options = {}) {
    const ref = normalizeSpaceRef(refInput)
    const existing = registry.spaces.find((space) => space.spaceKey === ref.spaceKey)
    if (existing) return existing
    // Ownership is recorded at creation and persisted with the space, so a
    // reopen resolves the same owner without any external grant list.
    const ownerId = String(options.ownerId || 'owner')
    const meta = { ...ref, spaceId: `sp-${ref.spaceKey}`, backendId: 'builtin-sqlite', ownerId, createdAt: new Date().toISOString() }
    registry.spaces.push(meta)
    await writeRegistry(root, registry)
    return meta
  }

  function listSpaces() {
    return registry.spaces.map((space) => ({ ...space }))
  }

  function getSpace(spaceId) {
    return registry.spaces.find((space) => space.spaceId === spaceId) || null
  }

  // save() is the transactional writer. The caller (adapter) performs semantic
  // decisions (idempotency / revision) via pure core helpers and passes an
  // `apply(db)` callback executed inside one transaction.
  async function save(spaceId, apply) {
    if (typeof apply !== 'function') fail(ERROR_CODES.INVALID_ARGUMENT, 'apply function required')
    const db = await dbFor(spaceId)
    return db.transaction(() => apply({
      getSource: (id, hash) => rowToSource(db.getSource(id, hash)),
      getMemory: (id) => rowToMemory(db.getMemory(id)),
      listMemories: () => db.listMemories().map(rowToMemory),
      insertSource: (identity) => db.insertSource(identity),
      upsertCurrent: (record, identity) => db.upsertCurrent(record, identity),
      insertHistory: (entry) => db.insertHistory(entry)
    }))
  }

  async function read(spaceId, fn) {
    const db = await dbFor(spaceId)
    return fn({
      getSource: (id, hash) => rowToSource(db.getSource(id, hash)),
      getMemory: (id) => rowToMemory(db.getMemory(id)),
      listMemories: () => db.listMemories().map(rowToMemory),
      getHistory: (id) => db.getHistory(id).map((row) => ({ ...parse(row.payload), reason: row.reason, operation: row.operation, recordedAt: row.recorded_at }))
    })
  }

  function close() {
    for (const db of cache.values()) db.close()
    cache.clear()
  }

  return Object.freeze({ dataRoot: root, createSpace, listSpaces, getSpace, save, read, close, contractVersion: CONTRACT_VERSION })
}

export const providerCapabilities = Object.freeze({ nodeSqlite: true, perSpaceDatabase: true, transactionalRevision: true, schemaVersion: CONTRACT_VERSION })
