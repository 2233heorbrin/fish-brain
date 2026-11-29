// SQLite storage provider for the built-in local memory core.
// node:sqlite is imported lazily: merely loading this module never opens a
// database or requires the built-in module on hosts that lack it.
import { mkdir, readFile, writeFile, rename, access } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CONTRACT_VERSION, ERROR_CODES, fail, normalizeSpaceRef, stableKey, generatedId,
  assertRegistryRevision, assertSpaceWritable, sessionIdentity
} from './core.js'

const REGISTRY_FILE = 'spaces.json'
const SPACE_DIR = 'spaces'
const DB_FILE = 'memory.sqlite3'

const CORE_TABLES = ['sources', 'memories', 'history']
const EXTENDED_TABLES = ['people', 'person_aliases', 'topics', 'memory_people', 'memory_topics', 'source_refs']
const PERSON_HISTORY_TABLES = ['person_history']
const ALL_EXTENDED_TABLES = [...EXTENDED_TABLES, ...PERSON_HISTORY_TABLES]
// Additive distill schema. Never ALTERs or rewrites the 10 existing tables.
// New databases install it at construction; legacy databases stay without it
// until an explicit upgradeDistillSchema() runs, and distill calls degrade to
// CAPABILITY_DISABLED in the meantime.
export const DISTILL_TABLES = ['candidates', 'distill_progress']
// Additive columns on distill_progress. start_seq is the activation boundary:
// no eligible session event before it may ever be sent to a model. next_seq is
// the successful-processing cursor and only advances after candidates are
// committed. Keeping them separate is what prevents "boundary initialized"
// from being mistaken for "history distilled".
export const DISTILL_PROGRESS_COLUMNS = ['start_seq', 'start_initialized_at', 'start_source', 'intervals_json']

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

// The registry holds only space metadata and session bindings (no memory bodies).
async function readRegistry(dataRoot) {
  const path = join(dataRoot, REGISTRY_FILE)
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (!parsed || !Array.isArray(parsed.spaces)) throw new Error('registry missing spaces')
    return normalizeRegistry(parsed)
  } catch (error) {
    if (/ENOENT/i.test(String(error?.message ?? error))) return { schema: CONTRACT_VERSION, revision: 0, spaces: [] }
    fail(ERROR_CODES.STORAGE_CORRUPT, `registry unreadable: ${String(error?.message ?? error)}`)
  }
}

async function writeRegistry(dataRoot, registry) {
  await mkdir(dataRoot, { recursive: true })
  const path = join(dataRoot, REGISTRY_FILE)
  const tmp = `${path}.tmp`
  await writeFile(tmp, JSON.stringify(registry, null, 2), 'utf8')
  await rename(tmp, path)
}

function json(value) {
  return JSON.stringify(value ?? null)
}

function parse(value) {
  if (value === null || value === undefined) return null
  try { return JSON.parse(value) } catch { return null }
}

const CORE_SCHEMA = `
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
`

const EXTENDED_SCHEMA = `
  CREATE TABLE IF NOT EXISTS people (
    space_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (space_id, person_id)
  );
  CREATE TABLE IF NOT EXISTS person_aliases (
    alias_id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    alias TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS person_history (
    space_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (space_id, person_id, revision)
  );
  CREATE TABLE IF NOT EXISTS topics (
    space_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (space_id, topic_id),
    UNIQUE (space_id, label)
  );
  CREATE TABLE IF NOT EXISTS memory_people (
    memory_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    PRIMARY KEY (memory_id, person_id)
  );
  CREATE TABLE IF NOT EXISTS memory_topics (
    memory_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    label TEXT NOT NULL,
    PRIMARY KEY (memory_id, topic_id)
  );
  CREATE TABLE IF NOT EXISTS source_refs (
    source_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (source_id, content_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_people_space ON people(space_id);
  CREATE INDEX IF NOT EXISTS idx_person_history ON person_history(space_id, person_id, revision);
  CREATE INDEX IF NOT EXISTS idx_topics_space ON topics(space_id);
  CREATE INDEX IF NOT EXISTS idx_mem_people ON memory_people(person_id);
  CREATE INDEX IF NOT EXISTS idx_mem_topics ON memory_topics(topic_id);
`

// candidate_id = sha256([spaceId, sessionKey, sourceSeq, messageId, contentHash]).
// UNIQUE key keeps repeated distill of the same event idempotent.
const DISTILL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS candidates (
    candidate_id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    source_seq INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    origin_type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    source_ref_json TEXT NOT NULL,
    reason_codes_json TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    confirmed_memory_id TEXT,
    UNIQUE (space_id, session_key, message_id, origin_type, source_hash)
  );
  CREATE TABLE IF NOT EXISTS distill_progress (
    session_key TEXT PRIMARY KEY,
    next_seq INTEGER NOT NULL,
    space_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    start_seq INTEGER NOT NULL DEFAULT 0,
    start_initialized_at TEXT,
    start_source TEXT,
    intervals_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS idx_cand_space_status ON candidates(space_id, status);
  CREATE INDEX IF NOT EXISTS idx_progress_space ON distill_progress(space_id);
`

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name)
}

function hasAllTables(names, tables) {
  return tables.every((table) => names.includes(table))
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name)
}

function hasDistillProgressColumns(db) {
  const existing = columnNames(db, 'distill_progress')
  return DISTILL_PROGRESS_COLUMNS.every((column) => existing.includes(column))
}

function hasDistillSchema(db, names) {
  return hasAllTables(names, DISTILL_TABLES) && hasDistillProgressColumns(db)
}

class SpaceDb {
  constructor({ DatabaseSync, dir, createExtended }) {
    this.dir = dir
    this.db = new DatabaseSync(join(dir, DB_FILE))
    this.db.exec('PRAGMA journal_mode = WAL')
    const names = tableNames(this.db)
    this.extendedSchema = hasAllTables(names, EXTENDED_TABLES)
    this.personHistorySchema = hasAllTables(names, PERSON_HISTORY_TABLES)
    this.distillSchema = hasDistillSchema(this.db, names)
    this.peopleHasRevision = this.extendedSchema
      && this.db.prepare('PRAGMA table_info(people)').all().some((column) => column.name === 'revision')
    if (!hasAllTables(names, CORE_TABLES)) {
      if (names.length) fail(ERROR_CODES.STORAGE_CORRUPT, 'existing database is not a memory-core v1 database')
      this.db.exec(CORE_SCHEMA)
      if (createExtended !== false) {
        this.db.exec(EXTENDED_SCHEMA)
        this.db.exec(DISTILL_SCHEMA)
        const createdNames = tableNames(this.db)
        this.extendedSchema = hasAllTables(createdNames, EXTENDED_TABLES)
        this.personHistorySchema = hasAllTables(createdNames, PERSON_HISTORY_TABLES)
        this.distillSchema = hasDistillSchema(this.db, createdNames)
        this.peopleHasRevision = this.db.prepare('PRAGMA table_info(people)').all().some((column) => column.name === 'revision')
      }
    }
    this.tx = this.db.exec.bind(this.db)
  }

  assertExtended() {
    if (!this.extendedSchema) fail(ERROR_CODES.CAPABILITY_DISABLED, 'extended memory schema is not installed; run an explicit upgrade')
  }

  assertPersonHistory() {
    this.assertExtended()
    if (!this.personHistorySchema || !this.peopleHasRevision) {
      fail(ERROR_CODES.CAPABILITY_DISABLED, 'person revision history is not installed; run an explicit upgrade')
    }
  }

  assertDistill() {
    if (!this.distillSchema) {
      fail(ERROR_CODES.CAPABILITY_DISABLED, 'distill schema is not installed; run an explicit upgradeDistillSchema')
    }
  }

  getSource(sourceId, contentHash) {
    if (contentHash) return this.db.prepare('SELECT * FROM sources WHERE source_id=? AND content_hash=?').get(sourceId, contentHash)
    return this.db.prepare('SELECT * FROM sources WHERE source_id=? ORDER BY captured_at DESC LIMIT 1').get(sourceId)
  }

  getSourceRef(sourceId, contentHash) {
    if (!this.extendedSchema) return null
    const row = contentHash
      ? this.db.prepare('SELECT payload FROM source_refs WHERE source_id=? AND content_hash=?').get(sourceId, contentHash)
      : this.db.prepare('SELECT payload FROM source_refs WHERE source_id=? ORDER BY rowid DESC LIMIT 1').get(sourceId)
    return row ? parse(row.payload) : null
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

  insertSourceRef(identity) {
    if (!this.extendedSchema || !identity.sourceRef) return
    this.db.prepare(`INSERT OR REPLACE INTO source_refs (source_id,content_hash,payload) VALUES (?,?,?)`)
      .run(identity.sourceId, identity.contentHash, json(identity.sourceRef))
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

  normalizeAliases(values) {
    if (!Array.isArray(values)) return []
    const seen = new Set()
    const out = []
    for (const value of values) {
      const alias = String(value ?? '').trim()
      if (!alias || seen.has(alias)) continue
      seen.add(alias)
      out.push(alias)
    }
    return out
  }

  readPersonAliases(spaceId, personId) {
    if (!this.extendedSchema) return []
    return this.db.prepare('SELECT alias FROM person_aliases WHERE space_id=? AND person_id=? ORDER BY alias')
      .all(spaceId, personId).map((row) => row.alias)
  }

  writePersonAliases(spaceId, personId, aliases, replace = false) {
    if (!this.extendedSchema) return
    if (replace) this.db.prepare('DELETE FROM person_aliases WHERE space_id=? AND person_id=?').run(spaceId, personId)
    for (const alias of this.normalizeAliases(aliases)) {
      this.db.prepare(`INSERT OR IGNORE INTO person_aliases (alias_id,space_id,person_id,alias) VALUES (?,?,?,?)`)
        .run(stableKey('person-alias', `${spaceId}\u0000${personId}\u0000${alias}`), spaceId, personId, alias)
    }
  }

  insertPersonHistory(spaceId, personId, revision, payload) {
    if (!this.personHistorySchema) return
    this.db.prepare(`INSERT OR IGNORE INTO person_history (space_id,person_id,revision,payload,recorded_at)
      VALUES (?,?,?,?,?)`).run(spaceId, personId, revision, json(payload), new Date().toISOString())
  }

  getPerson(spaceId, personId) {
    if (!this.extendedSchema) return null
    return this.db.prepare('SELECT * FROM people WHERE space_id=? AND person_id=?').get(spaceId, personId) || null
  }

  // Memory saves may introduce a new person, but they never rename an existing
  // personId. Renames go through updatePerson with an expectedRevision.
  upsertPerson(spaceId, ref) {
    this.assertExtended()
    const now = new Date().toISOString()
    const aliases = this.normalizeAliases(ref.aliases)
    if (this.peopleHasRevision && this.personHistorySchema) {
      this.db.prepare(`INSERT INTO people (space_id,person_id,display_name,revision,created_at,updated_at)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT(space_id,person_id) DO UPDATE SET updated_at=excluded.updated_at`)
        .run(spaceId, ref.personId, ref.displayName, 1, now, now)
      this.insertPersonHistory(spaceId, ref.personId, 1, { displayName: ref.displayName, aliases })
    } else {
      this.db.prepare(`INSERT INTO people (space_id,person_id,display_name,created_at,updated_at)
        VALUES (?,?,?,?,?)
        ON CONFLICT(space_id,person_id) DO UPDATE SET updated_at=excluded.updated_at`)
        .run(spaceId, ref.personId, ref.displayName, now, now)
    }
    this.writePersonAliases(spaceId, ref.personId, aliases)
  }

  createPerson(spaceId, input) {
    this.assertPersonHistory()
    const personId = input.personId ? String(input.personId) : generatedId('person')
    const displayName = String(input.displayName ?? '').trim()
    if (!displayName) fail(ERROR_CODES.INVALID_ARGUMENT, 'person displayName required')
    if (this.getPerson(spaceId, personId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'personId already exists', { spaceId, personId })
    }
    const now = new Date().toISOString()
    const aliases = this.normalizeAliases(input.aliases)
    this.db.prepare(`INSERT INTO people (space_id,person_id,display_name,revision,created_at,updated_at)
      VALUES (?,?,?,?,?,?)`).run(spaceId, personId, displayName, 1, now, now)
    this.writePersonAliases(spaceId, personId, aliases)
    this.insertPersonHistory(spaceId, personId, 1, { displayName, aliases })
    return this.getPerson(spaceId, personId)
  }

  updatePerson(spaceId, input) {
    this.assertPersonHistory()
    const personId = String(input.personId || '')
    const existing = this.getPerson(spaceId, personId)
    if (!existing) fail(ERROR_CODES.INVALID_ARGUMENT, 'personId does not belong to this space', { spaceId, personId })
    const expectedRevision = input.expectedRevision
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'expectedRevision must be a positive integer')
    }
    if (expectedRevision !== existing.revision) {
      fail(ERROR_CODES.REVISION_CONFLICT, `expected person revision ${expectedRevision} but current is ${existing.revision}`, {
        expectedRevision, currentRevision: existing.revision
      })
    }
    const displayName = input.displayName === undefined
      ? existing.display_name : String(input.displayName).trim()
    if (!displayName) fail(ERROR_CODES.INVALID_ARGUMENT, 'person displayName required')
    const aliases = input.aliases === undefined
      ? this.readPersonAliases(spaceId, personId) : this.normalizeAliases(input.aliases)
    const revision = existing.revision + 1
    const now = new Date().toISOString()
    this.db.prepare('UPDATE people SET display_name=?,revision=?,updated_at=? WHERE space_id=? AND person_id=?')
      .run(displayName, revision, now, spaceId, personId)
    this.writePersonAliases(spaceId, personId, aliases, true)
    this.insertPersonHistory(spaceId, personId, revision, { displayName, aliases })
    return this.getPerson(spaceId, personId)
  }

  listPersonAliases(spaceId, personId) {
    return this.readPersonAliases(spaceId, personId)
  }

  getPersonHistory(spaceId, personId) {
    this.assertPersonHistory()
    return this.db.prepare(`SELECT revision,payload,recorded_at FROM person_history
      WHERE space_id=? AND person_id=? ORDER BY revision ASC`).all(spaceId, personId).map((row) => ({
      ...parse(row.payload), revision: row.revision, recordedAt: row.recorded_at
    }))
  }

  listPeople(spaceId) {
    if (!this.extendedSchema) return []
    if (this.peopleHasRevision) {
      return this.db.prepare('SELECT person_id,display_name,revision,created_at,updated_at FROM people WHERE space_id=?')
        .all(spaceId)
    }
    return this.db.prepare('SELECT person_id,display_name FROM people WHERE space_id=?').all(spaceId)
  }

  getTopicByLabel(spaceId, label) {
    if (!this.extendedSchema) return null
    return this.db.prepare('SELECT * FROM topics WHERE space_id=? AND label=?').get(spaceId, label) || null
  }

  upsertTopic(spaceId, ref) {
    this.assertExtended()
    this.db.prepare(`INSERT OR IGNORE INTO topics (space_id,topic_id,label,created_at) VALUES (?,?,?,?)`)
      .run(spaceId, ref.topicId, ref.label, new Date().toISOString())
  }

  listTopics(spaceId) {
    if (!this.extendedSchema) return []
    return this.db.prepare('SELECT topic_id,label FROM topics WHERE space_id=?').all(spaceId)
  }

  upsertMemoryRefs(memoryId, peopleRefs, topicRefs) {
    if (!this.extendedSchema) return
    this.db.prepare('DELETE FROM memory_people WHERE memory_id=?').run(memoryId)
    this.db.prepare('DELETE FROM memory_topics WHERE memory_id=?').run(memoryId)
    for (const ref of peopleRefs || []) {
      this.db.prepare(`INSERT OR REPLACE INTO memory_people (memory_id,person_id,display_name) VALUES (?,?,?)`)
        .run(memoryId, ref.personId, ref.displayName)
    }
    for (const ref of topicRefs || []) {
      this.db.prepare(`INSERT OR REPLACE INTO memory_topics (memory_id,topic_id,label) VALUES (?,?,?)`)
        .run(memoryId, ref.topicId, ref.label)
    }
  }

  memoryRefs(memoryId) {
    if (!this.extendedSchema) return { peopleRefs: [], topicRefs: [] }
    const peopleRefs = this.db.prepare('SELECT person_id,display_name FROM memory_people WHERE memory_id=? ORDER BY person_id').all(memoryId)
      .map((row) => ({ personId: row.person_id, displayName: row.display_name }))
    const topicRefs = this.db.prepare('SELECT topic_id,label FROM memory_topics WHERE memory_id=? ORDER BY label').all(memoryId)
      .map((row) => ({ topicId: row.topic_id, label: row.label }))
    return { peopleRefs, topicRefs }
  }

  // --- Distill candidates (additive; guarded by assertDistill) ---

  getCandidate(candidateId) {
    if (!this.distillSchema) return null
    return this.db.prepare('SELECT * FROM candidates WHERE candidate_id=?').get(candidateId) || null
  }

  listCandidates(spaceId, status) {
    if (!this.distillSchema) return []
    if (status) {
      return this.db.prepare('SELECT * FROM candidates WHERE space_id=? AND status=? ORDER BY source_seq ASC, created_at ASC')
        .all(spaceId, status)
    }
    return this.db.prepare('SELECT * FROM candidates WHERE space_id=? ORDER BY source_seq ASC, created_at ASC').all(spaceId)
  }

  insertCandidate(candidate) {
    this.assertDistill()
    const result = this.db.prepare(`INSERT OR IGNORE INTO candidates
      (candidate_id,space_id,session_key,source_seq,message_id,origin_type,title,body,source_ref_json,reason_codes_json,source_hash,status,created_at,updated_at,confirmed_memory_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      candidate.candidateId, candidate.spaceId, candidate.sessionKey, candidate.sourceSeq, candidate.messageId,
      candidate.originType, candidate.title, candidate.body, json(candidate.sourceRef), json(candidate.reasonCodes),
      candidate.sourceHash, candidate.status || 'pending', candidate.createdAt, candidate.updatedAt, null)
    return result.changes
  }

  setCandidateStatus(candidateId, status, confirmedMemoryId, expectedRevision) {
    this.assertDistill()
    const row = this.getCandidate(candidateId)
    if (!row) fail(ERROR_CODES.CANDIDATE_NOT_FOUND, `candidate not found: ${candidateId}`)
    if (expectedRevision !== undefined && row.revision !== expectedRevision) {
      fail(ERROR_CODES.CANDIDATE_CONFLICT, `candidate revision conflict: expected ${expectedRevision}, current ${row.revision}`)
    }
    const nextRevision = row.revision + 1
    this.db.prepare(`UPDATE candidates SET status=?, confirmed_memory_id=?, revision=?, updated_at=? WHERE candidate_id=?`)
      .run(status, confirmedMemoryId ?? row.confirmed_memory_id, nextRevision, new Date().toISOString(), candidateId)
    return this.getCandidate(candidateId)
  }

  getProgress(sessionKey) {
    if (!this.distillSchema) return null
    return this.db.prepare('SELECT * FROM distill_progress WHERE session_key=?').get(sessionKey) || null
  }

  // Insert an activation boundary exactly once. It never overwrites an existing
  // progress row (and therefore never resets a successful cursor to zero).
  ensureDistillStart(sessionKey, startSeq, spaceId, source = 'auto') {
    this.assertDistill()
    if (!Number.isSafeInteger(startSeq) || startSeq < 0) {
      return { inserted: false, progress: this.getProgress(sessionKey) ? rowToProgress(this.getProgress(sessionKey)) : null }
    }
    const existing = this.getProgress(sessionKey)
    if (existing) return { inserted: false, progress: rowToProgress(existing) }
    const now = new Date().toISOString()
    this.db.prepare(`INSERT INTO distill_progress
      (session_key,next_seq,space_id,updated_at,start_seq,start_initialized_at,start_source)
      VALUES (?,?,?,?,?,?,?)`).run(
      sessionKey, startSeq, spaceId, now, startSeq, now, String(source || 'auto').slice(0, 64))
    return { inserted: true, progress: rowToProgress(this.getProgress(sessionKey)) }
  }

  // Record one observed live event's eligibility interval. These intervals are
  // the authoritative filter for what may be sent to a model: an event outside
  // every eligible interval belongs to a standard/Worker/unbound stretch and
  // must never be replayed after a later fish activation. Rows are created only
  // after an activation boundary exists; excluded events before it are safely
  // outside the start boundary already.
  recordDistillInterval(sessionKey, seq, eligible, reason, spaceId) {
    this.assertDistill()
    if (!Number.isSafeInteger(seq) || seq < 0) return { recorded: false, progress: null }
    const existing = this.getProgress(sessionKey)
    if (!existing) return { recorded: false, progress: null }
    let intervals
    try {
      const parsed = JSON.parse(existing.intervals_json || '[]')
      intervals = Array.isArray(parsed) ? parsed.filter((item) => item && Number.isSafeInteger(item.startSeq) && Number.isSafeInteger(item.endSeq)) : []
    } catch {
      intervals = []
    }
    const kind = eligible ? 'eligible' : 'excluded'
    const last = intervals[intervals.length - 1]
    if (last && last.kind === kind) {
      if (seq > last.endSeq) last.endSeq = seq
      else if (seq < last.startSeq) return { recorded: false, progress: rowToProgress(this.getProgress(sessionKey)) }
    } else if (last && seq <= last.endSeq) {
      // Out-of-order event older than the last recorded interval; never widen a
      // previous range or invent an interval behind it.
      return { recorded: false, progress: rowToProgress(this.getProgress(sessionKey)) }
    } else {
      intervals.push({ kind, startSeq: seq, endSeq: seq, reason: String(reason || '').slice(0, 120) })
    }
    this.db.prepare('UPDATE distill_progress SET intervals_json=?, updated_at=? WHERE session_key=?')
      .run(JSON.stringify(intervals), new Date().toISOString(), sessionKey)
    return { recorded: true, progress: rowToProgress(this.getProgress(sessionKey)) }
  }

  advanceProgress(sessionKey, nextSeq, spaceId) {
    this.assertDistill()
    // Monotonic guard: a stale or equal seq never moves the cursor backward.
    const result = this.db.prepare(`INSERT INTO distill_progress (session_key,next_seq,space_id,updated_at)
      VALUES (?,?,?,?)
      ON CONFLICT(session_key) DO UPDATE SET
        next_seq=excluded.next_seq, space_id=excluded.space_id, updated_at=excluded.updated_at
      WHERE excluded.next_seq > distill_progress.next_seq`).run(
      sessionKey, nextSeq, spaceId, new Date().toISOString())
    return result.changes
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

function rowToMemory(row, refs = { peopleRefs: [], topicRefs: [] }) {
  if (!row) return null
  const people = parse(row.people) || []
  const topics = parse(row.topics) || []
  return {
    memoryId: row.memory_id,
    revision: row.revision,
    title: row.title,
    body: row.body,
    contentType: row.content_type,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceHash: row.source_hash,
    people,
    peopleRefs: refs.peopleRefs,
    topics,
    topicRefs: refs.topicRefs.length ? refs.topicRefs : topics.map((label) => ({ label })),
    status: row.status,
    retention: row.retention,
    participateInAnswers: row.participate === 1,
    formedAt: row.formed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToSource(row, sourceRef = null) {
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
    capturedAt: row.captured_at,
    sourceRef
  }
}

function rowToCandidate(row) {
  if (!row) return null
  return {
    candidateId: row.candidate_id,
    spaceId: row.space_id,
    sessionKey: row.session_key,
    sourceSeq: row.source_seq,
    messageId: row.message_id,
    originType: row.origin_type,
    title: row.title,
    body: row.body,
    sourceRef: parse(row.source_ref_json) || {},
    reasonCodes: parse(row.reason_codes_json) || [],
    sourceHash: row.source_hash,
    status: row.status,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    confirmedMemoryId: row.confirmed_memory_id
  }
}

function rowToProgress(row) {
  if (!row) return null
  return {
    sessionKey: row.session_key,
    nextSeq: row.next_seq,
    spaceId: row.space_id,
    updatedAt: row.updated_at,
    startSeq: Number.isSafeInteger(row.start_seq) ? row.start_seq : 0,
    startInitializedAt: row.start_initialized_at || null,
    startSource: row.start_source || null,
    intervals: (() => {
      try {
        const parsed = JSON.parse(row.intervals_json || '[]')
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    })()
  }
}

function withTxApi(db) {
  return {
    getSource: (id, hash) => rowToSource(db.getSource(id, hash), db.getSourceRef(id, hash)),
    getProgress: (sessionKey) => rowToProgress(db.getProgress(sessionKey)),
    ensureDistillStart: (sessionKey, startSeq, spaceId, source) => db.ensureDistillStart(sessionKey, startSeq, spaceId, source),
    recordDistillInterval: (sessionKey, seq, eligible, reason, spaceId) => db.recordDistillInterval(sessionKey, seq, eligible, reason, spaceId),
    getMemory: (id) => rowToMemory(db.getMemory(id), db.memoryRefs(id)),
    listMemories: () => db.listMemories().map((row) => rowToMemory(row, db.memoryRefs(row.memory_id))),
    getHistory: (id) => db.getHistory(id).map((row) => ({ ...parse(row.payload), reason: row.reason, operation: row.operation, recordedAt: row.recorded_at })),
    insertSource: (identity) => db.insertSource(identity),
    insertSourceRef: (identity) => db.insertSourceRef(identity),
    upsertCurrent: (record, identity) => db.upsertCurrent(record, identity),
    insertHistory: (entry) => db.insertHistory(entry),
    getPerson: (spaceId, personId) => db.getPerson(spaceId, personId),
    upsertPerson: (spaceId, ref) => db.upsertPerson(spaceId, ref),
    createPerson: (spaceId, input) => db.createPerson(spaceId, input),
    updatePerson: (spaceId, input) => db.updatePerson(spaceId, input),
    listPersonAliases: (spaceId, personId) => db.listPersonAliases(spaceId, personId),
    getPersonHistory: (spaceId, personId) => db.getPersonHistory(spaceId, personId),
    listPeople: (spaceId) => db.listPeople(spaceId),
    getTopicByLabel: (spaceId, label) => db.getTopicByLabel(spaceId, label),
    upsertTopic: (spaceId, ref) => db.upsertTopic(spaceId, ref),
    listTopics: (spaceId) => db.listTopics(spaceId),
    upsertMemoryRefs: (memoryId, peopleRefs, topicRefs) => db.upsertMemoryRefs(memoryId, peopleRefs, topicRefs),
    extendedSchema: db.extendedSchema,
    distillSchema: db.distillSchema,
    getCandidate: (id) => rowToCandidate(db.getCandidate(id)),
    listCandidates: (spaceId, status) => db.listCandidates(spaceId, status).map(rowToCandidate),
    insertCandidate: (candidate) => db.insertCandidate(candidate),
    setCandidateStatus: (candidateId, status, confirmedMemoryId, expectedRevision) =>
      rowToCandidate(db.setCandidateStatus(candidateId, status, confirmedMemoryId, expectedRevision)),
    getProgress: (sessionKey) => rowToProgress(db.getProgress(sessionKey)),
    recordDistillInterval: (sessionKey, seq, eligible, reason, spaceId) => db.recordDistillInterval(sessionKey, seq, eligible, reason, spaceId),
    advanceProgress: (sessionKey, nextSeq, spaceId) => db.advanceProgress(sessionKey, nextSeq, spaceId)
  }
}

function bindingKey(input) {
  return sessionIdentity(input.sessionId, input.sessionCreatedAt).sessionKey
}

export async function openProvider({ dataRoot, sqliteModule } = {}) {
  const root = ensureDataRoot(dataRoot)
  const mod = sqliteModule || await loadSqlite()
  let registry = await readRegistry(root)
  const cache = new Map()
  let registryQueue = Promise.resolve()

  async function dbFor(spaceId) {
    if (cache.has(spaceId)) return cache.get(spaceId)
    const meta = registry.spaces.find((space) => space.spaceId === spaceId)
    if (!meta) fail(ERROR_CODES.SPACE_NOT_FOUND, `space not found: ${spaceId}`)
    const dir = join(root, SPACE_DIR, meta.spaceKey)
    await mkdir(dir, { recursive: true })
    const exists = existsSync(join(dir, DB_FILE))
    const spaceDb = new SpaceDb({ DatabaseSync: mod.DatabaseSync, dir, createExtended: !exists })
    cache.set(spaceId, spaceDb)
    return spaceDb
  }

  // All registry writes share one promise chain inside one process. Every
  // caller must pass expectedRevision; a stale caller gets REVISION_CONFLICT.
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
      backendId: 'builtin-sqlite',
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
    // that performs the bind, and reads from the draft. A pre-transaction
    // findBinding() treated historical unbound bindings as a fallback and
    // wrongly blocked "unbind A -> bind B"; only an active binding on another
    // space is a real conflict.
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
      let currentSpace = null
      for (const space of draft.spaces) {
        const found = space.bindings.find((binding) => binding.sessionKey === identity.sessionKey && binding.status === 'active')
        if (found) { current = found; currentSpace = space; break }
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

  async function save(spaceId, apply) {
    if (typeof apply !== 'function') fail(ERROR_CODES.INVALID_ARGUMENT, 'apply function required')
    const db = await dbFor(spaceId)
    return db.transaction(() => apply(withTxApi(db)))
  }

  async function read(spaceId, fn) {
    const db = await dbFor(spaceId)
    return fn(withTxApi(db))
  }

  function close() {
    for (const db of cache.values()) db.close()
    cache.clear()
  }

  return Object.freeze({
    dataRoot: root,
    createSpace,
    listSpaces,
    getSpace,
    getRevision,
    getBinding,
    findBinding,
    bindSessionSpace,
    rebindSessionSpace,
    unbindSessionSpace,
    archiveSpace,
    createPerson: (spaceId, input) => save(spaceId, (tx) => tx.createPerson(spaceId, input)),
    updatePerson: (spaceId, input) => save(spaceId, (tx) => tx.updatePerson(spaceId, input)),
    listPersonAliases: (spaceId, personId) => read(spaceId, (tx) => tx.listPersonAliases(spaceId, personId)),
    getPersonHistory: (spaceId, personId) => read(spaceId, (tx) => tx.getPersonHistory(spaceId, personId)),
    // Distill capability is per-space: legacy databases have no distill tables.
    distillAvailable: async (spaceId) => {
      const db = await dbFor(spaceId)
      return db.distillSchema === true
    },
    listCandidates: (spaceId, status) => read(spaceId, (tx) => tx.listCandidates(spaceId, status)),
    getCandidate: (spaceId, candidateId) => read(spaceId, (tx) => tx.getCandidate(candidateId)),
    getProgress: (spaceId, sessionKey) => read(spaceId, (tx) => tx.getProgress(sessionKey)),
    ensureDistillStart: (spaceId, sessionKey, startSeq, source) => save(spaceId, (tx) => tx.ensureDistillStart(sessionKey, startSeq, spaceId, source)),
    recordDistillInterval: (spaceId, sessionKey, seq, eligible, reason) => save(spaceId, (tx) => tx.recordDistillInterval(sessionKey, seq, eligible, reason, spaceId)),
    setCandidateStatus: (spaceId, candidateId, status, confirmedMemoryId, expectedRevision) =>
      save(spaceId, (tx) => tx.setCandidateStatus(candidateId, status, confirmedMemoryId, expectedRevision)),
    save,
    read,
    close,
    contractVersion: CONTRACT_VERSION
  })
}

// Explicit additive upgrade. The upgrade always walks the whole registry root:
// it is a data-root migration, never a single-space operation. The return value
// states the scanned and upgraded spaceIds so callers can show the real scope.
// Safe to repeat. Intended for a temporary synthetic v1 database in tests or a
// separately authorized migration, never auto-run.
export async function upgradeSchema({ dataRoot, sqliteModule } = {}) {
  const root = ensureDataRoot(dataRoot)
  const mod = sqliteModule || await loadSqlite()
  const registry = await readRegistry(root)
  const scanned = registry.spaces.map((space) => space.spaceId)
  const missing = []
  const created = []
  for (const space of registry.spaces) {
    const dir = join(root, SPACE_DIR, space.spaceKey)
    if (!existsSync(join(dir, DB_FILE))) continue
    const db = new mod.DatabaseSync(join(dir, DB_FILE))
    try {
      const names = tableNames(db)
      const missingExtended = !hasAllTables(names, EXTENDED_TABLES)
      const peopleColumns = names.includes('people')
        ? db.prepare('PRAGMA table_info(people)').all().map((column) => column.name) : []
      const missingRevision = names.includes('people') && !peopleColumns.includes('revision')
      const missingHistory = !hasAllTables(names, PERSON_HISTORY_TABLES)
      if (!missingExtended && !missingRevision && !missingHistory) continue
      missing.push(space.spaceId)
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(EXTENDED_SCHEMA)
        if (missingRevision) db.exec('ALTER TABLE people ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
      created.push(space.spaceId)
    } catch (error) {
      mapSqliteError(error, ERROR_CODES.STORAGE_UNAVAILABLE)
    } finally {
      try { db.close() } catch {}
    }
  }
  return {
    upgraded: created,
    extendedTables: ALL_EXTENDED_TABLES,
    scope: {
      type: 'data-root',
      dataRoot: root,
      scannedSpaceIds: scanned,
      missingSpaceIds: missing,
      upgradedSpaceIds: created,
      allSpaces: true
    }
  }
}

// Explicit additive upgrade for the distill schema. Walks the whole data root,
// only creates the two new tables, and never touches the 10 existing tables or
// any stored row. Safe to repeat: already-upgraded spaces are skipped.
export async function upgradeDistillSchema({ dataRoot, sqliteModule } = {}) {
  const root = ensureDataRoot(dataRoot)
  const mod = sqliteModule || await loadSqlite()
  const registry = await readRegistry(root)
  const scanned = registry.spaces.map((space) => space.spaceId)
  const missing = []
  const created = []
  for (const space of registry.spaces) {
    const dir = join(root, SPACE_DIR, space.spaceKey)
    if (!existsSync(join(dir, DB_FILE))) continue
    const db = new mod.DatabaseSync(join(dir, DB_FILE))
    try {
      const names = tableNames(db)
      const tablesPresent = hasAllTables(names, DISTILL_TABLES)
      const columnsPresent = tablesPresent && hasDistillProgressColumns(db)
      if (tablesPresent && columnsPresent) continue
      missing.push(space.spaceId)
      db.exec('BEGIN IMMEDIATE')
      try {
        if (!tablesPresent) {
          db.exec(DISTILL_SCHEMA)
        } else {
          // Upgrade a distill_progress table created by the previous release:
          // additive columns only, existing rows keep next_seq and gain a
          // conservative start_seq=0 unless the explicit start boundary is
          // initialized by the service. No table or row is rewritten.
          const existingColumns = columnNames(db, 'distill_progress')
          if (!existingColumns.includes('start_seq')) {
            db.exec('ALTER TABLE distill_progress ADD COLUMN start_seq INTEGER NOT NULL DEFAULT 0')
          }
          if (!existingColumns.includes('start_initialized_at')) {
            db.exec('ALTER TABLE distill_progress ADD COLUMN start_initialized_at TEXT')
          }
          if (!existingColumns.includes('start_source')) {
            db.exec('ALTER TABLE distill_progress ADD COLUMN start_source TEXT')
          }
          if (!existingColumns.includes('intervals_json')) {
            db.exec("ALTER TABLE distill_progress ADD COLUMN intervals_json TEXT NOT NULL DEFAULT '[]'")
          }
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
      created.push(space.spaceId)
    } catch (error) {
      mapSqliteError(error, ERROR_CODES.STORAGE_UNAVAILABLE)
    } finally {
      try { db.close() } catch {}
    }
  }
  return {
    upgraded: created,
    distillTables: DISTILL_TABLES,
    distillProgressColumns: DISTILL_PROGRESS_COLUMNS,
    scope: {
      type: 'data-root',
      dataRoot: root,
      scannedSpaceIds: scanned,
      missingSpaceIds: missing,
      upgradedSpaceIds: created,
      allSpaces: true
    }
  }
}

export const providerCapabilities = Object.freeze({
  nodeSqlite: true,
  perSpaceDatabase: true,
  transactionalRevision: true,
  schemaVersion: CONTRACT_VERSION,
  extendedTables: ALL_EXTENDED_TABLES,
  distillTables: DISTILL_TABLES,
  distillProgressColumns: DISTILL_PROGRESS_COLUMNS,
  registryBindings: true,
  personRevisionHistory: true
})
