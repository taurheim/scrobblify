import Scrobble from '@/models/Scrobble';
import { LibraryTrackCount } from '@/models/LibraryTrackCount';
import SpotifyListen from '@/models/SpotifyListen';
import { sameTrack, trackSimilarity, TRACK_MATCH_THRESHOLD } from '@/services/TrackMatching';

interface ExportGroup {
  artist: string;
  track: string;
  listens: Array<{ index: number; listen: SpotifyListen }>;
  capacity: number;
  matched: number;
}

interface CountPool {
  artist: string;
  track: string;
  normalized: string;
  order: number;
  remaining: number;
  assignments: Map<ExportGroup, number>;
}

interface ArtistCatalog {
  pools: CountPool[];
  exact: Map<string, CountPool[]>;
  bigrams: Map<string, Array<{ pool: CountPool; count: number }>> | null;
}

function normalizedTitle(title: string): string {
  return title.toLowerCase().replace(/\s+/g, '');
}

function countBigrams(title: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index < title.length - 1; index++) {
    const bigram = title.substring(index, index + 2);
    counts.set(bigram, (counts.get(bigram) || 0) + 1);
  }
  return counts;
}

/**
 * Assigns a library count to a group, moving earlier assignments when that
 * lets another matching group use a count it could not otherwise reach.
 */
function allocate(
  group: ExportGroup,
  exactCandidates: CountPool[],
  candidatesFor: (candidateGroup: ExportGroup) => CountPool[],
): void {
  for (const pool of exactCandidates) {
    const amount = Math.min(group.capacity - group.matched, pool.remaining);
    if (amount > 0) {
      pool.assignments.set(group, (pool.assignments.get(group) || 0) + amount);
      pool.remaining -= amount;
      // eslint-disable-next-line no-param-reassign
      group.matched += amount;
    }
  }
  while (group.matched < group.capacity) {
    const queue = [group];
    const parents = new Map<ExportGroup, { group: ExportGroup; pool: CountPool }>();
    const seenGroups = new Set<ExportGroup>(queue);
    const seenPools = new Set<CountPool>();
    let endGroup: ExportGroup | null = null;
    let endPool: CountPool | null = null;

    for (let index = 0; index < queue.length && !endPool; index++) {
      const current = queue[index];
      for (const pool of candidatesFor(current)) {
        if (seenPools.has(pool)) { continue; }
        seenPools.add(pool);
        if (pool.remaining > 0) {
          endGroup = current;
          endPool = pool;
          break;
        }
        pool.assignments.forEach((amount, donor) => {
          if (amount > 0 && !seenGroups.has(donor)) {
            seenGroups.add(donor);
            parents.set(donor, { group: current, pool });
            queue.push(donor);
          }
        });
      }
    }

    if (!endGroup || !endPool) { return; }
    let amount = Math.min(group.capacity - group.matched, endPool.remaining);
    let cursor = endGroup;
    while (cursor !== group) {
      const parent = parents.get(cursor);
      if (!parent) { throw new Error('Invalid recovery match allocation.'); }
      amount = Math.min(amount, parent.pool.assignments.get(cursor) || 0);
      cursor = parent.group;
    }

    cursor = endGroup;
    let pool = endPool;
    for (;;) {
      pool.assignments.set(cursor, (pool.assignments.get(cursor) || 0) + amount);
      pool.remaining -= amount;
      cursor.matched += amount;
      if (cursor === group) { break; }
      const parent = parents.get(cursor);
      if (!parent) { throw new Error('Invalid recovery match allocation.'); }
      parent.pool.assignments.set(cursor, (parent.pool.assignments.get(cursor) || 0) - amount);
      parent.pool.remaining += amount;
      cursor.matched -= amount;
      cursor = parent.group;
      pool = parent.pool;
    }
  }
}

/**
 * Selects export plays not represented by all-time track counts. Exact recent
 * matches reserve their counts first; all other plays use the remaining counts.
 */
export default function findMissingPlays(
  listens: SpotifyListen[],
  libraryCounts: LibraryTrackCount[],
  recentMatches: Scrobble[],
): SpotifyListen[] {
  const groups = new Map<string, ExportGroup>();
  const reservations = new Map<string, ExportGroup>();
  const poolsByArtist = new Map<string, ArtistCatalog>();
  const candidatesByGroup = new Map<ExportGroup, CountPool[]>();

  const getGroup = (collection: Map<string, ExportGroup>, artist: string, track: string): ExportGroup => {
    const key = `${artist.toLowerCase()}\u0000${track.toLowerCase()}`;
    let group = collection.get(key);
    if (!group) {
      group = {
        artist, track, listens: [], capacity: 0, matched: 0,
      };
      collection.set(key, group);
    }
    return group;
  };

  listens.forEach((listen, index) => {
    const group = getGroup(groups, listen.artistName, listen.trackName);
    group.listens.push({ index, listen });
    group.capacity++;
  });
  recentMatches.forEach((match) => {
    getGroup(reservations, match.artist, match.track).capacity++;
  });
  libraryCounts.forEach((count, order) => {
    const artist = count.artist.toLowerCase();
    let catalog = poolsByArtist.get(artist);
    if (!catalog) {
      catalog = { pools: [], exact: new Map(), bigrams: null };
      poolsByArtist.set(artist, catalog);
    }
    const pool: CountPool = {
      artist: count.artist,
      track: count.track,
      normalized: normalizedTitle(count.track),
      order,
      remaining: count.playCount,
      assignments: new Map(),
    };
    catalog.pools.push(pool);
    const exact = catalog.exact.get(pool.normalized) || [];
    exact.push(pool);
    catalog.exact.set(pool.normalized, exact);
  });

  const exactFor = (group: ExportGroup): CountPool[] => {
    const catalog = poolsByArtist.get(group.artist.toLowerCase());
    return catalog?.exact.get(normalizedTitle(group.track)) || [];
  };
  const candidatesFor = (group: ExportGroup): CountPool[] => {
    const cached = candidatesByGroup.get(group);
    if (cached) { return cached; }
    const catalog = poolsByArtist.get(group.artist.toLowerCase());
    const normalized = normalizedTitle(group.track);
    const exact = exactFor(group);
    if (!catalog || normalized.length < 2) {
      candidatesByGroup.set(group, exact);
      return exact;
    }
    let { bigrams } = catalog;
    if (!bigrams) {
      bigrams = new Map();
      catalog.bigrams = bigrams;
      const index = bigrams;
      catalog.pools.forEach((pool) => {
        countBigrams(pool.normalized).forEach((count, bigram) => {
          const matches = index.get(bigram) || [];
          matches.push({ pool, count });
          index.set(bigram, matches);
        });
      });
    }

    // The similarity rule is the Dice coefficient of title bigrams. A pair
    // without enough shared bigrams cannot cross the match threshold.
    const overlap = new Map<CountPool, number>();
    countBigrams(normalized).forEach((count, bigram) => {
      (bigrams.get(bigram) || []).forEach(({ pool, count: poolCount }) => {
        if (pool.normalized === normalized) { return; }
        const groupSize = normalized.length - 1;
        const poolSize = pool.normalized.length - 1;
        if (2 * Math.min(groupSize, poolSize) <= TRACK_MATCH_THRESHOLD * (groupSize + poolSize)) {
          return;
        }
        overlap.set(pool, (overlap.get(pool) || 0) + Math.min(count, poolCount));
      });
    });
    const similar: CountPool[] = [];
    overlap.forEach((intersection, pool) => {
      const score = (2 * intersection) / (normalized.length + pool.normalized.length - 2);
      if (score > TRACK_MATCH_THRESHOLD && sameTrack(group.artist, group.track, pool.artist, pool.track)) {
        similar.push(pool);
      }
    });
    const candidates = [...exact, ...similar]
      .sort((a, b) => trackSimilarity(group.track, b.track) - trackSimilarity(group.track, a.track)
        || a.order - b.order);
    candidatesByGroup.set(group, candidates);
    return candidates;
  };

  reservations.forEach((group) => {
    allocate(group, exactFor(group), candidatesFor);
    if (group.matched !== group.capacity) {
      throw new Error('Last.fm track counts do not include the recent matches.');
    }
  });
  groups.forEach((group) => allocate(group, exactFor(group), candidatesFor));

  const missingIndices = new Set<number>();
  groups.forEach((group) => {
    const missingCount = group.capacity - group.matched;
    if (missingCount === 0) { return; }
    group.listens.sort((a, b) => a.listen.originalListenDate.getTime() - b.listen.originalListenDate.getTime());
    group.listens.slice(-missingCount).forEach((item) => missingIndices.add(item.index));
  });
  return listens.filter((_, index) => missingIndices.has(index));
}
