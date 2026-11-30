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
// - The only shared-turn effect is the cumulative CHARACTER budget: once the
//   ceiling is genuinely spent, an empty result with exhausted=true is returned
//   (a stated capability limit, not an assumption that content was delivered).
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
 * Atomically decide and commit one recall result for the native turn.
 *
 * @param {object}   args
 * @param {object}   args.signal      shared native AbortSignal for this turn
 * @param {string}   [args.ownerId]   trusted session id used for owner rotation
 * @param {Array}    args.items       selected candidate items in final order
 * @param {Function} args.buildResult (admittedItems, turnSnapshot) => full
 *                                     result object, synchronous; it folds the
 *                                     turn snapshot into budget so the final
 *                                     `budget.usedChars` counts every field.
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
      stats: { nativeLedger: true, cancelled: true, admitted: 0 }
    }
  }
  const ceiling = Number.isSafeInteger(config.maxChars) && config.maxChars > 0
    ? config.maxChars
    : 0
  const ledger = getOrCreate(signal, ceiling, ownerId)
  const remaining = Math.max(0, ledger.maxChars - ledger.usedChars)
  const snapshotBefore = { maxChars: ledger.maxChars, usedChars: ledger.usedChars, calls: ledger.calls }

  // Converge on the full serialized result fitting the remaining same-turn
  // budget. No cross-call elision: `items` are admitted as-is (only trimmed to
  // fit the character ceiling), never filtered by what a previous call handed
  // back. A repeat therefore returns the same content while budget remains.
  let admitted = (items || []).slice()
  let result = null
  let renderedChars = 0
  for (;;) {
    result = buildResult(admitted, snapshotBefore)
    renderedChars = JSON.stringify(result).length
    if (renderedChars <= remaining) break
    if (admitted.length === 0) break
    admitted = admitted.slice(0, -1)
  }

  // Honesty gate: never report used <= max while handing back content that does
  // not fit. When even the empty envelope cannot fit the remaining budget,
  // return an empty-items result and do NOT charge the ledger (no memory
  // content is injected), with exhausted=true. This is a real capability limit,
  // not an elision based on assumed delivery.
  const fits = admitted.length > 0 && renderedChars <= remaining
  if (!fits) {
    const empty = buildResult([], snapshotBefore)
    empty.budget.exhausted = true
    for (let index = 0; index < 4; index += 1) empty.budget.usedChars = JSON.stringify(empty).length
    ledger.calls += 1
    return {
      result: empty,
      stats: {
        nativeLedger: true,
        cancelled: false,
        admitted: 0,
        renderedChars: JSON.stringify(empty).length,
        charged: 0,
        usedChars: ledger.usedChars,
        maxChars: ledger.maxChars,
        remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
        exhausted: true,
        calls: ledger.calls
      }
    }
  }

  // Single atomic commit: charge the exact serialized size of what is really
  // handed to the model. No delivered-version map is kept — the tool never
  // assumes a prior result is still in the model's usable context.
  ledger.usedChars += renderedChars
  ledger.calls += 1
  return {
    result,
    stats: {
      nativeLedger: true,
      cancelled: false,
      admitted: admitted.length,
      renderedChars,
      charged: renderedChars,
      usedChars: ledger.usedChars,
      maxChars: ledger.maxChars,
      remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
      exhausted: false,
      calls: ledger.calls
    }
  }
}
