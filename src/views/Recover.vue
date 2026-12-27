<template>
  <main class="recover-page">
    <header class="recover-heading">
      <p class="recover-kicker">LISTENING HISTORY · REPAIR</p>
      <h1>Recover missing plays</h1>
      <p>
        Last.fm may have accepted some older scrobbles without storing them.
        Compare your Spotify export with your Last.fm history to estimate which
        plays may be missing.
      </p>
    </header>

    <section class="recover-panel">
      <div class="recover-step">
        <span class="recover-step-number">01</span>
        <div>
          <h2>Sign in to Last.fm</h2>
          <p v-if="signedIn" class="recover-signed-in">
            Connected as <strong>{{ lastFmUserName }}</strong>
          </p>
          <p v-else>We need to read your listening history before checking your export.</p>
        </div>
        <v-btn
          v-if="!signedIn"
          color="primary"
          variant="flat"
          @click="signIn"
        >Sign in to Last.fm</v-btn>
      </div>

      <div class="recover-divider"></div>

      <div class="recover-step recover-upload-step">
        <span class="recover-step-number">02</span>
        <div class="recover-upload-content">
          <h2>Choose your Spotify Extended History ZIP</h2>
          <p>Use the full export ZIP, not the smaller “Account data” download.</p>
          <label
            class="recover-file-picker"
            :class="{ 'recover-file-picker--disabled': checking }"
            for="recover-file-input"
          >
            <span>{{ selectedFile ? selectedFile.name : 'Choose a .zip file' }}</span>
            <input
              type="file"
              id="recover-file-input"
              accept=".zip,application/zip"
              aria-label="Choose Spotify export ZIP"
              :disabled="checking"
              @change="onFileSelected"
            >
          </label>
        </div>
      </div>

      <div class="recover-actions">
        <v-btn
          color="primary"
          variant="flat"
          :disabled="!signedIn || !selectedFile || checking"
          :loading="checking"
          @click="check"
        >Find my missing plays</v-btn>
      </div>

      <div v-if="checking" class="recover-progress" role="status" aria-live="polite">
        <v-progress-linear indeterminate color="primary" class="mb-3"></v-progress-linear>
        {{ progressMessage }}
      </div>

      <v-alert v-if="errorMessage" class="recover-error" type="error" variant="tonal">
        <div>{{ errorMessage }}</div>
        <v-btn
          v-if="libraryCheckFailed && selectedFile"
          class="mt-2"
          variant="text"
          color="error"
          @click="check"
        >Try again</v-btn>
      </v-alert>
      <v-alert v-if="warningMessage" class="recover-warning" type="warning" variant="tonal">
        {{ warningMessage }}
      </v-alert>

      <section v-if="result" class="recover-result" aria-live="polite">
        <template v-if="result.missing.length === 0">
          <p class="recover-result-label">CHECK COMPLETE</p>
          <h2>No missing plays found</h2>
          <p>
            We checked {{ result.exportPlays.toLocaleString() }} valid plays and found no shortfall.
            Other listening on Last.fm can hide missing plays.
          </p>
        </template>
        <template v-else>
          <p class="recover-result-label">CHECK COMPLETE</p>
          <h2>
            <span class="recover-count">{{ result.missing.length.toLocaleString() }}</span>
            {{ result.missing.length === 1 ? 'play' : 'plays' }} may be missing
          </h2>
          <p>
            We can’t identify exactly which listens were missed. Scrobbling these
            will take about {{ estimatedDays }}.
          </p>
          <v-btn
            color="primary"
            variant="flat"
            :disabled="checking"
            :loading="checking"
            @click="continueToScrobble"
          >Continue</v-btn>
        </template>
      </section>
    </section>

    <p class="recover-footnote">
      We compare repeated tracks by count, then keep the newest unmatched listens.
      Other listening on Last.fm can count as a match, so this estimate can miss
      plays. Different track names can also affect the estimate. Don't run another
      import while recovering: changes after this check can cause duplicates.
    </p>
  </main>
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import JSZip from 'jszip';
import LastFm from '@/api/LastFm';
import Scrobblify, { DUPLICATE_CONFLICT_BUFFER_MS } from '@/scrobblify';
import SpotifyListen from '@/models/SpotifyListen';
import {
  classifyZip, parseSpotifyHistory,
} from '@/services/SpotifyExport';
import findMissingPlays from '@/services/MissingPlays';
import { startSignIn } from '@/services/SignInIntent';
import { trackError, trackEvent } from '@/services/Analytics';
import { ACCOUNT_DATA_MESSAGE } from '@/services/StateManager';
import { IMPORT_DAILY_BUDGET } from '@/services/ScrobbleEstimate';

const LIBRARY_FAILURE = 'We couldn’t read your Last.fm library, so we can’t tell what’s missing. Try again later.';
const NO_HISTORY_FILES = 'No Streaming_History_Audio_*.json files found in the ZIP. Make sure you uploaded the correct Spotify Extended Streaming History export.';
const ACCOUNT_CHANGED = 'Your Last.fm account changed or your sign-in changed. Please check your export again.';
const HISTORY_CHANGED = 'Your Last.fm history changed since this check. Please check your export again before scrobbling.';

interface RecoveryResult {
  missing: SpotifyListen[];
  exportPlays: number;
  libraryPlays: number;
  libraryCount: number;
  userName: string;
}

export default defineComponent({
  name: 'Recover',
  data() {
    return {
      signedIn: false,
      selectedFile: null as File | null,
      checking: false,
      progressMessage: '',
      errorMessage: '',
      warningMessage: '',
      libraryCheckFailed: false,
      result: null as RecoveryResult | null,
      scrobblify: new Scrobblify(this.$store.state.lfmApi as LastFm),
    };
  },
  computed: {
    lastFmUserName(): string {
      return (this.$store.state.lfmApi as LastFm).getUserName() || '';
    },
    estimatedDays(): string {
      if (!this.result) { return '1 day'; }
      const days = Math.max(1, Math.ceil(this.result.missing.length / IMPORT_DAILY_BUDGET));
      return `${days} day${days === 1 ? '' : 's'} at up to ${IMPORT_DAILY_BUDGET.toLocaleString()} per day`;
    },
  },
  mounted() {
    const api = this.$store.state.lfmApi as LastFm;
    api.reloadStoredSession();
    this.signedIn = api.isAuthenticated();
    if (this.$route.query.account_changed === '1') {
      this.errorMessage = ACCOUNT_CHANGED;
    } else if (this.$route.query.history_changed === '1') {
      this.errorMessage = HISTORY_CHANGED;
    }
    trackEvent('recover_viewed');
  },
  methods: {
    signIn() {
      startSignIn(this.$store.state.lfmApi as LastFm, { kind: 'recover' });
    },
    onFileSelected(event: Event) {
      const input = event.target as HTMLInputElement;
      this.selectedFile = input.files && input.files.length > 0 ? input.files[0] : null;
      this.errorMessage = '';
      this.warningMessage = '';
      this.libraryCheckFailed = false;
      this.result = null;
      input.value = '';
    },
    showUploadError(message: string) {
      this.errorMessage = message;
      this.libraryCheckFailed = false;
      this.result = null;
    },
    accountChanged() {
      const api = this.$store.state.lfmApi as LastFm;
      try {
        api.reloadStoredSession();
        this.signedIn = api.isAuthenticated();
      } catch {
        this.signedIn = false;
      }
      this.showUploadError(ACCOUNT_CHANGED);
    },
    historyChanged() {
      this.showUploadError(HISTORY_CHANGED);
      this.libraryCheckFailed = true;
    },
    async check() {
      if (!this.selectedFile || !this.signedIn || this.checking) { return; }
      const api = this.$store.state.lfmApi as LastFm;
      const checkedUser = api.getUserName();
      if (!checkedUser || !api.matchesStoredSession(checkedUser)) {
        this.accountChanged();
        return;
      }
      this.checking = true;
      this.errorMessage = '';
      this.warningMessage = '';
      this.libraryCheckFailed = false;
      this.result = null;
      this.progressMessage = 'Reading your Spotify export…';
      let checkingLibrary = false;

      try {
        const zip = await JSZip.loadAsync(this.selectedFile);
        const contents = classifyZip(zip);
        if (contents.historyFiles.length === 0) {
          if (contents.progressFile) {
            this.showUploadError('This ZIP contains a Scrobblify progress file, not a Spotify history export.');
          } else if (contents.isAccountData) {
            this.showUploadError(ACCOUNT_DATA_MESSAGE);
          } else {
            this.showUploadError(NO_HISTORY_FILES);
          }
          return;
        }

        const parsed = await parseSpotifyHistory(
          zip,
          (json) => this.scrobblify.parseSpotifyJson(json),
          (fileName, stage, error) => {
            trackError(
              stage === 'extract' ? 'upload.extractFile' : 'upload.parseJson',
              error,
              { file: fileName },
            );
          },
        );
        if (parsed.failedFiles.length === parsed.historyFiles.length) {
          this.showUploadError(
            `None of the ${parsed.historyFiles.length} history file(s) in this ZIP could be read. The download may be incomplete — try exporting from Spotify again.`,
          );
          return;
        }
        if (parsed.listens.length === 0) {
          this.showUploadError('No valid plays were found in this Spotify export.');
          return;
        }
        if (parsed.failedFiles.length > 0) {
          trackEvent('upload_files_skipped', {
            skipped_count: parsed.failedFiles.length,
            total_files: parsed.historyFiles.length,
          });
          this.warningMessage = `Warning: skipped ${parsed.failedFiles.length} of ${parsed.historyFiles.length} history file(s) — some of your export could not be checked.`;
        }
        if (parsed.skippedRows > 0) {
          this.warningMessage = `${this.warningMessage ? `${this.warningMessage} ` : ''}Skipped ${parsed.skippedRows} plays whose artist, track or date couldn't be read.`;
        }
        if (parsed.placeholderRows > 0) {
          this.warningMessage = `${this.warningMessage ? `${this.warningMessage} ` : ''}Left out ${parsed.placeholderRows} plays Spotify labelled "Unknown Artist" or "Unknown Track".`;
        }

        const validListens = await this.scrobblify.removeInvalidListens(
          parsed.listens,
          () => Promise.resolve(),
          true,
        );
        if (validListens.length === 0) {
          this.showUploadError('No valid plays were found in this Spotify export.');
          return;
        }
        if (!api.matchesStoredSession(checkedUser)) {
          this.accountChanged();
          return;
        }

        const startedAt = Date.now();
        trackEvent('recover_check_started', { export_plays: validListens.length });

        const recentListens = this.scrobblify.removeOldListens(validListens);
        const recentSet = new Set(recentListens);
        const oldListens = validListens.filter((listen) => !recentSet.has(listen));
        const now = new Date();
        checkingLibrary = true;
        this.progressMessage = 'Checking your Last.fm history…';
        const libraryCountBefore = await api.getLibraryCount();
        const allTimeTrackCounts = await api.getAllTimeTrackCounts((page, totalPages) => {
          this.progressMessage = totalPages > 0
            ? `Checking your Last.fm track counts: page ${page} of ${totalPages}…`
            : 'Checking your Last.fm track counts…';
        });
        const oldestRecentDate = recentListens.reduce(
          (oldest, listen) => Math.min(oldest, listen.listenDate.getTime()),
          now.getTime(),
        );
        const recentFromMs = Math.max(0, oldestRecentDate - DUPLICATE_CONFLICT_BUFFER_MS);
        const recentLibrary = recentListens.length > 0
          ? await api.getAllScrobblesInRange(
            new Date(recentFromMs),
            now,
            (fetched, total) => {
              this.progressMessage = `Reading recent Last.fm history: ${fetched.toLocaleString()} of ${total.toLocaleString()}…`;
            },
            { requireComplete: true },
          )
          : [];

        const retaggedOld = this.scrobblify.reTagOldListens(oldListens, now);
        const recentResult = await this.scrobblify.filterDuplicates(
          recentListens,
          (message) => { this.progressMessage = message; },
          recentLibrary,
          { consumeMatches: true, caseInsensitive: true },
        );
        const missing = findMissingPlays(
          [...retaggedOld, ...recentResult.unique],
          allTimeTrackCounts,
          recentResult.duplicateMatches.map((match) => match.existing),
        ).sort((a, b) => a.originalListenDate.getTime() - b.originalListenDate.getTime());
        const libraryPlays = allTimeTrackCounts.reduce((total, count) => total + count.playCount, 0);

        const libraryCount = await api.getLibraryCount();
        if (!api.matchesStoredSession(checkedUser)) {
          this.accountChanged();
          return;
        }
        if (libraryCount !== libraryCountBefore) {
          this.historyChanged();
          return;
        }
        this.result = {
          missing,
          exportPlays: validListens.length,
          libraryPlays,
          libraryCount,
          userName: checkedUser,
        };
        trackEvent('recover_check_completed', {
          export_plays: validListens.length,
          library_plays: libraryPlays,
          missing: missing.length,
          duration_ms: Date.now() - startedAt,
        });
      } catch (error) {
        if (!api.matchesStoredSession(checkedUser)) {
          this.accountChanged();
          return;
        }
        if (checkingLibrary) {
          trackError('recover.check', new Error('Last.fm library could not be read'));
          trackEvent('recover_check_failed', { message: 'Last.fm library could not be read' });
          if (LastFm.isSessionKeyError(error)) {
            (this.$store.state.lfmApi as LastFm).clearSessionKey();
            this.signedIn = false;
            this.errorMessage = 'Your Last.fm sign-in expired. Please sign in again and choose your export again.';
          } else {
            this.errorMessage = LIBRARY_FAILURE;
            this.libraryCheckFailed = true;
          }
        } else {
          this.showUploadError(
            'Failed to read the ZIP file. It may be corrupted or not a valid ZIP archive.',
          );
        }
      } finally {
        this.checking = false;
      }
    },
    async continueToScrobble() {
      if (!this.result || this.result.missing.length === 0 || this.checking) { return; }
      const { result } = this;
      const api = this.$store.state.lfmApi as LastFm;
      if (!api.matchesStoredSession(result.userName)) {
        this.accountChanged();
        return;
      }
      this.checking = true;
      this.progressMessage = 'Rechecking your Last.fm history…';
      this.errorMessage = '';
      try {
        const libraryCount = await api.getLibraryCount();
        if (!api.matchesStoredSession(result.userName)) {
          this.accountChanged();
          return;
        }
        if (libraryCount !== result.libraryCount) {
          this.historyChanged();
          return;
        }
        this.$store.commit('setValidScrobbles', result.missing);
        this.$store.commit('setRecoveryUserName', result.userName);
        this.$store.commit('setRecoveryLibraryCount', result.libraryCount);
        this.$store.commit('setRecoverySelection', true);
        this.$store.commit('setDeferredDuplicateCheck', false);
        trackEvent('recover_continue', { missing: result.missing.length });
        await this.$router.push({ name: 'scrobble' });
      } catch {
        if (!api.matchesStoredSession(result.userName)) {
          this.accountChanged();
        } else {
          this.errorMessage = LIBRARY_FAILURE;
          this.libraryCheckFailed = true;
        }
      } finally {
        this.checking = false;
      }
    },
  },
});
</script>

<style scoped>
.recover-page {
  --recover-ink: #203b3a;
  --recover-muted: #607270;
  --recover-paper: #fbf8ef;
  max-width: 860px;
  margin: 0 auto;
  padding: 28px 24px 12px;
  color: var(--recover-ink);
}

.recover-heading {
  max-width: 660px;
  margin: 0 auto 30px;
  text-align: left;
}

.recover-kicker,
.recover-result-label {
  color: #52716c;
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.16em;
}

.recover-heading h1 {
  margin: 8px 0 12px;
  font-family: Georgia, 'Times New Roman', serif;
  font-size: clamp(2.2rem, 6vw, 3.5rem);
  font-weight: 500;
  letter-spacing: -0.035em;
  line-height: 1.05;
}

.recover-heading > p:last-child,
.recover-step p,
.recover-result > p:last-of-type,
.recover-footnote {
  color: var(--recover-muted);
  line-height: 1.6;
}

.recover-panel {
  overflow: hidden;
  border: 1px solid #d5d9cd;
  border-top: 4px solid #547c72;
  border-radius: 12px;
  background: var(--recover-paper);
  box-shadow: 0 18px 48px rgba(32, 59, 58, 0.08);
  text-align: left;
}

.recover-step {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) auto;
  gap: 16px;
  align-items: center;
  padding: 24px 28px;
}

.recover-step-number {
  align-self: start;
  padding-top: 2px;
  color: #78918a;
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 1.2rem;
}

.recover-step h2,
.recover-result h2 {
  margin: 0 0 5px;
  color: var(--recover-ink);
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 1.35rem;
  font-weight: 500;
}

.recover-step p {
  margin: 0;
  font-size: 0.94rem;
}

.recover-signed-in strong {
  color: var(--recover-ink);
}

.recover-divider {
  height: 1px;
  margin: 0 28px;
  background: #e0e2d9;
}

.recover-upload-content {
  min-width: 0;
}

.recover-file-picker {
  display: inline-flex;
  max-width: 100%;
  margin-top: 14px;
  padding: 11px 15px;
  overflow: hidden;
  border: 1px dashed #82988e;
  border-radius: 7px;
  color: #345b53;
  cursor: pointer;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recover-file-picker input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  clip-path: inset(50%);
}

.recover-file-picker--disabled {
  cursor: wait;
  opacity: 0.6;
}

.recover-file-picker:focus-within {
  outline: 2px solid #547c72;
  outline-offset: 3px;
}

.recover-actions {
  padding: 0 28px 24px 86px;
}

.recover-progress,
.recover-error,
.recover-result {
  margin: 0 28px 24px 86px;
}

.recover-progress {
  color: var(--recover-muted);
  font-size: 0.9rem;
}

.recover-result {
  padding: 20px;
  border-left: 3px solid #547c72;
  background: #f0f2e9;
}

.recover-result-label {
  margin-bottom: 8px;
}

.recover-count {
  color: #50776c;
  font-size: 1.7em;
}

.recover-result > p:last-of-type {
  margin-bottom: 18px;
}

.recover-footnote {
  max-width: 660px;
  margin: 18px auto 0;
  font-size: 0.84rem;
  text-align: left;
}

@media (max-width: 600px) {
  .recover-page {
    padding: 16px 16px 8px;
  }

  .recover-step {
    grid-template-columns: 30px minmax(0, 1fr);
    gap: 12px;
    padding: 20px 18px;
  }

  .recover-step > .v-btn {
    grid-column: 2;
    justify-self: start;
  }

  .recover-divider {
    margin: 0 18px;
  }

  .recover-actions {
    padding: 0 18px 20px 60px;
  }

  .recover-progress,
  .recover-error,
  .recover-result {
    margin: 0 18px 20px 60px;
  }
}
</style>
