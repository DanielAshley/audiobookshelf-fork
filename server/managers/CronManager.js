const Sequelize = require('sequelize')
const cron = require('../libs/nodeCron')
const Logger = require('../Logger')
const Database = require('../Database')
const LibraryScanner = require('../scanner/LibraryScanner')

const ShareManager = require('./ShareManager')
const SuggestionController = require('../controllers/SuggestionController')

class CronManager {
  constructor(podcastManager, playbackSessionManager) {
    /** @type {import('./PodcastManager')} */
    this.podcastManager = podcastManager
    /** @type {import('./PlaybackSessionManager')} */
    this.playbackSessionManager = playbackSessionManager

    this.libraryScanCrons = []
    this.podcastCrons = []

    this.podcastCronExpressionsExecuting = []

    /** @type {NodeJS.Timeout|null} debounce timer for post-scan suggestion refresh */
    this._suggestionDebounceTimer = null
    /** @type {import('node-cron').ScheduledTask|null} */
    this._suggestionIntervalCron = null
  }

  /**
   * Initialize library scan crons & podcast download crons
   *
   * @param {import('../models/Library')[]} libraries
   */
  async init(libraries) {
    this.initOpenSessionCleanupCron()
    this.initLibraryScanCrons(libraries)
    await this.initPodcastCrons()
    this.initSuggestionRefreshCron()
  }

  /**
   * Schedule periodic suggestion refresh based on ServerSettings.suggestionRefreshHours.
   * Called on startup and should be re-called when the setting changes.
   */
  initSuggestionRefreshCron() {
    // Stop any existing interval cron
    if (this._suggestionIntervalCron) {
      this._suggestionIntervalCron.stop()
      this._suggestionIntervalCron = null
    }

    const settings = Database.serverSettings
    if (!settings?.aiEnabled) return

    const hours = settings.suggestionRefreshHours || 0
    if (!hours || hours <= 0) return

    // Build a valid cron expression for "every N hours"
    // node-cron supports */N for hours only if N divides 24; otherwise run at a fixed hour offset
    const expression = `0 */${hours} * * *`
    if (!cron.validate(expression)) {
      Logger.warn(`[CronManager] Invalid suggestion refresh cron expression "${expression}" for ${hours}h interval`)
      return
    }

    Logger.info(`[CronManager] Scheduling suggestion refresh cron every ${hours}h`)
    this._suggestionIntervalCron = cron.schedule(expression, () => {
      this.runSuggestionRefreshForAllUsers()
    })
  }

  /**
   * Debounced suggestion refresh — call this after a library scan or new-book event.
   * Waits 60 s before triggering so rapid sequential scans are collapsed into one refresh.
   */
  triggerSuggestionRefresh() {
    const settings = Database.serverSettings
    if (!settings?.aiEnabled) return

    if (this._suggestionDebounceTimer) clearTimeout(this._suggestionDebounceTimer)
    this._suggestionDebounceTimer = setTimeout(() => {
      this._suggestionDebounceTimer = null
      this.runSuggestionRefreshForAllUsers()
    }, 60 * 1000) // 60 s debounce
  }

  /**
   * Run next-book suggestion generation for every active user.
   * Errors per user are caught so one failure doesn't block others.
   */
  async runSuggestionRefreshForAllUsers() {
    const settings = Database.serverSettings
    if (!settings?.aiEnabled) return

    Logger.info('[CronManager] Running background suggestion refresh for all users (enqueueing worker)')
    try {
      const { enqueueSuggestionWorker } = require('../utils/suggestionWorkerEnqueue')
      const queueDir = process.env.SUGGESTION_WORKER_QUEUE_DIR || '/mnt/hdd1/git/hermes-workers/sections/abs-suggestions/queue'

      // Enqueue ONE request for all users (userId: null)
      try {
        enqueueSuggestionWorker({
          requestedAt: new Date().toISOString(),
          userId: null,
          reason: 'interval'
        }, queueDir)
      } catch (err) {
        Logger.error('[CronManager] Failed to enqueue suggestion refresh:', err)
      }

      Logger.info('[CronManager] Suggestion refresh enqueued for all users')
    } catch (err) {
      Logger.error('[CronManager] Failed to enqueue suggestion refresh:', err)
    }

    // Deterministic fallback fill for users with empty next-book cache
    try {
      const users = await Database.userModel.findAll({ where: { isActive: { [Sequelize.Op.not]: false } } })
      let fillCount = 0
      let alreadyCachedCount = 0

      for (const user of users) {
        try {
          const existingSuggestions = await Database.suggestionModel.findAll({
            where: { userId: user.id, type: 'next-book' },
            limit: 1
          })

          if (!existingSuggestions || existingSuggestions.length === 0) {
            await SuggestionController.generateNextBookSuggestions(user)
            fillCount++
          } else {
            alreadyCachedCount++
          }
        } catch (userErr) {
          Logger.error(`[CronManager] Failed to generate deterministic suggestions for user ${user.id}:`, userErr)
        }
      }

      Logger.info(`[CronManager] Deterministic suggestion fill complete: ${fillCount} users filled, ${alreadyCachedCount} users already had cache`)
    } catch (err) {
      Logger.error('[CronManager] Failed to run deterministic suggestion fill:', err)
    }
  }

  /**
   * Initialize open session & auth session cleanup cron
   * Runs every day at 00:30
   * Closes open share sessions that have not been updated in 24 hours
   * Closes open playback sessions that have not been updated in 36 hours
   * Cleans up expired auth sessions
   * Deactivates expired api keys
   * TODO: Clients should re-open the session if it is closed so that stale sessions can be closed sooner
   */
  initOpenSessionCleanupCron() {
    cron.schedule('30 0 * * *', async () => {
      Logger.debug('[CronManager] Open session cleanup cron executing')
      ShareManager.closeStaleOpenShareSessions()
      await this.playbackSessionManager.closeStaleOpenSessions()
      await Database.cleanupExpiredSessions()
      await Database.deactivateExpiredApiKeys()
    })
  }

  /**
   * Initialize library scan crons
   * @param {import('../models/Library')[]} libraries
   */
  initLibraryScanCrons(libraries) {
    for (const library of libraries) {
      if (library.settings.autoScanCronExpression) {
        this.startCronForLibrary(library)
      }
    }
  }

  /**
   * Start cron schedule for library
   *
   * @param {import('../models/Library')} _library
   */
  startCronForLibrary(_library) {
    Logger.debug(`[CronManager] Init library scan cron for ${_library.name} on schedule ${_library.settings.autoScanCronExpression}`)
    const libScanCron = cron.schedule(_library.settings.autoScanCronExpression, async () => {
      const library = await Database.libraryModel.findByIdWithFolders(_library.id)
      if (!library) {
        Logger.error(`[CronManager] Library not found for scan cron ${_library.id}`)
      } else {
        Logger.debug(`[CronManager] Library scan cron executing for ${library.name}`)
        LibraryScanner.scan(library)
      }
    })
    this.libraryScanCrons.push({
      libraryId: _library.id,
      expression: _library.settings.autoScanCronExpression,
      task: libScanCron
    })
  }

  /**
   *
   * @param {import('../models/Library')} library
   */
  removeCronForLibrary(library) {
    Logger.debug(`[CronManager] Removing library scan cron for ${library.name}`)
    this.libraryScanCrons = this.libraryScanCrons.filter((lsc) => lsc.libraryId !== library.id)
  }

  /**
   *
   * @param {import('../models/Library')} library
   */
  updateLibraryScanCron(library) {
    const expression = library.settings.autoScanCronExpression
    const existingCron = this.libraryScanCrons.find((lsc) => lsc.libraryId === library.id)

    if (!expression && existingCron) {
      if (existingCron.task.stop) existingCron.task.stop()

      this.removeCronForLibrary(library)
    } else if (!existingCron && expression) {
      this.startCronForLibrary(library)
    } else if (existingCron && existingCron.expression !== expression) {
      if (existingCron.task.stop) existingCron.task.stop()

      this.removeCronForLibrary(library)
      this.startCronForLibrary(library)
    }
  }

  /**
   * Init cron jobs for auto-download podcasts
   */
  async initPodcastCrons() {
    const cronExpressionMap = {}

    const podcastsWithAutoDownload = await Database.podcastModel.findAll({
      where: {
        autoDownloadEpisodes: true,
        autoDownloadSchedule: {
          [Sequelize.Op.not]: null
        }
      },
      include: {
        model: Database.libraryItemModel
      }
    })

    for (const podcast of podcastsWithAutoDownload) {
      if (!cronExpressionMap[podcast.autoDownloadSchedule]) {
        cronExpressionMap[podcast.autoDownloadSchedule] = {
          expression: podcast.autoDownloadSchedule,
          libraryItemIds: []
        }
      }
      cronExpressionMap[podcast.autoDownloadSchedule].libraryItemIds.push(podcast.libraryItem.id)
    }

    if (!Object.keys(cronExpressionMap).length) return

    Logger.debug(`[CronManager] Found ${Object.keys(cronExpressionMap).length} podcast episode schedules to start`)
    for (const expression in cronExpressionMap) {
      this.startPodcastCron(expression, cronExpressionMap[expression].libraryItemIds)
    }
  }

  startPodcastCron(expression, libraryItemIds) {
    try {
      if (!cron.validate(expression)) {
        Logger.error(`[CronManager] Invalid auto download schedule cron expression "${expression}" - not starting podcast episode check cron`)
        return
      }

      Logger.debug(`[CronManager] Scheduling podcast episode check cron "${expression}" for ${libraryItemIds.length} item(s)`)
      const task = cron.schedule(expression, () => {
        if (this.podcastCronExpressionsExecuting.includes(expression)) {
          Logger.warn(`[CronManager] Podcast cron "${expression}" is already executing`)
        } else {
          this.executePodcastCron(expression, libraryItemIds)
        }
      })
      this.podcastCrons.push({
        libraryItemIds,
        expression,
        task
      })
    } catch (error) {
      Logger.error(`[PodcastManager] Failed to schedule podcast cron ${expression}`, error)
    }
  }

  async executePodcastCron(expression) {
    const podcastCron = this.podcastCrons.find((cron) => cron.expression === expression)
    if (!podcastCron) {
      Logger.error(`[CronManager] Podcast cron not found for expression ${expression}`)
      return
    }
    this.podcastCronExpressionsExecuting.push(expression)

    const libraryItemIds = podcastCron.libraryItemIds
    Logger.debug(`[CronManager] Start executing podcast cron ${expression} for ${libraryItemIds.length} item(s)`)

    // Get podcast library items to check
    const libraryItems = []
    for (const libraryItemId of libraryItemIds) {
      const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
      if (!libraryItem) {
        Logger.error(`[CronManager] Library item ${libraryItemId} not found for episode check cron ${expression}`)
        podcastCron.libraryItemIds = podcastCron.libraryItemIds.filter((lid) => lid !== libraryItemId) // Filter it out
      } else {
        libraryItems.push(libraryItem)
      }
    }

    // Run episode checks
    for (const libraryItem of libraryItems) {
      const keepAutoDownloading = await this.podcastManager.runEpisodeCheck(libraryItem)
      if (!keepAutoDownloading) {
        // auto download was disabled
        podcastCron.libraryItemIds = podcastCron.libraryItemIds.filter((lid) => lid !== libraryItem.id) // Filter it out
      }
    }

    // Stop and remove cron if no more library items
    if (!podcastCron.libraryItemIds.length) {
      this.removePodcastEpisodeCron(podcastCron)
      return
    }

    Logger.debug(`[CronManager] Finished executing podcast cron ${expression} for ${libraryItems.length} item(s)`)
    this.podcastCronExpressionsExecuting = this.podcastCronExpressionsExecuting.filter((exp) => exp !== expression)
  }

  removePodcastEpisodeCron(podcastCron) {
    Logger.info(`[CronManager] Stopping & removing podcast episode cron for ${podcastCron.expression}`)
    if (podcastCron.task) podcastCron.task.stop()
    this.podcastCrons = this.podcastCrons.filter((pc) => pc.expression !== podcastCron.expression)
  }

  /**
   *
   * @param {import('../models/LibraryItem')} libraryItem
   */
  checkUpdatePodcastCron(libraryItem) {
    // Remove from old cron by library item id
    const existingCron = this.podcastCrons.find((pc) => pc.libraryItemIds.includes(libraryItem.id))
    if (existingCron) {
      existingCron.libraryItemIds = existingCron.libraryItemIds.filter((lid) => lid !== libraryItem.id)
      if (!existingCron.libraryItemIds.length) {
        this.removePodcastEpisodeCron(existingCron)
      }
    }

    // Add to cron or start new cron
    if (libraryItem.media.autoDownloadEpisodes && libraryItem.media.autoDownloadSchedule) {
      const cronMatchingExpression = this.podcastCrons.find((pc) => pc.expression === libraryItem.media.autoDownloadSchedule)
      if (cronMatchingExpression) {
        cronMatchingExpression.libraryItemIds.push(libraryItem.id)

        // TODO: Update after old model removed
        const podcastTitle = libraryItem.media.title || libraryItem.media.metadata?.title
        Logger.info(`[CronManager] Added podcast "${podcastTitle}" to auto dl episode cron "${cronMatchingExpression.expression}"`)
      } else {
        this.startPodcastCron(libraryItem.media.autoDownloadSchedule, [libraryItem.id])
      }
    }
  }
}
module.exports = CronManager