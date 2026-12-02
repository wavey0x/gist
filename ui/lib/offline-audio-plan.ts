// Decides which recordings the offline library keeps and when a recording may
// be fetched again. Both are settled before any MP3 is requested, so a sync
// never downloads a recording only to discard it.

export type AudioCandidate = {
  key: string;
  // The size the manifest reports, known before the recording is fetched.
  byteSize: number;
};

export type AudioAttempt = {
  identity: string;
  count: number;
  lastAt: number;
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// The wait before fetching the same recording again, by fetches so far.
export const AUDIO_RETRY_DELAYS_MS = [
  30 * MINUTE,
  6 * HOUR,
  24 * HOUR,
  7 * 24 * HOUR
];

// Keeps the longest run from the top of the list that fits. Candidates arrive
// in the manifest's order, newest first, so the oldest recordings are the ones
// left out. Stopping at the first recording that does not fit, instead of
// filling the gap with smaller ones, means a shrinking budget only ever
// removes recordings from the end. The saved set depends on that order and the
// budget alone, never on what happens to be cached, so an unchanged library is
// left untouched.
export function planSavedAudio<T extends AudioCandidate>(
  candidates: T[],
  byteBudget: number
) {
  let used = 0;
  let kept = 0;
  while (
    kept < candidates.length &&
    used + candidates[kept].byteSize <= byteBudget
  ) {
    used += candidates[kept].byteSize;
    kept += 1;
  }
  return { keep: candidates.slice(0, kept), leftOut: candidates.slice(kept) };
}

export function audioAttemptAllowed(
  attempt: AudioAttempt | undefined,
  identity: string,
  now: number
) {
  if (!attempt || attempt.identity !== identity || attempt.count < 1) {
    return true;
  }
  const delay =
    AUDIO_RETRY_DELAYS_MS[
      Math.min(attempt.count, AUDIO_RETRY_DELAYS_MS.length) - 1
    ];
  // A clock that moved backwards must not block a recording forever.
  return now < attempt.lastAt || now - attempt.lastAt >= delay;
}

// The count starts over for a different recording, and after a quiet spell
// longer than any wait, so occasional refetches months apart do not add up.
export function nextAudioAttempt(
  attempt: AudioAttempt | undefined,
  identity: string,
  now: number
): AudioAttempt {
  const quietFor = attempt ? now - attempt.lastAt : 0;
  const continues =
    attempt?.identity === identity &&
    quietFor >= 0 &&
    quietFor < 2 * AUDIO_RETRY_DELAYS_MS[AUDIO_RETRY_DELAYS_MS.length - 1];
  return {
    identity,
    count: continues ? attempt.count + 1 : 1,
    lastAt: now
  };
}
