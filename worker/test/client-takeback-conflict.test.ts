import './stubs/dom';
import { ScrobbleState } from '@/services/StateManager';
import {
  savedFingerprint, takeBackConflict, takeBackOwnershipBlock, takeBackSaveAllowed,
} from '@/services/TakeBackConflict';
import { peekSignInIntent, setSignInIntent } from '@/services/SignInIntent';

// SignInIntent keeps its intent in sessionStorage, which the DOM stub doesn't provide.
const session = new Map<string, string>();
(globalThis as any).sessionStorage = {
  getItem: (k: string) => (session.has(k) ? session.get(k) as string : null),
  setItem: (k: string, v: string) => { session.set(k, String(v)); },
  removeItem: (k: string) => { session.delete(k); },
};

/*
  #217: "Scrobble the rest locally" replaced this browser's saved progress for
  another import without asking, and could clear another handover's records.
*/
let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

const saved = (extra: Partial<ScrobbleState> = {}): ScrobbleState => ({
  totalTracks: 5,
  completedIndices: [0, 1],
  failedIndices: [],
  tracks: [],
  originalTotalTracks: 5,
  originalSucceededCount: 2,
  importId: 'import-b',
  savedAt: '2026-11-29T10:00:00.000Z',
  ...extra,
} as unknown as ScrobbleState);
const ctx = {
  jobId: 'job-a',
  handedOverImportId: null as string | null,
  staleSnapshotJobId: null as string | null,
  staleSnapshotImportId: null as string | null,
};

async function main() {
  console.log('\n-- what a take-back may replace without asking --');
  check('nothing saved: nothing to ask', takeBackConflict(null, ctx) === null);
  const conflict = takeBackConflict(saved(), ctx);
  check('another import\'s progress is a conflict, with its counts',
    !!conflict && conflict.succeeded === 2 && conflict.total === 5
    && conflict.fingerprint === savedFingerprint(saved()), conflict);
  check('a copy of this job\'s own handed-over queue is not',
    takeBackConflict(saved(), { ...ctx, handedOverImportId: 'import-b' }) === null);
  check('nor a snapshot already condemned for this job',
    takeBackConflict(saved(), { ...ctx, staleSnapshotJobId: 'job-a', staleSnapshotImportId: 'import-b' }) === null);
  check('but another import saved since that snapshot still is',
    takeBackConflict(saved(), { ...ctx, staleSnapshotJobId: 'job-a', staleSnapshotImportId: 'import-x' }) !== null);
  check('and one condemned for another job still is',
    takeBackConflict(saved(), { ...ctx, staleSnapshotJobId: 'job-z', staleSnapshotImportId: 'import-b' }) !== null);
  check('progress saved with no import id is a conflict too',
    takeBackConflict(saved({ importId: undefined }), ctx) !== null);

  console.log('\n-- the consent is for that exact saved progress --');
  const approved = savedFingerprint(saved());
  check('the same save, approved, may be replaced',
    takeBackSaveAllowed(saved(), approved, ctx));
  check('a later save of it (another tab carried on) may not',
    !takeBackSaveAllowed(saved({ savedAt: '2026-11-29T10:05:00.000Z', originalSucceededCount: 3 }), approved, ctx));
  check('nor a different import saved since',
    !takeBackSaveAllowed(saved({ importId: 'import-c' }), approved, ctx));
  check('nor anything at all, without consent', !takeBackSaveAllowed(saved(), null, ctx));
  check('an empty slot may always be filled', takeBackSaveAllowed(null, null, ctx));
  check('as may this job\'s own stale copy',
    takeBackSaveAllowed(saved(), null, { ...ctx, handedOverImportId: 'import-b' }));

  console.log('\n-- another handover\'s records are left alone --');
  check('nothing in flight: go ahead', takeBackOwnershipBlock('job-a', { owner: null, unresolved: null }) === null);
  check('a handover being frozen in some tab blocks it',
    takeBackOwnershipBlock('job-a', { owner: { owner: 'freezing', id: 'h1' }, unresolved: null }) === 'handover_in_progress');
  check('this job\'s own server record doesn\'t',
    takeBackOwnershipBlock('job-a', { owner: { owner: 'server', id: 'job-a' }, unresolved: null }) === null);
  check('an unresolved take-back of another job blocks it',
    takeBackOwnershipBlock('job-a', { owner: null, unresolved: { kind: 'job', id: 'job-z' } }) === 'unresolved_other');
  check('an unresolved handover doesn\'t: it may be this job\'s own, which the take-back settles',
    takeBackOwnershipBlock('job-a', { owner: null, unresolved: { kind: 'handoff', id: 'h2' } }) === null);
  check('an unresolved take-back of this same job doesn\'t',
    takeBackOwnershipBlock('job-a', { owner: null, unresolved: { kind: 'job', id: 'job-a' } }) === null);

  console.log('\n-- the consent travels with the take-back --');
  setSignInIntent({ kind: 'takeBack', jobId: 'job-a', replaces: approved });
  const intent = peekSignInIntent(false);
  check('a take-back intent carries what it may replace',
    !!intent && intent.kind === 'takeBack' && intent.replaces === approved, intent);
  setSignInIntent({ kind: 'takeBack', jobId: 'job-a' });
  const plain = peekSignInIntent(false);
  check('and carries nothing when nothing was agreed',
    !!plain && plain.kind === 'takeBack' && plain.replaces === undefined, plain);

  if (failures > 0) {
    console.log(`\n${failures} FAILURES`);
    process.exit(1);
  }
  console.log('\nALL PASSED');
}

main();
