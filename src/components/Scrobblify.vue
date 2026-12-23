<template>
  <div class="scrobblify">
    <div v-if="signedIn">
      Currently authenticated as: {{ this.$store.state.lfmApi.userName }}.
      <a
        role="button"
        tabindex="0"
        @click="clearToken"
        @keydown.enter="clearToken"
        @keydown.space.prevent="clearToken"
      >Not you?</a>
    </div>

    <!--
      One banner at a time, chosen by `banner`. A `backgroundNotice` that is
      not itself the banner rides along as the banner's first line rather than
      stacking a second one on top.
    -->
    <v-alert
      v-if="banner"
      :type="bannerType"
      :prominent="!!banner && banner !== 'outage' && banner !== 'notice'"
      class="mb-4"
    >
      <div v-if="showBackgroundNotice" :class="{ 'mb-3': banner !== 'notice' }">
        {{ backgroundNotice }}
        <div v-if="showReauth" class="mt-3">
          <v-btn color="primary" :loading="reauthBusy" @click="reauthenticate">
            {{ reauthLabel }}
          </v-btn>
        </div>
      </div>

      <template v-if="banner === 'outage'">
        <!--
          The choice is not offered over a local ownership record: that browser
          handed its queue over, so the worker is known to have it, not merely
          possibly.
        -->
        <div>Can't reach scrobblify servers right now.</div>
        <div class="mt-3">
          <v-btn color="primary" :loading="authorityPending" @click="retryAuthority">
            Try again
          </v-btn>
          <v-btn v-if="!ownershipBlocked" variant="text" class="ml-2" @click="continueWithoutAuthority">
            Continue locally anyway
          </v-btn>
        </div>
        <div v-if="!ownershipBlocked" class="mt-2 text-caption outage-warning">
          If scrobblify server is also sending, you may get duplicates on last.fm.
        </div>
      </template>

      <!--
        Resuming needs a session key to scrobble with. Without one, every track
        used to fail in a burst and be saved as done, so the resume is held here
        instead, with the saved progress left untouched.
      -->
      <template v-else-if="banner === 'signIn'">
        <div><strong>{{ resumeSignInMessage }}</strong></div>
        <div v-if="hasResumableState" class="mt-1">
          Your saved progress is kept, and nothing has been scrobbled yet.
        </div>
        <div v-else class="mt-1">Nothing has been scrobbled yet.</div>
        <div class="mt-2">
          <v-btn color="primary" @click="signInToResume">Sign in to Last.fm</v-btn>
        </div>
      </template>

      <template v-else-if="banner === 'retry'">
        <div><strong>Sign-in didn't work.</strong></div>
        <div v-if="signInRetryNote === 'selection'" class="mt-1">Your selection is saved.</div>
        <div v-else-if="signInRetryNote === 'progress'" class="mt-1">Your saved progress is kept.</div>
        <div class="mt-2">
          <v-btn color="primary" @click="retrySignIn">Sign in again</v-btn>
        </div>
      </template>

      <template v-else-if="banner === 'resume'">
        <div>
          <strong>Resume previous session?</strong>
          You have saved progress from a previous scrobbling session.
        </div>
        <div class="mt-2">
          <v-btn color="primary" class="mr-2" @click="resumeFromSaved">Resume</v-btn>
          <v-btn variant="outlined" @click="importStateFile">Import from file</v-btn>
          <v-btn variant="text" color="error" @click="clearSavedState">Discard</v-btn>
        </div>
        <input
          ref="importFileInput"
          type="file"
          accept=".json"
          aria-label="Import saved session file"
          style="display: none"
          @change="onImportFile"
        >
      </template>
    </v-alert>

    <!--
      Not a step: it exchanges a `?token=` coming back from Last.fm, and says
      so only while that happens or if it fails. Signing in starts from
      wherever it is needed, through `startSignIn`.
    -->
    <authenticate-step
      :quiet-failure="settlingSignIn || takingBack"
      v-on:complete="onAuthenticated"
      v-on:failed="onAuthFailed"
    ></authenticate-step>

    <!-- Home's "Scrobble the rest locally": the server's remaining tracks are on their way here. -->
    <div v-if="takingBack && signedIn" class="d-flex justify-center align-center mb-4 taking-back">
      <v-progress-circular indeterminate color="primary" size="24" class="mr-2" aria-label="Downloading progress" />
      Downloading progress from scrobblify servers...
    </div>

    <!-- Signed in, and still on the way to wherever the trip to Last.fm was for. -->
    <div
      v-if="settlingSignIn && signedIn && !checkingDuplicates"
      class="d-flex justify-center align-center mb-4 settling-sign-in"
    >
      <v-progress-circular indeterminate color="primary" size="24" class="mr-2" aria-label="Signing in" />
      Signing in to Last.fm…
    </div>

    <!-- The duplicate check a signed-out user asked for, run after sign-in. -->
    <div v-if="checkingDuplicates" class="d-flex justify-center align-center mb-4 checking-duplicates">
      <v-progress-circular indeterminate color="primary" size="24" class="mr-2" aria-label="Checking for duplicates" />
      Checking for plays already on Last.fm…
    </div>
    <v-alert v-if="skippedDuplicates > 0" type="info" class="mb-4 skipped-duplicates">
      Skipped {{ skippedDuplicates }} that are already on Last.fm.
    </v-alert>

    <!--
      Hidden while a server job is shown: the page is on its way to Home's
      status page, or taking the job's progress back.
    -->
    <v-stepper v-show="!settlingSignIn && !jobShown" v-model="currentStep">
      <v-stepper-header>
        <!--
          `value` keeps the old step numbers (2 upload … 5 complete) so
          `step_viewed` stays comparable; the badge counts from 1 on screen.
        -->
        <template v-for="(item, i) in stepperItems" :key="item.value">
          <v-divider v-if="i > 0"></v-divider>
          <v-stepper-item
            color="primary"
            :complete="item.value < 5 && currentStep > item.value"
            :value="item.value"
            :title="item.title"
          >
            <template #icon="{ hasCompleted }">
              <v-icon v-if="hasCompleted" icon="$complete"></v-icon>
              <template v-else>{{ i + 1 }}</template>
            </template>
          </v-stepper-item>
        </template>
      </v-stepper-header>
      <!--
        Every step is `eager` so all of them mount up front, as they did under
        Vuetify 2: the steps hand state to each other through the store and
        expect to already be listening when an earlier step finishes.
      -->
      <v-stepper-window>
        <v-stepper-window-item :value="2" eager>
          <upload-step
            :background-track-limit="backgroundTrackLimit"
            v-on:complete="currentStep = 3"
            v-on:import-progress="importProgressFile"
          ></upload-step>
        </v-stepper-window-item>
        <v-stepper-window-item :value="3" eager>
          <select-step
            :background-track-limit="backgroundTrackLimit"
            :saved-progress="savedProgress"
            :recovery-selection="$store.state.recoverySelection"
            :recovery-confirm-ready="!sendingBlocked && (!hasResumableState || savedProgress !== null)"
            :prepare-recovery-confirm="prepareRecoveryConfirm"
            v-on:complete="onSelectionComplete"
            v-on:resume-saved="resumeFromSaved"
          ></select-step>
        </v-stepper-window-item>
        <v-stepper-window-item :value="4" eager>
          <scrobble-step
            ref="scrobbleStep"
            :background-track-limit="backgroundTrackLimit"
            :sending-blocked="sendingBlocked"
            :worker-unreachable="authorityUnknown"
            :persist-progress="onAutoSave"
            :persist-progress-if-ahead="onAutoSaveIfAhead"
            :persist-checkpoint="onCheckpoint"
            v-on:complete="onScrobbleComplete"
            v-on:save-and-exit="onSaveAndExit"
            v-on:download-progress="onDownloadProgress"
            v-on:auto-save="onAutoSaveBestEffort"
            v-on:background="onBackgroundRequested"
          ></scrobble-step>
        </v-stepper-window-item>
        <v-stepper-window-item :value="5" eager>
          <complete-step
            :has-remaining="hasRemainingTracks"
            :background-available="backgroundTrackLimit > 0"
          ></complete-step>
        </v-stepper-window-item>
      </v-stepper-window>
    </v-stepper>
    <background-offer
      v-model="showBackgroundOffer"
      :remaining="backgroundRemaining"
      :any-re-tagged="backgroundAnyReTagged"
      :busy="backgroundBusy"
      v-on:accept="startBackgroundHandoff"
      v-on:decline="onBackgroundDeclined"
    ></background-offer>
    <v-dialog
      :model-value="fileConflict !== null"
      max-width="520"
      v-on:update:model-value="(open) => { if (!open) resolveFileConflict('cancel'); }"
    >
      <v-card v-if="fileConflict" class="progress-file-conflict">
        <template v-if="fileConflict.reason === 'saved_newer'">
          <v-card-title class="text-wrap">
            This browser {{ fileConflict.markerOnly ? 'had' : 'has' }} newer progress for this import
          </v-card-title>
          <v-card-text>
            <template v-if="fileConflict.markerOnly">
              The newer progress ({{ fileConflict.saved.succeeded }} of {{ fileConflict.saved.total }} scrobbled)
              is no longer available in this browser.
            </template>
            <template v-else>
              Saved here: {{ fileConflict.saved.succeeded }} of {{ fileConflict.saved.total }} scrobbled.
            </template>
            This file: {{ fileConflict.file.succeeded }} of {{ fileConflict.file.total }}.
            Using the file would send the
            {{ fileConflict.saved.succeeded - fileConflict.file.succeeded }} tracks in between
            to Last.fm again, as duplicates.
          </v-card-text>
        </template>
        <template v-else-if="fileConflict.reason === 'other_import'">
          <v-card-title class="text-wrap">Replace your saved progress?</v-card-title>
          <v-card-text>
            This browser has saved progress for a different import
            ({{ fileConflict.saved.succeeded }} of {{ fileConflict.saved.total }} scrobbled).
            Using this file replaces it, and that import's progress is lost unless you
            have a progress file for it.
          </v-card-text>
        </template>
        <template v-else>
          <v-card-title class="text-wrap">This import is already finished</v-card-title>
          <v-card-text>
            You already finished this import in this browser
            on {{ new Date(fileConflict.completedAt).toLocaleDateString() }}.
            Importing this file would send its remaining
            {{ fileConflict.file.total - fileConflict.file.succeeded }} tracks to Last.fm again, as duplicates.
            <template v-if="fileConflict.saved && fileConflict.saved.succeeded > 0">
              It would also replace this browser's saved progress for another import
              ({{ fileConflict.saved.succeeded }} of {{ fileConflict.saved.total }} scrobbled).
            </template>
          </v-card-text>
        </template>
        <v-card-actions>
          <v-spacer></v-spacer>
          <v-btn variant="text" @click="resolveFileConflict('use_file')">
            {{ fileConflict.reason === 'completed' ? 'Import anyway' : 'Use this file anyway' }}
          </v-btn>
          <v-btn
            v-if="fileConflict.reason === 'saved_newer' && !fileConflict.markerOnly"
            color="primary"
            variant="elevated"
            @click="resolveFileConflict('keep_saved')"
          >Keep newer progress</v-btn>
          <v-btn v-else color="primary" variant="elevated" @click="resolveFileConflict('cancel')">Cancel</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
    <error-dialog v-model="showError" :message="errorMessage" :details="errorDetails"></error-dialog>
    <v-dialog v-model="nothingToResume" max-width="420">
      <v-card class="nothing-to-resume">
        <v-card-text>We weren't able to find an active scrobblify session for you.</v-card-text>
        <v-card-actions>
          <v-spacer></v-spacer>
          <v-btn color="primary" variant="flat" @click="nothingToResume = false">OK</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>
<style>
/* Finished steps stay fully opaque, as in Vuetify 2; Vuetify 3 fades every unselected step. */
.v-stepper-item--complete {
  opacity: 1;
}
</style>
<script lang="ts">
import { defineComponent, markRaw } from 'vue';
import SpotifyListen from '@/models/SpotifyListen';
import Scrobble, { PendingScrobble } from '@/models/Scrobble';
import Scrobblify from '@/scrobblify';

// Steps
import AuthenticateStepVue from '@/components/AuthenticateStep.vue';
import SelectStepVue from '@/components/SelectStep.vue';
import { SavedProgressSummary } from '@/components/ScrobbleConfirmDialog.vue';
import UploadStepVue from '@/components/UploadStep.vue';
import LastFm from '@/api/LastFm';
import ScrobbleStepVue from '@/components/ScrobbleStep.vue';
import CompleteStepVue from '@/components/CompleteStep.vue';
import StateManager, { SavedProgressMarker, savedFingerprint, ScrobbleState } from '@/services/StateManager';
import SavedSlotTakenError from '@/services/SavedSlotTakenError';
import NotAProgressFileError from '@/services/NotAProgressFileError';
import ProgressFileUnreadableError from '@/services/ProgressFileUnreadableError';
import {
  peekSignInIntent, SignInPurpose, startSignIn, takeSignInIntent,
} from '@/services/SignInIntent';
import RateLimitTracker from '@/services/RateLimitTracker';
import { LASTFM_DAILY_CAP } from '@/shared/lastfm/dailyCap';
import ErrorDialog from '@/components/ErrorDialog.vue';
import BackgroundOffer from '@/components/BackgroundOffer.vue';
import * as background from '@/services/BackgroundScrobbling';
import { isJobShown } from '@/services/JobStatus';
import {
  currentTakeBackContext, TakeBackContext, takeBackConflict, takeBackOwnershipBlock, takeBackSaveAllowed,
} from '@/services/TakeBackConflict';
import {
  beginHandoff, completeHandoff, uploadListFromState, stateFromExport,
  resolveExportedRepeats,
} from '@/services/BackgroundHandoff';
import {
  trackEvent, trackError, resetUser, onFeatureFlags, identifyUser,
} from '@/services/Analytics';
import {
  ConflictReason, ProgressCount, findCompletedImport, isSameImport, missingProgressIsNewer,
  progressOf, recordCompletedImport, savedProgressConflict,
} from '@/services/ProgressFileConflict';

interface FileConflict {
  reason: ConflictReason;
  state: ScrobbleState;
  source: string;
  file: ProgressCount;
  saved: ProgressCount | null;
  completedAt: string;
  /** `saved` is the marker of progress the browser lost, not saved state (#183). */
  markerOnly: boolean;
}

/**
 * How far back the browser's re-tag allocator reaches.
 *
 * Must match `RETAG_BACKFILL_SECONDS` in `ScrobbleStep`, which is what
 * actually allocates. Used here only to bound a band whose exact extent was
 * not recorded, so an over-estimate is the safe direction.
 */
const RETAG_BACKFILL_SECONDS = 6 * 60 * 60;

/** Shown when the bearer token for the worker has expired, wherever that is detected. */
const SESSION_EXPIRED_NOTICE = 'Sign in again so we can check your scrobbling progress.';
const REAUTH_UNREACHABLE_NOTICE = 'Couldn\'t reach our server. Try again in a few minutes.';
/**
 * Hidden while the worker can't be reached: refreshing the connection needs
 * the worker, so the unreachable banner is the only one worth showing.
 */
const NEEDS_WORKER_NOTICES = [SESSION_EXPIRED_NOTICE, REAUTH_UNREACHABLE_NOTICE];
/**
 * The worker's sign-in came back refused (`?signin=failed`). Carried to Home,
 * as Home's own wording, when a job the old session can still see sends the
 * page there.
 */
const WORKER_SIGNIN_FAILED_NOTICE = 'Signing in to our server didn\'t work. Try again.';
const WORKER_SIGNIN_FAILED_STATUS = 'Signing in to the background service didn\'t work. Please try again.';
/**
 * A handoff that named nobody came back refused: the Last.fm account that
 * authorised it already has a job. Signing in to the worker shows that job.
 */
const ALREADY_LIVE_NOTICE = 'You already have an import running on Scrobblify.';

/** The stepper's steps. Signing in isn't one, so they start at 2. */
const STEPPER_ITEMS = [
  { value: 2, title: 'Upload your spotify play history' },
  { value: 3, title: 'Choose which tracks to scrobble' },
  { value: 4, title: 'Scrobble!' },
  { value: 5, title: 'Complete' },
];

/**
 * Whether `state` is the selection saved before signing in, untouched since:
 * import `importId`, nothing sent. An empty id identifies nothing.
 */
function isUnsentSelection(state: ScrobbleState | null, importId: string): boolean {
  return !!state && !!importId && (state.importId || '') === importId
    && state.completedIndices.length === 0
    && !(state.originalSucceededCount > 0)
    && !(state.pendingVerification && state.pendingVerification.length > 0)
    && !state.pendingReTagTimestampSec;
}

function sameSavedValue(first: unknown, second: unknown): boolean {
  if (Object.is(first, second)) { return true; }
  if (Array.isArray(first) && Array.isArray(second)) {
    return first.length === second.length
      && first.every((value, index) => sameSavedValue(value, second[index]));
  }
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object'
    || Array.isArray(first) || Array.isArray(second)) {
    return false;
  }
  const left = first as Record<string, unknown>;
  const right = second as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(right, key)
      && sameSavedValue(left[key], right[key]));
}

/** This load came back from Last.fm (`token`) to carry on with its intent. */
function returningToCarryOn(query: Record<string, unknown>): boolean {
  if (!query.token) {
    return false;
  }
  const intent = peekSignInIntent(true);
  return !!intent && (
    intent.kind === 'send'
    || intent.kind === 'resume'
    || intent.kind === 'recover'
  );
}

/**
 * This load is for Home's "Scrobble the rest locally": a `takeBack` intent
 * for this sign-in, in-app or back from Last.fm (`token`).
 */
function arrivingToTakeBack(query: Record<string, unknown>): boolean {
  const intent = peekSignInIntent(!!query.token);
  return !!intent && intent.kind === 'takeBack';
}

/** Job states a take-back can export from (the worker pauses an active one first). */
const TAKE_BACK_STATES = ['active', 'paused', 'needs_attention', 'needs_reauth', 'dormant'];

/** The saved-progress slot changed between a take-back's check and its save (#217). */
class TakeBackSlotChangedError extends Error {}

interface ProgressSnapshot {
  scrobbledTracks: number;
  originalTotalTracks: number;
  originalSucceededCount: number;
  pendingVerification: PendingScrobble[];
  sendTimestamps: number[];
  lastReTagTimestampSec: number;
  /**
   * Synthetic second already sent for the track at the head of the queue,
   * while its outcome is unknown. Absent when nothing is in flight.
   */
  pendingReTagTimestampSec?: number;
  burstCount: number;
  dailyCount: number;
}

export default defineComponent({
  components: {
    'authenticate-step': AuthenticateStepVue,
    'upload-step': UploadStepVue,
    'select-step': SelectStepVue,
    'scrobble-step': ScrobbleStepVue,
    'complete-step': CompleteStepVue,
    'error-dialog': ErrorDialog,
    'background-offer': BackgroundOffer,
  },
  data() {
    return {
      // Step numbers start at 2 (upload): signing in is no longer a step, and
      // keeping the old numbers keeps `step_viewed` comparable.
      currentStep: 2,
      /**
       * Whether the header shows who is signed in. A flag, because the store's
       * `LastFm` isn't reactive: set when the sign-in handler confirms a
       * session, cleared by "Not you?". Stays set when a run's rejected key is
       * cleared (`clearSessionKey()`); that stop shows its own sign-in link.
       */
      signedIn: false,
      hasResumableState: false,
      // What the saved progress amounts to, for the select step to warn with
      // before a fresh run replaces it. Follows `hasResumableState`.
      savedProgress: null as SavedProgressSummary | null,
      /** A progress file held back until the user confirms it (#124). */
      fileConflict: null as FileConflict | null,
      hasRemainingTracks: false,
      // markRaw: a reactive proxy would hide its private members from the
      // StateManager type the handoff functions take, and it holds an IndexedDB
      // connection that has no business being reactive.
      stateManager: markRaw(new StateManager()),
      showError: false,
      errorMessage: '',
      errorDetails: '',
      showBackgroundOffer: false,
      backgroundAvailable: false,
      /** The worker's per-job ceiling, from the same capacity answer. */
      backgroundMaxTracks: 0,
      backgroundRemaining: 0,
      /** Shown in the offer: some remaining plays will be dated today. */
      backgroundAnyReTagged: false,
      /** For `background_offer_declined` only. */
      backgroundAllReTagged: false,
      backgroundBusy: false,
      backgroundJob: null as background.JobStatus | null,
      backgroundNotice: '',
      /** Snapshot from the scrobble step, held while the offer dialog is open. */
      pendingSnapshot: null as ProgressSnapshot | null,
      /** State to hand off, when the offer came from a resume rather than a live queue. */
      pendingState: null as ScrobbleState | null,
      /** `entry_point` of the open offer, for its decline and opt-in events. */
      pendingEntryPoint: 'resume',
      /** Retained so the listener can be removed again. Not reactive state. */
      onPageShow: null as ((event: PageTransitionEvent) => void) | null,
      /** Teardown for the cross-tab ownership subscription. Not reactive. */
      releaseOwnershipListener: null as (() => void) | null,
      /** Teardown for the cross-tab freeze responder. Not reactive. */
      releaseFreezeResponder: null as (() => void) | null,
      releaseTabRoster: null as (() => void) | null,
      /** Teardown for the PostHog flag listener. Not reactive. */
      releaseFlagListener: null as (() => void) | null,
      /** Whether the capacity probe has run, so a flag reload doesn't repeat it. */
      backgroundProbed: false,
      /**
       * Set when we cannot establish whether the server owns the queue. A
       * belt-and-braces gate on Resume alongside `hasResumableState`: that flag
       * is recomputed in several places, and any one of them forgetting the
       * ownership question would re-expose the duplicate path.
       */
      ownershipBlocked: false,
      /**
       * Whether this tab has ever been told that a queue of its own left it.
       *
       * Set when a handover is observed and never cleared, because the thing
       * it records cannot be undone: from that moment on, the tracks sitting
       * in this tab's memory may already have been sent by the worker, and
       * only the queue on disk can say otherwise. A tab that has never seen a
       * handover is holding nothing anyone else could have sent, which is what
       * makes the ordinary first run — where nothing has been written to disk
       * yet, because progress is only written on a pause — safe to release.
       */
      sawServerOwnership: false,
      /**
       * True until the server has answered whether anything is running for
       * this user, and again whenever that answer could not be obtained.
       *
       * Separate from `ownershipBlocked`, which means "the answer was yes".
       * This one means "there is no answer", and it has to gate the same
       * actions: the whole point of asking is defeated if Resume is live while
       * the request is still in flight. `mounted` is async and Vue renders at
       * every await, so that window is real rather than theoretical.
       */
      authorityPending: true,
      /**
       * Set when the authority question could not be answered at all. Distinct
       * from a `false` answer, and surfaced so the user is told why the app is
       * holding back rather than silently refusing to work.
       */
      authorityUnknown: false,
      /**
       * The user chose to scrobble here without the server's answer, accepting
       * possible duplicates. For this page load only, so every visit asks
       * again; and never over a local ownership record.
       */
      authorityOverridden: false,
      /**
       * Progress reported by the server for a queue it was handed, used only
       * to make the block message concrete. Null when unknown.
       */
      handedOverProgress: null as { scrobbled: number; total: number } | null,
      /** Pending automatic retry of the ownership check, and its backoff. */
      authorityRetryTimer: null as number | null,
      authorityRetryCount: 0,
      /**
       * Shown only when the block is caused by an expired bearer token, which
       * is the one unresolved case the user can actually fix themselves.
       */
      showReauth: false,
      reauthBusy: false,
      /**
       * Labels the sign-in button "Fix now" for an expired connection. A flag
       * rather than a comparison with the notice, because a failed attempt
       * replaces the notice and the button must keep its label.
       */
      reauthFixNow: false,
      /** Replaces the sign-in button's label when set; cleared with `reauthFixNow`. */
      reauthLabelText: '',
      resumeSignInMessage: '',
      /**
       * What the sign-in banner's button signs in for. Only a refused resume of
       * this browser's saved progress should resume it afterwards; a refused
       * progress file must not, or the button would resume a *different*
       * import the user may just have declined (#153).
       */
      resumeSignInIntent: 'resume' as 'resume' | 'reconnect',
      /**
       * The saved progress is the selection this browser went to Last.fm to
       * send, not an earlier session, so the resume prompt leaves it alone
       * until `continueSignInIntent` has dealt with it.
       */
      heldForSignIn: false,
      /**
       * Back from Last.fm to send or resume something: the steps stay hidden
       * behind one spinner line until `continueSignInIntent` has moved to
       * where the user is going, rather than flashing an empty Upload step.
       * Set before the first render, since the token is in the URL by then.
       */
      settlingSignIn: returningToCarryOn(this.$route.query),
      /**
       * That trip came back without a session: what to sign in for again, and
       * what the prompt says is safe (`selection`, `progress`, or nothing).
       */
      signInRetry: null as SignInPurpose | null,
      signInRetryNote: '' as '' | 'selection' | 'progress',
      /** This load's token exchange failed (AuthenticateStep's `failed`). */
      signInFailed: false,
      /**
       * Home's "Re-connect" signed in to the worker, which holds nothing for
       * this account, and this browser has nothing saved either: the dialog
       * that says so is open.
       */
      nothingToResume: false,
      /** The deferred duplicate check is running. */
      checkingDuplicates: false,
      /** Plays it dropped; shown until the user starts sending. */
      skippedDuplicates: 0,
      /**
       * Here for Home's "Scrobble the rest locally" (a `takeBack` intent),
       * until `continueSignInIntent` has dealt with it. Keeps the page from
       * sending itself back to Home meanwhile. Set before the first render.
       */
      takingBack: arrivingToTakeBack(this.$route.query),
      /**
       * `mounted` has settled, so a shown server job may now send the page
       * to Home's status page (`leaveForStatusPage`). Not before: the mount
       * still reports what it found (the worker lookup, a reconnect).
       */
      statusPageArmed: false,
      /**
       * This load's handover upload failed and was withdrawn at the worker:
       * the page stays here with its notice and the selection, even if the
       * worker (not told in time) still lists the `pending` job it made.
       */
      uploadFailed: false,
    };
  },
  created() {
    // Settles once `mounted` has, however it exits. `onAuthenticated` awaits
    // it: the sign-in handler mounts (and can emit) before this component's
    // own async `mounted` is done. Not reactive; nothing renders from it.
    (this as any)._mountSettled = new Promise<void>((resolve) => {
      (this as any)._resolveMountSettled = resolve;
    });
  },
  async mounted() {
    // Read before anything awaits: the sign-in handler strips the token from
    // the URL once it has tried it.
    const returningFromSignIn = !!this.$route.query.token;
    try {
      trackEvent('step_viewed', { step: this.currentStep, step_name: this.stepName(this.currentStep) });

      // Ordering matters. A handoff coming back from Last.fm must be finished
      // before anything reads local state, because the upload derives its bytes
      // from that state and completing the handoff is what clears it.
      //
      // A re-authentication return is consumed first, and only for its token: it
      // owns no handoff and must not be mistaken for one.
      const reauthed = background.consumeReauthFragment();
      // Before anything asks about this account: the authority check below
      // asks by name.
      if (reauthed && background.isWorkerLookup()) {
        this.rememberWorkerUser(reauthed.user);
      }

      const resumed = await this.resumeHandoffIfReturning();
      if (resumed) {
        return;
      }

      await this.refreshBackgroundJob();

      /*
        Ownership is settled before resumability is ever assigned. `mounted` is
        async, so every `await` below is a point at which Vue can render; setting
        `hasResumableState = true` first and checking ownership afterwards would
        put a Resume button on screen for the whole duration of a status request,
        which is exactly the window in which the server may own the queue.
      */
      const unresolved = background.getOwnershipUnresolved();
      const owner = background.queueOwner();
      if (unresolved) {
        // A handover this browser started and could not finish. Whether it took
        // effect is exactly what is unknown, so it counts as one having happened.
        this.sawServerOwnership = true;
      }

      try {
        if (returningFromSignIn) {
          await this.holdSelectionAwaitingSignIn();
        }
        await this.exposeSavedStateUnlessStale('mounted', !!unresolved || !!owner);
      } catch (e) {
        // IndexedDB not available — not critical, just skip resume
      }

      /*
        A tab opened after another tab took the queue has no message to receive,
        so the durable record is read here as well as listened for.

        A `server` record is reconciled rather than obeyed forever. Jobs run for
        weeks and then finish; without this the flag that stopped every tab
        during the import would keep stopping them long after the worker was
        done, and there would be no way back.
      */
      if (owner) {
        this.ownershipBlocked = true;
        // Read from the durable record rather than from a broadcast this tab was
        // never here to receive. Same meaning either way: a queue of ours has
        // left, so nothing this tab later holds may be released without the disk
        // agreeing it is current.
        this.sawServerOwnership = true;
        await this.reconcileQueueOwner(owner);
      }

      /*
        The authority check, after the local records have had their say so it can
        correct them in either direction.

        Deliberately not conditional on finding a local record: a browser with no
        record is the case this exists for. It is also deliberately awaited
        before the resume button can appear — `hasResumableState` above may
        already be true, and offering Resume while the question is open is
        offering the one action that starts duplicate scrobbling. `authorityPending`
        covers the same window in the template, since `mounted` renders at every
        await it makes. Raised again here rather than trusted from `data()`:
        nothing else should have lowered it by now (`onAuthenticated` waits for
        this mount to settle), but if anything did, Resume would be live for
        the whole request.
      */
      this.authorityPending = true;
      await this.enforceServerAuthority().catch(() => this.onAuthorityUnanswered());

      this.releaseOwnershipListener = background.onServerOwnershipChange((next, fromThisPage) => {
        this.ownershipBlocked = next !== null;
        const step = this.$refs.scrobbleStep as any;
        if (next) {
          this.hasResumableState = false;
          this.sawServerOwnership = true;
          if (step && step.haltForHandoff) {
            // Deliberately not awaited: this is an event handler, and the halt
            // resolves only once the in-flight batch finishes.
            Promise.resolve(step.haltForHandoff()).catch(() => { /* best effort */ });
          }
        } else if (fromThisPage && (this as any)._takeBackRelease) {
          /*
            This tab's own take-back released it (#148). The queue it just
            restored and saved is the current one, while the scrobble step's
            in-memory count predates the handover, so the check below would
            call this tab out of date and hide the Resume the take-back just
            offered. Only the halt is lifted; siblings still revalidate.
          */
          (this as any)._takeBackRelease = false;
          if (step && step.releaseHandoffHalt) {
            step.releaseHandoffHalt();
          }
        } else {
          /*
            Ownership was released, so whatever stopped this tab is over — for
            the tab that ended it. Not necessarily for this one.

            A take-back ends ownership by cancelling the job, and the tracks it
            rescued go to *disk*. Every sibling tab is still holding the queue it
            had before the handover in memory, most of which the worker has since
            scrobbled. Releasing the halt on the strength of the broadcast alone
            lets any of them press Resume and replay all of it.

            So the release is earned, not granted: `revalidateAfterRelease` asks
            whether this tab's own queue is still the queue, and only then lets
            the loop run again.
          */
          Promise.resolve(this.revalidateAfterRelease()).catch(() => {
            // Unanswerable. The halt stays, which is the safe direction.
          });
        }
      });

      // Registered so other tabs can tell how many siblings a freeze must wait
      // for. Without a roster, "everyone has stopped" is not observable and a
      // freezing tab can only guess at a timeout.
      this.releaseTabRoster = background.joinTabRoster();

      /*
        This tab answers other tabs' freeze requests. Handing over is decided in
        one tab and binds them all, and the decision is made *before* the queue
        is snapshotted — so this must stop scrobbling and persist what it has
        before acknowledging, or its just-sent tracks are captured in the
        sibling's upload and scrobbled a second time by the worker.
      */
      this.releaseFreezeResponder = background.respondToFreezeRequests(async () => {
        const step = this.$refs.scrobbleStep as any;
        // A sibling is preparing to hand this queue over, so from here on this
        // tab's copy may be superseded whether or not the attempt succeeds.
        this.sawServerOwnership = true;
        if (step && step.haltForHandoff) {
          /*
            The boolean is load-bearing. `haltForHandoff` returns false when the
            loop was still running after its polling budget — which is exactly
            the in-flight Last.fm request case — and answering "stopped" then
            would let the sibling upload a queue this tab is still sending from.
          */
          if (!await step.haltForHandoff()) {
            return false;
          }
          /*
            Persisted here, synchronously with the acknowledgement, rather than
            via the usual `auto-save` event: that only emits, and the freezing
            tab re-reads IndexedDB the moment this resolves. An unawaited save
            would not have landed.

            `saveStateIfAhead` rather than `saveState` because several tabs
            persist at once during a freeze and a plain put is last-writer-wins;
            the slowest snapshot would otherwise erase the furthest progress.
          */
          try {
            const snapshot = step.progressSnapshot();
            if (snapshot) {
              await this.stateManager.saveStateIfAhead(this.buildState(snapshot));
            }
          } catch (e) {
            trackError('background.freezePersist', e);
            return false;
          }
        }
        this.hasResumableState = false;
        this.ownershipBlocked = true;
        return true;
      });

      if (unresolved) {
        await this.resolveOwnership(unresolved);
      }
      const signInRefused = new URLSearchParams(window.location.search).get('signin') === 'failed';
      if (reauthed) {
        trackEvent('background_reauth_completed', { resolved: String(!this.ownershipBlocked) });
      } else if (signInRefused) {
        this.backgroundNotice = WORKER_SIGNIN_FAILED_NOTICE;
        this.showReauth = true;
        this.stripQuery();
        trackEvent('background_reauth_failed');
      }
      if (background.takeWorkerLookup()) {
        this.reportWorkerLookup(signInRefused);
      }
      this.probeBackgroundAvailability();
      // The rollout flag can change after mount: flags load asynchronously,
      // and signing in identifies the user, after which the username decides.
      this.releaseFlagListener = onFeatureFlags(() => {
        if (!background.isBackgroundEnabled()) {
          this.backgroundProbed = false;
          this.backgroundAvailable = false;
          this.backgroundMaxTracks = 0;
        } else if (!this.backgroundProbed) {
          this.probeBackgroundAvailability();
        }
      });

      /*
        Back-forward cache recovery.

        Handing over navigates this tab to Last.fm with `backgroundBusy` left set
        and the scrobble loop halted, deliberately: it stops the dialog being
        submitted twice while the redirect is in flight. If the user then presses
        Back instead of authorising, the browser may restore this exact page from
        the bfcache — same JavaScript state, no `mounted()`, no reload — leaving a
        permanently busy screen with a stopped loop and no way out but a refresh.

        `pageshow` with `persisted` is the only event that fires in that case.
      */
      this.onPageShow = (event: PageTransitionEvent) => {
        if (event.persisted) {
          this.recoverFromBfcache();
        }
      };
      window.addEventListener('pageshow', this.onPageShow);
    } finally {
      (this as any)._resolveMountSettled();
      // A take-back from Home needs a Last.fm session here. Back from Last.fm
      // the sign-in handler settles it either way; in-app there is no sign-in
      // to wait for if the session has gone meanwhile.
      if (this.takingBack && !returningFromSignIn
        && !(this.$store.state.lfmApi as LastFm).isAuthenticated()) {
        takeSignInIntent(false);
        this.takingBack = false;
      }
      this.statusPageArmed = true;
    }
  },
  beforeUnmount() {
    this.$store.commit('setRecoverySelection', false);
    // Not reactive. Sign-in work still awaiting (`onAuthenticated`) checks it
    // after every await, so a page the user has left doesn't act or consume
    // the intent.
    (this as any)._unmounted = true;
    if (this.onPageShow) {
      window.removeEventListener('pageshow', this.onPageShow);
    }
    if (this.releaseOwnershipListener) {
      this.releaseOwnershipListener();
    }
    if (this.releaseFreezeResponder) {
      this.releaseFreezeResponder();
    }
    if (this.releaseTabRoster) {
      // Leaves the roster, so a closed tab does not make every future handoff
      // wait out the full window for an acknowledgement that cannot come.
      this.releaseTabRoster();
    }
    if (this.releaseFlagListener) {
      this.releaseFlagListener();
    }
    if (this.authorityRetryTimer) {
      window.clearTimeout(this.authorityRetryTimer);
      this.authorityRetryTimer = null;
    }
  },
  watch: {
    currentStep(step: number) {
      trackEvent('step_viewed', { step, step_name: this.stepName(step) });
    },
    '$store.state.scrobbleRunActive': function onRunActive(active: boolean) {
      if (active) {
        this.skippedDuplicates = 0;
      }
    },
    async hasResumableState(resumable: boolean) {
      if (!resumable) {
        this.savedProgress = null;
        return;
      }
      let summary: SavedProgressSummary = { succeeded: 0, total: 0 };
      try {
        const state = await this.stateManager.loadState();
        if (state) {
          summary = {
            succeeded: state.originalSucceededCount ?? state.completedIndices.length,
            total: state.originalTotalTracks || state.totalTracks,
          };
        }
      } catch (e) {
        // Still warn, just without the numbers.
      }
      if (this.hasResumableState) {
        this.savedProgress = summary;
      }
    },
    /*
      While a server job is shown, Home is its status page, so the page goes
      there: once the mount has settled, and whenever a later check first finds
      one. A `replace`, so Back doesn't return here only to be sent on again.

      The job goes along, so Home shows it rather than asking again with its
      shorter budget, which a slow worker can miss: Home would then show the
      start page, whose Start comes straight back here. So does a refused
      worker sign-in's notice, which this page won't be showing.
    */
    leaveForStatusPage(go: boolean) {
      if (go && !(this as any)._unmounted) {
        this.$store.commit('setStatusHandover', {
          job: this.backgroundJob,
          atMs: (this as any)._backgroundJobAtMs || 0,
          notice: this.backgroundNotice === WORKER_SIGNIN_FAILED_NOTICE ? WORKER_SIGNIN_FAILED_STATUS : '',
        });
        this.$router.replace({ name: 'home' }).catch(() => undefined);
      }
    },
  },
  computed: {
    stepperItems(): { value: number; title: string }[] {
      return STEPPER_ITEMS;
    },
    /*
      Largest queue the background offer could take right now, or 0 when it
      won't be offered. The upload and select steps use it to say "the server
      can finish this" instead of "come back every day"; the offer itself is
      still gated in ScrobbleStep/`canOfferBackground`.
    */
    backgroundTrackLimit(): number {
      return this.backgroundAvailable && !this.backgroundJob && background.canCompress()
        ? this.backgroundMaxTracks
        : 0;
    },
    /*
      Whether this browser is allowed to send at all.

      The Resume alert was gated on the same conditions, but a hidden button is
      not a guard: Upload and Select advance to the scrobble step through their
      own completion handlers, so a user who imports a fresh file reaches the
      send loop without ever passing the alert. That is the same browser and
      the same account, and if a worker holds this user's queue those sends
      land underneath it.

      `ownershipBlocked` is a known remote owner; the other two are "we do not
      know yet" and "we could not find out". All three withhold sending,
      because the only safe default when ownership is unresolved is silence.
    */
    sendingBlocked(): boolean {
      return this.ownershipBlocked || this.authorityPending || this.authorityUnknown;
    },
    /**
     * The one banner shown above the stepper, most important first.
     *
     *   outage — the worker can't be asked, and that blocks everything else.
     *   signIn — a resume was held back for want of a Last.fm session.
     *   retry  — a trip to Last.fm to send or resume came back without a
     *            session; it offers the same trip again. Above `resume`
     *            because it is about the same saved progress.
     *   resume — saved progress; never while anything might own the queue,
     *            nor while a server job is shown (the page is on its way to
     *            Home's status page, or taking that job back).
     *   notice — `backgroundNotice` on its own. Below the resume prompt
     *            because a notice that leaves Resume available is a "nothing
     *            happened" report (a handoff that didn't go through), and the
     *            prompt is what the user acts on; it shows as its first line.
     */
    banner(): 'outage' | 'signIn' | 'retry' | 'resume' | 'notice' | null {
      if (this.authorityUnknown) { return 'outage'; }
      if (this.resumeSignInMessage) { return 'signIn'; }
      if (this.signInRetry && this.currentStep <= 2) { return 'retry'; }
      if (this.hasResumableState && !this.heldForSignIn && !this.settlingSignIn && this.currentStep <= 2
        && !this.ownershipBlocked && !this.authorityPending && !this.jobShown) {
        return 'resume';
      }
      if (this.showBackgroundNotice) { return 'notice'; }
      return null;
    },
    bannerType(): string {
      return this.banner === 'resume' ? 'info' : 'warning';
    },
    /**
     * A server job Home would show as its status page (not cancelled, not
     * dismissed). Not the `pending` job of this load's failed upload, which
     * the worker wasn't told about in time: nothing will send it.
     */
    jobShown(): boolean {
      if (this.uploadFailed && this.backgroundJob && this.backgroundJob.state === 'pending') {
        return false;
      }
      return isJobShown(this.backgroundJob);
    },
    /**
     * Whether to send the page to Home's status page now: a shown job, the
     * mount settled, and no take-back under way or about to start. Not over
     * an open error dialog either; closing it goes.
     */
    leaveForStatusPage(): boolean {
      return this.statusPageArmed && this.jobShown && !this.takingBack && !this.backgroundBusy
        && !this.showError && !this.uploadFailed;
    },
    /**
     * Whether `backgroundNotice` is shown at all, as the banner or inside it.
     * Not while the worker can't be reached if acting on it needs the worker:
     * the outage banner already says what is wrong.
     */
    showBackgroundNotice(): boolean {
      if (!this.backgroundNotice) { return false; }
      return !(NEEDS_WORKER_NOTICES.includes(this.backgroundNotice)
        && (this.authorityUnknown || this.authorityPending));
    },
    reauthLabel(): string {
      if (this.reauthLabelText) {
        return this.reauthLabelText;
      }
      return this.reauthFixNow
        ? 'Fix now'
        : 'Sign in to our server';
    },
  },
  methods: {
    stepName(step: number): string {
      return ['', 'authenticate', 'upload', 'select', 'scrobble', 'complete'][step] || String(step);
    },

    // ---- background scrobbling ----

    /**
     * Whether the offer may be shown at all.
     *
     * Deliberately conservative. Every "no" here just leaves the user with the
     * behaviour they already had, whereas offering a handoff the browser or
     * server cannot actually complete strands them mid-redirect.
     */
    canOfferBackground(remaining: number): boolean {
      return this.backgroundAvailable
        && !this.backgroundJob
        && remaining >= LASTFM_DAILY_CAP
        // The worker refuses a bigger queue as `too_large`, after the sign-in.
        && remaining <= this.backgroundMaxTracks;
    },

    /**
     * Asks the server, by username, whether anything is running for this user,
     * and blocks the browser if so.
     *
     * This is the authority. Every other ownership signal in this component is
     * a local record, and local records answer only for the browser that wrote
     * them — not for a browser whose storage was cleared, not for a second
     * device, not for another profile. All three of those can still open a
     * saved import from IndexedDB and start sending it underneath a running
     * job, and the duplicate scrobbles that follow are silent: Last.fm accepts
     * a repeat of the same track and second and simply discards it.
     *
     * Keyed on the Last.fm username rather than a session token precisely
     * because losing the session is one of the cases being caught. It runs
     * unauthenticated for that reason, and returns a bare boolean, so a `true`
     * can block but cannot render details — signing in is what unlocks those.
     *
     * Tri-state, and the three answers are not symmetrical:
     *   `true`  — block, durably, and offer the sign-in that leads to control.
     *   `false` — definitive. Safe to release a stale `server` record that a
     *             finished job left behind.
     *   `null`  — unreachable or unparseable. Change nothing. The local
     *             records keep whatever they were already saying, so this is
     *             never worse than not having asked.
     */
    async enforceServerAuthority(): Promise<void> {
      if (!background.isBackgroundConfigured()) {
        // The feature does not exist for this build, so no queue of ours can
        // be running anywhere. Nothing to withhold.
        this.authorityPending = false;
        this.authorityUnknown = false;
        return;
      }
      /*
        The signed-in user if there is one, and otherwise the name carried by
        the saved import itself.

        The fallback matters: a browser that has lost its localStorage has also
        lost its Last.fm login, but IndexedDB is a separate store and the queue
        can easily outlive both. That browser is precisely the one this check
        exists for, and without the fallback it is the one browser that never
        gets asked about.
      */
      let username = (this.$store.state.lfmApi as LastFm).getUserName() || '';
      let savedImportId = (this.$store.state.importId as string) || '';
      try {
        const saved = await this.stateManager.loadState();
        if (saved) {
          if (!username) {
            username = saved.userName || '';
          }
          /*
            The *saved* identity wins over the one in memory. A tab sitting on
            a finished step still holds whatever it last selected, while the
            record on disk is the queue that would actually be resumed — and
            resuming is the action being gated.
          */
          savedImportId = saved.importId || savedImportId;
        }
      } catch (e) {
        // Unreadable state. There is nothing to resume either, so the
        // question is moot.
      }
      if (!username) {
        this.authorityPending = false;
        this.authorityUnknown = false;
        return;
      }

      // Captured before the round-trip: the release below must prove that the
      // record it clears is the one this answer was about, since another tab
      // can establish a freeze while the request is in flight.
      const observed = background.queueOwner();
      this.handedOverProgress = null;
      const live = await background.liveJobForUsername(
        username,
        this.mayScrobbleWithoutAuthority(observed) ? background.FALLTHROUGH_TIMEOUT_MS : undefined,
      );
      this.authorityPending = false;

      if (live === true) {
        /*
          Written durably rather than held in memory. This tab may be the only
          one that asked, and the record is what tells a tab opened tomorrow —
          which will not repeat this check until its own next load — that the
          queue is not its to send.

          No id: this endpoint deliberately returns no job id, and a `server`
          record whose id names something other than a job would be read as an
          answer about that thing. The empty id is the legacy "any live job
          counts" form, which is the conservative reading.
        */
        if (!observed || observed.owner === 'server') {
          background.setQueueOwner({ owner: 'server', id: '' });
        }
        this.authorityUnknown = false;
        this.ownershipBlocked = true;
        this.hasResumableState = false;
        this.sawServerOwnership = true;
        // With a valid session the job is fetched, and the page goes to Home's
        // status page (pause, resume, scrobble the rest locally). Without one
        // there is nothing to show but the block itself, so offer the sign-in
        // that leads there.
        await this.refreshBackgroundJob();
        if (!this.backgroundJob) {
          this.showReauth = true;
          this.reauthFixNow = false;
          this.reauthLabelText = '';
          this.backgroundNotice = 'Your import is running on our server, so this tab won\'t send anything.';
        }
        trackEvent('background_authority_check', { result: 'live', signed_in: String(!!this.backgroundJob) });
        return;
      }

      if (live === false) {
        /*
          Not yet permission.

          `live` answers a question about the *user*: is anything sending for
          them right now. A job that has finished — or that has stopped needing
          re-authorisation — reports nothing live, and both of those clear the
          server's own marker. Meanwhile this browser still holds the queue it
          handed over, so "nothing is running" reads as "resume away", and it
          re-sends thousands of tracks the worker already sent. Last.fm accepts
          a repeat of the same track and second and discards it, so the user
          watches a long, successful-looking run that adds nothing.

          The queue's own identity is the only thing that distinguishes the two
          cases, because it is the only claim that outlives the job.
        */
        const handedOver = await this.queueWasHandedOver(savedImportId);
        if (handedOver === null) {
          await this.onAuthorityUnanswered(observed);
          return;
        }
        if (handedOver === true) {
          this.sawServerOwnership = true;
          await this.blockForHandedOverQueue();
          return;
        }
        this.authorityUnknown = false;
        /*
          Only a `server` record may be released on this answer. A `freezing`
          record means a sibling tab is part-way through a handover *right
          now* — the job legitimately does not exist yet, and reading that as
          "nothing is running" would unblock every tab inside the exact window
          the freeze exists to protect.
        */
        if (observed && observed.owner === 'server') {
          background.releaseQueueOwnerIfSame(observed);
          this.ownershipBlocked = false;
        }
        /*
          The disk copy carries the identity minted by `stateFromExport`, which
          was never uploaded, so the server answers "not known, not live" —
          a definite "nothing is running" rather than no answer at all. That is
          true and still not enough: a queue nothing is running is exactly what
          a photograph looks like once the job it was taken from has finished.
        */
        await this.exposeSavedStateUnlessStale('authority_idle');
        trackEvent('background_authority_check', { result: 'idle' });
        return;
      }

      /*
        No answer. Deliberately *not* treated as "nothing is running".

        This is the case the whole mechanism exists for: a browser with no
        local record is indistinguishable, from the inside, between "never
        handed anything over" and "handed over from a device whose record I
        have never seen". Only the server can tell those apart, so until it
        does, the action that would start duplicate scrobbling stays withheld.

        The user is told why, and given a retry, rather than left looking at an
        app that silently refuses to work.

        Except in a browser that has never opted in and holds no trace of a
        handover — see `mayScrobbleWithoutAuthority`.
      */
      await this.onAuthorityUnanswered(observed);
    },

    /**
     * Whether an *unanswered* authority check may fall through to ordinary
     * scrobbling.
     *
     * Never over a local ownership record: that queue is known to have left.
     * Otherwise, when the user has chosen to carry on anyway
     * (`continueWithoutAuthority`), or in a browser that has not opted in to
     * the beta and holds no local trace of a handover. The check still runs
     * for everyone and a `live` answer still blocks everyone; only the
     * no-answer case differs. Without this, a worker outage — or a worker not
     * yet deployed — stops every user of the site from scrobbling, including
     * all the ones who have never seen the offer.
     *
     * The accepted cost: a browser that lost its localStorage (and with it the
     * opt-in and every ownership record) while keeping a handed-over queue in
     * IndexedDB, and that then cannot reach the worker, would scrobble that
     * queue. A successful handover clears the saved queue, so this also needs
     * a leftover copy.
     */
    mayScrobbleWithoutAuthority(
      observed: ReturnType<typeof background.queueOwner> = background.queueOwner(),
    ): boolean {
      if (observed) {
        return false;
      }
      if (this.authorityOverridden) {
        return true;
      }
      return !background.isBetaOptedIn() && !this.hasHandoverEvidence(observed);
    },

    /** Any local trace that a queue of this browser's may have been handed over. */
    hasHandoverEvidence(
      observed: ReturnType<typeof background.queueOwner> = background.queueOwner(),
    ): boolean {
      return !!observed
        || !!background.getOwnershipUnresolved()
        || !!background.getPendingHandoff()
        || !!background.staleSnapshotRecord()
        || !!this.backgroundJob
        || this.sawServerOwnership;
    },

    /** The authority check could not be answered, or threw. Never throws. */
    async onAuthorityUnanswered(
      observed: ReturnType<typeof background.queueOwner> = background.queueOwner(),
    ): Promise<void> {
      if (!this.mayScrobbleWithoutAuthority(observed)) {
        this.markAuthorityUnknown();
        trackEvent('background_authority_check', { result: 'unknown' });
        return;
      }
      this.authorityPending = false;
      this.authorityUnknown = false;
      trackEvent('background_authority_check', { result: 'unknown_fell_through' });
      try {
        await this.exposeSavedStateUnlessStale('authority_unreachable');
      } catch (e) {
        // Resume stays hidden; scrobbling a fresh import is still allowed.
      }
    },

    /**
     * Whether this exact queue has ever been given to the background service.
     *
     * `true` blocks, `false` releases, `null` means the question could not be
     * answered and nothing may be concluded from it.
     *
     * An absent id is `false` rather than `null`, and that is a real decision.
     * States written before identity existed have none, and neither do imports
     * that never went near the feature — which is almost all of them. Treating
     * "no id" as unknown would withhold scrobbling from every user who has
     * never used background mode, to protect against a handover that by
     * definition cannot have happened: a handover mints the id, so a queue
     * without one was never uploaded. The residual risk is a queue exported
     * from an older build and handed over by a *newer* one, which cannot
     * happen either, since the newer build mints an id before it uploads.
     */
    async queueWasHandedOver(importId: string, timeoutMs?: number): Promise<boolean | null> {
      if (!importId) {
        return false;
      }
      const status = await background.importStatus(importId, timeoutMs);
      if (!status) {
        return null;
      }
      return this.handedOverByStatus(importId, status);
    },

    /**
     * `queueWasHandedOver`'s decision on an answer.
     *
     * A `pending` answer (a handoff on its way, no job yet) blocks like any
     * other `known`: another tab or device may be about to hand this queue
     * over. Except for the queue whose own pending handoff this browser
     * abandoned (`recordAbandonedImport`), which can never upload.
     */
    handedOverByStatus(importId: string, status: background.ImportStatus): boolean {
      /*
        `known` is the whole answer, and `live` is deliberately ignored here.
        The dangerous case is precisely a handover that is *no longer* live:
        the tracks were sent, the marker is gone, and only this record
        remembers it happened.
      */
      if (!status.known || (status.pending && background.isAbandonedImport(importId))) {
        return false;
      }
      this.handedOverProgress = status.totalTracks
        ? { scrobbled: status.scrobbledCount, total: status.totalTracks }
        : null;
      return true;
    },

    /**
     * Blocks because this queue belongs to a job, running or finished.
     *
     * Take-back exists for exactly this and is the only safe way out: it
     * reconciles against what the server actually sent, whereas the browser's
     * own copy of the queue predates the handover and knows nothing about it.
     */
    async blockForHandedOverQueue(): Promise<void> {
      this.authorityUnknown = false;
      this.ownershipBlocked = true;
      this.hasResumableState = false;
      this.sawServerOwnership = true;
      background.setQueueOwner({ owner: 'server', id: '' });
      await this.refreshBackgroundJob();
      if (!this.backgroundJob) {
        this.showReauth = true;
        this.reauthFixNow = false;
        this.reauthLabelText = '';
        const p = this.handedOverProgress;
        const detail = p ? ` It has sent ${p.scrobbled} of ${p.total}.` : '';
        this.backgroundNotice = `These tracks are now being scrobbled by scrobblify's servers.${detail} Sign in to check on it.`;
      }
      trackEvent('background_authority_check', { result: 'handed_over', signed_in: String(!!this.backgroundJob) });
    },

    /**
     * Decides whether a broadcast release actually applies to *this* tab.
     *
     * Ownership is released by whichever tab resolved the handover, and the
     * broadcast says only that the server no longer owns the queue. It does
     * not say that this tab's copy of the queue is still current, and after a
     * take-back it usually is not: the rescued queue was written to disk with
     * a fresh identity, while this tab still holds the pre-handover tracks in
     * memory under the old one — a queue the worker has already sent most of.
     *
     * The identity on disk is therefore the arbiter. It matches for the tab
     * that owns the current queue and differs for every stale sibling, and a
     * sibling that stays halted loses nothing: reloading restores the real
     * queue from disk. The one tab excused from producing that proof is the
     * one that has never seen a handover, which is holding a queue no worker
     * has ever been given.
     */
    async revalidateAfterRelease(): Promise<void> {
      const step = this.$refs.scrobbleStep as any;
      const inMemoryId = (this.$store.state.importId as string) || '';
      let savedQueue = false;
      let diskReadable = true;
      let diskId = '';
      let diskSucceeded = 0;
      try {
        const saved = await this.stateManager.loadState();
        savedQueue = !!saved;
        diskId = saved ? (saved.importId || '') : '';
        diskSucceeded = saved ? (saved.originalSucceededCount || 0) : 0;
      } catch (e) {
        // Unreadable, which is not the same as absent. The disk is the only
        // witness that could clear this tab, so losing it means the question
        // is unanswered — and an unanswered question does not release.
        diskReadable = false;
      }

      /*
        Three ways to be certain nothing has superseded this tab, and all of
        them release.

        It was never halted, so it is holding nothing that could be stale.
        Or the queue on disk is readable and is the one this tab is holding.
        Or this tab has never seen a handover at all — no ownership broadcast,
        no freeze request, no handoff attempt of its own — in which case
        nothing it holds can have been sent by anyone else, and an empty disk
        is simply the ordinary first run, where progress has not been written
        because it is only written on a pause.

        That last clause is deliberately narrow. It used to read "no queue on
        disk", which released the *worst* case rather than the most innocent
        one: a successful handover clears the disk, so every sibling tab still
        holding the pre-handover queue found an empty disk and was let go to
        replay tracks the worker had already sent.

        Note also that an *empty* in-memory id does not pass the identity test
        against a non-empty disk id: a queue restored from a progress file
        written before identities existed has none, and a handoff mints one
        onto disk, so "empty against non-empty" is precisely the stale case
        rather than an exemption from it.
      */
      const holdsQueue = !!(step && step.handoffHalted);
      /*
        Matching identities prove lineage, not currency.

        A sibling that was frozen holds the queue as it stood when it stopped,
        while the tab that froze it went on to persist a further snapshot of
        the *same* import. If that handover is then abandoned — a failed
        preflight, a refused upload — everyone is released, and a sibling that
        checked only the name would resume its own older copy and re-send every
        track the other tab got through in between.

        So the disk also has to be no further along than this tab. A sibling
        that is behind stays halted, which costs it nothing: reloading restores
        the furthest queue from disk, and that is the queue that should be
        running.
      */
      const memorySucceeded = (step && typeof step.totalSucceeded === 'number')
        ? step.totalSucceeded : 0;
      const diskConfirmsThisTab = diskReadable && savedQueue && diskId === inMemoryId
        && diskSucceeded <= memorySucceeded;
      const neverHandedAnythingOver = !this.sawServerOwnership && diskReadable && !savedQueue
        && !inMemoryId;
      if (!holdsQueue || diskConfirmsThisTab || neverHandedAnythingOver) {
        if (step && step.releaseHandoffHalt) {
          step.releaseHandoffHalt();
        }
        /*
          This tab's copy is current, which says nothing about whether the
          queue behind it is real: a sibling's refused cancel condemns the disk
          for every tab, not just the one that took the photograph.
        */
        await this.exposeSavedStateUnlessStale('release_revalidated');
        return;
      }

      /*
        Stale. The halt stays and the queue this tab is holding is disowned in
        the only way that cannot be got wrong — by making the user reload,
        which reads the real queue back off disk. Resume is withheld for the
        same reason: it would restart the in-memory copy.
      */
      this.hasResumableState = false;
      this.ownershipBlocked = true;
      this.backgroundNotice = 'This tab is out of date. Reload to continue.';
      trackEvent('background_stale_tab_blocked', {
        had_disk_id: String(!!diskId),
        disk_readable: String(diskReadable),
        saved_queue: String(savedQueue),
      });
    },

    /**
     * The question could not be answered, so nothing is released.
     */
    markAuthorityUnknown(): void {
      this.authorityPending = false;
      this.authorityUnknown = true;
      this.hasResumableState = false;
      // Self-clearing: a blip must not leave the app permanently unable to
      // scrobble just because nobody pressed the retry button.
      this.scheduleAuthorityRetry();
    },

    /**
     * Retries the authority question after it could not be answered.
     *
     * `authorityUnknown` stays up while the retry is in flight. Every outcome
     * of `enforceServerAuthority` sets it, and dropping it here made the
     * unreachable banner vanish, and the scrobble step fall back to "Checking…",
     * for every retry of a sustained outage.
     */
    async retryAuthority(): Promise<void> {
      this.authorityPending = true;
      await this.enforceServerAuthority();
    },

    /**
     * "Continue in this browser anyway": the user scrobbles here while the
     * server cannot be asked, accepting that tracks it already sent may be
     * sent twice. A worker outage otherwise blocks an opted-in browser, or one
     * with a trace of a handover, for as long as it lasts.
     *
     * Lifts only the no-answer gate. A `live: true` answer from a later check
     * still blocks, and a local ownership record is never overridden.
     */
    async continueWithoutAuthority(): Promise<void> {
      const observed = background.queueOwner();
      if (observed || this.ownershipBlocked) {
        return;
      }
      trackEvent('background_authority_overridden', {
        opted_in: String(background.isBetaOptedIn()),
        handover_evidence: String(this.hasHandoverEvidence(observed)),
      });
      this.authorityOverridden = true;
      if (this.authorityRetryTimer) {
        window.clearTimeout(this.authorityRetryTimer);
        this.authorityRetryTimer = null;
      }
      this.authorityPending = false;
      this.authorityUnknown = false;
      try {
        await this.exposeSavedStateUnlessStale('authority_overridden');
      } catch (e) {
        // Resume stays hidden; scrobbling a fresh import is still allowed.
      }
    },

    /**
     * Keeps retrying the ownership check until it gets an answer.
     *
     * Refusing to send while ownership is unknown is the right default, but on
     * its own it converts a momentary network blip into a page that will not
     * scrobble until the user notices a button and presses it. Scrobbling
     * locally is this app's entire purpose, so the refusal has to be
     * self-clearing.
     *
     * Backs off to a minute and then stays there — a genuine outage should not
     * be hammered, but it should be noticed promptly whenever it ends.
     */
    scheduleAuthorityRetry(): void {
      if (this.authorityRetryTimer) {
        return;
      }
      const delay = Math.min(60000, 2000 * (2 ** Math.min(this.authorityRetryCount, 5)));
      this.authorityRetryCount += 1;
      this.authorityRetryTimer = window.setTimeout(async () => {
        this.authorityRetryTimer = null;
        if (!this.authorityUnknown) {
          return;
        }
        await this.retryAuthority();
      }, delay);
    },

    /**
     * Decides whether an ownership record still reflects reality.
     *
     * A boolean flag set at handover was a one-way door: jobs complete, fail
     * or are cancelled, and nothing was left to clear it. A user whose import
     * finished would find every tab permanently refusing to scrobble, with no
     * marker to resolve and nothing to press.
     *
     * Only a definitive "that job is over" lifts it. `null` — unreachable,
     * unauthenticated, or answering about some other job — leaves it in place,
     * because the alternative reading of silence is "scrobble a queue the
     * worker may still be sending".
     *
     * A `freezing` record is different: it means a tab began a handover and
     * never finished. That tab is gone, and no job exists to ask about, so it
     * is resolved through the handoff it names.
     */
    async reconcileQueueOwner(owner: background.QueueOwner) {
      if (owner.owner === 'freezing') {
        /*
          This tab's own handoff, back from Last.fm without a return, asked
          about by its queue: see `ownHandoffWasTaken`. Before the freshness
          check, because the tab that set it is this one, not a sibling
          mid-attempt. In any other tab it is a sibling's, maybe still at
          Last.fm, and the rules below apply, until it is too old to be
          approved and is asked about by its queue as well (#168).
        */
        const own = await this.ownHandoffWasTaken(owner);
        const settled = own.taken === false
          ? await this.releaseOwnHandoff(owner, own.pendingImportId)
          : null;
        if (settled === 'released') {
          this.ownershipBlocked = false;
          await this.exposeSavedStateUnlessStale('handoff_not_taken');
          trackEvent('background_freeze_released', { reason: 'handoff_not_taken' });
          return;
        }
        if (own.taken === true || settled === 'taken') {
          await this.blockForHandedOverQueue();
          return;
        }
        /*
          A freeze that was written moments ago belongs to a tab that is still
          working through its handover. This runs on every load, including in a
          tab the user opened *during* that handover, and clearing the record
          would release every sibling into the window it exists to protect.
          Left alone and reconciled on a later load instead.
        */
        if (background.freezeAttemptIsFresh(owner)) {
          this.backgroundNotice = 'Another tab is moving this import to our server. One moment.';
          return;
        }
        // No handoff id means it never got as far as preflight, so nothing was
        // ever reserved and the freeze can simply lift.
        if (!owner.id) {
          background.releaseQueueOwnerIfSame(owner);
          this.ownershipBlocked = false;
          trackEvent('background_freeze_released', { reason: 'no_handoff' });
          return;
        }
        const active = await background.isHandoffActive(owner.id);
        if (active === false) {
          // Only if the freeze we examined is still the one on record.
          background.releaseQueueOwnerIfSame(owner);
          this.ownershipBlocked = false;
          trackEvent('background_freeze_released', { reason: 'handoff_inactive' });
          return;
        }
        if (active === true) {
          background.setQueueOwner({ owner: 'server', id: owner.id });
        }
        /*
          A sibling's handoff this browser has no session to ask about is only
          settled once it expires (`ownHandoffWasTaken`), so refreshing sooner
          changes nothing unless that tab finishes.
        */
        const waitsForExpiry = active === null && !background.getSession()
          && background.isOwnHandoffFreeze(owner) && !background.isThisTabsHandoffFreeze(owner)
          && !background.freezeHandoffHasExpired(owner);
        this.backgroundNotice = waitsForExpiry
          ? 'A handover started in another tab and didn\'t finish, so scrobbling here is on hold until it does. If that tab was closed, the handover expires within the hour: refresh then.'
          : 'A handover in another tab didn\'t finish. Refresh in a few minutes.';
        return;
      }

      const live = await background.hasLiveJob(owner.id);
      if (live === false) {
        // Only if the record we examined is still the one on record.
        background.releaseQueueOwnerIfSame(owner);
        this.ownershipBlocked = false;
        await this.exposeSavedStateUnlessStale('job_finished');
        trackEvent('background_ownership_released', { reason: 'job_finished' });
        return;
      }
      if (live === null && background.isSessionExpired()) {
        // Sessions last 14 days and jobs can run for five weeks, so this is
        // an expected end state rather than an error. It needs an action, not
        // an apology.
        this.showReauth = true;
        this.reauthFixNow = true;
        this.reauthLabelText = '';
        this.backgroundNotice = SESSION_EXPIRED_NOTICE;
      }
    },

    /**
     * Whether the worker took the queue this browser froze for its own
     * handoff, asked with the public import check.
     *
     * That is every browser that left for Last.fm and came back without
     * approving (Back, a refresh after it): a session is only issued by a
     * successful callback, so `isHandoffActive` and `hasLiveJob` can only say
     * "unknown", and without a username nothing else is asked either. A
     * worker session left over from an earlier handoff or sign-in doesn't
     * change that: neither sees a handoff nobody approved, so this tab's own
     * is asked about by its queue all the same (#166). The
     * import id was minted before the preflight and only reaches a job at the
     * callback, so "not known" means it never did. A late approval can't
     * change that once the freeze is released: the caller withdraws the
     * handoff at the worker (`abandonOwnHandoff`), so its callback is refused
     * and makes no job (#165), and the preflight record goes with the freeze,
     * so a return is refused too.
     *
     * Known only as `pending` (a handoff on its way, no job) is this handoff,
     * still waiting at the worker for an approval that will now be refused,
     * so it is not taken either. `pendingImportId` then names the queue, for
     * `releaseAbandonedHandoff` to record if the withdrawal goes unanswered,
     * so later checks of it don't read the same answer as handed over (#162).
     *
     * `taken` is null when unanswered, or when the freeze isn't this tab's
     * own preflighted handoff (`isThisTabsHandoffFreeze`), which only this
     * tab may settle while it can still be approved.
     *
     * Another tab's (closed at Last.fm, say) is settled too once it can't be
     * approved any more (`freezeHandoffHasExpired`), or its freeze would hold
     * every later tab for good (#168). Only a queue the worker doesn't know
     * releases it then: a jobless `pending` this late is a handoff not yet
     * reaped, so it is still waited on, and `releaseOwnHandoff` withdraws
     * nothing for it. A browser with a worker session asks about that one
     * with `isHandoffActive` instead, which sees it once reaped.
     */
    async ownHandoffWasTaken(
      owner: background.QueueOwner | null,
    ): Promise<{ taken: boolean | null; pendingImportId: string }> {
      const unsettled = { taken: null, pendingImportId: '' };
      const thisTabs = background.isThisTabsHandoffFreeze(owner);
      const expired = !thisTabs && background.isOwnHandoffFreeze(owner)
        && background.freezeHandoffHasExpired(owner as background.QueueOwner);
      if (!thisTabs && (!expired || background.getSession())) {
        return unsettled;
      }
      let importId = '';
      try {
        const saved = await this.stateManager.loadState();
        importId = (saved && saved.importId) || '';
      } catch (e) {
        // Unreadable: nothing to ask about.
      }
      if (!importId) {
        // The handoff saved an identified queue before preflighting, so
        // without one this isn't the queue the freeze is about.
        return unsettled;
      }
      const status = await background.importStatus(importId);
      if (!status) {
        return unsettled;
      }
      if (status.pending) {
        return thisTabs ? { taken: false, pendingImportId: importId } : unsettled;
      }
      return { taken: this.handedOverByStatus(importId, status), pendingImportId: '' };
    },

    /**
     * Withdraws and releases this tab's own handoff that `ownHandoffWasTaken`
     * found not taken (`abandonOwnHandoff`).
     *
     * If the worker says it had already moved on, nothing is released yet and
     * the queue is asked once more. A job by now means it was taken after
     * all; nothing on its way means it ended without one (failed, or reaped
     * while the user was away), and the freeze lifts, or it would never lift;
     * still on its way (approved, say, its return coming) or unanswered, it
     * stays (`in_flight`).
     *
     * Another tab's expired handoff is only released: it can't be approved
     * any more, so there is nothing to withdraw, and the queue check has just
     * said it never got a job.
     */
    async releaseOwnHandoff(
      owner: background.QueueOwner,
      pendingImportId: string,
    ): Promise<'released' | 'not_released' | 'taken' | 'in_flight'> {
      if (!background.isThisTabsHandoffFreeze(owner)) {
        return background.releaseAbandonedHandoff(owner) ? 'released' : 'not_released';
      }
      const released = await background.abandonOwnHandoff(owner, pendingImportId);
      if (released !== null) {
        return released ? 'released' : 'not_released';
      }
      const again = await this.ownHandoffWasTaken(owner);
      if (again.taken === true) {
        return 'taken';
      }
      if (again.taken === false && !again.pendingImportId) {
        return background.releaseAbandonedHandoff(owner) ? 'released' : 'not_released';
      }
      return 'in_flight';
    },

    /**
     * Settles a handoff whose outcome was never established.
     *
     * A previous visit may have uploaded a queue and then lost the finalise
     * response, or failed to clear local state after the server took over. In
     * both cases IndexedDB still holds a queue the worker may be scrobbling,
     * and the ordinary startup path would offer to resume it.
     *
     * Only two answers are acted on. "Active" means the server owns it, so the
     * local copy goes. "Definitively inactive" means it does not, so the user
     * carries on as normal. Anything else — including a network failure —
     * leaves the marker in place and Resume withheld, because at this scale an
     * unnecessary delay is recoverable and a duplicated import is not.
     */
    async resolveOwnership(marker: background.OwnershipMarker) {
      this.showReauth = false;
      // Captured before the round-trip so the release below can prove the
      // record it clears is the one this answer is actually about.
      const observed = background.queueOwner();
      const active = await background.resolveOwnershipMarker(marker);

      if (active === true) {
        /*
          Announced before the clear. A marker left by an older client carries
          no ownership record, so this may be the first moment any tab learns
          the server owns the queue — and a sibling still holding it in memory
          learns nothing from IndexedDB being emptied.
        */
        background.setQueueOwner({ owner: 'server', id: marker.id });
        this.ownershipBlocked = true;
        try {
          await this.stateManager.clearState();
          this.hasResumableState = false;
        } catch (e) {
          /*
            The queue is still on disk and the server is scrobbling it. The
            marker must survive: clearing it here would leave a resumable
            local copy with nothing recording that it is unsafe, which is the
            original duplicate path this whole mechanism exists to close.
          */
          trackError('background.resolveOwnershipClear', e);
          this.hasResumableState = false;
          await this.refreshBackgroundJob();
          this.backgroundNotice = 'Your import is running on our server. This tab won\'t send anything.';
          trackEvent('background_ownership_resolved', { outcome: 'server_owns_clear_failed' });
          return;
        }
        background.clearOwnershipUnresolved();
        background.clearPendingHandoff();
        await this.refreshBackgroundJob();
        this.backgroundNotice = 'Your import is now running on our server.';
        trackEvent('background_ownership_resolved', { outcome: 'server_owns' });
        return;
      }

      if (active === false) {
        background.clearOwnershipUnresolved();
        background.clearPendingHandoff();
        // Released origin-wide: this is a definitive "the browser owns it"
        // answer, so other tabs may scrobble again too — but only if the
        // record is still the one this answer was about. Another tab may have
        // established a new freeze while the request was in flight.
        if (observed) {
          background.releaseQueueOwnerIfSame(observed);
        }
        // Cleared alongside the marker: this is a definitive "the browser owns
        // it" answer, so leaving the gate closed would hide a queue we have
        // just proved is safe to resume.
        this.ownershipBlocked = false;
        await this.exposeSavedStateUnlessStale('client_owns');
        trackEvent('background_ownership_resolved', { outcome: 'client_owns' });
        return;
      }

      // Unresolved. Withhold Resume rather than risk a duplicate import.
      this.hasResumableState = false;
      this.ownershipBlocked = true;
      this.showReauth = background.isSessionExpired();
      this.reauthFixNow = this.showReauth;
      this.reauthLabelText = '';
      this.backgroundNotice = background.isSessionExpired()
        ? SESSION_EXPIRED_NOTICE
        : 'We couldn\'t check with our server, so this tab is on hold. Refresh in a few minutes.';
      trackEvent('background_ownership_unresolved', { session_expired: background.isSessionExpired() });
    },

    /**
     * Replaces an expired bearer token so the ownership question can be asked
     * again.
     *
     * The block is deliberately *not* lifted here — only the answer that comes
     * back after the redirect may do that.
     */
    async reauthenticate() {
      // Empty is fine: the worker then signs in whoever authorises on Last.fm.
      const username = (this.$store.state.lfmApi as LastFm).getUserName() || '';
      this.reauthBusy = true;
      trackEvent('background_reauth_started');
      const url = await background.startReauth(username);
      if (!url) {
        this.reauthBusy = false;
        this.backgroundNotice = REAUTH_UNREACHABLE_NOTICE;
        return;
      }
      window.location.href = url;
    },

    /**
     * Asks the server, once, whether it is actually accepting work.
     *
     * A build-time flag is not enough. The URL is baked into the bundle, but
     * the worker behind it may not be deployed, may be down, or may be full —
     * and a cached bundle outlives any of those. Advertising the feature on
     * the strength of the flag alone would offer users a handoff that dies at
     * the first request, after they had already agreed to it.
     *
     * Failure is silent and simply means "don't offer".
     *
     * `isBackgroundEnabled` rather than `isBackgroundConfigured`: this is the
     * offer path, so it is the one place the beta opt-in and rollout flag apply.
     */
    async probeBackgroundAvailability() {
      if (!background.isBackgroundEnabled() || !background.canCompress()) {
        return;
      }
      this.backgroundProbed = true;
      /*
        No durable stop, no offer.

        A handover binds every tab, and the only signal that reaches a tab
        opened later — or restored from the bfcache after the broadcast went
        out — is the localStorage record. Without it a sibling reads the queue
        as unowned and scrobbles it alongside the worker, silently, for weeks.
        Declining the feature costs a user with disabled storage nothing they
        had before.
      */
      if (!background.canCoordinateTabs()) {
        trackEvent('background_unavailable', { reason: 'no_durable_storage' });
        return;
      }
      try {
        const capacity = await background.fetchCapacity();
        // The flag may have turned off while this was in flight.
        const offered = background.isBackgroundEnabled();
        this.backgroundAvailable = offered && !!capacity && capacity.available;
        this.backgroundMaxTracks = offered && capacity && capacity.available ? capacity.maxTracks : 0;
      } catch (e) {
        this.backgroundAvailable = false;
        this.backgroundMaxTracks = 0;
      }
    },

    /**
     * Opens the offer for a queue the scrobble step is currently working on.
     */
    onBackgroundRequested(info: ProgressSnapshot) {
      if (!this.backgroundAvailable || this.backgroundJob) {
        return;
      }
      const state = this.buildState(info);
      const list = uploadListFromState(state, Math.floor(Date.now() / 1000));
      const remaining = list.length;
      if (!this.canOfferBackground(remaining)) {
        return;
      }
      this.pendingSnapshot = info;
      this.pendingState = null;
      this.pendingEntryPoint = 'scrobble_step';
      this.backgroundRemaining = remaining;
      this.backgroundAnyReTagged = list.some((t) => t.reTagged);
      this.backgroundAllReTagged = list.every((t) => t.reTagged);
      this.showBackgroundOffer = true;
      trackEvent('background_offer_shown', {
        entry_point: 'scrobble_step',
        track_count: remaining,
        offer_source: background.backgroundOfferSource(),
      });
    },

    /**
     * A deliberate "scrobble locally". Distinct from dismissing the dialog, so
     * the decline rate measures people who read the offer and said no.
     */
    onBackgroundDeclined() {
      trackEvent('background_offer_declined', {
        entry_point: this.pendingEntryPoint,
        track_count: this.backgroundRemaining,
        all_re_tagged: this.backgroundAllReTagged,
      });
    },

    /** Resolves true when the tab is navigating to Last.fm, false when the handover didn't start. */
    async startBackgroundHandoff(): Promise<boolean> {
      const step = this.$refs.scrobbleStep as any;

      // Halt the loop *before* anything else. The handoff uploads whatever is
      // remaining right now; every track the loop sends between here and the
      // redirect would be in that upload too, and the server would scrobble it
      // again. This is the single largest duplicate risk in the design.
      this.backgroundBusy = true;
      if (step && step.haltForHandoff) {
        const halted = await step.haltForHandoff();
        if (!halted) {
          // The loop did not stop within the timeout. Handing over now would
          // leave the tab sending tracks that are also in the uploaded list,
          // which is the one outcome worse than not offering the feature.
          this.backgroundBusy = false;
          this.showBackgroundOffer = false;
          step.releaseHandoffHalt();
          this.backgroundNotice = 'Couldn\'t pause this tab in time, so nothing was moved. Try again in a moment.';
          trackEvent('background_handoff_failed', { reason: 'halt_timeout' });
          return false;
        }
      }

      // The state is rebuilt *after* the halt, from a live snapshot where
      // there is one, so it describes what is actually left rather than what
      // was left when the dialog opened.
      const snapshot = step && step.progressSnapshot ? step.progressSnapshot() : this.pendingSnapshot;
      const state = snapshot && this.pendingSnapshot
        ? this.buildState(snapshot)
        : this.pendingState;
      if (!state) {
        this.backgroundBusy = false;
        return false;
      }

      const username = (this.$store.state.lfmApi as LastFm).getUserName() || state.userName || '';
      const entryPoint = this.pendingEntryPoint;

      // Recorded before the redirect. The saved state is destroyed once the
      // server takes ownership, and it is the only place this lineage lives.
      const handedOverAtSec = Math.floor(Date.now() / 1000);
      /*
        The band this browser's re-tag allocator could have used, banked so a
        later take-back reserves below it rather than through it.

        Recorded only when re-tagging actually happened — every banked band
        costs six hours out of Last.fm's thirteen-day window, and a queue with
        no re-tagged tracks used none of it.

        Where the state carries an explicit reservation that is the exact band;
        otherwise the allocator ran upwards from six hours back, so the six
        hours ending at the handoff bound it.
      */
      const priorLineage = background.getHandoffLineage();
      const usedBand = state.lastReTagTimestampSec
        ? {
          from: state.reTagFloorSec || handedOverAtSec - RETAG_BACKFILL_SECONDS,
          to: state.reTagCeilingSec || handedOverAtSec,
        }
        : null;
      const mergedLineage = background.mergeReTagRange(
        priorLineage ? priorLineage.reTagUsedRanges : [],
        usedBand,
        priorLineage ? priorLineage.reTagKnownFromSec : 0,
      );
      background.setHandoffLineage({
        originalTotalTracks: state.originalTotalTracks || state.totalTracks,
        originalSucceededCount: state.originalSucceededCount || 0,
        reTagCursorSec: state.lastReTagTimestampSec || 0,
        handedOverAtSec,
        reTagUsedRanges: mergedLineage.ranges,
        reTagKnownFromSec: mergedLineage.knownFromSec,
      });

      const result = await beginHandoff(this.stateManager, state, username, entryPoint);
      // The attempt reached the point of uploading a queue, so this tab's copy
      // is suspect from here on whether or not the handover completed.
      this.sawServerOwnership = true;
      if (result.importId) {
        // The handoff may have minted one for a queue that had none. The store
        // is what `buildState` reads, so without this a later save would write
        // the queue back id-less and undo it.
        this.$store.commit('setImportId', result.importId);
      }
      if (!result.ok) {
        this.backgroundBusy = false;
        this.showBackgroundOffer = false;
        if (step && step.releaseHandoffHalt) {
          step.releaseHandoffHalt();
        }
        this.backgroundNotice = result.reason === 'at_capacity'
          ? 'Our server is full right now. Keep going in this tab, or try later.'
          : 'Couldn\'t move this to our server. Nothing changed.';
        return false;
      }
      // On success the tab is navigating to Last.fm; leave `busy` set so the
      // dialog cannot be double-submitted during the redirect.
      return true;
    },

    /**
     * Undoes the "navigating away" state after a bfcache restore.
     *
     * Handing over deliberately leaves the tab busy and the loop halted while
     * it redirects, so the dialog cannot be submitted twice. A bfcache restore
     * brings that state back with no `mounted()` to undo it, leaving a
     * permanently stuck page.
     *
     * It is tempting to assume that coming *back* means authorisation never
     * happened, so no job can exist. That is false: the user can authorise,
     * land on the callback page, and then press Back far enough to reach this
     * entry — at which point the server owns the queue and this page still
     * holds it in memory. So nothing is released without the server agreeing.
     * Unknown stays halted.
     */
    async recoverFromBfcache() {
      if (!this.backgroundBusy && !this.showBackgroundOffer) {
        return;
      }

      /*
        Absence of a handoff id proves nothing. A *successful* handoff clears
        it — that is the last thing `completeHandoff` does — so the case where
        the server definitely owns the queue looks identical to the case where
        nothing ever started. The server is asked either way.
      */
      const marker = background.getOwnershipUnresolved();
      const pendingId = background.getPendingHandoff();
      // Captured before the round-trip, like every release below that follows one.
      const observed = background.queueOwner();
      let owned: boolean | null;
      // Whether this tab's own freeze was settled by its queue, below.
      let ownSettled = false;
      let releasedOwn = false;
      if (marker) {
        owned = await background.resolveOwnershipMarker(marker);
      } else if (pendingId) {
        owned = await background.isHandoffActive(pendingId);
      } else if (!background.getSession() || background.isThisTabsHandoffFreeze(observed)) {
        /*
          Nothing to ask about the job with, or this tab's own handoff, which
          a leftover worker session can't see until it is approved (#166):
          the queue can still be asked about.
        */
        const own = await this.ownHandoffWasTaken(observed);
        owned = own.taken;
        if (owned === null && background.getSession()) {
          owned = await background.hasLiveJob();
        }
        if (owned === false && observed) {
          ownSettled = true;
          const settled = await this.releaseOwnHandoff(observed, own.pendingImportId);
          releasedOwn = settled === 'released';
          if (settled === 'taken') {
            owned = true;
          } else if (settled === 'in_flight') {
            owned = null;
          }
        }
      } else {
        owned = await background.hasLiveJob();
      }

      if (owned !== false) {
        // Either the server owns the queue, or we cannot tell. Both mean the
        // loop must stay stopped. Record the ambiguity durably so a reload
        // does not quietly offer Resume instead.
        const fallbackId = (marker && marker.id) || pendingId;
        if (fallbackId) {
          background.setOwnershipUnresolved(marker ? marker.kind : 'handoff', fallbackId);
        }
        // Other tabs are told too. This path is reached from the bfcache, so
        // the freeze this tab set before redirecting may be all that is
        // standing between a sibling and a live job. Unless it is still that
        // freeze with nothing more known: it blocks just the same, and it
        // names the handoff, so the next load can settle it by the queue.
        if (owned === true || fallbackId || !background.isOwnHandoffFreeze(observed)) {
          background.setQueueOwner({ owner: 'server', id: fallbackId || '' });
        }
        this.backgroundBusy = false;
        this.showBackgroundOffer = false;
        this.hasResumableState = false;
        this.ownershipBlocked = true;
        await this.refreshBackgroundJob();
        this.backgroundNotice = owned === true
          ? 'Your import is running on our server, so this tab won\'t send anything.'
          : 'We couldn\'t check with our server, so this tab is on hold. Refresh in a few minutes.';
        if (owned === true && !this.backgroundJob) {
          // Known only by its queue: signing in to the worker shows the job.
          this.showReauth = true;
          this.reauthFixNow = false;
          this.reauthLabelText = '';
        }
        trackEvent('background_handoff_abandoned', { reason: 'bfcache_restore', resolved: String(owned) });
        return;
      }

      // The server has definitively not taken the queue, so this tab still
      // owns it and can carry on.
      this.backgroundBusy = false;
      this.showBackgroundOffer = false;
      this.ownershipBlocked = false;
      background.clearPendingHandoff();
      background.clearOwnershipUnresolved();
      // Scoped: this tab's own freeze, or a `server` record we have just
      // disproved. A freeze another tab is actively holding stays. With no
      // pending handoff, this tab's freeze names the one it preflighted, which
      // the worker is told to withdraw (above, when settled by the queue).
      if (!ownSettled && !pendingId && observed) {
        releasedOwn = (await background.abandonOwnHandoff(observed)) === true;
      }
      if (!releasedOwn) {
        background.releaseQueueOwnerIfUnclaimed(pendingId || '');
      }
      background.clearHandoffLineage();

      const step = this.$refs.scrobbleStep as any;
      if (step && step.releaseHandoffHalt) {
        step.releaseHandoffHalt();
      }

      this.backgroundNotice = 'The move wasn\'t finished, so nothing changed.';
      if (this.pendingEntryPoint === 'confirm') {
        // The selection was saved for the trip, so it is what there is to carry on with.
        await this.exposeSavedStateUnlessStale('bfcache_restore');
      }
      trackEvent('background_handoff_abandoned', { reason: 'bfcache_restore', resolved: 'false' });
    },

    /**
     * Remembers the Last.fm account the worker says signed in, for a browser
     * that didn't know one. Only the name: with no session key the browser is
     * still signed out of Scrobblify's own Last.fm access.
     */
    rememberWorkerUser(user: string) {
      const api = this.$store.state.lfmApi as LastFm;
      if (!user || api.getUserName()) {
        return;
      }
      api.setUserName(user);
      identifyUser(user);
    },

    /**
     * The return from Home's "Re-connect" sign-in to the worker: says what it
     * found. A job sends the page on to Home's status page once the mount
     * settles, and saved progress gets the resume prompt;
     * with neither, a dialog says so rather than leaving a bare upload step.
     * On the mock worker's shim the name arrives in localStorage
     * instead of the fragment, so it is already remembered.
     */
    reportWorkerLookup(signInRefused: boolean) {
      let result: 'job' | 'saved' | 'nothing' | 'failed';
      if (signInRefused || !background.getSession()) {
        // The "didn't work" notice, if any, is already up.
        result = 'failed';
      } else if (this.jobShown) {
        result = 'job';
      } else if (this.hasResumableState) {
        result = 'saved';
      } else {
        this.nothingToResume = true;
        result = 'nothing';
      }
      trackEvent('worker_lookup_result', { result });
    },

    /**
     * Finishes a handoff that Last.fm has just redirected back to us.
     *
     * Returns true when this page load belongs to a handoff, in which case the
     * caller must not touch local state — the upload reads it and the
     * finalise clears it.
     */
    async resumeHandoffIfReturning(): Promise<boolean> {
      const params = new URLSearchParams(window.location.search);
      const handoffParam = params.get('handoff');
      if (!handoffParam) {
        return false;
      }

      if (handoffParam === 'failed') {
        const reason = params.get('reason') || 'callback';
        // The worker refused the handoff, so it can never start, and this
        // browser has no session to ask about it with (#160). Withdrawn as
        // well, in case the refusal left it waiting (a return with no token);
        // one the callback already failed just answers no, and is released
        // all the same.
        await background.abandonHandoff(background.preflightedHandoff() || '');
        background.releaseAbandonedHandoff();
        if (reason === 'already_live') {
          this.backgroundNotice = ALREADY_LIVE_NOTICE;
          this.showReauth = true;
          this.reauthFixNow = false;
          this.reauthLabelText = 'Sign in to see it';
        } else if (reason === 'retry') {
          // #244: Last.fm answered this handoff twice and this was the losing
          // redirect. The worker already withdrew the job nobody could upload
          // to; the selection is still here, so the offer can be made again.
          this.backgroundNotice = 'Last.fm answered twice; try again.';
        } else {
          this.backgroundNotice = 'Last.fm didn\'t finish the approval, so nothing changed.';
        }
        trackEvent('background_handoff_failed', { reason });
        this.stripQuery();
        return false;
      }

      const fragment = background.consumeRedirectFragment();
      const handoffId = (fragment && fragment.handoffId) || background.getPendingHandoff();
      this.stripQuery();
      this.rememberWorkerUser((fragment && fragment.user) || '');
      // A handoff started before signing in learns its user only here (the
      // mock worker's shim stores it before the page loads instead). The
      // worker's name wins over a different one this browser knew: the job is
      // the account's that authorised it.
      const workerUser = (fragment && fragment.user)
        || (this.$store.state.lfmApi as LastFm).getUserName() || '';
      if (!handoffId) {
        this.backgroundNotice = 'Last.fm didn\'t finish the approval, so nothing changed.';
        return false;
      }

      this.backgroundBusy = true;
      this.backgroundNotice = 'Uploading your tracks…';
      let result;
      try {
        result = await completeHandoff(this.stateManager, handoffId, (done, total) => {
          this.backgroundNotice = `Uploading your tracks… ${done} of ${total}`;
        }, workerUser);
      } catch (e) {
        trackError('background.completeHandoff', e);
        // An unexpected throw tells us nothing about whether the job started,
        // so this must not fall through to "resume locally".
        this.backgroundBusy = false;
        this.backgroundNotice = 'We can\'t tell if the move worked. Reload in a minute, and don\'t resume here until then.';
        return true;
      }
      this.backgroundBusy = false;

      if (result.outcome.status === 'active') {
        this.backgroundNotice = '';
        this.hasResumableState = false;
        /*
          Home's status page says the job is running and that the tab can be
          closed, which is all there is to do now. Without a matching record
          (a handover recorded for someone other than the user this browser
          knows, or none) the job is fetched first, and the page goes there
          once the mount settles if it is shown (`leaveForStatusPage`).
        */
        const api = this.$store.state.lfmApi as LastFm;
        if (background.handedOverImport(api.getUserName())) {
          await this.$router.replace({ name: 'home' }).catch(() => undefined);
          return true;
        }
        await this.refreshBackgroundJob();
        return true;
      }

      if (result.safeToResumeLocally) {
        // `completeHandoff` has withdrawn the job Last.fm's approval made.
        this.uploadFailed = true;
        this.backgroundNotice = 'The upload didn\'t finish. Nothing changed.';
        return false;
      }

      this.backgroundNotice = 'We can\'t tell if the move worked. Reload in a minute, and don\'t resume here until then.';
      return true;
    },

    /**
     * Removes the handoff parameters so a reload does not re-run the flow.
     */
    stripQuery() {
      try {
        window.history.replaceState(null, '', window.location.pathname);
      } catch (e) {
        trackError('background.stripQuery', e);
      }
    },

    async refreshBackgroundJob() {
      const job = await background.fetchJob();
      // When it was fetched, for Home (`leaveForStatusPage`). Not reactive.
      (this as any)._backgroundJobAtMs = Date.now();
      this.backgroundJob = job;
    },

    /**
     * Cancels the job and restores what is left of it to this browser.
     *
     * Ordering is the whole correctness argument, and it has to satisfy two
     * opposing constraints at once:
     *
     *   - Cancelling first would be lossy: the cancel deletes the job's blobs,
     *     and the export is built from them.
     *   - Exporting first is racy: the worker keeps scrobbling and advancing
     *     its cursor while the export is in flight, so tracks it sent after
     *     the snapshot are still in the returned queue and would be scrobbled
     *     again locally.
     *
     * So the job is *paused* first, and the export itself refuses to run until
     * the server can see that nothing is in flight — no lease held and no
     * batch in `sending`. Quiescence is a server-side fact, so the server is
     * what decides it; the client only retries until it gets an answer.
     *
     * It saves into this browser's one saved-progress slot, so it first makes
     * sure that replaces nothing the user hasn't agreed to (#217): another
     * import's progress only with Home's consent (`replaces`, the fingerprint
     * of exactly that save), and never while another handover's records would
     * be overwritten. The save itself is a compare-and-set against what was
     * checked here, so a tab saving in between is never written over.
     */
    async takeBackProgress(replaces?: string) {
      if (!this.backgroundJob || this.backgroundBusy) { return; }
      this.backgroundBusy = true;
      const jobId = this.backgroundJob.id;
      const lfmUser = (this.$store.state.lfmApi as LastFm).getUserName();
      const slotContext = currentTakeBackContext(jobId, lfmUser);
      const verdict = await this.takeBackSlotCheck(jobId, slotContext, replaces);
      if (verdict.refused) {
        trackEvent('background_takeback_refused', { job_id: jobId, reason: verdict.refused });
        this.errorMessage = verdict.message;
        this.errorDetails = '';
        this.showError = true;
        this.backgroundBusy = false;
        return;
      }
      // What the slot held when checked: the save only lands if it still does.
      const checkedSlot = verdict.checked;
      /*
        One claim for the whole take-back, not just the export loop.

        The server accepts an export retry only from the claimant, so a fresh
        token per attempt would lock this take-back out of its own claim. The
        cancel at the end presents it too: cancelling deletes the blobs, and
        the server refuses a cancel during an active export unless the caller
        can prove it owns that export.
      */
      // A retry of this tab's own failed take-back presents its claim, which
      // the worker may still be holding the job `exporting` under (#173).
      const exportClaim = background.failedTakeBackClaim(jobId) || background.newExportClaim();
      try {
        if (!await background.jobAction(jobId, 'pause')) {
          throw new Error('The background import could not be paused.');
        }

        // A Last.fm request can take fifteen seconds, and a batch mid-flight is
        // still after the cursor, so it would be exported *and* sent. The
        // server rejects the export with 409 until that settles.
        const exported = await this.exportWhenQuiescent(jobId, exportClaim);
        const lfm = this.$store.state.lfmApi as LastFm;
        const username = lfm.getUserName() || '';
        /*
          Settled before the state is built, while the user is here and online.

          Tracks the worker sent without hearing back come home pinned to the
          exact second they rode on, which makes a repeat harmless — but only
          until that second ages out of Last.fm's window, and this queue may
          take days to reach them. Asking Last.fm now turns most of those bets
          into answers: confirmed plays leave the queue, provably-absent ones
          are freed to take a fresh second. Anything ambiguous, and everything
          if the lookups fail outright, is left exactly as an older client
          would have had it.
        */
        const repeats = await resolveExportedRepeats(
          exported,
          (fromSec, toSec) => lfm.getPlaysInSecondsWindow(fromSec, toSec),
        );
        if (repeats.settled || repeats.freed || repeats.unresolved) {
          trackEvent('background_repeats_resolved', {
            job_id: jobId,
            settled: repeats.settled,
            freed: repeats.freed,
            unresolved: repeats.unresolved,
          });
        }
        const restored = stateFromExport(
          exported,
          username,
          this.backgroundJob.totalTracks || 0,
          (this.$store.state.reTagBlockedUntilSec as number) || 0,
        );
        if (!restored) {
          throw new Error('The server did not return your remaining tracks.');
        }
        /*
          The seconds the worker actually used are folded into the lineage
          before anything is cleared. `stateFromExport` only *consults* them to
          pick this cycle's band; once the job is cancelled they exist nowhere
          else, and a second handover would then allocate over them.

          Whatever the export could not fit is carried as a floor rather than
          forgotten, so the next cycle's gap search knows where its knowledge
          stops instead of treating a partial list as exhaustive.
        */
        const priorForCarry = background.getHandoffLineage();
        const carriedLineage = background.mergeExportedRanges(
          priorForCarry ? priorForCarry.reTagUsedRanges : undefined,
          exported.usedRanges,
          priorForCarry ? priorForCarry.reTagKnownFromSec : undefined,
          exported.usedRangesIncomplete
            ? Math.floor(Date.now() / 1000)
            : exported.usedRangesFloorSec,
        );
        /*
          The names of the tracks this job wrote off are folded in on the same
          principle, and for a stronger reason: cancelling the job destroys the
          server's only record of them, and the queue being restored no longer
          contains those tracks at all. A user who cannot name a rejected track
          cannot re-add it. Merged rather than replaced, because a queue can
          pass through the server more than once and each export reports only
          what *that* job rejected.
        */
        const carriedFailures = background.recordCarriedFailures(restored.failedDetails);
        if (carriedFailures.failures.length > 0) {
          restored.failedDetails = carriedFailures.failures;
        } else {
          delete restored.failedDetails;
        }
        // Saved before the job is cancelled. Cancelling first and then failing
        // to save would destroy the only copy of the queue. Only over what
        // was checked above: anything saved since was not agreed to (#217).
        const wrote = await this.stateManager.saveStateIfMatching(
          (saved) => (saved ? savedFingerprint(saved) : null) === checkedSlot
            || takeBackConflict(saved, slotContext) === null,
          restored,
        );
        if (!wrote) {
          throw new TakeBackSlotChangedError('The progress saved in this browser changed while the tracks were coming back.');
        }
        /*
          The returned queue carries a *rotated* identity (see
          `stateFromExport`). The store still holds the one the server knows,
          and `saveStateIfAhead` throws on a mismatch, so leaving it there
          would make the next persist look like a cross-import collision.
        */
        this.$store.commit('setImportId', restored.importId || '');
        /*
          The pin the worker handed back, mirrored for the same reason. The
          store is what `buildState` reads, and `saveStateIfAhead` refuses a
          write that would drop a pending second — so leaving a stale 0 here
          turns the next autosave into a hard error.
        */
        this.$store.commit('setPendingReTagSec', restored.pendingReTagTimestampSec || 0);
        /*
          Committed here as well as on restore, so the tab that performed the
          take-back shows the names without needing a reload — the very tab
          whose user just asked what happened to their import.
        */
        this.$store.commit('setCarriedFailures', carriedFailures.failures);
        this.$store.commit('setCarriedFailuresDropped', carriedFailures.dropped);

        /*
          From here until the cancel is confirmed, both sides may believe they
          own the queue: the tracks are on disk locally and the job is still
          alive on the server. Marked durably before the attempt, because if
          the cancel's result is unknown *and* the page is reloaded, nothing
          else would record that ambiguity and Resume would reappear.
        */
        background.setOwnershipUnresolved('job', jobId);

        // Only a *confirmed* cancel releases local ownership. A cancel whose
        // request never arrived leaves the job alive, and showing "Resume"
        // then invites the user to scrobble everything a second time.
        if (!await background.jobAction(jobId, 'cancel', exportClaim)) {
          /*
            The queue that was just saved is a photograph, not a handover.

            The server still holds the real one and is free to carry on
            sending it — a refusal is exactly what happens when the export
            claim lapsed, which is the case where it has had the most time to
            do so. Marked durably, because "nobody owns this queue" resolves
            itself the moment the job finishes, and both release paths would
            then read this copy back and offer Resume.

            Discarded here where it can be done cleanly; the record is what
            catches it if the discard fails or the tab closes first.
          */
          background.setStaleSnapshot(jobId, restored.importId || '');
          try {
            /*
              Conditional on the identity just written, for the same reason the
              guard is: a sibling tab can save a different import between the
              save above and this delete, and an unconditional delete would
              take that one instead.
            */
            await this.stateManager.clearStateIfMatching(
              (saved) => !!saved && (saved.importId || '') === (restored.importId || ''),
            );
            background.clearStaleSnapshotIf(
              (current) => current.importId === (restored.importId || ''),
            );
          } catch (clearError) {
            trackError('background.clearStaleSnapshot', clearError);
          }
          this.hasResumableState = false;
          trackEvent('background_takeback_cancel_refused', { job_id: jobId });
          background.recordFailedTakeBack(jobId, exportClaim);
          await this.refreshBackgroundJob();
          // Home's status page is where to try again, once this is read.
          this.errorMessage = 'Your tracks were copied back, but the background import could not be stopped, so this browser will not resume them yet. Use "Scrobble the rest locally" again in a moment.';
          this.errorDetails = '';
          this.showError = true;
          this.backgroundBusy = false;
          return;
        }

        this.backgroundJob = null;
        background.clearFailedTakeBack();
        this.hasResumableState = true;
        this.ownershipBlocked = false;
        /*
          A confirmed cancel makes this copy the real one, so any record left
          by an earlier refused attempt no longer describes it.

          Only a record about *this* queue, though. A sibling that condemned
          its own photograph while this take-back was in flight is protecting a
          queue this branch knows nothing about.
        */
        background.clearStaleSnapshotIf(
          (current) => current.importId === (restored.importId || '')
            || current.jobId === jobId,
        );
        // The cancel is confirmed, so the record naming this job is ours to
        // clear — but a freeze another tab is holding for a *different*
        // handover is not. This tab hears its own release too, and must not
        // take it for a sibling's (#148; see the ownership listener).
        (this as any)._takeBackRelease = true;
        if (!background.releaseQueueOwnerIfUnclaimed(jobId)) {
          (this as any)._takeBackRelease = false;
        }
        background.clearOwnershipUnresolved();
        background.clearPendingHandoff();
        background.clearHandoffLineage(carriedLineage.ranges, carriedLineage.knownFromSec);
        background.clearHandedOverImport();
        /*
          Said out loud when it applies, and it now rarely does. A track that
          was sent without a confirmed reply comes back pinned to the exact
          second it rode on, so re-sending it is a no-op if it landed. This
          counts only the ones whose second has aged past what Last.fm will
          still accept: those cannot be repeated, so they go out under a new
          time and may show up twice. Still the right way round — a duplicate
          can be deleted and a missing play cannot be recovered — but not
          something to do to somebody without telling them.
        */
        const uncertain = Number(exported.uncertainCount) || 0;
        this.backgroundNotice = uncertain > 0
          ? `Your tracks are back in this tab. ${uncertain.toLocaleString()} may show up twice on Last.fm because we couldn't confirm them.`
          : 'Your tracks are back in this tab. Press Resume to carry on.';
        trackEvent('background_job_reclaimed', { job_id: jobId, uncertain });
      } catch (e) {
        trackError('background.takeBackProgress', e);
        /*
          The export may have claimed the job, which then stays `exporting`
          for the claim's ten minutes. Home's status page offers to try again
          from this tab, which can present that claim.
        */
        background.recordFailedTakeBack(jobId, exportClaim);
        // The job may have been left paused. Say so, and re-read its real
        // state rather than leaving a stale banner on screen.
        await this.refreshBackgroundJob();
        this.errorMessage = e instanceof TakeBackSlotChangedError
          ? 'The progress saved in this browser changed while your tracks were coming back, so nothing was replaced. They\'re safe on our server: try again from the status page.'
          : 'Couldn\'t move your progress back. It\'s safe on our server.';
        this.errorDetails = (e as Error).message || String(e);
        this.showError = true;
      }
      this.backgroundBusy = false;
    },

    /**
     * Whether the take-back may go ahead, decided before anything is paused
     * or exported (#217): not while another handover's records would be
     * overwritten, and not over saved progress for another import unless the
     * user agreed to replace exactly that save (`replaces`). `checked` is the
     * fingerprint of what the slot held, or null if it was empty, for the
     * compare-and-set save.
     */
    async takeBackSlotCheck(
      jobId: string,
      context: TakeBackContext,
      replaces?: string,
    ): Promise<{ refused: ''; message: ''; checked: string | null }
      | { refused: string; message: string; checked: null }> {
      const block = takeBackOwnershipBlock(jobId, {
        owner: background.queueOwner(),
        unresolved: background.getOwnershipUnresolved(),
      });
      if (block === 'handover_in_progress') {
        return {
          refused: block,
          message: 'Another tab is handing an import over right now, so nothing was moved. Try again in a few minutes.',
          checked: null,
        };
      }
      if (block) {
        return {
          refused: block,
          message: 'This browser hasn\'t heard how an earlier move of your tracks ended, so nothing was moved. Reload in a minute and try again.',
          checked: null,
        };
      }
      let saved: ScrobbleState | null;
      try {
        saved = await this.stateManager.loadState();
      } catch {
        return {
          refused: 'saved_unreadable',
          message: 'Couldn\'t read the progress saved in this browser, so nothing was moved. Your tracks are safe on our server.',
          checked: null,
        };
      }
      if (!takeBackSaveAllowed(saved, replaces, context)) {
        return {
          refused: 'saved_progress',
          message: 'This browser has saved progress for another import. Choose what to do with it on the status page, then try again.',
          checked: null,
        };
      }
      return { refused: '', message: '', checked: saved ? savedFingerprint(saved) : null };
    },

    /**
     * Offers the saved queue back to the user — unless it is a photograph.
     *
     * Both release paths reach the same conclusion: nobody else owns this
     * queue any more, so Resume can come back. That is sound for a queue this
     * browser has been holding all along, and wrong for the one case where the
     * saved copy was written from an export whose cancel was then refused.
     * There the server kept the real queue and was free to carry on sending
     * it, so restoring this copy scrobbles everything that happened since a
     * second time.
     *
     * The snapshot is discarded rather than hidden. Keeping it would leave the
     * same trap armed for the next release path to walk into, and there is
     * nothing in it worth keeping: the server's copy is the real one, and a
     * fresh take-back is a button press away.
     *
     * The record is matched against the identity actually on disk, because a
     * discard that failed leaves it lying around and the next import to be
     * saved here is not the one it was written about.
     *
     * Every path that can turn Resume back on goes through here, and that is
     * the point. The marker left by an unfinished handover masks some of them
     * some of the time, but it answers a different question and is cleared on
     * its own schedule — the first release path to resolve ownership clears it
     * and leaves the next reload reading the photograph unguarded. A guard
     * that depends on the order two records happen to be cleared in is not a
     * guard.
     *
     * `withheldForOwnership` is for callers that have their own reason to keep
     * Resume off. They still come through here, because the queue on disk may
     * need discarding whether or not this particular caller would have offered
     * it.
     */
    async exposeSavedStateUnlessStale(reason: string, withheldForOwnership = false) {
      const stale = background.staleSnapshotRecord();
      if (stale) {
        let result: { removed: boolean; remaining: ScrobbleState | null };
        try {
          /*
            Read and delete in one transaction. Deciding from a separate read
            and then deleting unconditionally would let a sibling tab's save
            land in between — and this guard now runs on `mounted`, which is
            the one path two tabs are certain to run at the same time.
          */
          result = await this.stateManager.clearStateIfMatching(
            (saved) => background.savedQueueIsStale(
              stale,
              saved ? (saved.importId || '') : null,
            ),
          );
        } catch (e) {
          /*
            The disk cannot be read, so the queue on it cannot be identified.
            Withhold Resume for this page rather than guess: the record
            survives the reload and the next attempt can try again.
          */
          trackError('background.staleSnapshotRead', e);
          this.hasResumableState = false;
          this.ownershipBlocked = true;
          return;
        }
        /*
          The photograph is gone — discarded just now, discarded earlier, or
          replaced by a later import. Either way the record describes nothing,
          and leaving it would condemn whatever is written here next.

          Retracted only if it is still the record this call decided about: a
          sibling can condemn its own photograph in the gap above, and clearing
          that would offer *its* queue back.
        */
        background.clearStaleSnapshotIf(
          (current) => background.sameStaleSnapshot(current, stale),
        );
        if (result.removed) {
          this.hasResumableState = false;
          trackEvent('background_stale_snapshot_discarded', { reason });
          return;
        }
        this.hasResumableState = !!result.remaining && !withheldForOwnership;
        return;
      }
      let hasSaved = false;
      try {
        hasSaved = await this.stateManager.hasSavedState();
        this.hasResumableState = hasSaved && !withheldForOwnership;
      } catch (e) {
        // Unreadable disk is not a queue to offer.
        this.hasResumableState = false;
        return;
      }
      if (!hasSaved) {
        // Reports saved progress the browser lost, if it did (#183).
        this.stateManager.loadStateOrMissing().catch(() => null);
      }
    },

    /**
     * Exports a paused job, waiting for the server to agree it is safe.
     *
     * The server returns 409 while a lease is held or a batch is still in
     * `sending`, because those tracks are both after the cursor (so they would
     * be exported) and in flight to Last.fm (so they would also be scrobbled).
     * Only the server can see either condition.
     *
     * A `null`/error result is a *failure*, never proof of quiescence — the
     * previous version inferred quiescence from a status call returning
     * nothing, which reads an unreachable server as "the job is gone".
     */
    async exportWhenQuiescent(jobId: string, claim: string): Promise<any> {
      let lastReason = 'unreachable';
      /*
        Budgeted to outlast a lease *and* a missed sweep.

        A tick that sees the pause between batches returns without releasing,
        so its lease can stand for the full 180 seconds. Beyond that, a batch
        left `sending` can only be settled by a drain — which the export
        endpoint now asks for directly, but which refuses to touch a batch
        inside its 120-second grace period. 120 retries at 3 seconds covers
        the lease, the grace period and a slow request each time round,
        without which a perfectly normal stop is reported as a failure.
      */
      for (let i = 0; i < 120; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const exported = await background.exportJob(jobId, claim);
        if (exported && exported.ok) {
          return exported;
        }
        lastReason = (exported && exported.detail) || 'unreachable';
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 3000); });
      }
      throw new Error(`The background import did not stop in time (${lastReason}).`);
    },

    /**
     * AuthenticateStep emits `complete` as soon as it has confirmed a session,
     * whether stored or just exchanged from a callback token. That can land
     * while `mounted` is still awaiting, or after the user has already acted
     * (pressed Resume, say), so this never moves the stepper: the user stays
     * wherever they are. `fresh`: this load came back from Last.fm with a
     * token, which decides which sign-in intents it may act on.
     */
    async onAuthenticated(payload?: { fresh?: boolean }) {
      if ((this as any)._unmounted) {
        return;
      }
      const fresh = !!(payload && payload.fresh);
      this.signedIn = true;
      // Signed in now, so a resume held back for want of a key can go ahead.
      this.resumeSignInMessage = '';
      /*
        The username is only knowable now, so for a browser that arrived
        without one — cleared storage, a new device, a fresh profile — this is
        the first moment the server can be asked about them at all. That is
        exactly the browser holding no local record of a handover, so skipping
        the check here would leave the case it was built for uncovered.

        `authorityPending` is raised *synchronously*, before anything here can
        yield. The user can act while the sign-in settles (Resume may already
        be on screen), so leaving the flag down until the request resolved
        would leave Resume live across exactly the window the check is meant
        to cover.
      */
      this.authorityPending = true;
      /*
        With a stored session this runs before `mounted` has finished: the
        child's `mounted` runs first, and `mounted` here awaits the handoff
        return and the job status before its own check. Running alongside it
        would read local state while a handoff return is still uploading it,
        and lower `authorityPending` under the mount's own check. So wait for
        the mount, then ask.

        When a handoff return ends `mounted` early, the mount never asked: the
        job is live on the server, or whether it started is unknown. The check
        below asks `/job/live`, and a live job blocks here exactly as it would
        have there; the same check used to run after the old 2-second delay.
        Raised again because the mount's own check, when it ran, lowered it.
      */
      await (this as any)._mountSettled;
      if ((this as any)._unmounted) {
        return;
      }
      this.authorityPending = true;
      // Leaves local records as they were. The gate stays shut on an
      // unanswered question unless `mayScrobbleWithoutAuthority` allows it.
      await this.enforceServerAuthority().catch(() => this.onAuthorityUnanswered());
      if ((this as any)._unmounted) {
        return;
      }
      // Only once the server has answered, so nothing carried on from before
      // the Last.fm round trip can start ahead of the check.
      await this.continueSignInIntent(fresh);
    },
    /**
     * Carries on with whatever sent this browser to Last.fm (`SignInIntent`).
     * Runs only once the server-authority check has answered. An intent
     * recorded before a trip to Last.fm is acted on only on a `fresh` return,
     * one recorded in-app only without one, and neither after an hour: an
     * abandoned sign-in must not steer a later, unrelated visit.
     */
    async continueSignInIntent(fresh: boolean) {
      try {
        if ((this as any)._unmounted) {
          return;
        }
        const intent = takeSignInIntent(fresh);
        if (intent && intent.kind === 'takeBack') {
          await this.takeBackFromIntent(intent.jobId, intent.replaces);
          return;
        }
        if (!intent || intent.kind === 'reconnect') {
          return;
        }
        if (intent.kind === 'recover') {
          await this.$router.replace({ name: 'recover' });
          return;
        }
        if (intent.kind === 'resume') {
          // `resumeFromSaved` refuses by itself while sending is withheld.
          if (this.hasResumableState) {
            await this.resumeFromSaved();
          }
          return;
        }
        // A job on the server, or no answer about one: the selection stays
        // saved, and the resume prompt offers it once sending is allowed.
        if (this.ownershipBlocked || this.authorityUnknown) {
          return;
        }
        const state = await this.stateManager.loadState().catch(() => null);
        if ((this as any)._unmounted || !isUnsentSelection(state, intent.importId)) {
          return;
        }
        const ready = (state as ScrobbleState).duplicatesPending || intent.checkDuplicates
          ? await this.dropQueuedDuplicates(state as ScrobbleState)
          : state;
        if ((this as any)._unmounted) {
          return;
        }
        if (ready && this.currentStep <= 2) {
          this.restoreFromState(ready, 'sign_in');
        } else if (!this.ownershipBlocked && !this.authorityUnknown) {
          // Whatever is saved now, if anything, is offered as usual.
          await this.exposeSavedStateUnlessStale(
            'sign_in',
            !!background.getOwnershipUnresolved() || !!background.queueOwner(),
          );
        }
      } finally {
        this.heldForSignIn = false;
        this.settlingSignIn = false;
      }
    },
    /**
     * Home's "Scrobble the rest locally" (a `takeBack` intent), once signed
     * in and the authority check has answered: takes job `jobId`'s progress
     * back, if that job is still the one listed and can still be exported.
     * Otherwise nothing happens, and a job still shown sends the page back to
     * Home's status page. `replaces`: the saved progress the user agreed to
     * replace (#217).
     */
    async takeBackFromIntent(jobId: string, replaces?: string) {
      try {
        if (!this.backgroundJob) {
          await this.refreshBackgroundJob();
        }
        const job = this.backgroundJob;
        // `exporting` only after this tab's own take-back failed: a retry
        // presents its claim. Anyone else's would be refused until it lapses.
        const exportable = !!job && (TAKE_BACK_STATES.includes(job.state)
          || (job.state === 'exporting' && !!background.failedTakeBackClaim(job.id)));
        if ((this as any)._unmounted || !job || job.id !== jobId || !exportable) {
          return;
        }
        await this.takeBackProgress(replaces);
      } finally {
        this.takingBack = false;
      }
    },
    /**
     * The token exchange failed, so nothing will carry the selection on. When
     * the trip was to send or resume, the page offers the same trip again in
     * one banner (AuthenticateStep's own prompts are off, `quietFailure`).
     * A take-back says it didn't happen instead.
     */
    async onAuthFailed() {
      this.signInFailed = true;
      this.heldForSignIn = false;
      if (this.takingBack) {
        // Nothing to take the progress back with; it stays on the server, and
        // closing the dialog goes back to Home's status page to try again.
        takeSignInIntent(true);
        this.errorMessage = 'Couldn\'t move your progress back. It\'s safe on our server.';
        this.errorDetails = '';
        this.showError = true;
        this.takingBack = false;
        return;
      }
      if (!this.settlingSignIn) {
        return;
      }
      try {
        const intent = takeSignInIntent(true);
        let retry: SignInPurpose = { kind: 'reconnect' };
        let note: '' | 'selection' | 'progress' = '';
        if (intent && intent.kind === 'send') {
          const state = await this.stateManager.loadState().catch(() => null);
          if (isUnsentSelection(state, intent.importId)) {
            retry = { kind: 'send', importId: intent.importId, checkDuplicates: intent.checkDuplicates };
            note = 'selection';
          }
        } else if (intent && intent.kind === 'recover') {
          retry = { kind: 'recover' };
        } else if (intent && intent.kind === 'resume') {
          retry = { kind: 'resume' };
          note = 'progress';
        }
        this.signInRetry = retry;
        this.signInRetryNote = note;
      } finally {
        this.settlingSignIn = false;
      }
    },
    /** The retry banner's button: the same trip to Last.fm again. */
    retrySignIn() {
      if (this.signInRetry) {
        startSignIn(this.$store.state.lfmApi as LastFm, this.signInRetry);
      }
    },
    /**
     * On the way back from Last.fm with a selection to send: keeps the resume
     * prompt off it (see `heldForSignIn`). Only the saved selection the intent
     * names counts; any other saved progress is offered as usual.
     */
    async holdSelectionAwaitingSignIn() {
      // Only called on a return with a token, so only a Last.fm intent applies.
      const intent = peekSignInIntent(true);
      if (!intent || intent.kind !== 'send') {
        return;
      }
      const state = await this.stateManager.loadState().catch(() => null);
      // The exchange can fail before this mount gets here.
      this.heldForSignIn = !this.signInFailed && isUnsentSelection(state, intent.importId);
    },
    /**
     * The duplicate check a signed-out user asked for, on the queue they chose.
     * Returns the queue to send, or null to restore nothing: every play was
     * already on Last.fm, the user has moved on, or the saved selection is no
     * longer this one (another tab). If the check itself fails, the queue is
     * sent unfiltered, as the upload step does. Either way the saved
     * selection's `duplicatesPending` is cleared, since the check it records
     * has had its turn (#184).
     *
     * Runs on the way back from Last.fm (on Upload) or for a resume of a
     * selection whose intent was lost (on Upload, or Choose for #102's
     * prompt), so "moved on" means left the step it started on.
     */
    async dropQueuedDuplicates(state: ScrobbleState): Promise<ScrobbleState | null> {
      const id = state.importId || '';
      const step = this.currentStep;
      const gone = () => !!(this as any)._unmounted;
      const stillOurs = async (): Promise<boolean> => {
        try {
          return isUnsentSelection(await this.stateManager.loadState(), id) && !gone();
        } catch (e) {
          // Can't tell; the in-memory copy is all there is to go on.
          return !gone();
        }
      };
      this.checkingDuplicates = true;
      let checked: { unique: Scrobble[]; duplicateCount: number } | null = null;
      let checkError: unknown = null;
      try {
        try {
          checked = await new Scrobblify(this.$store.state.lfmApi as LastFm)
            .filterQueuedDuplicates(StateManager.deserializeScrobbles(state.tracks));
        } catch (e) {
          trackError('scrobblify.deferredDuplicates', e);
          checkError = e;
        }
        // The user started something else while it ran, or left the page.
        if (this.currentStep !== step || gone()) {
          return null;
        }
        if (!checked || checked.duplicateCount === 0) {
          if (!(await stillOurs())) {
            return null;
          }
          if (checkError) {
            this.errorMessage = 'An error occurred while checking for duplicates. Proceeding with all tracks.';
            this.errorDetails = (checkError as Error).message || String(checkError);
            this.showError = true;
          }
          if (!state.duplicatesPending) {
            return state;
          }
          const ready = { ...state, duplicatesPending: false };
          try {
            // Refuses a different import and anything further along.
            if (!await this.persist(() => this.stateManager.saveStateIfAhead(ready))) {
              return null;
            }
          } catch (e) {
            if (!(await stillOurs())) {
              return null;
            }
            // The first checkpoint drops the flag anyway.
            trackError('scrobblify.deferredDuplicates', e);
          }
          return gone() || this.currentStep !== step ? null : ready;
        }
        const { unique, duplicateCount } = checked;
        if (unique.length === 0) {
          try {
            const { removed } = await this.persist(() => this.stateManager.clearStateIfMatching(
              (saved) => isUnsentSelection(saved, id),
            ));
            if (removed) {
              this.hasResumableState = false;
              this.skippedDuplicates = duplicateCount;
            }
          } catch (e) {
            trackError('scrobblify.deferredDuplicates', e);
          }
          return null;
        }
        const filtered: ScrobbleState = {
          ...state,
          duplicatesPending: false,
          tracks: StateManager.serializeScrobbles(unique),
          totalTracks: unique.length,
          originalTotalTracks: unique.length,
        };
        if (!(await stillOurs())) {
          return null;
        }
        let wrote = false;
        try {
          // Refuses a different import and anything further along.
          wrote = await this.persist(() => this.stateManager.saveStateIfAhead(filtered));
        } catch (e) {
          // A failed write leaves the disk as it was; checkpoints save the
          // filtered queue later. A different import is not ours to send.
          if (!(await stillOurs())) {
            return null;
          }
          trackError('scrobblify.deferredDuplicates', e);
          wrote = true;
        }
        if (!wrote || gone() || this.currentStep !== step) {
          return null;
        }
        this.skippedDuplicates = duplicateCount;
        return filtered;
      } finally {
        this.checkingDuplicates = false;
      }
    },
    /**
     * The sign-in banner's button: sign in, then resume the saved progress if
     * that was what was refused; otherwise just come back signed in.
     */
    signInToResume() {
      startSignIn(this.$store.state.lfmApi as LastFm, { kind: this.resumeSignInIntent });
    },
    /**
     * `state.totalTracks` is only the tracks left to do, so on its own it makes
     * a resumed import look smaller each time. Always report the original size
     * and the cumulative progress alongside it.
     */
    resumeProps(state: ScrobbleState, source: string) {
      const originalTotal = state.originalTotalTracks || state.totalTracks;
      const succeeded = state.originalSucceededCount ?? state.completedIndices.length;
      return {
        source,
        total_tracks: state.totalTracks,
        original_total_tracks: originalTotal,
        total_succeeded: succeeded,
        completion_pct: originalTotal
          ? Math.round((1000 * succeeded) / originalTotal) / 10
          : 0,
      };
    },
    clearToken() {
      const api = this.$store.state.lfmApi as LastFm;
      this.currentStep = 2;
      this.signedIn = false;
      api.clearUser();
      resetUser();
      trackEvent('user_logged_out');
    },
    /**
     * Saves the selection as progress with nothing sent, for a trip away from
     * this page (to Last.fm, or to the worker's sign-in) that nothing in
     * memory survives. Returns null, having said why, when it refuses or fails.
     */
    async saveSelectionBeforeLeaving(checkDuplicates = false): Promise<ScrobbleState | null> {
      /*
        This save replaces whatever progress is saved here, and the
        confirmation only asks about saved progress `savedProgress` knows of.
        That is null whenever the resume prompt is withheld (an unanswered or
        blocked authority check, a live job) or out of date (another tab
        saved since), so the disk is asked too (#102).
      */
      if (this.sendingBlocked) {
        this.backgroundNotice = background.isBetaOptedIn()
          ? 'One moment, still checking our server.'
          : 'One moment, still getting ready.';
        return null;
      }
      const checked = await this.slotForNewRun();
      if (!checked) {
        return null;
      }
      const snapshot: ProgressSnapshot = {
        scrobbledTracks: 0,
        originalTotalTracks: (this.$store.state.selectedScrobbles as Scrobble[]).length,
        originalSucceededCount: 0,
        pendingVerification: [],
        sendTimestamps: [],
        lastReTagTimestampSec: this.$store.state.reTagCursorSec as number,
        burstCount: 0,
        dailyCount: 0,
      };
      try {
        // The duplicate check is owed once signed in, even if no intent carries it (#184).
        const state: ScrobbleState = { ...this.buildState(snapshot), duplicatesPending: checkDuplicates };
        // Over what was checked just now, never over a save since (#218).
        this.setRunSlot(checked.slot);
        try {
          await this.saveRunState(state);
        } catch (e) {
          if (!(e instanceof SavedSlotTakenError)) {
            throw e;
          }
          await this.refuseToReplaceSaved();
          return null;
        }
        return state;
      } catch (e) {
        trackError('scrobblify.saveBeforeSignIn', e);
        this.errorMessage = "Couldn't save your selection before signing in.";
        this.errorDetails = (e as Error).message || String(e);
        this.showError = true;
        return null;
      }
    },
    /**
     * What a new selection's run may replace, read when it is confirmed:
     * `slot`, the saved progress there now (null when none), or null having
     * said why not. Saved progress for another import the confirmation didn't
     * ask about (`savedProgress` null: the resume prompt was withheld, or
     * another tab saved since) is refused (#102); anything else is the run's
     * to replace, and nothing saved after this (#218, `beginRunSlot`).
     */
    async slotForNewRun(): Promise<{ slot: ScrobbleState | null } | null> {
      let saved: ScrobbleState | null = null;
      try {
        saved = await this.stateManager.loadState();
      } catch (e) {
        // Unreadable, so there is nothing it could be replacing that a
        // resume could reach either.
      }
      const newId = (this.$store.state.importId as string) || '';
      if (!this.savedProgress && saved && (!newId || (saved.importId || '') !== newId)) {
        await this.refuseToReplaceSaved();
        return null;
      }
      return { slot: saved };
    },
    async refuseToReplaceSaved() {
      this.errorMessage = 'You have saved progress that would be replaced. '
        + 'Go back and choose Resume or Start over.';
      this.errorDetails = '';
      this.showError = true;
      // So the next press of Scrobble asks about it.
      await this.exposeSavedStateUnlessStale(
        'send_refused',
        !!background.getOwnershipUnresolved() || !!background.queueOwner(),
      );
    },
    async prepareRecoveryConfirm(compare: boolean): Promise<'ready' | 'changed' | 'blocked'> {
      if (this.sendingBlocked || (this as any)._unmounted) { return 'blocked'; }
      const api = this.$store.state.lfmApi as LastFm;
      const accountMatches = () => api.matchesStoredSession(this.$store.state.recoveryUserName);
      const returnToRecovery = async (reason: string): Promise<'blocked'> => {
        await this.$router.replace({ name: 'recover', query: { [reason]: '1' } });
        return 'blocked';
      };
      if (!accountMatches()) { return returnToRecovery('account_changed'); }
      try {
        const state = await this.stateManager.loadState();
        if (this.sendingBlocked || (this as any)._unmounted) { return 'blocked'; }
        if (!accountMatches()) { return returnToRecovery('account_changed'); }
        let libraryCount: number;
        try {
          libraryCount = await api.getLibraryCount();
        } catch {
          if (!accountMatches()) { return returnToRecovery('account_changed'); }
          this.errorMessage = "Couldn't recheck your Last.fm history. Please try again.";
          this.errorDetails = '';
          this.showError = true;
          return 'blocked';
        }
        if (this.sendingBlocked || (this as any)._unmounted) { return 'blocked'; }
        if (!accountMatches()) { return returnToRecovery('account_changed'); }
        if (libraryCount !== this.$store.state.recoveryLibraryCount) {
          return returnToRecovery('history_changed');
        }
        const previous = (this as any)._recoveryConfirmedState as ScrobbleState | null | undefined;
        const changed = compare && !sameSavedValue(previous ?? null, state);
        (this as any)._recoveryConfirmedState = compare && !changed ? null : state;
        this.hasResumableState = !!state;
        this.savedProgress = state ? {
          succeeded: state.originalSucceededCount ?? state.completedIndices.length,
          total: state.originalTotalTracks || state.totalTracks,
        } : null;
        await this.$nextTick();
        if (this.sendingBlocked || (this as any)._unmounted) { return 'blocked'; }
        if (!accountMatches()) { return returnToRecovery('account_changed'); }
        return changed ? 'changed' : 'ready';
      } catch (e) {
        this.errorMessage = "Couldn't check saved progress in this browser. Please try again.";
        this.errorDetails = '';
        this.showError = true;
        return 'blocked';
      }
    },
    /**
     * The confirm dialog's answer. `server`: hand the selection to the
     * background service, signed in here or not; the worker's own sign-in
     * names the user when this browser doesn't know them.
     */
    async onSelectionComplete(path: 'tab' | 'server' = 'tab') {
      const api = this.$store.state.lfmApi as LastFm;
      if (path === 'server') {
        const state = await this.saveSelectionBeforeLeaving();
        if (!state) {
          return;
        }
        const list = uploadListFromState(state, Math.floor(Date.now() / 1000));
        this.pendingState = state;
        this.pendingSnapshot = null;
        this.pendingEntryPoint = 'confirm';
        this.backgroundRemaining = state.tracks.length;
        this.backgroundAnyReTagged = list.some((t) => t.reTagged);
        this.backgroundAllReTagged = list.every((t) => t.reTagged);
        // Saved, not on offer: on failure the resume prompt offers it again.
        this.hasResumableState = false;
        if (!await this.startBackgroundHandoff()) {
          /*
            Still here, so the saved selection is the user's to carry on with.
            Offered again, so the next press of Scrobble asks about it (resume,
            or start over and choose again) instead of refusing to replace what
            it takes for someone else's saved progress (#102).
          */
          await this.exposeSavedStateUnlessStale(
            'handoff_not_started',
            !!background.getOwnershipUnresolved() || !!background.queueOwner(),
          );
        }
        return;
      }
      /*
        Nothing to send with yet, so sign in first. The selection is saved as
        ordinary progress (nothing sent) because nothing in memory survives
        the trip to Last.fm; `continueSignInIntent` restores it afterwards. An
        abandoned sign-in leaves it as saved progress for next time.
      */
      if (!api.isAuthenticated()) {
        const state = await this.saveSelectionBeforeLeaving(this.$store.state.deferredDuplicateCheck as boolean);
        if (state) {
          startSignIn(api, {
            kind: 'send',
            importId: state.importId || '',
            checkDuplicates: this.$store.state.deferredDuplicateCheck as boolean,
          });
        }
        return;
      }
      // The user chose to start over, so the saved progress is no longer on
      // offer; this run's first save replaces it, but nothing saved later (#218).
      const checked = await this.slotForNewRun();
      if (!checked) {
        return;
      }
      this.hasResumableState = false;
      this.setRunSlot(checked.slot);
      this.currentStep = 4;
    },
    async resumeFromSaved() {
      /*
        Checked here as well as in the template. The alert is one route to
        this; a resumed session also arrives from the ownership listener and
        from the import-file path, and a hidden button is not a guarantee that
        the method cannot run. This is the action that begins sending, so it
        carries its own refusal rather than trusting the view.
      */
      if (this.authorityPending || this.authorityUnknown || this.ownershipBlocked) {
        this.backgroundNotice = background.isBetaOptedIn()
          ? 'One moment, still checking our server.'
          : 'One moment, still getting ready.';
        return;
      }
      try {
        const state = await this.stateManager.loadState();
        if (!state) { return; }
        /*
          A selection saved before a sign-in that never carried it on (#184):
          the duplicate check it was promised runs now, signed in as its user,
          with the same compare-and-set writes as on the way back from
          Last.fm. Signed out, `restoreFromState` refuses and the flag waits.
        */
        const api = this.$store.state.lfmApi as LastFm;
        const canCheck = api.isAuthenticated()
          && (!state.userName || !api.getUserName() || state.userName === api.getUserName());
        if (state.duplicatesPending && canCheck && !state.importId) {
          this.errorMessage = 'Could not safely check this selection for duplicates. Please select your tracks again.';
          this.errorDetails = '';
          this.showError = true;
          return;
        }
        const ready = state.duplicatesPending && canCheck && isUnsentSelection(state, state.importId || '')
          ? await this.dropQueuedDuplicates(state)
          : state;
        if (ready && !this.authorityPending && !this.authorityUnknown && !this.ownershipBlocked) {
          this.restoreFromState(ready, 'saved');
        }
      } catch (e) {
        trackError('scrobblify.resumeFromSaved', e);
        this.errorMessage = 'Failed to load your saved progress.';
        this.errorDetails = (e as Error).message || String(e);
        this.showError = true;
      }
    },
    importStateFile() {
      (this.$refs.importFileInput as HTMLInputElement).click();
    },
    async onImportFile(event: Event) {
      const input = event.target as HTMLInputElement;
      if (!input.files || input.files.length === 0) { return; }
      const file = input.files[0];
      input.value = '';
      await this.importProgressFile(file, 'file');
    },
    /**
     * Also reachable from the upload step, because the resume banner (and its
     * "Import from file" button) only appears when this browser already has
     * saved state — which a new device or browser never does.
     */
    async importProgressFile(file: File, source: string) {
      try {
        const state = await this.stateManager.importFromFile(file);
        if (!(await this.importedQueueMaySend(state))) {
          return;
        }
        if (await this.askAboutProgressFile(state, source)) {
          return;
        }
        this.restoreFromState(state, source);
      } catch (e) {
        if (e instanceof NotAProgressFileError) {
          // The user picked the wrong file; that's not an app error. Recorded
          // alongside the ZIP-level equivalent so both show up in one place.
          trackEvent('upload_no_matching_files', { detected: e.detected, file_type: 'json', source });
          this.errorMessage = e.message;
          this.errorDetails = '';
          this.showError = true;
          return;
        }
        if (e instanceof ProgressFileUnreadableError) {
          // The file's own problem, not a wrong-file mistake and not an app
          // bug. Reported under its own contexts so these don't bury real
          // import failures, and without the JSON.parse message, which quotes
          // the file's content.
          trackError(`scrobblify.onImportFile.${e.problem === 'read' ? 'unreadable' : 'damaged'}`, new Error(e.trackingMessage), { source });
          this.errorMessage = e.message;
          this.errorDetails = e.detail;
          this.showError = true;
          return;
        }
        trackError('scrobblify.onImportFile', e);
        this.errorMessage = 'The selected file is not a valid Scrobblify progress file.';
        this.errorDetails = (e as Error).message || String(e);
        this.showError = true;
      }
    },
    /**
     * Opens the conflict dialog if importing `state` would replace newer saved
     * progress, other saved progress, or re-run a finished import (#124).
     * Returns whether it did; the dialog's buttons then carry on.
     */
    async askAboutProgressFile(state: ScrobbleState, source: string): Promise<boolean> {
      let saved: ScrobbleState | null = null;
      let missing: SavedProgressMarker | null = null;
      try {
        const read = await this.stateManager.loadStateOrMissing();
        saved = this.hasResumableState ? read.state : null;
        missing = read.missing;
      } catch {
        // Unreadable saved state is nothing to protect.
      }
      let reason: ConflictReason | null = saved ? savedProgressConflict(saved, state) : null;
      /*
        The browser dropped saved progress it had (#183). Only newer progress
        for this same import is worth a word then: anything else is gone
        already, so the file replaces nothing more.
      */
      let markerOnly = !!missing && missingProgressIsNewer(missing, state);
      if (markerOnly) {
        reason = 'saved_newer';
      }
      let completedAt = '';
      // Saved progress for this same import means it was started again since
      // it finished, so only a different (or no) saved import is checked.
      if (!saved || !isSameImport(saved, state)) {
        const completed = findCompletedImport(state);
        if (completed) {
          reason = 'completed';
          completedAt = completed.completedAt;
          markerOnly = false;
        }
      }
      if (!reason) {
        return false;
      }
      let savedCount: ProgressCount | null = saved ? progressOf(saved) : null;
      if (markerOnly && missing) {
        savedCount = { succeeded: missing.originalSucceededCount, total: missing.originalTotalTracks };
      }
      this.fileConflict = markRaw({
        reason,
        state,
        source,
        file: progressOf(state),
        saved: savedCount,
        completedAt,
        markerOnly,
      });
      trackEvent('progress_file_conflict_shown', this.fileConflictProps());
      return true;
    },
    fileConflictProps() {
      const c = this.fileConflict as FileConflict;
      return {
        reason: c.reason,
        source: c.source,
        file_succeeded: c.file.succeeded,
        file_total_tracks: c.file.total,
        saved_succeeded: c.saved ? c.saved.succeeded : null,
        saved_total_tracks: c.saved ? c.saved.total : null,
        saved_missing: c.markerOnly,
      };
    },
    resolveFileConflict(choice: 'use_file' | 'keep_saved' | 'cancel') {
      const conflict = this.fileConflict;
      if (!conflict) { return; }
      trackEvent('progress_file_conflict_choice', { ...this.fileConflictProps(), choice });
      this.fileConflict = null;
      if (choice === 'use_file') {
        this.restoreFromState(conflict.state, conflict.source);
      } else if (choice === 'keep_saved') {
        this.resumeFromSaved();
      }
    },
    /**
     * The authority check for a progress *file*.
     *
     * `enforceServerAuthority` asks about the queue saved in this browser, but
     * an imported file carries its own identity and bypasses that entirely. A
     * file exported before a handover, then imported on another device, is a
     * stale copy of a queue the worker has been sending — resuming it sends
     * everything again.
     *
     * Same rule as the page-load check: a handed-over queue is refused, and
     * an unanswered question refuses only a browser with a reason to worry.
     */
    async importedQueueMaySend(state: ScrobbleState): Promise<boolean> {
      if (!background.isBackgroundConfigured() || !state.importId) {
        return true;
      }
      const fallThrough = this.mayScrobbleWithoutAuthority();
      const handedOver = await this.queueWasHandedOver(
        state.importId,
        fallThrough ? background.FALLTHROUGH_TIMEOUT_MS : undefined,
      );
      if (handedOver === false || (handedOver === null && fallThrough)) {
        return true;
      }
      trackEvent('background_authority_check', {
        result: handedOver ? 'imported_file_handed_over' : 'imported_file_unknown',
      });
      this.errorMessage = handedOver
        ? 'This progress file is for an import that was handed over to the background service. Resuming it here would send tracks the server has already sent. Check on it, or bring it back, from the browser you handed it over from.'
        : "Can't reach the background service to check whether this import is already running there. Try again in a moment.";
      this.errorDetails = '';
      this.showError = true;
      return false;
    },
    restoreFromState(state: ScrobbleState, source: string) {
      const api = this.$store.state.lfmApi as LastFm;
      // A session key can be missing while the username is still stored:
      // `clearSessionKey()` keeps it after Last.fm rejects a key. Resuming then
      // sent every track unsigned, and the failures were saved as completed.
      // Nothing is written here, so the saved state survives the sign-in
      // redirect; the sign-in banner below carries the user on from here.
      if (!api.isAuthenticated()) {
        trackEvent('session_resume_blocked', { source, reason: 'not_authenticated' });
        // Only the saved-state resume survives the redirect; a file has to be
        // chosen again.
        this.resumeSignInMessage = source === 'saved'
          ? 'Sign in to Last.fm first, then choose Resume.'
          : 'Sign in to Last.fm first, then import your progress file again.';
        this.resumeSignInIntent = source === 'saved' ? 'resume' : 'reconnect';
        return;
      }
      if (state.userName && api.getUserName() && api.getUserName() !== state.userName) {
        this.errorMessage = `This saved state is for Last.fm user "${state.userName}" but you are logged in as "${api.getUserName()}". Please log in as the correct user.`;
        this.showError = true;
        return;
      }
      // A selection coming back from sign-in is not a resume, so it stays out
      // of the resume funnel.
      if (source === 'sign_in') {
        trackEvent('selection_resumed_after_sign_in', {
          track_count: state.totalTracks,
          duplicates_skipped: this.skippedDuplicates,
        });
      } else {
        trackEvent('session_resumed', this.resumeProps(state, source));
      }

      this.restoreRateLimitWindow(state, api.getUserName() || state.userName || null);
      this.$store.commit('setReTagCursorSec', state.lastReTagTimestampSec || 0);
      this.$store.commit('setPendingVerification', StateManager.deserializePending(state.pendingVerification));
      this.$store.commit('setReTagReservedRange', {
        floorSec: state.reTagFloorSec || 0,
        ceilingSec: state.reTagCeilingSec || 0,
      });
      this.$store.commit('setReTagBlocked', state.reTagBlockedUntilSec || 0);
      /*
        Restored *before* the queue, so the first track of the resumed run is
        retried with the second it may already have been sent under. Absent for
        every state saved while nothing was in flight, which is almost all of
        them.
      */
      this.$store.commit('setPendingReTagSec', state.pendingReTagTimestampSec || 0);
      /*
        Carried, never re-minted. A fresh id here would describe the same
        tracks under a name the server has never seen, so a queue that *was*
        handed over would come back looking untouched — which is precisely the
        answer that lets a browser replay everything the worker already sent.
        Files written before identity existed have none, and that is left empty
        rather than filled in: "unknown" is a weaker claim than a wrong one.
      */
      this.$store.commit('setImportId', state.importId || '');

      // Restore remaining (not yet completed) tracks to store
      const allScrobbles = StateManager.deserializeScrobbles(state.tracks);
      const completedSet = new Set(state.completedIndices);
      const failedSet = new Set(state.failedIndices);
      const remaining = allScrobbles.filter((_, i) => !completedSet.has(i) && !failedSet.has(i));

      this.$store.commit('setSelectedScrobbles', remaining);
      // The scrobble step only ever sees the remaining tracks, so it needs to be
      // told separately that this is a resume — otherwise `scrobble_resumed`
      // can never fire and the resume funnel is invisible. `originalTotalTracks`
      // likewise has to be carried forward, since `remaining.length` shrinks on
      // every resume and would otherwise make completion look better each time.
      this.$store.commit('setResumedScrobbleCount', state.originalSucceededCount ?? completedSet.size);
      /*
        Failures a previous owner recorded are restored before the step mounts,
        because that is the only chance to show them: the tracks they name are
        not in the queue and nothing else remembers them. Merged with the
        lineage, which is the only structure that spans the whole chain of
        owners — `beginHandoff` clears the saved state, so a queue that has been
        handed over twice carries only the most recent job's list on disk.
      */
      const lineageFailures = background.getHandoffLineage();
      const restoredFailures = background.mergeCarriedFailures(
        lineageFailures ? lineageFailures.carriedFailures : [],
        state.failedDetails,
        lineageFailures ? lineageFailures.carriedFailuresDropped : 0,
      );
      this.$store.commit('setCarriedFailures', restoredFailures.failures);
      this.$store.commit('setCarriedFailuresDropped', restoredFailures.dropped);
      this.$store.commit('setOriginalTotalTracks', state.originalTotalTracks || state.totalTracks);
      this.hasResumableState = false;
      this.resumeSignInMessage = '';
      // What this run may replace: what the slot holds now (#218).
      this.beginRunSlot();
      // Skip to scrobble step (step 4)
      this.currentStep = 4;

      // A resume of this size is the clearest signal that the browser is the
      // wrong place to be doing this: the user has already come back at least
      // once and still has weeks of it ahead. A selection back from sign-in
      // is reported apart from resumes.
      this.offerBackgroundForState(state, source === 'sign_in' ? 'sign_in' : 'resume');
    },

    /**
     * Offers background mode for an already-built state, if it qualifies.
     */
    offerBackgroundForState(state: ScrobbleState, entryPoint: string) {
      // Cheap gates first. `uploadListFromState` deserialises and sorts the
      // whole queue, which on a six-figure import is real work to do on the
      // resume path — and pointless when the feature is off or a server job
      // already owns these tracks.
      if (!this.backgroundAvailable || this.backgroundJob) {
        return;
      }
      const list = uploadListFromState(state, Math.floor(Date.now() / 1000));
      const remaining = list.length;
      if (!this.canOfferBackground(remaining)) {
        return;
      }
      // The offer needs a snapshot it can rebuild the state from at accept
      // time. Everything it needs is already in `state`, so reuse it directly
      // rather than reconstructing a ProgressSnapshot that would lose the
      // completed/failed index sets.
      this.pendingSnapshot = null;
      this.pendingState = state;
      this.pendingEntryPoint = entryPoint;
      this.backgroundRemaining = remaining;
      this.backgroundAnyReTagged = list.some((t) => t.reTagged);
      this.backgroundAllReTagged = list.every((t) => t.reTagged);
      this.showBackgroundOffer = true;
      trackEvent('background_offer_shown', {
        entry_point: entryPoint,
        track_count: remaining,
        offer_source: background.backgroundOfferSource(),
      });
    },

    /**
     * Rate-limit budget is a property of the Last.fm *account*, not of a page
     * load, so a restored session must restore it too. Files written before
     * this existed only carry counts, which are converted to a (pessimistic)
     * rolling window.
     */
    restoreRateLimitWindow(state: ScrobbleState, userName: string | null) {
      try {
        const tracker = new RateLimitTracker(userName);
        if (Array.isArray(state.sendTimestamps) && state.sendTimestamps.length > 0) {
          tracker.setSendTimestamps(state.sendTimestamps);
        } else if (state.burstCount || state.dailyCount) {
          const savedAtMs = state.savedAt ? new Date(state.savedAt).getTime() : Date.now();
          tracker.seedFromLegacyCounts(state.burstCount, state.dailyCount, savedAtMs);
        }
      } catch (e) {
        // A missing/corrupt rate-limit record must never block a restore; the
        // tracker simply starts from an empty window.
      }
    },
    /**
     * The resume banner's Discard. Reported, with what it discarded, because
     * without it a user deleting their progress looked exactly like the
     * browser losing it (#183).
     */
    async clearSavedState() {
      try {
        const discarded: { state: ScrobbleState | null } = { state: null };
        const { removed } = await this.persist(() => this.stateManager.clearStateIfMatching((saved) => {
          discarded.state = saved;
          return !!saved;
        }));
        if (removed && discarded.state) {
          const count = progressOf(discarded.state);
          trackEvent('saved_progress_discarded', {
            saved_total_succeeded: count.succeeded,
            saved_original_total_tracks: count.total,
          });
        }
      } catch (e) {
        // Not critical — continue anyway
      }
      this.hasResumableState = false;
    },
    /**
     * Run a write to the saved session after every write queued before it.
     * Checkpoints make writes frequent, and each opens its own IndexedDB
     * connection, so without this a checkpoint issued just before completion
     * could land *after* the completion's clear and resurrect a finished
     * import as a resumable one.
     */
    persist<T>(write: () => Promise<T>): Promise<T> {
      const self = this as any;
      const previous: Promise<unknown> = self._persistQueue || Promise.resolve();
      const next = previous.catch(() => undefined).then(write);
      self._persistQueue = next;
      return next;
    },
    /*
      A run never writes over, or deletes, progress it didn't start with
      (#218). The slot is shared by every tab, and `persist` only orders this
      page's own writes: a run confirmed here with nothing saved used to
      overwrite (checkpoint, stop) or delete (completion) another import a
      sibling tab saved meanwhile.

      So when a run starts (`slotForNewRun` as a selection is confirmed,
      `restoreFromState` for a resume), the slot's content is what it may
      replace: the user agreed to that (Start over, a progress file over other
      progress) or it is the run's own queue. Every run save is then a compare-and-set that writes only over an
      empty slot, the same import, or exactly that save, and the run's own
      last write after that. Anything else is left alone and the save fails,
      which the scrobble step shows (`.save-failed`) with the progress file as
      the way out. Counts never decide it, so blind mode's assumed plays
      (#224) change nothing here.
    */
    beginRunSlot() {
      const self = this as any;
      self._runSlot = undefined;
      self._runSlotReady = this.stateManager.loadState().then(
        (saved) => { self._runSlot = saved ? savedFingerprint(saved) : null; },
        () => { self._runSlot = null; },
      );
    },
    /** `beginRunSlot` for a slot already read. */
    setRunSlot(slot: ScrobbleState | null) {
      const self = this as any;
      self._runSlot = slot ? savedFingerprint(slot) : null;
      self._runSlotReady = Promise.resolve();
    },
    /** Whether this run may replace or delete `saved` (see `beginRunSlot`). Synchronous. */
    runMayReplace(saved: ScrobbleState | null, importId: string): boolean {
      if (!saved) {
        return true;
      }
      if (importId && (saved.importId || '') === importId) {
        return true;
      }
      const slot = (this as any)._runSlot as string | null | undefined;
      return !!slot && savedFingerprint(saved) === slot;
    },
    /** A run's save: refused with `SavedSlotTakenError` over another import (#218). */
    async saveRunState(state: ScrobbleState): Promise<void> {
      const self = this as any;
      await self._runSlotReady;
      const wrote = await this.persist(async () => {
        const put = await this.stateManager.saveStateIfMatching(
          (saved) => this.runMayReplace(saved, state.importId || ''),
          state,
        );
        if (put) {
          self._runSlot = savedFingerprint(state);
        }
        return put;
      });
      if (!wrote) {
        throw new SavedSlotTakenError();
      }
    },
    async onScrobbleComplete() {
      try {
        // Only this run's own saved progress (#218).
        const importId = (this.$store.state.importId as string) || '';
        await (this as any)._runSlotReady;
        await this.persist(() => this.stateManager.clearStateIfMatching(
          (saved) => !!saved && this.runMayReplace(saved, importId),
        ));
      } catch (e) {
        // Not critical — continue anyway
      }
      // Clearing the saved state forgets the import entirely, so an old
      // progress file for it would otherwise import as if nothing were sent.
      recordCompletedImport({
        importId: (this.$store.state.importId as string) || '',
        originalTotalTracks: (this.$store.state.originalTotalTracks as number)
          || (this.$store.state.selectedScrobbles as Scrobble[]).length,
        userName: (this.$store.state.lfmApi as LastFm).getUserName() || '',
        completedAt: new Date().toISOString(),
      });
      this.$store.commit('setResumedScrobbleCount', 0);
      /*
        `carriedFailures` is deliberately *not* cleared here. Completion is
        exactly when the user reviews what happened, and these name tracks the
        worker wrote off that exist nowhere else — clearing them here made the
        list vanish at the only moment it was wanted. A genuinely new import
        clears it instead (`SelectStep`).
      */
      this.hasRemainingTracks = false;
      this.currentStep = 5;
    },
    buildState(info: ProgressSnapshot): ScrobbleState {
      const tracks = this.$store.state.selectedScrobbles as Scrobble[];
      const completedIndices: number[] = [];
      const failedIndices: number[] = [];
      for (let i = 0; i < info.scrobbledTracks; i++) {
        completedIndices.push(i);
      }
      /*
        Whose queue this is. A selection made signed out belongs to whoever
        signs in for it, not to a username `clearSessionKey()` left behind, so
        it is stamped with none (a later sign-in as someone else would
        otherwise be refused as the wrong user). A queue on Send or later was
        reached signed in, so it keeps its name even after a rejected key
        cleared the session, as the saves after `session_invalid` do.
        `enforceServerAuthority` loses nothing: it reads the stored username
        before falling back to the saved one, and that is the same leftover.
      */
      const api = this.$store.state.lfmApi as LastFm;
      const userName = api.isAuthenticated() || this.currentStep >= 4 ? api.getUserName() || '' : '';

      return {
        userName,
        totalTracks: tracks.length,
        completedIndices,
        failedIndices,
        tracks: StateManager.serializeScrobbles(tracks),
        originalTotalTracks: info.originalTotalTracks || tracks.length,
        originalSucceededCount: info.originalSucceededCount,
        pendingVerification: StateManager.serializePending(info.pendingVerification || []),
        sendTimestamps: info.sendTimestamps || [],
        lastReTagTimestampSec: info.lastReTagTimestampSec || 0,
        /*
          Carried untouched. These name tracks that are no longer in the queue,
          so nothing here can reconstruct them — dropping them on the first
          save after a take-back would lose the only record of what the worker
          wrote off.
        */
        ...((this.$store.state.carriedFailures as any[]).length > 0
          ? { failedDetails: this.$store.state.carriedFailures as any[] }
          : {}),
        /*
          Carried through every save so a reserved range survives pause/resume
          cycles. Losing it would silently return the allocator to the shared
          six-hour window and reintroduce the overlap with the server's range.
        */
        ...((this.$store.state.reTagFloorSec as number)
          ? {
            reTagFloorSec: this.$store.state.reTagFloorSec as number,
            reTagCeilingSec: this.$store.state.reTagCeilingSec as number,
          }
          : {}),
        // Carried for the same reason, and more urgently: dropping this one
        // does not merely widen the search, it re-enables re-tagging that was
        // established to be unsafe.
        ...((this.$store.state.reTagBlockedUntilSec as number)
          ? { reTagBlockedUntilSec: this.$store.state.reTagBlockedUntilSec as number }
          : {}),
        /*
          The in-flight synthetic second, when there is one. Taken from the
          snapshot rather than the store because it belongs to a specific
          track — the one now at the head of the remaining queue — and the
          snapshot is what fixes which track that is.
        */
        ...(info.pendingReTagTimestampSec
          ? { pendingReTagTimestampSec: info.pendingReTagTimestampSec }
          : {}),
        /*
          The queue's identity, when it has one. Written unconditionally-ish
          rather than only for background users: it is what lets a *later*
          session ask whether this selection was ever handed over, and by then
          the local marker that would have said so may well be gone.
        */
        ...((this.$store.state.importId as string)
          ? { importId: this.$store.state.importId as string }
          : {}),
        burstCount: info.burstCount,
        dailyCount: info.dailyCount,
        dailyCountDate: new Date().toISOString().split('T')[0],
        savedAt: new Date().toISOString(),
      };
    },
    saveProps(info: ProgressSnapshot, automatic: boolean) {
      const originalTotal = info.originalTotalTracks
        || (this.$store.state.selectedScrobbles as Scrobble[]).length;
      return {
        automatic,
        scrobbled_tracks: info.scrobbledTracks,
        total_tracks: (this.$store.state.selectedScrobbles as Scrobble[]).length,
        original_total_tracks: originalTotal,
        total_succeeded: info.originalSucceededCount,
        completion_pct: originalTotal
          ? Math.round((1000 * info.originalSucceededCount) / originalTotal) / 10
          : 0,
      };
    },
    /**
     * Silent save used when the scrobble step gives up (rate limited or daily
     * limit reached). No file download and no navigation: the user stays on the
     * explanation and can simply close the tab and come back.
     */
    async onAutoSave(info: ProgressSnapshot) {
      try {
        const state = this.buildState(info);
        await this.saveRunState(state);
        trackEvent('session_saved', this.saveProps(info, true));
      } catch (e) {
        trackError('scrobblify.onAutoSave', e);
        /*
          Reported *and* rethrown. Callers that merely want a best-effort save
          catch it and carry on, but the halt path awaits this to decide
          whether the queue on disk is safe for a sibling to upload — and a
          rejection that has been swallowed here is indistinguishable from a
          write that landed. That is precisely the confusion that lets a freeze
          read stale progress and hand already-sent tracks to the worker.
        */
        throw e;
      }
    },
    /**
     * Durable save that refuses to move progress backwards.
     *
     * Used by halts, where several tabs persist within milliseconds of each
     * other and a plain `put` would let the slowest one erase the furthest
     * progress. See `StateManager.saveStateIfAhead`.
     */
    async onAutoSaveIfAhead(info: ProgressSnapshot) {
      try {
        await this.stateManager.saveStateIfAhead(this.buildState(info));
        trackEvent('session_saved', this.saveProps(info, true));
      } catch (e) {
        trackError('scrobblify.onAutoSaveIfAhead', e);
        throw e;
      }
    },
    /**
     * The `auto-save` *event* handler.
     *
     * An emit gives the child nothing to await, so it cannot act on a failure
     * and a rejection here would only surface as an unhandled one. The props
     * above are the channel that carries failure; this stays best-effort.
     */
    onAutoSaveBestEffort(info: ProgressSnapshot) {
      this.onAutoSave(info).catch(() => { /* already reported by onAutoSave */ });
    },

    /**
     * Periodic mid-run save, so closing the tab costs at most a few tracks
     * instead of everything since the last stop. Deliberately silent: it runs
     * every few dozen tracks, so it reports neither `session_saved` nor more
     * than one error per page load. It does reject, so the scrobble step can
     * tell the user the run is not being saved.
     */
    async onCheckpoint(info: ProgressSnapshot) {
      try {
        // Built before the first await, so it captures the queue as it is now.
        const state = this.buildState(info);
        await this.saveRunState(state);
      } catch (e) {
        const self = this as any;
        if (!self._checkpointErrorReported) {
          self._checkpointErrorReported = true;
          trackError('scrobblify.onCheckpoint', e);
        }
        throw e;
      }
    },
    async onSaveAndExit(info: ProgressSnapshot) {
      const state = this.buildState(info);

      /*
        The browser save and the download are attempted independently. The file
        is the only way out for a browser that can't store anything, so a failed
        save must not also cost the user the download.
      */
      let saveError: unknown = null;
      try {
        await this.saveRunState(state);
      } catch (e) {
        saveError = e;
        trackError('scrobblify.onSaveAndExit', e);
      }
      try {
        this.stateManager.exportToFile(state);
      } catch (e) {
        trackError('scrobblify.onSaveAndExit', e, { stage: 'export' });
        this.errorMessage = 'Failed to save your scrobbling progress. You can try the "Save Progress" button again.';
        this.errorDetails = (e as Error).message || String(e);
        this.showError = true;
        return;
      }
      trackEvent('session_saved', { ...this.saveProps(info, false), saved_in_browser: !saveError });
      if (saveError) {
        // Not the "come back later" screen: coming back here would find nothing.
        this.errorMessage = 'Scrobblify couldn\'t save your progress in this browser, so it has been downloaded as a file instead. To carry on later, open Scrobblify and drop that file on the upload page.';
        this.errorDetails = (saveError as Error).message || String(saveError);
        this.showError = true;
        return;
      }
      this.hasRemainingTracks = true;
      this.currentStep = 5;
    },
    /** "Download progress file" on a stopped run: a fresh file, without leaving. */
    onDownloadProgress(info: ProgressSnapshot) {
      try {
        this.stateManager.exportToFile(this.buildState(info));
        trackEvent('progress_file_downloaded', this.saveProps(info, false));
      } catch (e) {
        trackError('scrobblify.onDownloadProgress', e);
        this.errorMessage = 'Failed to download your progress file.';
        this.errorDetails = (e as Error).message || String(e);
        this.showError = true;
      }
    },
  },
});
</script>
