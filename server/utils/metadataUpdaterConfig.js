/**
 * Central configuration helper for the builtin metadata updater.
 *
 * The builtin metadata updater (Quick Match "Match All", automatic cover/metadata
 * fetching during scans) can overwrite metadata that is curated externally by the
 * book-processor pipeline. This helper is the single source of truth for whether
 * those automatic paths should be disabled.
 *
 * Currently driven by the DISABLE_BUILTIN_METADATA_UPDATER env var. A server
 * setting override is planned (see TODO.md T1.6/T1.7).
 *
 * @returns {boolean} true if the builtin metadata updater should be disabled
 */
function isBuiltinMetadataUpdaterDisabled() {
  return process.env.DISABLE_BUILTIN_METADATA_UPDATER === 'true'
}

module.exports = {
  isBuiltinMetadataUpdaterDisabled
}
