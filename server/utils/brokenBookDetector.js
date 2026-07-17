const { Sequelize } = require('sequelize')
const Logger = require('../Logger')
const Database = require('../Database')

/**
 * Broken-book detection for the auto-fix flow (Epic 13, T13.5).
 *
 * The library invariant is one leaf directory = one book with ONE audio file
 * (the book-processor pipeline always outputs a single .m4b). ABS folds a
 * multi-audio-file directory into a single book item at scan time, so a book
 * whose `audioFiles` array holds 2+ entries IS the broken-directory state —
 * detection is a DB query, not a directory walk. See
 * docs/reprocess-pipeline.md § Auto-fix.
 */

/** A broken item is permanently skipped after this many failed auto jobs */
const MAX_FAILED_AUTO_ATTEMPTS = 2

/**
 * Pure eligibility decision for one broken item (rules 3 + 4 of the design;
 * the global no-active-job rule belongs to the sweep caller).
 *
 * @param {{ failedAutoCount: number, createdByCompletedAutoJob: boolean }} args
 * @returns {{ eligible: boolean, reason: (string|null) }}
 */
function decideEligibility({ failedAutoCount, createdByCompletedAutoJob }) {
  if (createdByCompletedAutoJob) {
    return { eligible: false, reason: 'item was created by a completed auto-fix but is still broken — needs manual attention' }
  }
  if (failedAutoCount >= MAX_FAILED_AUTO_ATTEMPTS) {
    return { eligible: false, reason: `auto-fix already failed ${failedAutoCount}x — attempt cap reached, fix manually via the item action` }
  }
  return { eligible: true, reason: null }
}

/**
 * Filter book items to those eligible for an automatic re-process (rules 3+4),
 * oldest first. Ineligible items are logged (warn) and skipped. Shared by the
 * multi-file and missing-cover detectors — two grouped history queries, not
 * per-item.
 *
 * @param {import('../models/LibraryItem')[]} items - already-ordered candidates
 * @param {string} label - detector name for the skip log
 * @returns {Promise<import('../models/LibraryItem')[]>}
 */
async function filterEligible(items, label) {
  if (!items.length) return []

  const ids = items.map((li) => li.id)
  const failedAutoJobs = await Database.reprocessJobModel.findAll({
    where: { oldLibraryItemId: ids, triggeredBy: 'auto', status: 'failed' },
    attributes: ['oldLibraryItemId']
  })
  const completedAutoCreations = await Database.reprocessJobModel.findAll({
    where: { newLibraryItemId: ids, triggeredBy: 'auto', status: 'complete' },
    attributes: ['newLibraryItemId']
  })
  const failedCountByItemId = new Map()
  for (const job of failedAutoJobs) {
    failedCountByItemId.set(job.oldLibraryItemId, (failedCountByItemId.get(job.oldLibraryItemId) || 0) + 1)
  }
  const createdByAutoItemIds = new Set(completedAutoCreations.map((job) => job.newLibraryItemId))

  const eligibleItems = []
  for (const item of items) {
    const decision = decideEligibility({
      failedAutoCount: failedCountByItemId.get(item.id) || 0,
      createdByCompletedAutoJob: createdByAutoItemIds.has(item.id)
    })
    if (decision.eligible) {
      eligibleItems.push(item)
    } else {
      Logger.warn(`[brokenBookDetector] Skipping ${label} item "${item.id}" (${item.path}): ${decision.reason}`)
    }
  }
  return eligibleItems
}

/**
 * Find book items whose directory holds 2+ audio files and that are eligible
 * for an automatic re-process, oldest first (Epic 13, T13.5).
 *
 * @param {string} [libraryId] - restrict to one library (post-scan sweep); all book items otherwise
 * @returns {Promise<import('../models/LibraryItem')[]>}
 */
async function findBrokenBookItems(libraryId = null) {
  const andConditions = [{ mediaType: 'book' }, Sequelize.literal('(SELECT json_array_length(b.audioFiles) FROM books b WHERE b.id = libraryItem.mediaId) > 1')]
  if (libraryId) andConditions.push({ libraryId })

  const items = await Database.libraryItemModel.findAll({
    where: { [Sequelize.Op.and]: andConditions },
    order: [['createdAt', 'ASC']]
  })
  return filterEligible(items, 'broken (multi-file)')
}

/**
 * Find book items that show a placeholder cover AND have no cover to fall back
 * on — no cover file/path AND no embedded cover art in any audio file — so a
 * re-process is the only way to get one (book-processor fetches + embeds a
 * cover during identification). Books that merely lack a `coverPath` but DO
 * carry embedded art are excluded: a normal library rescan extracts those, no
 * pipeline run needed. Eligible items only, oldest first.
 *
 * @param {string} [libraryId] - restrict to one library; all book items otherwise
 * @returns {Promise<import('../models/LibraryItem')[]>}
 */
async function findCoverlessBookItems(libraryId = null) {
  // No book cover row/path, and no audio file carries an embedded cover.
  const noCover = Sequelize.literal(
    `(SELECT (b.coverPath IS NULL OR b.coverPath = '') AND NOT EXISTS (SELECT 1 FROM json_each(b.audioFiles) af WHERE json_extract(af.value, '$.embeddedCoverArt') IS NOT NULL) FROM books b WHERE b.id = libraryItem.mediaId)`
  )
  const andConditions = [{ mediaType: 'book' }, noCover]
  if (libraryId) andConditions.push({ libraryId })

  const items = await Database.libraryItemModel.findAll({
    where: { [Sequelize.Op.and]: andConditions },
    order: [['createdAt', 'ASC']]
  })
  return filterEligible(items, 'missing-cover')
}

module.exports = { findBrokenBookItems, findCoverlessBookItems, decideEligibility, MAX_FAILED_AUTO_ATTEMPTS }
