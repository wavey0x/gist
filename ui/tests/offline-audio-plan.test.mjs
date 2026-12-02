import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIO_RETRY_DELAYS_MS,
  audioAttemptAllowed,
  nextAudioAttempt,
  planSavedAudio
} from "../lib/offline-audio-plan.ts";

const MB = 1024 * 1024;
const recording = (key, megabytes) => ({ key, byteSize: megabytes * MB });
const keys = (candidates) => candidates.map((candidate) => candidate.key);

// One sync: drop what the plan leaves out, fetch what it keeps and lacks.
function sync(saved, manifest, budget) {
  const { keep } = planSavedAudio(manifest, budget);
  const fetched = keys(keep).filter((key) => !saved.has(key));
  return { saved: new Set(keys(keep)), fetched };
}

test("keeps the newest recordings that fit and leaves the rest out", () => {
  const manifest = [recording("e", 20), recording("d", 30), recording("c", 40), recording("b", 10)];
  const { keep, leftOut } = planSavedAudio(manifest, 60 * MB);
  assert.deepEqual(keys(keep), ["e", "d"]);
  // "b" would fit in the gap, but filling gaps lets the set change shape.
  assert.deepEqual(keys(leftOut), ["c", "b"]);
  assert.deepEqual(keys(planSavedAudio(manifest, 0).keep), []);
  assert.deepEqual(keys(planSavedAudio(manifest, -1).keep), []);
  assert.deepEqual(keys(planSavedAudio(manifest, 100 * MB).keep), ["e", "d", "c", "b"]);
});

test("an unchanged library over its budget fetches nothing after the first sync", () => {
  // The incident: ten recordings no longer fit and were fetched on every sync.
  const manifest = Array.from({ length: 30 }, (_, index) =>
    recording(`r${String(index).padStart(2, "0")}`, 5 + (index % 7) * 3)
  );
  const budget = 250 * MB;
  let state = sync(new Set(), manifest, budget);
  assert.ok(state.fetched.length > 0 && state.fetched.length < manifest.length);
  const first = [...state.saved];
  for (let run = 0; run < 10; run++) {
    state = sync(state.saved, manifest, budget);
    assert.deepEqual(state.fetched, []);
    assert.deepEqual([...state.saved], first);
  }
});

test("a smaller budget only removes recordings from the end", () => {
  const manifest = Array.from({ length: 12 }, (_, index) =>
    recording(`r${index}`, 4 + ((index * 5) % 9))
  );
  let previous = keys(planSavedAudio(manifest, 200 * MB).keep);
  for (let budget = 199; budget >= 0; budget--) {
    const kept = keys(planSavedAudio(manifest, budget * MB).keep);
    assert.deepEqual(kept, previous.slice(0, kept.length));
    previous = kept;
  }
});

test("a new recording is fetched once and displaces the oldest", () => {
  const older = [recording("c", 20), recording("b", 20), recording("a", 20)];
  let state = sync(new Set(), older, 60 * MB);
  assert.deepEqual(state.fetched, ["c", "b", "a"]);
  const newer = [recording("d", 20), ...older];
  state = sync(state.saved, newer, 60 * MB);
  assert.deepEqual(state.fetched, ["d"]);
  assert.deepEqual([...state.saved], ["d", "c", "b"]);
  assert.deepEqual(sync(state.saved, newer, 60 * MB).fetched, []);
});

test("a recording is not fetched again until its wait has passed", () => {
  const start = Date.UTC(2026, 11, 1);
  assert.equal(audioAttemptAllowed(undefined, "etag", start), true);
  let attempt = nextAudioAttempt(undefined, "etag", start);
  assert.deepEqual(attempt, { identity: "etag", count: 1, lastAt: start });

  let now = start;
  for (const delay of [...AUDIO_RETRY_DELAYS_MS, AUDIO_RETRY_DELAYS_MS.at(-1)]) {
    assert.equal(audioAttemptAllowed(attempt, "etag", now + delay - 1), false);
    assert.equal(audioAttemptAllowed(attempt, "etag", now + delay), true);
    now += delay;
    attempt = nextAudioAttempt(attempt, "etag", now);
  }
  assert.equal(attempt.count, AUDIO_RETRY_DELAYS_MS.length + 2);

  // Syncing every five minutes for a week fetches a failing recording four times.
  let fetches = 0;
  let failing;
  for (let at = start; at < start + 7 * 24 * 60 * 60 * 1000; at += 5 * 60 * 1000) {
    if (audioAttemptAllowed(failing, "etag", at)) {
      failing = nextAudioAttempt(failing, "etag", at);
      fetches += 1;
    }
  }
  assert.equal(fetches, 4);
});

test("a regenerated recording or a clock set back is fetched without waiting", () => {
  const start = Date.UTC(2026, 11, 1);
  const attempt = nextAudioAttempt(undefined, "old", start);
  assert.equal(audioAttemptAllowed(attempt, "new", start + 1), true);
  assert.deepEqual(nextAudioAttempt(attempt, "new", start + 1), {
    identity: "new",
    count: 1,
    lastAt: start + 1
  });
  assert.equal(audioAttemptAllowed(attempt, "old", start - 60_000), true);
});

test("the wait starts over after a long quiet spell", () => {
  const start = Date.UTC(2026, 11, 1);
  const longest = AUDIO_RETRY_DELAYS_MS.at(-1);
  const often = { identity: "etag", count: 6, lastAt: start };
  assert.equal(nextAudioAttempt(often, "etag", start + longest).count, 7);
  assert.equal(nextAudioAttempt(often, "etag", start + 2 * longest).count, 1);
});
