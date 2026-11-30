<template>
  <div class="select-step">
    <h3>Choose which tracks to scrobble</h3>
    <p v-if="dataMinDate && dataMaxDate" class="text-body-small text-grey mb-4">
      Your data spans {{ dataMinDate }} to {{ dataMaxDate }}
    </p>

    <!-- Filter panel -->
    <v-card variant="outlined" class="mb-4 filter-panel">
      <v-card-text class="pb-2 pt-3">
        <div class="text-label-medium text-uppercase text-grey-darken-1 mb-2">
          <v-icon size="small" class="mr-1">mdi-filter-outline</v-icon>Filter tracks
        </div>
        <v-row class="align-center" density="compact">
          <v-col cols="12" sm="4">
            <v-text-field
              :model-value="search"
              @update:model-value="onSearchInput"
              append-inner-icon="mdi-magnify"
              label="Search by track, artist, or album"
              single-line
              hide-details
              clearable
              variant="outlined"
              density="compact"
            ></v-text-field>
          </v-col>
          <v-col cols="6" sm="3">
            <v-text-field
              v-model="fromDate"
              label="From date"
              type="date"
              :min="dataMinDate"
              :max="dataMaxDate"
              hide-details
              variant="outlined"
              density="compact"
            ></v-text-field>
          </v-col>
          <v-col cols="6" sm="3">
            <v-text-field
              v-model="toDate"
              label="To date"
              type="date"
              :min="dataMinDate"
              :max="dataMaxDate"
              hide-details
              variant="outlined"
              density="compact"
            ></v-text-field>
          </v-col>
          <v-col cols="12" sm="2" class="d-flex align-center justify-center">
            <v-checkbox
              v-model="showSelectedOnly"
              label="Selected only"
              hide-details
              density="compact"
              class="mt-0 pt-0"
            ></v-checkbox>
          </v-col>
        </v-row>

        <!-- Matching info + bulk-add action -->
        <v-divider class="mt-3 mb-2"></v-divider>
        <div class="d-flex align-center justify-space-between flex-wrap">
          <span class="text-body-medium text-grey-darken-2">
            Showing <strong>{{ filteredCount }}</strong> matching tracks
          </span>
          <v-btn
            size="small"
            color="primary"
            variant="outlined"
            @click="addMatchingTracks"
            :disabled="filteredCount === 0"
          >
            <v-icon size="small" start>mdi-plus</v-icon>
            Add {{ filteredCount }} matching to selection
          </v-btn>
        </div>
      </v-card-text>
    </v-card>

    <!-- Data table (server-side pagination for performance) -->
    <v-data-table-server
      v-model:page="tableOptions.page"
      v-model:items-per-page="tableOptions.itemsPerPage"
      :headers="headers"
      :items="pageItems"
      :items-length="filteredCount"
      :items-per-page-options="[10, 25, 50, 100]"
      show-select
      class="elevation-1"
      item-value="id"
      :row-props="rowProps"
    >
      <!--
        Both selection cells are replaced, so Vuetify's own selection model is
        unused: selection lives in `_selectedIds`, which spans every page.
      -->
      <template v-slot:header.data-table-select>
        <v-checkbox-btn
          :model-value="isPageAllSelected"
          :indeterminate="isPageSomeSelected && !isPageAllSelected"
          @update:model-value="togglePageSelectAll"
        ></v-checkbox-btn>
      </template>
      <template v-slot:item.data-table-select="{ item }">
        <v-checkbox-btn
          :model-value="selectedIds.has(item.id)"
          @update:model-value="toggleTrackSelection(item)"
        ></v-checkbox-btn>
      </template>
      <template v-slot:item.originalTime="{ item }">
        {{ formatDate(item.originalTime) }}
      </template>
      <template v-slot:item.time="{ item }">
        {{ formatDate(item.time) }}
      </template>
    </v-data-table-server>

    <!-- Bottom action bar -->
    <v-card variant="outlined" class="mt-4 scrobble-action-bar">
      <v-card-text class="d-flex align-center justify-space-between py-3">
        <span class="text-body-large">
          <v-icon size="small" class="mr-1" :color="selectedCount > 0 ? 'success' : 'grey'">
            {{ selectedCount > 0 ? 'mdi-check-circle' : 'mdi-circle-outline' }}
          </v-icon>
          <strong>{{ selectedCount }}</strong> of {{ totalTrackCount }} tracks selected
        </span>
        <v-btn
          color="primary"
          @click="openConfirm"
          :loading="confirmLoading"
          :disabled="selectedCount === 0 || (recoverySelection && !recoveryConfirmReady)"
        >
          <v-icon start>mdi-music-note</v-icon>
          Scrobble {{ selectedCount }} selected tracks
        </v-btn>
      </v-card-text>
      <v-card-text v-if="recoverySelection && !recoveryConfirmReady" class="pt-0" role="status">
        Getting ready…
      </v-card-text>
    </v-card>

    <scrobble-confirm-dialog
      v-if="confirmEstimate"
      v-model="confirmOpen"
      :track-count="selectedCount"
      :estimate="confirmEstimate"
      :background-track-limit="backgroundTrackLimit"
      :saved-progress="savedProgress"
      :recovery-selection="recoverySelection"
      :has-re-tagged="confirmHasReTagged"
      :all-re-tagged="confirmAllReTagged"
      @confirm="scrobbleSelectedTracks('tab')"
      @server="scrobbleSelectedTracks('server')"
      @resume-saved="resumeSavedProgress"
    ></scrobble-confirm-dialog>
  </div>
</template>
<style scoped>
.select-step {
  text-align: left;
}
.filter-panel {
  border-color: #e0e0e0 !important;
  background-color: #fafafa !important;
}
.scrobble-action-bar {
  border-color: #e0e0e0 !important;
  position: sticky;
  bottom: 0;
  background: white !important;
  z-index: 2;
}
/* Vuetify 2 shaded selected rows; Vuetify 3 has no selected-row style. */
.select-step :deep(.selected-row) {
  background: #f5f5f5;
}
</style>
<script lang="ts">
import { defineComponent, PropType } from 'vue';
import LastFm from '@/api/LastFm';
import Scrobble from '@/models/Scrobble';
import SpotifyListen from '@/models/SpotifyListen';
import ScrobbleConfirmDialog, { SavedProgressSummary } from '@/components/ScrobbleConfirmDialog.vue';
import { trackEvent } from '@/services/Analytics';
import StateManager from '@/services/StateManager';
import * as background from '@/services/BackgroundScrobbling';
import RateLimitTracker from '@/services/RateLimitTracker';
import { utcDayStartSec } from '@/shared/lastfm/dailyCap';
import { ScrobbleEstimate, estimateScrobbleTime } from '@/services/ScrobbleEstimate';

const workerCode = `
  let count = 0;
  let ids = null;
  let trackStr = '';
  let artistStr = '';
  let albumStr = '';
  let offsets = null;

  self.onmessage = function(e) {
    const msg = e.data;
    if (msg.type === 'setData') {
      count = msg.count;
      ids = new Int32Array(msg.ids);
      trackStr = msg.trackStr;
      artistStr = msg.artistStr;
      albumStr = msg.albumStr;
      offsets = new Int32Array(msg.offsets);
    } else if (msg.type === 'search') {
      const q = msg.query.toLowerCase();
      const result = new Int32Array(count);
      let len = 0;
      for (let i = 0; i < count; i++) {
        const o = i * 2;
        const s = offsets[o], e = offsets[o + 1];
        if (trackStr.substring(s, e).includes(q) ||
            artistStr.substring(s, e).includes(q) ||
            albumStr.substring(s, e).includes(q)) {
          result[len++] = ids[i];
        }
      }
      const trimmed = result.slice(0, len);
      self.postMessage({ type: 'searchResult', ids: trimmed.buffer, query: msg.query }, [trimmed.buffer]);
    }
  };
`;

function createSearchWorker(): Worker | null {
  try {
    const blob = new Blob([workerCode], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    return worker;
  } catch {
    return null;
  }
}

export default defineComponent({
  components: { 'scrobble-confirm-dialog': ScrobbleConfirmDialog },
  props: {
    /** Largest queue the background offer would take, or 0 when it is off. */
    backgroundTrackLimit: { type: Number, default: 0 },
    /** Progress saved in this browser, which a fresh run would replace. */
    savedProgress: { type: Object as PropType<SavedProgressSummary | null>, default: null },
    /** The selection came from /recover, and may already include saved work. */
    recoverySelection: { type: Boolean, default: false },
    recoveryConfirmReady: { type: Boolean, default: true },
    prepareRecoveryConfirm: {
      type: Function as PropType<(compare: boolean) => Promise<'ready' | 'changed' | 'blocked'>>,
      default: null,
    },
  },
  emits: ['complete', 'resume-saved'],
  beforeCreate() {
    // Non-reactive storage for large arrays
    (this as any)._tracks = [] as any[];
    (this as any)._filteredIndices = [] as number[];
    (this as any)._selectedIds = new Set<number>();
    (this as any)._searchMatchIds = null as Set<number> | null;
  },
  data() {
    return {
      search: '',
      fromDate: '',
      toDate: '',
      showSelectedOnly: false,
      searchWorker: null as Worker | null,
      debounceTimer: 0,
      // Reactive counters — cheap to update, trigger template re-render
      selectedCount: 0,
      totalTrackCount: 0,
      filteredCount: 0,
      // Snapshot taken when the confirmation opens; the selection cannot change under the dialog
      confirmOpen: false,
      confirmLoading: false,
      confirmEstimate: null as ScrobbleEstimate | null,
      confirmHasReTagged: false,
      confirmAllReTagged: false,
      // Version counter to trigger computed re-evaluation
      trackVersion: 0,
      filterVersion: 0,
      // Search version bumped when search results arrive
      searchVersion: 0,
      tableOptions: { page: 1, itemsPerPage: 25 },
      headers: [
        { title: 'Track', key: 'track', sortable: false },
        { title: 'Artist', key: 'artist', sortable: false },
        { title: 'Album', key: 'album', sortable: false },
        { title: 'Date Listened', key: 'originalTime', sortable: false },
        { title: 'Date to scrobble', key: 'time', sortable: false },
      ],
    };
  },
  created() {
    this.searchWorker = createSearchWorker();
    if (this.searchWorker) {
      this.searchWorker.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === 'searchResult') {
          if (msg.query === this.search) {
            (this as any)._searchMatchIds = new Set(new Int32Array(msg.ids));
            this.rebuildFilteredIndices();
          }
        }
      };
    }
  },
  beforeUnmount() {
    if (this.searchWorker) {
      this.searchWorker.terminate();
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
  },
  watch: {
    '$store.state.validScrobbles': {
      immediate: true,
      handler(scrobbles: SpotifyListen[]) {
        if (!scrobbles || scrobbles.length === 0) { return; }
        const tracks: any[] = scrobbles.map((scrob: SpotifyListen, i: number) => ({
          value: this.recoverySelection,
          id: i,
          track: scrob.trackName,
          artist: scrob.artistName,
          album: scrob.albumName,
          time: scrob.listenDate.getTime(),
          reTagged: scrob.reTagged,
          originalTime: scrob.originalListenDate.getTime(),
          trackLower: scrob.trackName.toLowerCase(),
          artistLower: scrob.artistName.toLowerCase(),
          albumLower: scrob.albumName.toLowerCase(),
        }));
        (this as any)._tracks = tracks;
        const selectedIds = this.recoverySelection
          ? new Set(tracks.map((track) => track.id))
          : new Set<number>();
        (this as any)._selectedIds = selectedIds;
        this.selectedCount = selectedIds.size;
        this.totalTrackCount = tracks.length;
        this.trackVersion++;
        this.rebuildFilteredIndices();
        this.initWorkerData(tracks);
      },
    },
    fromDate() {
      this.rebuildFilteredIndices();
    },
    toDate() {
      this.rebuildFilteredIndices();
    },
    showSelectedOnly() {
      this.rebuildFilteredIndices();
    },
  },
  computed: {
    selectedIds(): Set<number> {
      // Access filterVersion just to create a reactive dependency for template
      // eslint-disable-next-line no-unused-expressions
      this.filterVersion;
      return (this as any)._selectedIds;
    },
    dataMinDate(): string {
      // eslint-disable-next-line no-unused-expressions
      this.trackVersion;
      const tracks = (this as any)._tracks;
      if (!tracks || tracks.length === 0) { return ''; }
      let min = tracks[0].originalTime;
      for (let i = 1; i < tracks.length; i++) {
        if (tracks[i].originalTime < min) { min = tracks[i].originalTime; }
      }
      return new Date(min).toISOString().slice(0, 10);
    },
    dataMaxDate(): string {
      // eslint-disable-next-line no-unused-expressions
      this.trackVersion;
      const tracks = (this as any)._tracks;
      if (!tracks || tracks.length === 0) { return ''; }
      let max = tracks[0].originalTime;
      for (let i = 1; i < tracks.length; i++) {
        if (tracks[i].originalTime > max) { max = tracks[i].originalTime; }
      }
      return new Date(max).toISOString().slice(0, 10);
    },
    pageItems(): any[] {
      // eslint-disable-next-line no-unused-expressions
      this.filterVersion;
      const indices = (this as any)._filteredIndices as number[];
      const tracks = (this as any)._tracks as any[];
      const { page, itemsPerPage } = this.tableOptions;
      const start = (page - 1) * itemsPerPage;
      const end = start + itemsPerPage;
      return indices.slice(start, end).map((idx: number) => tracks[idx]);
    },
    isPageAllSelected(): boolean {
      const items = this.pageItems;
      if (items.length === 0) { return false; }
      const selIds = (this as any)._selectedIds as Set<number>;
      return items.every((item: any) => selIds.has(item.id));
    },
    isPageSomeSelected(): boolean {
      const selIds = (this as any)._selectedIds as Set<number>;
      return this.pageItems.some((item: any) => selIds.has(item.id));
    },
  },
  methods: {
    rebuildFilteredIndices() {
      const tracks = (this as any)._tracks as any[];
      if (!tracks || tracks.length === 0) {
        (this as any)._filteredIndices = [];
        this.filteredCount = 0;
        this.filterVersion++;
        return;
      }

      const hasFrom = !!this.fromDate;
      const hasTo = !!this.toDate;
      const fromTs = hasFrom ? new Date(this.fromDate).getTime() : 0;
      const toTs = hasTo ? new Date(this.toDate).getTime() + 86400000 : 0;
      const searchIds = (this as any)._searchMatchIds as Set<number> | null;
      const showSelected = this.showSelectedOnly;
      const selIds = (this as any)._selectedIds as Set<number>;

      const result: number[] = [];
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        if (hasFrom && t.originalTime < fromTs) { continue; }
        if (hasTo && t.originalTime >= toTs) { continue; }
        if (searchIds !== null && !searchIds.has(t.id)) { continue; }
        if (showSelected && !selIds.has(t.id)) { continue; }
        result.push(i);
      }

      (this as any)._filteredIndices = result;
      this.filteredCount = result.length;
      // Reset to page 1 when filters change
      if (this.tableOptions.page !== 1) {
        this.tableOptions.page = 1;
      }
      this.filterVersion++;
    },
    initWorkerData(tracks: any[]) {
      if (!this.searchWorker) { return; }
      const n = tracks.length;
      const ids = new Int32Array(n);
      const offsets = new Int32Array(n * 2);
      const trackParts: string[] = [];
      const artistParts: string[] = [];
      const albumParts: string[] = [];
      let pos = 0;
      for (let i = 0; i < n; i++) {
        const t = tracks[i];
        ids[i] = t.id;
        const len = Math.max(t.trackLower.length, t.artistLower.length, t.albumLower.length);
        offsets[i * 2] = pos;
        offsets[i * 2 + 1] = pos + len;
        trackParts.push(t.trackLower.padEnd(len, '\0'));
        artistParts.push(t.artistLower.padEnd(len, '\0'));
        albumParts.push(t.albumLower.padEnd(len, '\0'));
        pos += len;
      }
      this.searchWorker.postMessage({
        type: 'setData',
        count: n,
        ids: ids.buffer,
        trackStr: trackParts.join(''),
        artistStr: artistParts.join(''),
        albumStr: albumParts.join(''),
        offsets: offsets.buffer,
      }, [ids.buffer, offsets.buffer]);
    },
    onSearchInput(val: string | null) {
      const query = val || '';
      if (!query) {
        this.search = '';
        (this as any)._searchMatchIds = null;
        this.rebuildFilteredIndices();
        return;
      }
      this.search = query;
      if (this.searchWorker) {
        this.searchWorker.postMessage({ type: 'search', query });
      } else {
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
        }
        this.debounceTimer = window.setTimeout(() => {
          const q = query.toLowerCase();
          const ids = new Set<number>();
          const tracks = (this as any)._tracks as any[];
          for (const t of tracks) {
            if (t.trackLower.includes(q) || t.artistLower.includes(q) || t.albumLower.includes(q)) {
              ids.add(t.id);
            }
          }
          (this as any)._searchMatchIds = ids;
          this.rebuildFilteredIndices();
        }, 100);
      }
    },
    formatDate(timestamp: number): string {
      return new Date(timestamp).toLocaleString();
    },
    rowProps({ item }: { item: { id: number } }): { class: string } {
      return { class: this.selectedIds.has(item.id) ? 'selected-row' : '' };
    },
    toggleTrackSelection(item: any) {
      const selIds = (this as any)._selectedIds as Set<number>;
      if (selIds.has(item.id)) {
        selIds.delete(item.id);
      } else {
        selIds.add(item.id);
      }
      this.selectedCount = selIds.size;
      this.filterVersion++;
    },
    togglePageSelectAll(checked: boolean) {
      const selIds = (this as any)._selectedIds as Set<number>;
      for (const item of this.pageItems) {
        if (checked) {
          selIds.add(item.id);
        } else {
          selIds.delete(item.id);
        }
      }
      this.selectedCount = selIds.size;
      this.filterVersion++;
    },
    addMatchingTracks() {
      const selIds = (this as any)._selectedIds as Set<number>;
      const tracks = (this as any)._tracks as any[];
      const indices = (this as any)._filteredIndices as number[];
      for (const idx of indices) {
        selIds.add(tracks[idx].id);
      }
      this.selectedCount = selIds.size;
      this.filterVersion++;
    },
    /*
      Re-tagged plays all land on today's UTC day, so how much of today's cap
      the user's library already holds decides how many go out now. Read the
      same way the scrobble loop reads it, including its fallback when the
      library can't be read: what this browser itself sent today.
    */
    async openConfirm() {
      if (this.recoverySelection && !this.recoveryConfirmReady) { return; }
      if (this.recoverySelection && this.prepareRecoveryConfirm) {
        this.confirmLoading = true;
        try {
          if (await this.prepareRecoveryConfirm(false) !== 'ready') { return; }
        } finally {
          this.confirmLoading = false;
        }
      }
      const selIds = (this as any)._selectedIds as Set<number>;
      const tracks = (this as any)._tracks as any[];
      let reTagged = 0;
      for (const t of tracks) {
        if (t.reTagged && selIds.has(t.id)) { reTagged += 1; }
      }
      const api = this.$store.state.lfmApi as LastFm;
      const tracker = new RateLimitTracker(api.getUserName());
      const nowMs = Date.now();
      const todaySec = utcDayStartSec(Math.floor(nowMs / 1000));
      let storedToday = 0;
      if (reTagged > 0) {
        this.confirmLoading = true;
        try {
          storedToday = await api.countStoredScrobbles(todaySec, todaySec + 86399);
        } catch (e) {
          storedToday = tracker.countSince(todaySec * 1000);
        } finally {
          this.confirmLoading = false;
        }
      }
      this.confirmHasReTagged = reTagged > 0;
      this.confirmAllReTagged = reTagged > 0 && reTagged === selIds.size;
      this.confirmEstimate = estimateScrobbleTime({
        trackCount: selIds.size,
        reTaggedCount: reTagged,
        storedToday,
        burstLimit: tracker.burstLimit,
        nowMs,
      });
      this.confirmOpen = true;
      if (this.savedProgress) {
        trackEvent('saved_progress_prompt_shown', this.savedProgressProps());
      }
    },
    savedProgressProps() {
      return {
        saved_total_succeeded: this.savedProgress ? this.savedProgress.succeeded : 0,
        saved_original_total_tracks: this.savedProgress ? this.savedProgress.total : 0,
        selected_count: this.selectedCount,
      };
    },
    resumeSavedProgress() {
      trackEvent('saved_progress_choice', { ...this.savedProgressProps(), choice: 'resume' });
      this.$store.commit('setRecoverySelection', false);
      this.$emit('resume-saved');
    },
    /** `server`: the user chose to have the background service send these. */
    async scrobbleSelectedTracks(path: 'tab' | 'server' = 'tab') {
      if (this.recoverySelection && this.prepareRecoveryConfirm) {
        this.confirmLoading = true;
        try {
          const result = await this.prepareRecoveryConfirm(true);
          if (result === 'blocked') { return; }
          if (result === 'changed') {
            this.confirmOpen = true;
            if (this.savedProgress) {
              trackEvent('saved_progress_prompt_shown', this.savedProgressProps());
            }
            return;
          }
        } finally {
          this.confirmLoading = false;
        }
      }
      if (this.savedProgress) {
        trackEvent('saved_progress_choice', { ...this.savedProgressProps(), choice: 'start_over' });
      }
      const selIds = (this as any)._selectedIds as Set<number>;
      const tracks = (this as any)._tracks as any[];
      const selected = tracks.filter((t: any) => selIds.has(t.id));
      const scrobbles = selected.map((track: any) => new Scrobble(
        track.track,
        track.artist,
        new Date(track.time),
        track.album,
        !!track.reTagged,
      ));
      const recoveryCheck = this.recoverySelection && path === 'tab'
        ? {
          userName: this.$store.state.recoveryUserName as string,
          libraryCount: this.$store.state.recoveryLibraryCount as number | null,
        }
        : null;
      this.$store.commit('setSelectedScrobbles', scrobbles);
      this.$store.commit('setRecoverySelection', false);
      this.$store.commit('setRecoveryPendingSend', recoveryCheck);
      // A fresh selection resets the resume lineage: this is the new "original"
      // import that all later resume progress is measured against.
      this.$store.commit('setOriginalTotalTracks', scrobbles.length);
      this.$store.commit('setResumedScrobbleCount', 0);
      this.$store.commit('setPendingVerification', []);
      /*
        Named failures *are* reset, unlike the re-tag lineage below. They
        describe tracks the user chose in a previous import; carrying them into
        a new run's results would report failures this run never had, and the
        selection just made is the user's own statement about what they want
        scrobbled now.
      */
      this.$store.commit('setCarriedFailures', []);
      this.$store.commit('setCarriedFailuresDropped', 0);
      background.clearCarriedFailures();
      /*
        The re-tag lineage is deliberately **not** reset here.

        It looks like per-import state and it is not. Every value in it
        describes seconds already written to the user's Last.fm timeline, and
        that timeline is shared by every import this browser has ever run.
        Last.fm silently discards a repeat of (artist, track, timestamp) while
        reporting it accepted, so a fresh import that starts allocating from
        the top of the window again will walk straight back over seconds the
        previous import used — and if the two selections share a track, that
        play is lost with no error anywhere.

        So the cursor stays where it is, and a block stays in force. Both are
        already bounded in time rather than by import: the cursor only matters
        while its seconds are inside Last.fm's thirteen-day window, and the
        block carries an absolute expiry for the same reason. Keeping them
        costs at worst a delay; clearing them costs plays.

        The one exception is the pending second, which is cleared. Unlike the
        rest of the lineage it names a *particular track* — the one that was at
        the head of the previous queue — and there is no such track here. Left
        set, it would be handed to whatever track happens to be first now,
        which is a collision rather than the deduplication it exists for.

        Only this browser's *in-memory* copy, though. The durable journal is
        origin-global and may be describing a send another queue is riding on
        right now — selection happens outside the send lock — and deleting
        that would leave a crash mid-send unrecoverable. It is keyed by import
        identity, and this selection is about to mint a new one, so it can
        never be adopted here by accident.
      */
      this.$store.commit('setPendingReTagSec', 0);
      /*
        A fresh identity for a fresh queue.

        This one *is* per-import, unlike the lineage above. It exists so a
        later question about this exact selection — "was it ever handed to the
        background service?" — has an answer that survives the job finishing,
        and so two tabs holding different selections can tell that their
        progress counts are not comparable.
      */
      this.$store.commit('setImportId', StateManager.newImportId());
      trackEvent('tracks_selected', {
        selected_count: selected.length,
        total_count: this.totalTrackCount,
        path,
      });
      this.$emit('complete', path);
    },
  },
});
</script>
