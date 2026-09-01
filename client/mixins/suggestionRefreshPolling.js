export default {
  methods: {
    /**
     * Poll GET /api/suggestions/status until the background refresh job is no longer
     * running, or the timeout elapses. A timeout is not an error — the job may still
     * be running server-side; the next visit/GET will pick up whatever finished.
     * @param {number} [timeoutMs=95000]
     * @param {number} [intervalMs=2000]
     * @returns {Promise<void>}
     */
    async waitForSuggestionRefresh(timeoutMs = 95000, intervalMs = 2000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs))
        const status = await this.$axios.$get('/api/suggestions/status').catch(() => null)
        if (status?.status !== 'running') return
      }
    }
  }
}
