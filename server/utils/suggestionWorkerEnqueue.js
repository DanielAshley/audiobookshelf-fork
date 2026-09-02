'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Logger = require('../Logger');

/**
 * Atomically writes a suggestion worker request file.
 * Uses temporary file + rename for atomicity.
 * @param {Object} request - { requestedAt: ISO string, userId: string|null, reason: 'manual'|'scan'|'interval' }
 * @param {string} queueDir - Directory where request.json should be written
 */
function enqueueSuggestionWorker(request, queueDir) {
  // Ensure queue directory exists
  if (!fs.existsSync(queueDir)) {
    try {
      fs.mkdirSync(queueDir, { recursive: true });
    } catch (err) {
      Logger.error(`[SuggestionWorkerEnqueue] Failed to create queue directory ${queueDir}:`, err);
      throw err;
    }
  }

  const requestPath = path.join(queueDir, 'request.json');
  const tempPath = requestPath + '.tmp';

  try {
    // Write to temporary file
    fs.writeFileSync(tempPath, JSON.stringify(request, null, 2));
    // Atomic rename
    fs.renameSync(tempPath, requestPath);
    Logger.debug(`[SuggestionWorkerEnqueue] Enqueued suggestion worker request for userId ${request.userId || '(all)'} with reason ${request.reason}`);
  } catch (err) {
    // Clean up temp file if it exists
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch (unlinkErr) {
        Logger.warn(`[SuggestionWorkerEnqueue] Failed to clean up temp file ${tempPath}:`, unlinkErr);
      }
    }
    Logger.error(`[SuggestionWorkerEnqueue] Failed to enqueue suggestion worker request:`, err);
    throw err;
  }
}

module.exports = { enqueueSuggestionWorker };