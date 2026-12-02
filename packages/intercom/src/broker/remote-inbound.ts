import { closeSync, constants, fstatSync, lstatSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RemoteInboundPolicy } from "../config.js";
import type { LinkRefusalCode } from "../roam-link.js";

const SLOT_CAP = 4;
const REFILL_MS = 15_000;
const WINDOW_MS = 60_000;
const WINDOW_BYTES = 256 * 1024;
const PAIR_CAP = 4096;
const SEGMENT_BYTES = 256 * 1024;

export interface RemoteAttempt {
  time: number;
  originMachineId: string;
  senderId: string;
  recipientId: string;
  bytes: number;
  /** Broker admission decision. An accepted socket write can still have an uncertain transport result. */
  outcome: "accepted" | LinkRefusalCode;
}

type Admission = "accepted" | "reply-only" | "rate-limited" | "invalid-config" | "unreachable";
export interface RemoteInbound {
  admit(originMachineId: string, recipientId: string, textBytes: number, recordAcceptance: () => boolean): Admission;
  recordAttempt(event: RemoteAttempt): void;
}

interface PairBudget {
  slots: number;
  refilledAt: number;
  accepted: { at: number; bytes: number }[];
}

export function createRemoteInbound({ now, policy, record }: {
  now(): number;
  policy(): RemoteInboundPolicy;
  record(event: RemoteAttempt): void;
}): RemoteInbound {
  const pairs = new Map<string, PairBudget>();
  return {
    admit(originMachineId, recipientId, textBytes, recordAcceptance) {
      let localPolicy: RemoteInboundPolicy;
      try { localPolicy = policy(); }
      catch { return "invalid-config"; }
      if (localPolicy === "replies") return "reply-only";
      if (localPolicy !== "all") return "invalid-config";
      if (textBytes > WINDOW_BYTES) return "rate-limited";
      const at = now();
      const key = JSON.stringify([originMachineId, recipientId]);
      let budget = pairs.get(key);
      if (!budget) {
        if (pairs.size >= PAIR_CAP) {
          for (const [prior, pair] of pairs) {
            if (at - pair.accepted.at(-1)!.at >= WINDOW_MS) pairs.delete(prior);
          }
          if (pairs.size >= PAIR_CAP) return "rate-limited";
        }
        budget = { slots: SLOT_CAP, refilledAt: at, accepted: [] };
      }
      const intervals = Math.floor((at - budget.refilledAt) / REFILL_MS);
      if (intervals > 0) {
        budget.slots = Math.min(SLOT_CAP, budget.slots + intervals);
        budget.refilledAt += intervals * REFILL_MS;
      }
      const bytes = budget.accepted.reduce((sum, entry) => at - entry.at < WINDOW_MS ? sum + entry.bytes : sum, 0);
      if (budget.slots === 0 || bytes + textBytes > WINDOW_BYTES) return "rate-limited";
      if (!recordAcceptance()) return "unreachable";
      pairs.set(key, budget);
      if (budget.slots === SLOT_CAP) budget.refilledAt = at;
      budget.slots--;
      budget.accepted = budget.accepted.filter(entry => at - entry.at < WINDOW_MS);
      budget.accepted.push({ at, bytes: textBytes });
      return "accepted";
    },
    recordAttempt({ time, originMachineId, senderId, recipientId, bytes, outcome }) {
      record({ time, originMachineId, senderId, recipientId, bytes, outcome });
    },
  };
}

/** Count live entries rather than maintaining a second counter to release on every exit. */
export function hasOriginCapacity(kind: "waiter" | "grant", entries: Iterable<{ originMachineId: string }>, originMachineId: string): boolean {
  const [share, cap] = kind === "waiter" ? [8, 32] : [1024, 4096];
  let total = 0, origin = 0;
  for (const entry of entries) {
    if (++total >= cap || entry.originMachineId === originMachineId && ++origin >= share) return false;
  }
  return true;
}

function openSegment(path: string, exclusive = false): { fd: number; bytes: number } {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
    constants.O_NOFOLLOW | constants.O_NONBLOCK | (exclusive ? constants.O_EXCL : 0), 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
        (info.mode & 0o7777) !== 0o600 || info.size > SEGMENT_BYTES)
      throw new Error("Unsafe intercom attempt record");
    return { fd, bytes: info.size };
  } catch (error) { closeSync(fd); throw error; }
}

/** Each outcome class keeps its own current and previous segment. */
export function openRemoteAttemptLog(intercomDir: string): (event: RemoteAttempt) => void {
  return ({ time, originMachineId, senderId, recipientId, bytes, outcome }) => {
    const dir = lstatSync(intercomDir);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o7777) !== 0o700)
      throw new Error("Unsafe intercom attempt directory");
    const line = JSON.stringify({ time, originMachineId, senderId, recipientId, bytes, outcome }) + "\n";
    const size = Buffer.byteLength(line, "utf8");
    if (size > SEGMENT_BYTES) throw new Error("Intercom attempt record too large");
    const path = join(intercomDir, outcome === "accepted" ? "remote-inbound.jsonl" : "remote-inbound-refused.jsonl");
    const current = openSegment(path);
    try {
      if (current.bytes + size <= SEGMENT_BYTES) {
        writeFileSync(current.fd, line, "utf8");
        return;
      }
    } finally { closeSync(current.fd); }
    renameSync(path, path + ".1");
    const next = openSegment(path, true);
    try { writeFileSync(next.fd, line, "utf8"); }
    finally { closeSync(next.fd); }
  };
}
