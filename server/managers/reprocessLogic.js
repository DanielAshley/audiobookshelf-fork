const Path = require('path')

/**
 * Pure decision logic for the reprocess flow (Epic 11), split out from
 * ReprocessManager so it has no heavy deps and is fully unit-testable.
 */

/**
 * State-machine step: given the handoff dir occupancy, what status/stage is the
 * active job in? `kind` names which terminal dir holds the output (for the result path).
 *
 * @param {{ newCount:number, completeCount:number, reviewCount:number, fixCount:number }} counts
 * @returns {{ status:string, stage:string, terminal:boolean, kind:('complete'|'review'|'fix'|null) }}
 */
function decideStatus({ newCount, completeCount, reviewCount, fixCount }) {
  if (completeCount) return { status: 'completing', stage: 'complete', terminal: true, kind: 'complete' }
  if (reviewCount) return { status: 'review', stage: 'review', terminal: true, kind: 'review' }
  if (fixCount) return { status: 'fix', stage: 'fix', terminal: true, kind: 'fix' }
  if (!newCount) return { status: 'processing', stage: 'processing', terminal: false, kind: null }
  return { status: 'staging', stage: 'staged', terminal: false, kind: null }
}

/**
 * Path mapping for the apply step: where the corrected book lands in the library
 * and whether that equals the old item's path (→ in-place rescan vs delete+recreate).
 *
 * @param {{ completePath:string, bookDir:string, libraryRoot:string, oldPath:string }} args
 * @returns {{ destTop:string, newBookPath:string, samePath:boolean }}
 */
function computeApplyPaths({ completePath, bookDir, libraryRoot, oldPath }) {
  const destTop = Path.join(libraryRoot, Path.basename(completePath))
  const newBookPath = Path.join(destTop, Path.relative(completePath, bookDir))
  const samePath = Path.resolve(newBookPath) === Path.resolve(oldPath)
  return { destTop, newBookPath, samePath }
}

/**
 * Is `childPath` equal to, or nested inside, `parentPath`? Pure string check —
 * callers must pass already-resolved (realpath'd) paths for physical accuracy.
 * Used to guard the old-folder removal: the old path must never be deleted when
 * the just-written tree lives at or under it (T12.3).
 *
 * @param {string} childPath
 * @param {string} parentPath
 * @returns {boolean}
 */
function isPathWithin(childPath, parentPath) {
  const child = Path.resolve(childPath)
  const parent = Path.resolve(parentPath)
  return child === parent || child.startsWith(parent + Path.sep)
}

/**
 * Correlation check before the destructive apply step (T12.2): the pipeline
 * output must carry the `.abs-item-id` marker of the job's item. A MISSING
 * marker is a hard fail — output that can't be proven to belong to this job
 * must never drive a delete of the job's library item.
 *
 * @param {{ markerId: (string|null), expectedItemId: string }} args
 * @returns {{ ok: boolean, reason: (string|null) }}
 */
function checkOutputMarker({ markerId, expectedItemId }) {
  if (!markerId) return { ok: false, reason: 'Pipeline output has no .abs-item-id marker — refusing to apply unverifiable output' }
  if (markerId !== expectedItemId) return { ok: false, reason: `.abs-item-id mismatch (${markerId} != ${expectedItemId})` }
  return { ok: true, reason: null }
}

/**
 * Post-scan validation of the corrected item (T12.4): the original library item
 * may only be destroyed once the replacement is proven to be a playable book —
 * at least one audio track with a real duration. A partial/empty corrected tree
 * (cover only, audio still flushing) must fail the job instead.
 *
 * @param {{ audioFileCount: number, totalDuration: number }} args
 * @returns {{ ok: boolean, reason: (string|null) }}
 */
function validateCorrectedItem({ audioFileCount, totalDuration }) {
  if (!audioFileCount) return { ok: false, reason: 'Corrected item has no audio tracks' }
  if (!totalDuration || totalDuration <= 0) return { ok: false, reason: 'Corrected item has zero total duration' }
  return { ok: true, reason: null }
}

/**
 * Promise-chain serializer (T12.1): `run(fn)` executes `fn` only after every
 * previously submitted fn has settled, making a check-then-create sequence
 * atomic within this process. Each call resolves/rejects with its own fn's
 * outcome; a prior fn's failure never leaks into the next.
 *
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>}
 */
function createSerializer() {
  let chain = Promise.resolve()
  return function run(fn) {
    const result = chain.then(fn, fn)
    chain = result.then(
      () => {},
      () => {}
    )
    return result
  }
}

module.exports = { decideStatus, computeApplyPaths, checkOutputMarker, createSerializer, isPathWithin, validateCorrectedItem }
