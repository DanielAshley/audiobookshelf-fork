/**
 * Central configuration helper for the builtin metadata updater.
 *
 * The builtin metadata updater (Quick Match "Match All", automatic cover/metadata
 * fetching during scans) can overwrite metadata that is curated externally by the
 * book-processor pipeline. This helper is the single source of truth for whether
 * those automatic paths should be disabled.
 *
 * Disabled when EITHER:
 *   - The DISABLE_BUILTIN_METADATA_UPDATER env var is set to 'true' (takes precedence), OR
 *   - The disableBuiltinMetadataUpdater server setting is true (toggled via the UI/API).
 *
 * @returns {boolean} true if the builtin metadata updater should be disabled
 */
function isBuiltinMetadataUpdaterDisabled() {
  // Env var takes precedence (allows override without touching the DB)
  if (process.env.DISABLE_BUILTIN_METADATA_UPDATER === 'true') return true

  // Fall back to the server setting (requires Database to be initialized)
  try {
    const Database = require('../Database')
    return !!Database.serverSettings?.disableBuiltinMetadataUpdater
  } catch {
    return false
  }
}

module.exports = {
  isBuiltinMetadataUpdaterDisabled
}
