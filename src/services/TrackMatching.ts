import StringSimilarity from 'string-similarity';

export const TRACK_MATCH_THRESHOLD = 0.9;

export function trackSimilarity(a: string, b: string): number {
  return StringSimilarity.compareTwoStrings(a.toLowerCase(), b.toLowerCase());
}

export function sameTrack(
  artistA: string,
  trackA: string,
  artistB: string,
  trackB: string,
): boolean {
  return artistA.toLowerCase() === artistB.toLowerCase()
    && trackSimilarity(trackA, trackB) > TRACK_MATCH_THRESHOLD;
}
