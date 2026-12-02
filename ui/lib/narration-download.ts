// Playback, next-track prefetch and offline sync can all need the same MP3.
// Keep the result until the last reader finishes, including a pending cache write.
type Recording = { blob: Blob; etag: string | null };
type Transfer = {
  controller: AbortController;
  recording: Promise<Recording>;
  readers: number;
};

const transfers = new Map<string, Transfer>();

export class AudioRetryAfter extends Error {
  constructor(readonly until: number) {
    super("Audio download deferred");
  }
}

let retryAt = 0;
export function audioRetryDelay() {
  return Math.max(0, retryAt - Date.now());
}

async function fetchRecording(
  url: string, signal: AbortSignal, purpose: "playback" | "offline"
): Promise<Recording> {
  if (audioRetryDelay()) throw new AudioRetryAfter(retryAt);
  const headers = new Headers({ Accept: "audio/mpeg" });
  if (purpose === "offline") headers.set("X-Offline-Save", "1");
  const response = await fetch(url, { headers, cache: "no-store", signal });
  const wait = Number(response.headers.get("retry-after"));
  if ((response.status === 429 || response.status === 503) && Number.isFinite(wait) && wait > 0) {
    retryAt = Math.max(retryAt, Date.now() + wait * 1000);
    throw new AudioRetryAfter(retryAt);
  }
  if (response.status !== 200) throw new Error(`Recording request failed: ${response.status}`);
  const blob = await response.blob();
  const expectedSize = Number(response.headers.get("content-length"));
  if (expectedSize > 0 && blob.size !== expectedSize) throw new Error("Incomplete recording");
  return { blob, etag: response.headers.get("etag") };
}

export function narrationDownloadPending(url: string) {
  return transfers.has(new URL(url, location.href).href);
}

export function downloadNarrationBlob(url: string, signal?: AbortSignal) {
  return withNarrationDownload(url, signal, "playback", ({ blob }) => blob);
}

export async function withNarrationDownload<T>(
  url: string,
  signal: AbortSignal | undefined,
  purpose: "playback" | "offline",
  consume: (recording: Recording) => T | Promise<T>
): Promise<T> {
  signal?.throwIfAborted();
  const key = new URL(url, location.href).href;
  let transfer = transfers.get(key);
  if (!transfer) {
    const controller = new AbortController();
    transfer = {
      controller,
      recording: fetchRecording(key, controller.signal, purpose),
      readers: 0
    };
    transfers.set(key, transfer);
  }
  transfer.readers++;
  let onAbort: (() => void) | undefined;
  try {
    const recording = signal
      ? await Promise.race([
          transfer.recording,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
          })
        ])
      : await transfer.recording;
    signal?.throwIfAborted();
    return await consume(recording);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (--transfer.readers === 0) {
      transfers.delete(key);
      transfer.controller.abort();
    }
  }
}
