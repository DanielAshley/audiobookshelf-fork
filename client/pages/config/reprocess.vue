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

            <!-- Stage lenses -->
            <div class="flex items-center gap-1.5 shrink-0">
              <span v-for="(stage, i) in stages" :key="stage" class="w-3 h-3 rounded-full" :class="lensClass(job, i)" :title="stage"></span>
            </div>

            <!-- Status badge -->
            <div class="shrink-0 px-2 py-0.5 rounded text-xs font-mono w-24 text-center" :class="statusClass(job.status)">{{ job.status }}</div>

            <span class="material-symbols text-white/40 shrink-0">{{ expandedId === job.id ? 'expand_less' : 'expand_more' }}</span>
          </div>

          <!-- Expanded: captured log -->
          <div v-if="expandedId === job.id" class="border-t border-white/10 p-3">
            <p v-if="job.error" class="text-sm text-error mb-2">{{ job.error }}</p>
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
export default {
  data() {
    return {
      jobs: [],
      loaded: false,
      loading: false,
      expandedId: null,
      // Ordered stages shown as lenses (review/fix/failed handled via the status badge)
      stages: ['queued', 'staging', 'processing', 'complete']
    }
  },
  methods: {
    async load() {
      this.loading = true
      try {
        const data = await this.$axios.$get('/api/reprocess-jobs').catch(() => null)
        this.jobs = data?.jobs || []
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
    },
    jobTitle(job) {
      return job.result?.title || job.oldLibraryItemId
    },
    jobSubtitle(job) {
      const parts = []
      if (job.stage) parts.push(`stage: ${job.stage}`)
      if (job.createdAt) parts.push(`started ${this.$formatDatetime ? this.$formatDatetime(job.createdAt) : new Date(job.createdAt).toLocaleString()}`)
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
    this.load()
    if (this.$root.socket) this.$root.socket.on('reprocess_jobs_updated', this.jobsUpdated)
  },
  beforeDestroy() {
    if (this.$root.socket) this.$root.socket.off('reprocess_jobs_updated', this.jobsUpdated)
  }
}
</script>
