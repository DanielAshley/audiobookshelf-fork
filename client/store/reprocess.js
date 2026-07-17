import Vue from 'vue'

/**
 * Live "this book is being reprocessed through book-processor" state.
 *
 * Keyed by the library item id currently in flight (oldLibraryItemId). Seeded
 * once on socket connect via GET /api/reprocess-jobs/active, then kept live by
 * the `reprocess_jobs_updated` socket event (admin only), which carries the
 * item id + status. Terminal statuses (complete/failed) clear the entry.
 *
 * Consumed by the library grid book card overlay and the item page banner.
 */

const ACTIVE_STATUSES = ['queued', 'staging', 'processing', 'review', 'fix', 'completing']

export const state = () => ({
  // itemId -> { status, stage }
  activeByItemId: {}
})

export const getters = {
  isReprocessing: (state) => (libraryItemId) => {
    return !!state.activeByItemId[libraryItemId]
  },
  getReprocessState: (state) => (libraryItemId) => {
    return state.activeByItemId[libraryItemId] || null
  },
  anyActive: (state) => {
    return Object.keys(state.activeByItemId).length > 0
  }
}

export const actions = {
  // Seed from the API on (re)connect
  async loadActive({ commit }) {
    const data = await this.$axios.$get('/api/reprocess-jobs/active').catch(() => null)
    if (!data?.jobs) return
    const map = {}
    for (const job of data.jobs) {
      if (job.oldLibraryItemId) map[job.oldLibraryItemId] = { status: job.status, stage: job.stage }
    }
    commit('setActive', map)
  }
}

export const mutations = {
  setActive(state, map) {
    state.activeByItemId = map || {}
  },
  // Apply one `reprocess_jobs_updated` socket payload
  applyUpdate(state, payload) {
    if (!payload) return
    const itemId = payload.oldLibraryItemId
    if (!itemId) return
    const isActive = ACTIVE_STATUSES.includes(payload.status)
    if (isActive) {
      Vue.set(state.activeByItemId, itemId, { status: payload.status, stage: payload.stage || null })
    } else {
      // terminal (complete/failed) — clear the in-flight indicator for this item
      Vue.delete(state.activeByItemId, itemId)
    }
  }
}
