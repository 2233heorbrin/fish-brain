// Pure incremental-distill rules. No sqlite / HTTP / host dependency: only the
// core pure helpers are imported. This module turns verified session events into
// bounded model input, validates the model's structured output against the real
// input boundary, and builds idempotent candidate rows.
//
// Trust rules enforced here (mirrors the core source contract):
//  - A model may only reference messageIds that actually arrived in THIS batch.
//    A forged messageId or a foreign spaceId/sessionKey is a fatal result error:
//    no candidate is written and the cursor must not advance.
//  - Source pointers stored on a candidate come from the real batch item, never
//    from any model-supplied source field.
//  - Role and source origin stay separated: assistant text can never be labelled
//    user_stated. A bad upgrade is downgraded with a reason code, not trusted.
//  - Only visible user/assistant prose is eligible. reasoning / tool-call /
//    system / credential / persona-injection text is excluded before the model
//    ever sees it.
import { ERROR_CODES, fail, sha256Hex, SOURCE_KINDS } from './core.js'

export const CANDIDATE_STATUS = Object.freeze(['pending', 'confirmed', 'rejected'])
export const DISTILL_REASON_CODES = Object.freeze([
  'EVIDENCE_MISSING',
  'ROLE_DOWNGRADED',
  'ORIGIN_NOT_VERBATIM',
  'TEXT_TRUNCATED',
  'INFERRED_ONLY',
  'SYSTEM_EXTRACTED',
  'MULTI_MESSAGE',
  'CREDENTIAL_EXCLUDED',
  'PERSONA_EXCLUDED',
  'NON_PROSE_EXCLUDED'
])

export const DISTILL_LIMITS = Object.freeze({
  title: 200,
  body: 4000,
  excerpt: 2000,
  reasonCodes: 16,
  candidates: 32,
  // One model call consumes at most this many eligible messages. planBatch
  // never advances the cursor past an eligible message it did not include, so
  // a large session is processed in consecutive batches without silent loss.
  batchItems: 40
})

// Common credential/persona markers. Matched case-insensitively against a single
// visible text block; a hit excludes the whole event from model input.
const CREDENTIAL_RE = /(\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|AKIA[0-9A-Z]{12,})\b|(?:api[_-]?key|access[_-]?token|password|secret|private[_-]?key)\s*[:=])/i
const PERSONA_RE = /(你是|system\s*prompt|system\s*message|人格设定|以下为系统|<\|system\|>|^#\s*persona)/i

function clampText(value, limit, code) {
  if (typeof value !== 'string') return ''
  if (value.length <= limit) return { text: value, truncated: false }
  return { text: value.slice(0, limit), truncated: true, code }
}

// Extract only visible prose from an event's content. content may be a plain
// string, an array of content blocks, or an object with a text/content field.
// Returns { text, excluded } where excluded is an array of reason codes.
export function extractVisibleText(content) {
  const excluded = []
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const parts = []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const type = String(block.type || '')
      if (type === 'thinking' || type === 'reasoning' || type.startsWith('tool')) {
        excluded.push('NON_PROSE_EXCLUDED')
        continue
      }
      if (type && type !== 'text' && type !== 'input_text' && type !== 'output_text') {
        excluded.push('NON_PROSE_EXCLUDED')
        continue
      }
      if (typeof block.text === 'string') parts.push(block.text)
    }
    text = parts.filter(Boolean).join('\n')
  } else if (content && typeof content === 'object') {
    if (typeof content.text === 'string') text = content.text
    else if (typeof content.content === 'string') text = content.content
  }
  text = String(text || '').replace(/\r\n?/g, '\n').trim()
  if (!text) return { text: '', excluded: [...new Set(excluded)] }
  if (CREDENTIAL_RE.test(text)) return { text: '', excluded: ['CREDENTIAL_EXCLUDED'] }
  if (PERSONA_RE.test(text)) return { text: '', excluded: ['PERSONA_EXCLUDED'] }
  return { text, excluded: [...new Set(excluded)] }
}

function safeSeq(value) {
  if (Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

// Normalize one raw session event into a bounded distill item. Returns null when
// the event is not eligible (non-fish / non-prose / system / tool / no text).
// `ctx` carries server-resolved space + session identity; model input never
// trusts a spaceId supplied on the event itself.
export function normalizeDistillEvent(event, ctx) {
  if (!event || typeof event !== 'object') return null
  const seq = safeSeq(event.seq ?? event.eventSeq)
  if (seq === null) return null
  const type = String(event.type || '')
  const role = String(event.role || (type.startsWith('user/') ? 'user' : type.startsWith('assistant/') ? 'assistant' : ''))
  if (role !== 'user' && role !== 'assistant') return null
  if (type.startsWith('system') || type.includes('tool') || type.includes('reasoning')) return null
  const messageId = event.messageId ?? event.id ?? (event.data && event.data.messageId)
  if (messageId === undefined || messageId === null || String(messageId) === '') return null
  const extracted = extractVisibleText(event.content ?? event.text ?? event.data?.content ?? event.data?.message?.content)
  if (!extracted.text) return null

  const originType = role === 'user' ? 'user_stated' : 'system_extracted'
  const contentHash = sha256Hex(extracted.text)
  const eventTime = event.time ?? event.eventTime ?? null
  const sourceRef = Object.freeze({
    verification: 'host',
    sessionId: ctx.sessionId,
    sessionCreatedAt: ctx.sessionCreatedAt,
    sessionKey: ctx.sessionKey,
    eventSeq: seq,
    messageId: String(messageId),
    role,
    eventTime: eventTime === undefined || eventTime === null ? null : String(eventTime),
    excerpt: extracted.text.length > DISTILL_LIMITS.excerpt ? extracted.text.slice(0, DISTILL_LIMITS.excerpt) : extracted.text,
    // The excerpt is only a pointer. textLength/excerptTruncated let confirm
    // decide whether a final body can still be claimed as the user's verbatim
    // words, and give the UI an explicit coverage range for long messages.
    textLength: extracted.text.length,
    excerptTruncated: extracted.text.length > DISTILL_LIMITS.excerpt
  })
  return Object.freeze({
    seq,
    messageId: String(messageId),
    role,
    originType,
    text: extracted.text,
    contentHash,
    eventTime: sourceRef.eventTime,
    sourceRef,
    // A single message longer than one model input is kept whole in the item
    // but flagged so the model input and the persisted candidate both carry an
    // explicit TEXT_TRUNCATED state instead of silently dropping the tail.
    textTruncatedForPrompt: extracted.text.length > DISTILL_LIMITS.body,
    excluded: extracted.excluded
  })
}

// Plan one incremental batch: only events with seq >= sinceSeq are considered.
// The cursor advances past every seq in the examined prefix (including excluded
// events, which were examined), but NEVER past an eligible message that was
// left for the next batch. This keeps model input, batch coverage and the
// persisted success cursor on the same authoritative boundary.
export function planBatch({ events, sinceSeq, spaceId, sessionKey, sessionId, sessionCreatedAt }) {
  const base = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0
  const raw = Array.isArray(events) ? events : []
  const ordered = raw
    .map((event) => ({ event, seq: safeSeq(event?.seq ?? event?.eventSeq) }))
    // sinceSeq is the next seq to process (== previous maxSeq + 1), so an
    // event AT sinceSeq is still new. Using `>` here would skip it forever.
    .filter((row) => row.seq !== null && row.seq >= base)
    .sort((a, b) => a.seq - b.seq)
  const ctx = { spaceId, sessionKey, sessionId, sessionCreatedAt }
  const items = []
  const skipped = []
  let examined = 0
  let cutoff = base - 1
  for (const row of ordered) {
    // Stop BEFORE an eligible message that would exceed the per-call limit.
    // That message and everything after it remains >= nextSeq, so a later run
    // (with or without new events) resumes exactly there.
    if (items.length >= DISTILL_LIMITS.batchItems) break
    examined += 1
    cutoff = row.seq
    const item = normalizeDistillEvent(row.event, ctx)
    if (item) items.push(item)
    else skipped.push({ seq: row.seq, reasonCodes: ['NON_PROSE_EXCLUDED'] })
  }
  items.sort((a, b) => a.seq - b.seq)
  const remainingRows = ordered.slice(examined)
  let remainingItems = 0
  for (const row of remainingRows) {
    if (normalizeDistillEvent(row.event, ctx)) remainingItems += 1
  }
  const hasMore = remainingRows.length > 0
  const maxSeq = examined > 0 ? cutoff : base
  const nextSeq = examined > 0 ? Math.max(base, cutoff + 1) : base
  return Object.freeze({
    spaceId,
    sessionKey,
    sessionId,
    sessionCreatedAt,
    sinceSeq: base,
    items: Object.freeze(items),
    skipped: Object.freeze(skipped),
    maxSeq,
    nextSeq,
    consumed: examined,
    hasMore,
    remaining: remainingRows.length,
    remainingItems
  })
}

export function stableCandidateId({ spaceId, sessionKey, sourceSeq, messageId, contentHash }) {
  return sha256Hex(`${spaceId}\u0000${sessionKey}\u0000${sourceSeq}\u0000${messageId}\u0000${contentHash}`)
}

function sanitizeReasonCodes(value) {
  const allowed = new Set(DISTILL_REASON_CODES)
  const out = []
  const raw = Array.isArray(value) ? value : []
  for (const code of raw) {
    const key = String(code || '')
    if (allowed.has(key) && !out.includes(key)) out.push(key)
    if (out.length >= DISTILL_LIMITS.reasonCodes) break
  }
  return out
}

// Validate the model's structured output against the REAL input boundary.
// Fatal (throws DISTILL_MODEL_RESULT_INVALID): wrong shape, forged messageId,
// foreign spaceId/sessionKey, mismatched sourceSeq, invalid originType.
// Non-fatal: role upgrade is downgraded; text is clamped; reason codes whitelisted.
export function validateRefinement({ result, items, batch }) {
  const fatal = (message, detail) => fail(ERROR_CODES.DISTILL_MODEL_RESULT_INVALID, message, detail)
  if (!result || typeof result !== 'object' || !Array.isArray(result.candidates)) {
    fatal('model result must be an object with a candidates array')
  }
  const byMessage = new Map()
  for (const item of items) {
    if (!byMessage.has(item.messageId)) byMessage.set(item.messageId, item)
  }
  const accepted = []
  const rejected = []
  const seen = new Set()
  const rawCandidates = result.candidates.slice(0, DISTILL_LIMITS.candidates + 1)
  for (const candidate of rawCandidates) {
    if (!candidate || typeof candidate !== 'object') {
      rejected.push({ reason: 'INVALID_SHAPE' })
      continue
    }
    const messageId = candidate.messageId === undefined || candidate.messageId === null
      ? null : String(candidate.messageId)
    if (!messageId || !byMessage.has(messageId)) {
      // A messageId never present in this batch is a forged reference.
      fatal('model referenced a messageId absent from the batch', { messageId })
    }
    if (candidate.spaceId !== undefined && String(candidate.spaceId) !== batch.spaceId) {
      fatal('model referenced a foreign spaceId', { spaceId: candidate.spaceId })
    }
    if (candidate.sessionKey !== undefined && String(candidate.sessionKey) !== batch.sessionKey) {
      fatal('model referenced a foreign sessionKey', { sessionKey: candidate.sessionKey })
    }
    const item = byMessage.get(messageId)
    if (candidate.sourceSeq !== undefined && safeSeq(candidate.sourceSeq) !== item.seq) {
      fatal('model sourceSeq does not match the real event', { messageId, sourceSeq: candidate.sourceSeq })
    }
    if (!SOURCE_KINDS.includes(candidate.originType)) {
      fatal('model returned an invalid originType', { messageId, originType: candidate.originType })
    }
    if (seen.has(messageId)) {
      // Duplicate refinement of the same message collapses to the first result.
      continue
    }
    seen.add(messageId)

    let originType = candidate.originType
    const reasons = sanitizeReasonCodes(candidate.reasonCodes)
    const title = clampText(candidate.title, DISTILL_LIMITS.title, 'TEXT_TRUNCATED')
    const body = clampText(candidate.body === undefined ? candidate.title : candidate.body, DISTILL_LIMITS.body, 'TEXT_TRUNCATED')
    if (!title.text || !body.text) {
      rejected.push({ messageId, reason: 'EVIDENCE_MISSING' })
      continue
    }
    // Origin follows how the content was formed, not just the message role.
    // A model summary/rewrite of a user message is not the user's words: it
    // stays user-role but is stored as system_extracted. Only verbatim user
    // text may keep user_stated.
    if (originType === 'user_stated') {
      if (item.role !== 'user') {
        originType = 'model_inferred'
        if (!reasons.includes('ROLE_DOWNGRADED')) reasons.unshift('ROLE_DOWNGRADED')
      } else if (body.text.trim() !== item.text.trim()) {
        originType = 'system_extracted'
        if (!reasons.includes('ORIGIN_NOT_VERBATIM')) reasons.unshift('ORIGIN_NOT_VERBATIM')
      }
    }
    if (originType === 'model_inferred' && !reasons.includes('INFERRED_ONLY') && reasons.length === 0) {
      reasons.push('INFERRED_ONLY')
    }
    if (originType === 'system_extracted' && !reasons.includes('SYSTEM_EXTRACTED')) {
      reasons.push('SYSTEM_EXTRACTED')
    }
    if (title.truncated || body.truncated || item.textTruncatedForPrompt) {
      // A source message longer than one model input keeps an explicit
      // truncation state and its full length in sourceRef; it is never a
      // silent full success.
      if (!reasons.includes('TEXT_TRUNCATED')) reasons.push('TEXT_TRUNCATED')
    }
    accepted.push({
      messageId,
      sourceSeq: item.seq,
      originType,
      title: title.text,
      body: body.text,
      reasonCodes: reasons.slice(0, DISTILL_LIMITS.reasonCodes),
      // Source pointer copied from the REAL batch item, never from the model.
      sourceRef: item.sourceRef,
      contentHash: item.contentHash
    })
  }
  if (rawCandidates.length > DISTILL_LIMITS.candidates) {
    rejected.push({ reason: 'CANDIDATE_LIMIT' })
  }
  return Object.freeze({ accepted: Object.freeze(accepted), rejected: Object.freeze(rejected) })
}

// Build the candidate rows to persist from validated refinements.
export function buildCandidates({ validated, batch }) {
  const now = new Date().toISOString()
  return validated.accepted.map((entry) => {
    const candidateId = stableCandidateId({
      spaceId: batch.spaceId,
      sessionKey: batch.sessionKey,
      sourceSeq: entry.sourceSeq,
      messageId: entry.messageId,
      contentHash: entry.contentHash
    })
    return Object.freeze({
      candidateId,
      spaceId: batch.spaceId,
      sessionKey: batch.sessionKey,
      sourceSeq: entry.sourceSeq,
      messageId: entry.messageId,
      originType: entry.originType,
      title: entry.title,
      body: entry.body,
      sourceRef: entry.sourceRef,
      reasonCodes: entry.reasonCodes,
      sourceHash: entry.contentHash,
      status: 'pending',
      createdAt: now,
      updatedAt: now
    })
  })
}
