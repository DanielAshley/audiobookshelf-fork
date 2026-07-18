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

            <div v-if="job.triggeredBy === 'auto'" class="shrink-0 px-2 py-0.5 rounded text-xs font-mono bg-blue-500/30 text-blue-300" :title="$strings.LabelReprocessTriggeredAutoHelp">auto</div>

            <div class="flex items-center gap-1.5 shrink-0">
              <span v-for="(stage, i) in stages" :key="stage" class="w-3 h-3 rounded-full" :class="lensClass(job, i)" :title="stage"></span>
            </div>

            <div class="shrink-0 px-2 py-0.5 rounded text-xs font-mono w-24 text-center" :class="statusClass(job.status)">{{ job.status }}</div>

            <span class="material-symbols text-white/40 shrink-0">{{ expandedId === job.id ? 'expand_less' : 'expand_more' }}</span>
          </div>

          <!-- Expanded -->
          <div v-if="expandedId === job.id" class="border-t border-white/10 p-3 space-y-3">
            <p v-if="job.error" class="text-sm text-error">{{ job.error }}</p>

            <!-- Manual fallback for no-confident-match (review/fix) -->
            <div v-if="['review', 'fix'].includes(job.status)" class="bg-black/20 rounded p-3">
              <!-- Edit form after selecting a search result -->
              <div v-if="editDraft && editJobId === job.id">
                <div class="flex items-center gap-2 mb-3">
                  <button type="button" class="w-8 h-8 rounded-full hover:bg-white/10 flex items-center justify-center" :title="$strings.ButtonBack" @click="clearEditDraft">
                    <span class="material-symbols text-2xl">arrow_back</span>
                  </button>
                  <p class="text-lg font-semibold">{{ $strings.HeaderUpdateDetails }}</p>
                </div>
                <p class="text-xs text-white/50 mb-3">{{ $strings.LabelReprocessReviewEditHelp }}</p>

                <form class="space-y-3" @submit.prevent="submitEditDraft(job)">
                  <!-- Cover -->
                  <div class="flex flex-wrap md:flex-nowrap gap-4 items-start">
                    <div class="grow min-w-[12rem]">
                      <ui-text-input-with-label v-model="editDraft.cover" :label="$strings.LabelCoverImageURL" />
                      <p class="text-xs text-white/40 mt-1">{{ $strings.LabelReprocessCoverUrlHelp }}</p>
                    </div>
                    <div v-if="editDraft.cover" class="shrink-0">
                      <p class="text-center text-xs text-white/50 mb-1">{{ $strings.LabelCover }}</p>
                      <a :href="editDraft.cover" target="_blank" rel="noopener noreferrer">
                        <img :src="editDraft.cover" alt="Cover preview" class="w-24 h-36 object-cover rounded shadow bg-primary" @error="onCoverPreviewError" />
                      </a>
                    </div>
                  </div>

                  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <ui-text-input-with-label v-model="editDraft.title" :label="$strings.LabelTitle" />
                    <ui-text-input-with-label v-model="editDraft.subtitle" :label="$strings.LabelSubtitle" />
                    <ui-text-input-with-label v-model="editDraft.author" :label="$strings.LabelAuthor" />
                    <ui-text-input-with-label v-model="editDraft.narrator" :label="$strings.LabelNarrators" />
                    <ui-text-input-with-label v-model="editDraft.publisher" :label="$strings.LabelPublisher" />
                    <ui-text-input-with-label v-model="editDraft.publishedYear" :label="$strings.LabelPublishYear" />
                    <ui-text-input-with-label v-model="editDraft.series" :label="$strings.LabelSeriesName" />
                    <ui-text-input-with-label v-model="editDraft.sequence" :label="$strings.LabelSequence" />
                    <ui-text-input-with-label v-model="editDraft.asin" label="ASIN" />
                    <ui-text-input-with-label v-model="editDraft.isbn" label="ISBN" />
                  </div>

                  <div>
                    <label class="px-1 text-sm font-semibold">{{ $strings.LabelDescription }}</label>
                    <textarea v-model="editDraft.description" rows="5" class="w-full mt-1 bg-primary border border-black-200 rounded-sm px-3 py-2 text-sm text-white focus:outline-none focus:ring-1 focus:ring-yellow-400" />
                  </div>

                  <div class="flex flex-wrap items-center gap-2 pt-2">
                    <ui-btn type="submit" small color="bg-success" :loading="applying">{{ $strings.ButtonApply }}</ui-btn>
                    <ui-btn small @click.prevent="clearEditDraft">{{ $strings.ButtonBack }}</ui-btn>
                    <div class="grow" />
                    <ui-btn small color="bg-error" @click.prevent="cancelJob(job)">{{ $strings.ButtonDismiss }}</ui-btn>
                  </div>
                </form>
              </div>

              <!-- Search / select results -->
              <div v-else>
                <p class="text-sm text-white/70 mb-2">{{ $strings.LabelReprocessNoMatchHelp }}</p>

                <div class="flex flex-wrap items-end gap-2 mb-2">
                  <div class="w-44">
                    <ui-dropdown v-model="manualProvider" :items="providerItems" :label="$strings.LabelProvider" small />
                  </div>

                  <template v-if="!isUrlProvider">
                    <ui-text-input-with-label v-model="manualTitle" :label="searchTitleLabel" class="w-48" />
                    <ui-text-input-with-label v-model="manualAuthor" :label="$strings.LabelAuthor" class="w-48" />
                    <ui-btn small :loading="searching" @click="runSearch(job)">{{ $strings.ButtonSearch }}</ui-btn>
                  </template>

                  <template v-else>
                    <ui-text-input-with-label v-model="manualUrl" :label="$strings.LabelMetadataUrl" :placeholder="$strings.PlaceholderMetadataUrl" class="grow min-w-[16rem]" />
                    <ui-btn small :loading="searching" @click="runUrlFetch(job)">{{ $strings.ButtonFetchFromUrl }}</ui-btn>
                  </template>

                  <div class="grow" />
                  <ui-btn small color="bg-error" @click="cancelJob(job)">{{ $strings.ButtonDismiss }}</ui-btn>
                </div>

                <p v-if="isUrlProvider" class="text-xs text-white/50 mb-2">{{ $strings.LabelReprocessUrlHelp }}</p>

                <div v-if="searchResults.length" class="space-y-2 max-h-80 overflow-y-auto">
                  <div v-for="(r, ri) in searchResults" :key="ri" class="flex items-center gap-3 p-2 rounded bg-primary/20 hover:bg-primary/30 cursor-pointer" @click="selectResult(job, r)">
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
                    <ui-btn small @click.stop="selectResult(job, r)">{{ $strings.ButtonSelect }}</ui-btn>
                  </div>
                </div>
              </div>
            </div>

            <!-- Recovery: the pipeline couldn't resolve this (e.g. the corrected book already exists / duplicate). Let an admin dismiss or hard-delete the original book. -->
            <div v-if="canDeleteBook(job)" class="flex flex-wrap items-center gap-2 pt-2 border-t border-white/5">
              <p class="text-xs text-white/40 grow min-w-[12rem]">{{ $strings.LabelReprocessDeleteBookHelp }}</p>
              <ui-btn v-if="job.status === 'failed'" small @click.stop="cancelJob(job)">{{ $strings.ButtonDismiss }}</ui-btn>
              <ui-btn small color="bg-error" :loading="deletingJobId === job.id" @click.stop="confirmDeleteBook(job)">{{ $strings.ButtonDeleteBook }}</ui-btn>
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

function emptyDraft() {
  return {
    title: '',
    subtitle: '',
    author: '',
    narrator: '',
    description: '',
    cover: '',
    publisher: '',
    publishedYear: '',
    series: '',
    sequence: '',
    asin: '',
    isbn: ''
  }
}

export default {
  data() {
    return {
      jobs: [],
      loaded: false,
      loading: false,
      expandedId: null,
      stages: ['queued', 'staging', 'processing', 'complete'],
      manualTitle: '',
      manualAuthor: '',
      manualProvider: 'google',
      manualUrl: '',
      searchResults: [],
      searching: false,
      applying: false,
      deletingJobId: null,
      // Selected match draft form
      editJobId: null,
      editDraft: null
    }
  },
  computed: {
    providerItems() {
      const books = this.$store.state.scanners.bookProviders || []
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
      this.clearEditDraft()
      const job = this.jobs.find((j) => j.id === id)
      if (job && ['review', 'fix'].includes(job.status)) {
        this.manualTitle = job.result?.title || ''
        this.manualAuthor = job.result?.author || ''
      }
    },
    clearEditDraft() {
      this.editJobId = null
      this.editDraft = null
    },
    /**
     * Normalize a provider/URL search hit into an editable draft.
     * Always shows main fields (even empty) so the user can fill blanks.
     */
    selectResult(job, result) {
      const series0 = Array.isArray(result.series) && result.series.length ? result.series[0] : null
      const narrator = Array.isArray(result.narrator) ? result.narrator.join(', ') : result.narrator || ''
      this.editJobId = job.id
      this.editDraft = {
        ...emptyDraft(),
        title: result.title || '',
        subtitle: result.subtitle || '',
        author: result.author || '',
        narrator: narrator || '',
        description: result.description || result.descriptionPlain || '',
        cover: result.cover || '',
        publisher: result.publisher || '',
        publishedYear: result.publishedYear != null ? String(result.publishedYear) : '',
        series: series0?.series || series0?.name || result.seriesName || '',
        sequence: series0?.sequence != null ? String(series0.sequence) : '',
        asin: result.asin || '',
        isbn: result.isbn || ''
      }
    },
    onCoverPreviewError(e) {
      // Hide broken preview image quietly
      if (e?.target) e.target.style.display = 'none'
    },
    async runSearch(job) {
      if (!this.manualTitle) {
        this.$toast.warning(this.$strings.ToastTitleRequired)
        return
      }
      this.clearEditDraft()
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
      this.clearEditDraft()
      this.searching = true
      try {
        const data = await this.$axios.$post('/api/search/books/from-url', { url, useAi: true })
        this.searchResults = Array.isArray(data?.results) ? data.results : []
        if (!this.searchResults.length) this.$toast.info(this.$strings.MessageNoResults)
        else {
          this.$toast.success(this.$strings.ToastMetadataFromUrlSuccess)
          // Single URL result → open the edit form immediately
          if (this.searchResults.length === 1) {
            const job = this.jobs.find((j) => j.id === this.expandedId)
            if (job) this.selectResult(job, this.searchResults[0])
          }
        }
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastMetadataFromUrlFailed)
        this.searchResults = []
      } finally {
        this.searching = false
      }
    },
    /**
     * Apply the user-edited draft to the library item, then resolve the job.
     */
    async submitEditDraft(job) {
      const draft = this.editDraft
      if (!draft) return
      if (!String(draft.title || '').trim()) {
        this.$toast.warning(this.$strings.ToastTitleRequired)
        return
      }

      this.applying = true
      try {
        const metadata = {}
        if (draft.title) metadata.title = String(draft.title).trim()
        if (draft.subtitle) metadata.subtitle = String(draft.subtitle).trim()
        if (draft.author) {
          const authors = String(draft.author)
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean)
            .map((name) => ({ id: `new-${Math.floor(Math.random() * 10000)}`, name }))
          if (authors.length) metadata.authors = authors
        }
        if (draft.narrator) {
          metadata.narrators = String(draft.narrator)
            .split(',')
            .map((n) => n.trim())
            .filter(Boolean)
        }
        if (draft.description) metadata.description = draft.description
        if (draft.publisher) metadata.publisher = String(draft.publisher).trim()
        if (draft.publishedYear) metadata.publishedYear = String(draft.publishedYear).trim()
        if (draft.asin) metadata.asin = String(draft.asin).trim()
        if (draft.isbn) metadata.isbn = String(draft.isbn).trim()
        if (draft.series) {
          metadata.series = [
            {
              id: `new-${Math.floor(Math.random() * 10000)}`,
              name: String(draft.series).trim(),
              sequence: draft.sequence != null && draft.sequence !== '' ? String(draft.sequence).trim() : ''
            }
          ]
        }

        const payload = { metadata }
        const coverUrl = String(draft.cover || '').trim()
        if (coverUrl) payload.url = coverUrl

        await this.$axios.$patch(`/api/items/${job.oldLibraryItemId}/media`, payload)
        await this.$axios.$post(`/api/reprocess-jobs/${job.id}/resolve`)
        this.$toast.success(this.$strings.ToastItemDetailsUpdateSuccess || this.$strings.ToastReprocessQueued)
        this.searchResults = []
        this.clearEditDraft()
        await this.load()
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastReprocessFailed)
      } finally {
        this.applying = false
      }
    },
    async cancelJob(job) {
      try {
        await this.$axios.$post(`/api/reprocess-jobs/${job.id}/cancel`)
        this.clearEditDraft()
        await this.load()
      } catch (error) {
        this.$toast.error(error.response?.data?.error || this.$strings.ToastReprocessFailed)
      }
    },
    // A stalled job's original book may still exist on disk: review/fix leave it
    // intact by design, and most `failed` jobs failed during apply (original
    // untouched). Not shown while active/queued (still running) or complete (the
    // old item was already deleted/replaced on apply).
    canDeleteBook(job) {
      return ['failed', 'review', 'fix'].includes(job.status)
    },
    confirmDeleteBook(job) {
      const payload = {
        message: this.$getString('MessageConfirmDeleteReprocessBook', [this.jobTitle(job)]),
        callback: (confirmed) => {
          if (confirmed) this.deleteBook(job)
        },
        type: 'yesNo'
      }
      this.$store.commit('globals/setConfirmPrompt', payload)
    },
    async deleteBook(job) {
      this.deletingJobId = job.id
      try {
        // Hard-delete the original item + its files via ABS's own tested delete
        // path (handles progress/playlists/authors/series/cover cache), then
        // dismiss the job. A soft delete would leave the folder to be re-scanned
        // and re-flagged, looping forever — so ?hard=1 is required.
        try {
          await this.$axios.$delete(`/api/items/${job.oldLibraryItemId}?hard=1`)
        } catch (error) {
          // 404 = the item is already gone (e.g. its duplicate was deleted
          // earlier, or removed from the library UI). Still dismiss the job.
          if (error.response?.status !== 404) throw error
        }
        await this.$axios.$post(`/api/reprocess-jobs/${job.id}/cancel`, { reason: 'Original book deleted by user' })
        this.$toast.success(this.$strings.ToastReprocessBookDeleted)
        this.clearEditDraft()
        await this.load()
      } catch (error) {
        this.$toast.error(error.response?.data?.error || error.message || this.$strings.ToastReprocessFailed)
      } finally {
        this.deletingJobId = null
      }
    },
    jobTitle(job) {
      return job.result?.title || job.oldLibraryItemId
    },
    jobSubtitle(job) {
      const parts = []
      if (job.stage) parts.push(`stage: ${job.stage}`)
      if (job.createdAt) {
        const when = new Date(job.createdAt)
        const formatted = Number.isFinite(when.valueOf()) ? (this.$formatJsDatetime ? this.$formatJsDatetime(when) : when.toLocaleString()) : String(job.createdAt)
        parts.push(`started ${formatted}`)
      }
      return parts.join(' · ')
    },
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
