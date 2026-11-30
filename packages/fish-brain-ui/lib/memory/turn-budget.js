// Same-native-turn output budget and cross-call repetition control for the
// fish_memory_recall tool.
//
// Native contract (verified against rc.5 @deepseek-ai/dsh-agent-loop):
// - one AbortSignal per answer turn (`phase.abort.signal`), replaced with a new
//   AbortController at the end of every turn (index.js L941/L943/L1038);
// - every step and every tool call in that turn shares the same signal object
//   (L905 preStep, L1046 step, L506 executeToolCalls, L509-518 exec);
// - the model cannot supply or influence that signal; callId / token /
//   rootCallId are per-call correlation values that change on every call.
//
// The shared per-turn signal is therefore the only trustworthy native identity
// for "same answer turn". We key the ledger with WeakMap<signal, ledger>:
// - a new signal (next turn) gives a fresh ledger automatically;
// - entries are garbage-collected with the signal, so no manual dispose is
//   needed and nothing leaks across turns/spaces/sessions;
// - cancellation is observable (`signal.aborted`) and never refunds content
//   already delivered, because commit happens synchronously at the very end.
//
// `commitTurn` is deliberately SYNCHRONOUS with no await inside. Concurrent
// calls in one turn (which share the signal) each run their async work first,
// then commit in one atomic step on the single-threaded event loop, so the
// shared budget cannot be double-spent. A call that fails or is cancelled
// before commit leaves the ledger untouched: no phantom charge, no refund of
// already-delivered content.
//
// We count CHARACTERS of the fully serialized result, never tokens: no host
// tokenizer is assumed and no savings ratio is claimed.

/** @type {WeakMap<object, object>} */
const LEDGERS = new WeakMap()

function isSignal(value) {
  return !!value && typeof value === 'object'
    && (value.aborted === true || value.aborted === false)
    && typeof value.addEventListener === 'function'
}

function getOrCreate(signal, ceiling) {
  let ledger = LEDGERS.get(signal)
  if (!ledger) {
    ledger = {
      maxChars: Number.isSafeInteger(ceiling) && ceiling > 0 ? ceiling : 0,
      usedChars: 0,
      calls: 0,
      // evidenceKey -> serialized chars at the time it was first delivered in
      // this turn. Only versions actually returned to the model are recorded.
      delivered: new Map()
    }
    LEDGERS.set(signal, ledger)
  }
  return ledger
}

/** Read-only snapshot for tests; never mutates the ledger. */
export function inspectLedger(signal) {
  if (!isSignal(signal)) return undefined
  const ledger = LEDGERS.get(signal)
  if (!ledger) return undefined
  return {
    maxChars: ledger.maxChars,
    usedChars: ledger.usedChars,
    calls: ledger.calls,
    deliveredKeys: [...ledger.delivered.keys()]
  }
}

/**
 * Atomically decide and commit one recall result for the native turn.
 *
 * @param {object}   args
 * @param {object}   args.signal      shared native AbortSignal for this turn
 * @param {Array}    args.items       selected candidate items in final order
 * @param {Function} args.buildResult (admittedItems, turnSnapshot) => full
 *                                     result object, synchronous; it folds the
 *                                     turn snapshot into budget so the final
 *                                     `budget.usedChars` counts every field.
 * @param {Function} args.keyOf       (item) => stable evidence key or ''
 * @param {object}   args.config      trusted plugin config: { maxChars }
 * @returns {null|{result:object|null, stats:object}} null when there is no
 *          trustworthy native signal (caller keeps single-call behaviour).
 */
export function commitTurn({ signal, items, buildResult, keyOf, config = {} }) {
  if (!isSignal(signal)) return null
  // A cancelled turn must not return buffered content nor reuse stale state.
  if (signal.aborted) {
    return {
      result: null,
      stats: { nativeLedger: true, cancelled: true, skippedDuplicates: 0 }
    }
  }
  const ceiling = Number.isSafeInteger(config.maxChars) && config.maxChars > 0
    ? config.maxChars
    : 0
  const ledger = getOrCreate(signal, ceiling)
  const remaining = Math.max(0, ledger.maxChars - ledger.usedChars)
  const snapshotBefore = { maxChars: ledger.maxChars, usedChars: ledger.usedChars, calls: ledger.calls }

  // Only versions already delivered *in this turn* are repetitions. New
  // revisions, new facts and different sources have different keys and pass.
  const fresh = []
  let skippedDuplicates = 0
  for (const item of items || []) {
    const key = keyOf(item)
    if (key && ledger.delivered.has(key)) { skippedDuplicates += 1; continue }
    fresh.push(item)
  }
  const allDuplicates = fresh.length === 0

  // Converge on the full serialized result fitting the remaining same-turn
  // budget. buildResult includes the envelope, budget and turn snapshot in its
  // own serialization; we keep trimming items until the charged size fits.
  let admitted = fresh.slice()
  let result = null
  let renderedChars = 0
  for (;;) {
    result = buildResult(admitted, snapshotBefore)
    renderedChars = JSON.stringify(result).length
    if (renderedChars <= remaining) break
    if (admitted.length === 0) break
    admitted = admitted.slice(0, -1)
  }

  // Honesty gate: never report used <= max while actually handing back a
  // result that does not fit. When the remaining budget cannot hold even the
  // trimmed result, return an empty-items result and do NOT charge the ledger
  // (no memory content is injected), with exhausted=true. All-duplicates is a
  // separate, non-exhausting case (the user is simply re-asking this turn).
  const fits = admitted.length > 0 && renderedChars <= remaining
  if (!fits) {
    const exhausted = !allDuplicates
    const empty = buildResult([], snapshotBefore)
    empty.budget.exhausted = exhausted
    empty.budget.duplicateOnly = allDuplicates
    // Converge usedChars once more after adding the two flags.
    for (let index = 0; index < 4; index += 1) empty.budget.usedChars = JSON.stringify(empty).length
    ledger.calls += 1
    return {
      result: empty,
      stats: {
        nativeLedger: true,
        cancelled: false,
        skippedDuplicates,
        admitted: 0,
        renderedChars: JSON.stringify(empty).length,
        charged: 0,
        usedChars: ledger.usedChars,
        maxChars: ledger.maxChars,
        remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
        exhausted,
        duplicateOnly: allDuplicates,
        calls: ledger.calls
      }
    }
  }

  // Single atomic commit: charge the exact serialized size of what is really
  // handed to the model, and mark those versions delivered in this turn.
  ledger.usedChars += renderedChars
  ledger.calls += 1
  for (const item of admitted) {
    const key = keyOf(item)
    if (key) ledger.delivered.set(key, renderedChars)
  }
  return {
    result,
    stats: {
      nativeLedger: true,
      cancelled: false,
      skippedDuplicates,
      admitted: admitted.length,
      renderedChars,
      charged: renderedChars,
      usedChars: ledger.usedChars,
      maxChars: ledger.maxChars,
      remainingChars: Math.max(0, ledger.maxChars - ledger.usedChars),
      exhausted: false,
      duplicateOnly: false,
      calls: ledger.calls
    }
  }
}
