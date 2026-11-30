<template>
  <v-dialog v-model="visible" max-width="620" scrollable>
    <v-card v-if="stage === 'choice'" class="scrobble-confirm text-left">
      <v-card-title>Scrobble {{ trackCount.toLocaleString() }} tracks?</v-card-title>
      <v-card-text class="pt-2">
        <p v-if="recoverySelection" class="mb-4">
          This is an estimate. Another import could add plays after the check and cause duplicates,
          so don't run both at once.
        </p>
        <v-alert
          v-if="savedProgress && recoverySelection"
          class="saved-progress-warning mb-4"
          type="warning"
          variant="tonal"
        >
          Starting over replaces your saved progress. This check may not include all tracks
          in your saved progress.
        </v-alert>
        <server-choice :count="trackCount" :show-date-note="hasReTagged" @server="chooseServer" @local="chooseLocal" />
      </v-card-text>
      <v-card-actions>
        <v-spacer></v-spacer>
        <v-btn variant="text" @click="visible = false">Cancel</v-btn>
      </v-card-actions>
    </v-card>
    <v-card v-else class="scrobble-confirm text-left">
      <v-card-title>Scrobble {{ trackCount.toLocaleString() }} tracks?</v-card-title>

      <v-card-text class="pt-2">
        <p v-if="recoverySelection" class="mb-4">
          This is an estimate. Another import could add plays after the check and cause duplicates,
          so don't run both at once.
        </p>
        <!--
          There is one saved-progress slot, and the new run's first save
          replaces it. The next resume would then start from this run's count
          and re-send what the saved one already had.
        -->
        <v-alert
          v-if="stage === 'saved' && savedProgress"
          type="warning"
          variant="tonal"
          class="saved-progress-warning mb-4"
        >
          <strong>You have saved progress<template v-if="savedProgress.total > 0">
            ({{ savedProgress.succeeded.toLocaleString() }} of
            {{ savedProgress.total.toLocaleString() }} tracks scrobbled)</template>.</strong>
          Starting over replaces it, and tracks it already sent may be scrobbled
          again. Resume it instead to carry on where you left off.
          <p v-if="recoverySelection" class="mb-0 mt-2">
            This check may not include all tracks in your saved progress.
          </p>
        </v-alert>
        <p v-if="estimate.todayCount === 0" class="scrobble-estimate">
          This import has already used today's share of Last.fm's daily cap, so scrobbling can
          start after midnight UTC ({{ resetAt }} your time, in {{ startsIn }}). At up to
          {{ dailyBudget.toLocaleString() }} a day, these will take
          <strong>{{ days(estimate.laterDays) }}</strong>.
          <template v-if="canFinishInBackground">
            You don't have to wait for it: choose "Scrobble the rest for me" when it stops,
            and Scrobblify's server will send them for you, even with this tab closed.
          </template>
        </p>
        <p v-else-if="estimate.laterDays > 0" class="scrobble-estimate">
          Last.fm keeps at most {{ dailyCap.toLocaleString() }} scrobbles a day, your own listening
          included, so Scrobblify sends up to {{ dailyBudget.toLocaleString() }} a day and this will
          take <strong>{{ days(estimate.laterDays + 1) }}</strong>. About
          {{ estimate.todayCount.toLocaleString() }} go today, which takes roughly {{ todayDuration }}.
          Scrobblify then saves your progress and stops.
          <template v-if="canFinishInBackground">
            You can then choose "Scrobble the rest for me" and Scrobblify's server will send
            the rest for you, even with this tab closed.
          </template>
          <template v-else>
            The day resets at midnight UTC ({{ resetAt }} your time), so you'll need to come back
            after that each day to send the next {{ dailyBudget.toLocaleString() }}.
          </template>
        </p>
        <p v-else class="scrobble-estimate">
          This should take about {{ todayDuration }}. Keep this tab open while it runs. If you close
          it, your progress is saved and you can pick up where you left off.
        </p>
      </v-card-text>

      <v-card-actions>
        <v-spacer></v-spacer>
        <v-btn variant="text" @click="visible = false">Cancel</v-btn>
        <template v-if="stage === 'saved'">
          <v-btn variant="text" color="error" @click="startOver">Start over</v-btn>
          <v-btn color="primary" variant="flat" @click="resumeSaved">Resume saved progress</v-btn>
        </template>
        <v-btn v-else color="primary" @click="confirm">Start scrobbling</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script lang="ts">
import { defineComponent, PropType } from 'vue';
import ServerChoice from '@/components/ServerChoice.vue';
import { LASTFM_DAILY_CAP } from '@/shared/lastfm/dailyCap';
import {
  IMPORT_DAILY_BUDGET, ScrobbleEstimate, backgroundCanFinish, formatDuration,
} from '@/services/ScrobbleEstimate';
import { backgroundOfferSource } from '@/services/BackgroundScrobbling';
import { trackEvent } from '@/services/Analytics';

export interface SavedProgressSummary {
  succeeded: number;
  total: number;
}

export default defineComponent({
  name: 'ScrobbleConfirmDialog',
  components: { ServerChoice },
  props: {
    modelValue: { type: Boolean, default: false },
    trackCount: { type: Number, required: true },
    estimate: { type: Object as PropType<ScrobbleEstimate>, required: true },
    /** Largest queue the background offer would take, or 0 when it is off. */
    backgroundTrackLimit: { type: Number, default: 0 },
    /** Saved progress the new run would replace; `total` is 0 when it couldn't be read. */
    savedProgress: { type: Object as PropType<SavedProgressSummary | null>, default: null },
    /** The selected plays were reconciled from the user's export and library. */
    recoverySelection: { type: Boolean, default: false },
    /** Some of the selected plays are moved to today ("Scrobble tracks older than 2 weeks"). */
    hasReTagged: { type: Boolean, default: false },
    /** Every selected play is moved to today. */
    allReTagged: { type: Boolean, default: false },
  },
  emits: ['update:modelValue', 'confirm', 'resume-saved', 'server'],
  data() {
    return {
      dailyCap: LASTFM_DAILY_CAP,
      dailyBudget: IMPORT_DAILY_BUDGET,
      /**
       * What the open dialog asks: about the saved progress first, then
       * whether the server should send these, else just to confirm. Set on
       * opening, so a capacity answer arriving meanwhile doesn't swap it.
       */
      stage: 'plain' as 'saved' | 'choice' | 'plain',
    };
  },
  computed: {
    visible: {
      get(): boolean { return this.modelValue; },
      set(val: boolean) { this.$emit('update:modelValue', val); },
    },
    /** The whole selection could go to the server now. */
    showServerChoice(): boolean {
      return backgroundCanFinish(this.trackCount, this.backgroundTrackLimit);
    },
    /*
      The offer appears on the stop screen, for whatever is left after today.
      Still reachable in the plain stage: a selection just over the server's
      limit can leave a remainder under it.
    */
    canFinishInBackground(): boolean {
      return backgroundCanFinish(this.trackCount - this.estimate.todayCount, this.backgroundTrackLimit);
    },
    todayDuration(): string {
      return formatDuration(this.estimate.todayMs);
    },
    startsIn(): string {
      return formatDuration(Math.max(0, this.estimate.nextDayStartsMs - Date.now()));
    },
    resetAt(): string {
      return new Date(this.estimate.nextDayStartsMs)
        .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    },
  },
  watch: {
    modelValue: {
      immediate: true,
      handler(open: boolean) {
        if (!open) { return; }
        if (this.savedProgress) {
          this.stage = 'saved';
        } else if (this.showServerChoice) {
          this.enterChoice();
        } else {
          this.stage = 'plain';
        }
      },
    },
  },
  methods: {
    enterChoice() {
      this.stage = 'choice';
      trackEvent('background_offer_shown', {
        entry_point: 'confirm',
        track_count: this.trackCount,
        offer_source: backgroundOfferSource(),
      });
    },
    startOver() {
      if (this.showServerChoice) {
        this.enterChoice();
      } else {
        this.confirm();
      }
    },
    chooseServer() {
      this.visible = false;
      this.$emit('server');
    },
    chooseLocal() {
      trackEvent('background_offer_declined', {
        entry_point: 'confirm',
        track_count: this.trackCount,
        all_re_tagged: this.allReTagged,
      });
      this.confirm();
    },
    days(n: number): string {
      return n === 1 ? '1 day' : `${n} days`;
    },
    confirm() {
      this.visible = false;
      this.$emit('confirm');
    },
    resumeSaved() {
      this.visible = false;
      this.$emit('resume-saved');
    },
  },
});
</script>
