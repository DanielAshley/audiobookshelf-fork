<template>
  <div>
    <app-settings-content :header-text="$strings.HeaderSuggestedPurchases">
      <div class="mb-4 flex items-center gap-3">
        <p class="text-sm text-white/60 grow">{{ $strings.LabelAIPurchaseHelp }}</p>
        <ui-btn small :loading="refreshing" @click="refresh">{{ $strings.LabelAIPurchaseRefresh }}</ui-btn>
      </div>

      <div v-if="purchases.length" class="space-y-3">
        <div v-for="(item, index) in purchases" :key="item.id || index" class="flex items-start gap-4 p-3 rounded bg-primary/20 hover:bg-primary/30 transition-colors">
          <!-- Cover from Audible US validation (or index badge) -->
          <div class="shrink-0 w-14 h-20 rounded overflow-hidden bg-primary/50 flex items-center justify-center">
            <img v-if="item.coverUrl" :src="item.coverUrl" :alt="item.title" class="w-full h-full object-cover" loading="lazy" @error="onCoverError($event)" />
            <span v-else class="text-sm font-bold text-white/80">{{ index + 1 }}</span>
          </div>

          <!-- Content -->
          <div class="grow min-w-0">
            <p class="font-semibold text-white truncate">{{ item.title }}</p>
            <p v-if="item.author" class="text-sm text-white/70 truncate">{{ item.author }}</p>
            <p v-if="item.seriesName" class="text-xs text-white/50 mt-0.5">
              {{ item.seriesName }}<span v-if="item.seriesSequence"> #{{ item.seriesSequence }}</span>
            </p>
            <p v-if="item.asin" class="text-xs text-white/40 mt-0.5 font-mono">ASIN {{ item.asin }}</p>
            <p v-if="item.rationale" class="text-xs text-white/60 italic mt-1">{{ item.rationale }}</p>
          </div>

          <!-- Confidence pill + outbound search links -->
          <div class="shrink-0 flex flex-col items-end gap-1">
            <div class="px-2 py-0.5 rounded text-xs font-mono" :class="confidenceClass(item.score)">
              {{ (item.score * 100).toFixed(0) }}%
            </div>
            <a :href="audibleUrl(item)" target="_blank" rel="noopener noreferrer" class="text-xs text-blue-400 hover:text-blue-300 hover:underline">
              {{ $strings.LabelAIPurchaseAudible }}
            </a>
            <a :href="goodreadsUrl(item)" target="_blank" rel="noopener noreferrer" class="text-xs text-blue-400 hover:text-blue-300 hover:underline">
              {{ $strings.LabelAIPurchaseGoodreads }}
            </a>
            <div class="flex items-center gap-1 mt-1">
              <button type="button" :aria-label="$strings.ButtonAISuggestionAlreadyListened" :title="$strings.ButtonAISuggestionAlreadyListened" class="material-symbols text-sm hover:text-success" @click="sendPurchaseFeedback(item, 'already-listened')">check_circle</button>
              <button type="button" :aria-label="$strings.ButtonAISuggestionNotInterested" :title="$strings.ButtonAISuggestionNotInterested" class="material-symbols text-sm hover:text-warning" @click="sendPurchaseFeedback(item, 'not-interested')">thumb_down</button>
              <button type="button" :aria-label="$strings.ButtonAISuggestionDismiss" :title="$strings.ButtonAISuggestionDismiss" class="material-symbols text-sm hover:text-error" @click="sendPurchaseFeedback(item, 'dismiss')">close</button>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="loaded && !purchases.length" class="py-8 text-center text-white/40">
        <span class="material-symbols text-4xl mb-2 block">shopping_cart</span>
        <p>{{ $strings.LabelAIPurchaseNoSuggestions }}</p>
        <p class="text-xs mt-2 max-w-md mx-auto">{{ $strings.LabelAIPurchaseEmptyHelp }}</p>
      </div>

      <div v-if="!loaded" class="py-8 text-center text-white/40">
        <span class="material-symbols text-4xl mb-2 block animate-spin">refresh</span>
      </div>
    </app-settings-content>
  </div>
</template>

<script>
import suggestionRefreshPolling from '@/mixins/suggestionRefreshPolling'

export default {
  mixins: [suggestionRefreshPolling],
  data() {
    return {
      purchases: [],
      loaded: false,
      refreshing: false
    }
  },
  async mounted() {
    await this.load()
  },
  methods: {
    async load() {
      this.loaded = false
      try {
        const data = await this.$axios.$get('/api/suggestions').catch(() => null)
        this.purchases = data?.purchase || []
      } catch {
        this.purchases = []
      }
      this.loaded = true
    },
    async refresh() {
      // Kick the background suggestions pipeline and poll for completion rather than
      // blocking on the Ollama run; the list keeps showing the last cache until then.
      this.refreshing = true
      try {
        const res = await this.$axios.$post('/api/suggestions/refresh').catch((err) => {
          this.$toast.error(err.response?.data?.error || 'Failed to refresh suggestions')
          return null
        })
        if (res) {
          this.$toast.success(this.$getString('MessageAISuggestionsRefreshStarted'))
          await this.waitForSuggestionRefresh()
        }
        await this.load()
      } finally {
        this.refreshing = false
      }
    },
    confidenceClass(score) {
      if (score >= 0.85) return 'bg-success/30 text-success'
      if (score >= 0.6) return 'bg-yellow-500/30 text-yellow-400'
      return 'bg-white/10 text-white/50'
    },
    searchQuery(item) {
      const q = item.author ? `${item.title} ${item.author}` : item.title
      return encodeURIComponent(q)
    },
    /** Prefer ASIN deep-link on Audible.com (US) when validated. */
    audibleUrl(item) {
      if (item.asin) return `https://www.audible.com/pd/${encodeURIComponent(item.asin)}`
      return `https://www.audible.com/search?keywords=${this.searchQuery(item)}`
    },
    goodreadsUrl(item) {
      return `https://www.goodreads.com/search?q=${this.searchQuery(item)}`
    },
    onCoverError(e) {
      if (e?.target) e.target.style.display = 'none'
    },
    async sendPurchaseFeedback(item, action) {
      try {
        await this.$axios.$post('/api/suggestions/feedback', { type: 'purchase', action, asin: item.asin || null, title: item.title })
        const idx = this.purchases.findIndex((p) => (p.id || p.asin) === (item.id || item.asin))
        if (idx !== -1) this.purchases.splice(idx, 1)
        this.$toast.success(this.$getString('MessageAISuggestionFeedbackRecorded'))
      } catch (error) {
        this.$toast.error(error?.response?.data?.error || 'Failed to record feedback')
      }
    }
  }
}
</script>
