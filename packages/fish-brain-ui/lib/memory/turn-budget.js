// Same-native-turn cumulative output budget for the fish_memory_recall tool.
//
// Native contract (verified against rc.5 @deepseek-ai/dsh-agent-loop AND
// @deepseek-ai/dsh-tools — see report section 2):
// - one AbortSignal per answer turn (`phase.abort.signal`), replaced with a new
//   AbortController at the end of every turn (agent-loop index.js L941/L943/L1038);
// - every step and every tool call in that turn shares the same signal object
//   (L905 preStep, L1046 step, L506 executeToolCalls, L509-518 exec);
// - the registry hands the tool exactly that object: dsh-tools createExecution
//   L3259 `const signal = exec.signal`, L3268 puts it on the execution base, and
//   the tool's execute(args, exec) receives it (L866 / L2581). callId / token /
//   rootCallId change on every call, so only the signal identifies a turn;
// - the model cannot supply or influence that signal.
//
// LIFECYCLE / OWNER (per Codex #271 point 1):
// - The module-level ACTIVE registry is the EXPLICIT owner of every live ledger
//   and of every abort listener. A WeakMap alone is NOT treated as cleanup.
// - Release points, all on native available edges, no background timer:
//     (1) native `signal.addEventListener('abort', ..., {once:true})` — the
//         host-provided cancellation edge;
//     (2) trusted-owner rotation — opening a new ledger for the same ownerId
//         releases older ledgers of that owner beyond a small keep window;
//     (3) `disposeBudgets()` called from the plugin's dispose handle.
// - Honest guarantee: a normal turn end replaces the controller WITHOUT
//   aborting the old signal, so there is no native "turn finished" edge. Old
//   ledgers stay owned until owner rotation or plugin dispose releases them.
//   We do NOT claim GC frees them immediately: ACTIVE holds them until an
//   explicit release runs. Nothing leaks across turns/spaces/sessions because
//   ownership is per-signal and rotation/dispose are bounded.
//
// DELIVERY (per Codex #271 point 2):
// - NO cross-call content elision. A repeated call in the same turn returns the
//   same items again when the budget allows. The tool cannot observe whether a
//   prior result was actually accepted into model context or survived a
//   compaction, so it never treats "already delivered" as a reason to omit
//   content or emit a dangling source pointer. Every result carries its own
//   complete source/memoryId/revision pointers.
// - The only shared-turn effect is the cumulative CHARACTER budget. EVERY
//   result actually handed back to the model is charged by the exact character
//   count of its final serialization — including empty / exhausted /
//   budget-only envelopes. A response is never free: a caller cannot keep
//   emitting metadata-only JSON to dodge the ceiling (Codex #273 point 3).
//   When the ceiling cannot fit even the minimal honest envelope, the tool
//   switches to a bounded "stop" signal (compact empty envelope, exhausted=true
//   with zero content fields) and charges that envelope too, so the number of
//   such responses is itself bounded by the ceiling and the ledger genuinely
//   reaches the cap. No open-ended free metadata stream.
// - The charge uses `JSON.stringify(result).length` (the same bytes the model
//   sees after render), converged with the self-referential budget.usedChars
//   field; tests verify the SUM of every returned JSON length equals the
//   ledger usedChars, not just the self-reported field.
// - Identity/space isolation: each signal is its own ledger; a binding switch
//   re-queries the current bound space and never reuses a cached result; the
//   budget is per-turn, so switching binding cannot reset the ceiling.
// - Same revision but different relevant fragments are never fully suppressed;
//   selection itself stays source/revision scoped upstream.
//
// We count CHARACTERS of the fully serialized result, never tokens: no host
// tokenizer is assumed and no savings ratio is claimed.

// Explicit owner registry. signal -> { ledger, onAbort, ownerId, seq }.
/** @type {Map<object, {ledger:object, onAbort:Function, ownerId:string, seq:number}>} */
const ACTIVE = new Map()
let SEQ = 0
const OWNER_KEEP = 2 // keep the current plus one previous turn per owner

function isSignal(value) {
  return !!value && typeof value === 'object'
    && (value.aborted === true || value.aborted === false)
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function'
}

/** Release one signal's ledger and detach its native abort listener. Idempotent. */
export function releaseTurn(signal) {
  const entry = signal && ACTIVE.get(signal)
  if (!entry) return false
  if (typeof signal.removeEventListener === 'function') {
    signal.removeEventListener('abort', entry.onAbort)
  }
  entry.ledger.released = true
  entry.ledger.delivered = undefined
  ACTIVE.delete(signal)
  return true
}

/** Release every owned ledger. Called from the plugin dispose handle. */
export function disposeBudgets() {
  let released = 0
  for (const signal of [...ACTIVE.keys()]) {
    if (releaseTurn(signal)) released += 1
  }
  return released
}

/** Number of ledgers currently owned (tests / diagnostics only). */
export function activeLedgerCount() {
  return ACTIVE.size
}

function rotateOwner(ownerId, keep) {
  if (!ownerId || keep <= 0) return
  const owned = []
  for (const [signal, entry] of ACTIVE) {
    if (entry.ownerId === ownerId) owned.push([signal, entry])
  }
  if (owned.length <= keep) return
  owned.sort((a, b) => a[1].seq - b[1].seq)
  for (let index = 0; index < owned.length - keep; index += 1) {
    releaseTurn(owned[index][0])
  }
}

function getOrCreate(signal, ceiling, ownerId) {
  let entry = ACTIVE.get(signal)
  if (entry) return entry.ledger
  const ledger = {
    maxChars: Number.isSafeInteger(ceiling) && ceiling > 0 ? ceiling : 0,
    usedChars: 0,
    calls: 0,
    ownerId: ownerId || '',
    released: false
  }
  const onAbort = () => releaseTurn(signal)
  entry = { ledger, onAbort, ownerId: ownerId || '', seq: ++SEQ }
  ACTIVE.set(signal, entry)
  // Native cancellation edge: release the ledger as soon as the turn is
  // cancelled. {once:true} keeps the listener single-shot.
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) releaseTurn(signal)
  rotateOwner(ownerId, OWNER_KEEP)
  return ledger
}

/** Read-only snapshot for tests; never mutates the ledger. */
export function inspectLedger(signal) {
  if (!isSignal(signal)) return undefined
  const entry = ACTIVE.get(signal)
  if (!entry) return undefined
  const l = entry.ledger
  return {
    maxChars: l.maxChars,
    usedChars: l.usedChars,
    calls: l.calls,
    ownerId: l.ownerId,
    released: l.released
  }
}

/**
 * Converge the self-referential budget.usedChars field so that
 *   reported usedChars = priorUsed + JSON.stringify(result).length
 * holds on the FINAL bytes handed to the model. `result.budget.usedChars`
 * is set here (not by the builder) so a single authoritative charge path
 * covers content, empty and exhausted envelopes alike (Codex #273 point 3).
 * @returns {{result:object, renderedChars:number, totalUsed:number, converged:boolean}}
 */
export function convergeCharge(result, priorUsed) {
  let used = priorUsed
  let renderedChars = 0
  let converged = false
  for (let index = 0; index < 16; index += 1) {
    result.budget.usedChars = used
    renderedChars = JSON.stringify(result).length
    const next = priorUsed + renderedChars
    if (next === used) { converged = true; break }
    used = next
  }
  result.budget.usedChars = used
  renderedChars = JSON.stringify(result).length
  return { result, renderedChars, totalUsed: used, converged }
}

/**
 * Atomically decide and commit one recall result for the native turn.
 *
 * @param {object}   args
 * @param {object}   args.signal      shared native AbortSignal for this turn
 * @param {string}   [args.ownerId]   trusted session id used for owner rotation
 * @param {Array}    args.items       selected candidate items in final order
 * @param {Function} args.buildResult (admittedItems, turnSnapshot) => full
 *                                     result object, synchronous; every field
 *                                     except budget.usedChars is final here.
 * @param {object}   args.config      trusted plugin config: { maxChars }
 * @returns {null|{result:object|null, stats:object}} null when there is no
 *          trustworthy native signal (caller keeps single-call behaviour).
 */
export function commitTurn({ signal, ownerId, items, buildResult, config = {} }) {
  if (!isSignal(signal)) return null
  // A cancelled turn must not return buffered content nor reuse stale state.
  if (signal.aborted) {
    releaseTurn(signal)
    return {
      result: null,
      stats: { nativeLedger: true, cancelled: true, admitted: 0, charged: 0 }
    }
  }
  const ceiling = Number.isSafeInteger(config.maxChars) && config.maxChars > 0
    ? config.maxChars
    : 0
  const ledger = getOrCreate(signal, ceiling, ownerId)
  const priorUsed = ledger.usedChars
  const snapshotBefore = { maxChars: ledger.maxChars, usedChars: priorUsed, calls: ledger.calls }

  // Converge every candidate (from all items down to empty) against the SAME
  // cumulative rule: charge = final serialized length. No cross-call elision:
  // items are admitted as-is (only trimmed to fit), never filtered by what a
  // previous call handed back. A repeat returns the same content while budget
  // remains.
  let admitted = (items || []).slice()
  let packed = null
  for (;;) {
    const result = buildResult(admitted, snapshotBefore)
    const charge = convergeCharge(result, priorUsed)
    if (charge.totalUsed <= ledger.maxChars) {
      packed = { result, charge, admitted: admitted.length }
      break
    }
    if (admitted.length === 0) break
    admitted = admitted.slice(0, -1)
  }

  if (!packed) {
    // Even the empty envelope cannot fit the remaining budget. A normal turn
    // never reaches here because the ceiling is fixed at getOrCreate. Guard
    // against a too-small/trust-broken ceiling: stop with NO model-visible
    // content, charge nothing (there is no delivered result), and tell the
    // caller to fail closed. No unbounded free metadata stream is possible.
    return {
      result: null,
      stats: {
        nativeLedger: true,
        cancelled: false,
        admitted: 0,
        budgetTooSmall: true,
        renderedChars: 0,
        charged: 0,
        usedChars: ledger.usedChars,
        maxChars: ledger.maxChars,
        remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
        exhausted: true,
        calls: ledger.calls
      }
    }
  }

  // Honest "spent" envelope: when items were all trimmed but the empty
  // envelope still fits, flag exhausted=true and STILL charge its real bytes.
  if (packed.admitted === 0 && items.length > 0) {
    packed.result.budget.exhausted = true
    const re = convergeCharge(packed.result, priorUsed)
    if (re.totalUsed > ledger.maxChars) {
      return {
        result: null,
        stats: {
          nativeLedger: true, cancelled: false, admitted: 0,
          budgetTooSmall: true, renderedChars: 0, charged: 0,
          usedChars: ledger.usedChars, maxChars: ledger.maxChars,
          remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
          exhausted: true, calls: ledger.calls
        }
      }
    }
    packed = { result: re.result, charge: re, admitted: 0 }
  }

  // Single atomic commit: charge the exact serialized size of what is really
  // handed to the model — including empty/exhausted/budget-only envelopes.
  ledger.usedChars += packed.charge.renderedChars
  ledger.calls += 1
  return {
    result: packed.result,
    stats: {
      nativeLedger: true,
      cancelled: false,
      admitted: packed.admitted,
      renderedChars: packed.charge.renderedChars,
      charged: packed.charge.renderedChars,
      usedChars: ledger.usedChars,
      maxChars: ledger.maxChars,
      remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
      exhausted: packed.admitted === 0 && items.length > 0,
      converged: packed.charge.converged,
      calls: ledger.calls
    }
  }
}
