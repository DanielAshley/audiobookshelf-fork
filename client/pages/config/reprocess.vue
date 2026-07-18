<template>
  <div>
    <app-settings-content :header-text="$strings.HeaderReprocessJobs">
      <div class="mb-4 flex items-center gap-3">
        <p class="text-sm text-white/60 grow">{{ $strings.LabelReprocessJobsHelp }}</p>
        <ui-btn small :loading="loading" @click="load">{{ $strings.ButtonRefresh }}</ui-btn>
      </div>

      <div v-if="jobs.length" class="space-y-2">
        <div v-for="job in jobs" :key="job.id" class="rounded bg-primary/20">
          <!-- Row -->
          <div class="flex items-center gap-3 p-3 cursor-pointer hover:bg-primary/30 transition-colors" @click="toggle(job.id)">
            <div class="grow min-w-0">
              <p class="font-semibold text-white truncate">{{ jobTitle(job) }}</p>
              <p class="text-xs text-white/50 mt-0.5">{{ jobSubtitle(job) }}</p>
            </div>

            <!-- Trigger badge (T13.8): auto-fix sweep vs user-clicked -->
            <div v-if="job.triggeredBy === 'auto'" class="shrink-0 px-2 py-0.5 rounded text-xs font-mono bg-blue-500/30 text-blue-300" :title="$strings.LabelReprocessTriggeredAutoHelp">auto</div>

            <!-- Stage lenses -->
            <div class="flex items-center gap-1.5 shrink-0">
              <span v-for="(stage, i) in stages" :key="stage" class="w-3 h-3 rounded-full" :class="lensClass(job, i)" :title="stage"></span>
            </div>

            <!-- Status badge -->
            <div class="shrink-0 px-2 py-0.5 rounded text-xs font-mono w-24 text-center" :class="statusClass(job.status)">{{ job.status }}</div>

            <span class="material-symbols text-white/40 shrink-0">{{ expandedId === job.id ? 'expand_less' : 'expand_more' }}</span>
          </div>

          <!-- Expanded -->
          <div v-if="expandedId === job.id" class="border-t border-white/10 p-3 space-y-3">
            <p v-if="job.error" class="text-sm text-error">{{ job.error }}</p>

            <!-- Manual fallback for no-confident-match (review/fix) -->
            <div v-if="['review', 'fix'].includes(job.status)" class="bg-black/20 rounded p-3">
              <p class="text-sm text-white/70 mb-2">{{ $strings.LabelReprocessNoMatchHelp }}</p>

              <div class="flex flex-wrap items-end gap-2 mb-2">
                <div class="w-44">
                  <ui-dropdown v-model="manualProvider" :items="providerItems" :label="$strings.LabelProvider" small />
                </div>

                <!-- Standard provider search -->
                <template v-if="!isUrlProvider">
                  <ui-text-input-with-label v-model="manualTitle" :label="searchTitleLabel" class="w-48" />
                  <ui-text-input-with-label v-model="manualAuthor" :label="$strings.LabelAuthor" class="w-48" />
                  <ui-btn small :loading="searching" @click="runSearch(job)">{{ $strings.ButtonSearch }}</ui-btn>
                </template>

                <!-- From URL: paste a product/store page and extract metadata -->
                <template v-else>
                  <ui-text-input-with-label v-model="manualUrl" :label="$strings.LabelMetadataUrl" :placeholder="$strings.PlaceholderMetadataUrl" class="grow min-w-[16rem]" />
                  <ui-btn small :loading="searching" @click="runUrlFetch(job)">{{ $strings.ButtonFetchFromUrl }}</ui-btn>
                </template>

                <div class="grow" />
                <ui-btn small color="bg-error" @click="cancelJob(job)">{{ $strings.ButtonDismiss }}</ui-btn>
              </div>

              <p v-if="isUrlProvider" class="text-xs text-white/50 mb-2">{{ $strings.LabelReprocessUrlHelp }}</p>

              <div v-if="searchResults.length" class="space-y-2 max-h-80 overflow-y-auto">
                <div v-for="(r, ri) in searchResults" :key="ri" class="flex items-center gap-3 p-2 rounded bg-primary/20">
                  <img v-if="r.cover" :src="r.cover" class="w-8 h-12 object-cover rounded shrink-0" />
                  <div class="grow min-w-0">
                    <p class="text-sm text-white truncate">{{ r.title }}</p>
                    <p class="text-xs text-white/60 truncate">
                      {{ r.author }}
                      <span v-if="r.asin"> · {{ r.asin }}</span>
                      <span v-if="r.publishedYear"> · {{ r.publishedYear }}</span>
                      <span v-if="r.sources?.length"> · {{ r.sources.join('+') }}</span>
                    </p>
                  </div>
                  <ui-btn small :loading="applyingKey === resultKey(r, ri)" @click="applyMatch(job, r, ri)">{{ $strings.ButtonApply }}</ui-btn>
                </div>
              </div>
            </div>

            <pre class="text-xs text-white/70 bg-black/30 rounded p-2 overflow-x-auto whitespace-pre-wrap max-h-96 overflow-y-auto">{{ jobLog(job) }}</pre>
          </div>
        </div>
      </div>

      <div v-else-if="loaded" class="py-8 text-center text-white/40">{{ $strings.LabelReprocessNoJobs }}</div>
      <div v-else class="py-8 text-center text-white/40"><span class="material-symbols text-4xl animate-spin">refresh</span></div>
    </app-settings-content>
  </div>
</template>

<script>
const URL_PROVIDER = 'url'

export default {
  data() {
    return {
      jobs: [],
      loaded: false,
      loading: false,
      expandedId: null,
      // Ordered stages shown as lenses (review/fix/failed handled via the status badge)
      stages: ['queued', 'staging', 'processing', 'complete'],
      // Manual fallback (review/fix) state
      manualTitle: '',
      manualAuthor: '',
      manualProvider: 'google',
      manualUrl: '',
      searchResults: [],
      searching: false,
      applyingKey: null
    }
  },
  computed: {
    providerItems() {
      const books = this.$store.state.scanners.bookProviders || []
      // "From URL" is a fork-only option for books that aren't in the catalog providers
      return [...books, { value: URL_PROVIDER, text: this.$strings.LabelProviderFromUrl || 'From URL…' }]
    },
    isUrlProvider() {
      return this.manualProvider === URL_PROVIDER
    },
    searchTitleLabel() {
      if (String(this.manualProvider || '').startsWith('audible')) return this.$strings.LabelSearchTitleOrASIN
      return this.$strings.LabelSearchTitle
    }
  },
  methods: {
    async load() {
      this.loading = true
      try {
        const data = await this.$axios.$get('/api/reprocess-jobs').catch(() => null)
        this.jobs = Array.isArray(data?.jobs) ? data.jobs : []
      } catch (error) {
        console.error('[reprocess] failed to load jobs', error)
        this.jobs = []
      } finally {
        this.loaded = true
        this.loading = false
      }
    },
    jobsUpdated() {
      this.load()
    },
    toggle(id) {
      this.expandedId = this.expandedId === id ? null : id
      this.searchResults = []
      this.manualUrl = ''
      const job = this.jobs.find((j) => j.id === id)
      if (job && ['review', 'fix'].includes(job.status)) {
        this.manualTitle = job.result?.title || ''
        this.manualAuthor = job.result?.author || ''
      }
    },
    resultKey(result, index) {
      return result.asin || result.sourceUrl || result.cover || `idx-${index}`
    },
    async runSearch(job) {
      if (!this.manualTitle) {
        this.$toast.warning(this.$strings.ToastTitleRequired)
        return
      }
      this.searching = true
      try {
        const params = new URLSearchParams({
          provider: this.manualProvider || 'google',
          title: this.manualTitle || '',
          author: this.manualAuthor || '',
          fallbackTitleOnly: '1'
        })
        if (job.oldLibraryItemId) params.set('id', job.oldLibraryItemId)
        const data = await this.$axios.$get(`/api/search/books?${params.toString()}`)
        // Endpoint returns a bare array
        this.searchResults = Array.isArray(data) ? data : data?.results || []
        if (!this.searchResults.length) this.$toast.info(this.$strings.MessageNoResults)
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastReprocessFailed)
        this.searchResults = []
      } finally {
        this.searching = false
      }
    },
    async runUrlFetch(/* job */) {
      const url = (this.manualUrl || '').trim()
      if (!url) {
        this.$toast.warning(this.$strings.ToastMetadataUrlRequired)
        return
      }
      this.searching = true
      try {
        const data = await this.$axios.$post('/api/search/books/from-url', { url, useAi: true })
        this.searchResults = Array.isArray(data?.results) ? data.results : []
        if (!this.searchResults.length) this.$toast.info(this.$strings.MessageNoResults)
        else this.$toast.success(this.$strings.ToastMetadataFromUrlSuccess)
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastMetadataFromUrlFailed)
        this.searchResults = []
      } finally {
        this.searching = false
      }
    },
    /**
     * Apply the *selected* search result to the old library item (not a re-search),
     * then resolve the reprocess job. Mirrors Match.vue's PATCH /media path so
     * the chosen cover/title/author are the ones that stick.
     */
    async applyMatch(job, result, index) {
      this.applyingKey = this.resultKey(result, index)
      try {
        const metadata = {}
        if (result.title) metadata.title = result.title
        if (result.subtitle) metadata.subtitle = result.subtitle
        if (result.author) {
          const authors = String(result.author)
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean)
            .map((name) => ({ id: `new-${Math.floor(Math.random() * 10000)}`, name }))
          if (authors.length) metadata.authors = authors
        }
        if (result.narrator) {
          metadata.narrators = Array.isArray(result.narrator)
            ? result.narrator
            : String(result.narrator)
                .split(',')
                .map((n) => n.trim())
                .filter(Boolean)
        }
        if (result.description) metadata.description = result.description
        if (result.publisher) metadata.publisher = result.publisher
        if (result.publishedYear) metadata.publishedYear = String(result.publishedYear)
        if (result.asin) metadata.asin = result.asin
        if (result.isbn) metadata.isbn = result.isbn
        if (Array.isArray(result.series) && result.series.length) {
          metadata.series = result.series.map((se) => ({
            id: `new-${Math.floor(Math.random() * 10000)}`,
            name: se.series || se.name,
            sequence: se.sequence || ''
          }))
        }

        const payload = { metadata }
        // updateMedia downloads cover when `url` is set (same as Match.vue)
        if (result.cover) payload.url = result.cover

        await this.$axios.$patch(`/api/items/${job.oldLibraryItemId}/media`, payload)
        await this.$axios.$post(`/api/reprocess-jobs/${job.id}/resolve`)
        this.$toast.success(this.$strings.ToastItemDetailsUpdateSuccess || this.$strings.ToastReprocessQueued)
        this.searchResults = []
        await this.load()
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastReprocessFailed)
      } finally {
        this.applyingKey = null
      }
    },
    async cancelJob(job) {
      try {
        await this.$axios.$post(`/api/reprocess-jobs/${job.id}/cancel`)
        await this.load()
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastReprocessFailed)
      }
    },
    jobTitle(job) {
      return job.result?.title || job.oldLibraryItemId
    },
    jobSubtitle(job) {
      const parts = []
      if (job.stage) parts.push(`stage: ${job.stage}`)
      if (job.createdAt) {
        // Sequelize JSON dates arrive as ISO strings. date-fns v2's format() only
        // accepts Date|number — passing a string yields Invalid Date and throws
        // RangeError mid-render, which leaves this page stuck on the loading spinner.
        const when = new Date(job.createdAt)
        const formatted = Number.isFinite(when.valueOf()) ? (this.$formatJsDatetime ? this.$formatJsDatetime(when) : when.toLocaleString()) : String(job.createdAt)
        parts.push(`started ${formatted}`)
      }
      return parts.join(' · ')
    },
    // 0-based index of the furthest stage the job has reached
    reachedIndex(status) {
      const rank = { queued: 0, staging: 1, processing: 2, review: 2, fix: 2, failed: 2, completing: 3, complete: 3 }
      return rank[status] ?? 0
    },
    lensClass(job, i) {
      const reached = this.reachedIndex(job.status)
      if (i > reached) return 'bg-white/15'
      if (['review', 'fix', 'failed'].includes(job.status) && i === reached) {
        return job.status === 'failed' ? 'bg-error' : 'bg-yellow-500'
      }
      return 'bg-success'
    },
    statusClass(status) {
      if (status === 'complete') return 'bg-success/30 text-success'
      if (status === 'completing') return 'bg-success/20 text-success'
      if (status === 'failed') return 'bg-error/30 text-error'
      if (['review', 'fix'].includes(status)) return 'bg-yellow-500/30 text-yellow-400'
      return 'bg-white/10 text-white/60'
    },
    jobLog(job) {
      return job.result?.logTail || 'No log captured yet.'
    }
  },
  mounted() {
    this.$store.dispatch('scanners/fetchProviders')
    this.load()
    if (this.$root.socket) this.$root.socket.on('reprocess_jobs_updated', this.jobsUpdated)
  },
  beforeDestroy() {
    if (this.$root.socket) this.$root.socket.off('reprocess_jobs_updated', this.jobsUpdated)
  }
}
</script>
