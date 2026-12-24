import type { UsageFacts } from "@spider/roam/usage-contract";

export type AttemptClock = Pick<UsageFacts["attempt"], "startedAt" | "finishedAt" | "startMono" | "finishMono" | "uncertaintyMs">;
const valid = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
const mono = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;

export function pollClock({ startedAt, finishedAt, startMono, finishMono, uncertaintyMs }: AttemptClock): {
  radius: number; startOffset: number; endOffset: number;
} | null {
  if (!valid(startedAt) || !valid(finishedAt) || finishedAt < startedAt || !valid(uncertaintyMs)
    || !mono(startMono) || !mono(finishMono) || startMono > finishMono) return null;
  const startOffset = startedAt - startMono, endOffset = finishedAt - finishMono;
  if (Math.abs(startOffset - endOffset) > 1000) return null;
  return { radius: finishedAt - startedAt + uncertaintyMs, startOffset, endOffset };
}

// Only for a validated attribution: both supporting attempts belong to one
// worker, but the witness may be a follower on the same host. Compare host
// monotonic offsets across all five samples. Agreement is not a UTC anchor.
export function inferredClock(at: number, earliest: number | null, observed: number | null, observedMono: number | null,
  extra: number | null, left: AttemptClock, right: AttemptClock): number | null {
  if (!valid(at) || !valid(earliest) || !valid(observed) || !mono(observedMono) || earliest > at || at > observed
    || (extra !== null && !valid(extra))) return null;
  const a = pollClock(left), b = pollClock(right);
  if (!a || !b || left.finishMono! >= observedMono || right.startMono! <= observedMono) return null;
  const offsets = [observed - observedMono, a.startOffset, a.endOffset, b.startOffset, b.endOffset];
  const drift = Math.ceil(Math.max(...offsets) - Math.min(...offsets));
  if (drift > 1000) return null;
  // Cover the full call (or run), both poll envelopes, measured drift and
  // millisecond rounding of the witness and the monotonic comparison.
  const bound = Math.max(at - earliest, observed - at) + (extra ?? 0) + Math.max(a.radius, b.radius) + drift + 2;
  return valid(bound) ? bound : null;
}
