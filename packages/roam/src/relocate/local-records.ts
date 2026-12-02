import { isAbsolute } from "node:path";
import type { Db } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { object, parsePlacement } from "./journal";
import { decodeManagedHome } from "./home";
import { decodeStopBlocker, stopRecordKinds, type OwnerGeneration, type StopMode, type StopObservation,
  type StopRecordBlocker, type StopRecordKind } from "./session-stop-types";
import type { LocalDurableTerminal } from "./local";
import type { HostedRunBinding } from "./local-stop-work";
import type { SessionId, SessionPlacement, StoppedHome } from "./types";

export const nativeOriginRecord = "relocate-native-origin";

interface LocalRow { key: string | null; value: unknown; valid: boolean; stream: string }

const sessionKey = (value: unknown): string | null =>
  validUnicode(value) && value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;

/** Read these stop-path records independently: a broken row must not hide its siblings. */
export function localRecordRows(db: Db, kind: string): LocalRow[] {
  const prefix = `spider-local:${kind}:`;
  const rows = db.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_machine = ? AND substr(peer_stream,1,?) = ? ORDER BY peer_stream")
    .all("", prefix.length, prefix) as Array<{ peer_stream: string }>;
  return rows.map(({ peer_stream: stream }) => {
    const text = stream.slice(prefix.length);
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.length === 2 && sessionKey(parsed[0]) !== null)
        return { key: parsed[0] as string, value: parsed[1], valid: true, stream };
    } catch { /* Recover the key independently when the value was truncated. */ }
    const first = /^\s*\[\s*("(?:[^"\\]|\\.)*")/.exec(text);
    let key: string | null = null;
    if (first) {
      try { key = sessionKey(JSON.parse(first[1])); } catch { /* No trustworthy key. */ }
    }
    return { key, value: undefined, valid: false, stream };
  });
}

/** Local writers encode [key,value]. Match the exact key even if its value is truncated. */
export function hasLocalRecord(db: Db, kind: string, key: string): boolean {
  const prefix = `spider-local:${kind}:[${JSON.stringify(key)}`;
  // The next byte after ',' is '-'. This bounds the primary-key index scan.
  return !!db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream>=? AND peer_stream<? LIMIT 1")
    .get(`${prefix},`, `${prefix}-`);
}

type LocalRecordRead = { own: boolean; value: unknown; ownCorrupt: boolean; unattributable: boolean };
export function readLocalRecord(db: Db, kind: string, key: string): LocalRecordRead {
  const rows = localRecordRows(db, kind);
  const own = rows.filter(row => row.key === key);
  return {
    own: own.length > 0,
    value: own.length === 1 && own[0].valid ? own[0].value : undefined,
    ownCorrupt: own.length > 1 || own.some(row => !row.valid),
    unattributable: rows.some(row => !row.valid && row.key === null),
  };
}

export function readManagedPlacementValue(db: Db, id: SessionId): unknown {
  const row = readLocalRecord(db, "relocate-managed", id);
  if (row.ownCorrupt) throw new Error("legacy-record-unconverted: unreadable local placement");
  return row.value;
}

export const recordBlocker = (record: StopRecordKind, id: string | null): StopRecordBlocker => ({
  kind: "record", record, sessionId: id as SessionId | null,
});
export function recordReadBlockers(kind: StopRecordKind, id: SessionId, row: LocalRecordRead): StopRecordBlocker[] {
  return [...(row.ownCorrupt ? [recordBlocker(kind, id)] : []), ...(row.unattributable ? [recordBlocker(kind, null)] : [])];
}

function decodeStopPlacement(value: unknown, id: string, machine: MachineId) {
  const placement = parsePlacement(value);
  if (placement.sessionId !== id || placement.machineId !== machine) throw new Error("Foreign placement");
  return placement;
}

export function readStopPlacement(db: Db, id: SessionId, machine: MachineId):
  { own: boolean; blockers: StopRecordBlocker[]; placement: SessionPlacement | undefined } {
  const row = readLocalRecord(db, "relocate-managed", id);
  const blockers = recordReadBlockers("relocate-managed", id, row);
  const fields = { own: row.own, blockers };
  if (row.value === undefined) return { ...fields, placement: undefined };
  try { return { ...fields, placement: decodeStopPlacement(row.value, id, machine) }; }
  catch { return { ...fields, placement: undefined, blockers: [...blockers, recordBlocker("relocate-managed", id)] }; }
}

export type Identity = Pick<OwnerGeneration, "pid" | "startIdentity">;
export type Child = Identity & { kind: "verified" | "run" | "detached" | "unclassified" };
export type Capture = { owner: OwnerGeneration; terminal: string | null; children: Child[] };
export type HostedCapture = { binding: HostedRunBinding; terminal: LocalDurableTerminal; holderBirth: string; members: Child[] };
export type Proof = { home: StoppedHome; bootId: string; observedAt: number; evidence: StopObservation["evidence"]; capture: Capture | null;
  hosted?: readonly HostedCapture[]; carried?: readonly Identity[] };
export type ModeRecord = { home: StoppedHome; mode: StopMode };

export const sameProcess = (a: Identity, b: Identity): boolean => a.pid === b.pid && a.startIdentity === b.startIdentity;
export const safePid = (pid: number): boolean => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid;
export const knownText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function decodeStopMode(value: unknown, id: string): ModeRecord {
  const record = object(value);
  if (record.mode !== "hard" && record.mode !== "graceful") throw new Error("Invalid Stop mode");
  const home = decodeManagedHome(object(record.home));
  if (home.state !== "stopped" || home.sessionId !== id) throw new Error("Invalid Stop mode home");
  return { home, mode: record.mode };
}

export function decodeStopProof(value: unknown, id: string): Proof {
  const proof = object(value) as Proof;
  if (!knownText(proof.bootId)) throw new Error("Invalid Stop proof boot ID");
  const savedHome = decodeManagedHome(object(proof.home));
  if (savedHome.state !== "stopped" || savedHome.sessionId !== id) throw new Error("Invalid Stop proof home");
  const identity = (value: Identity) => safePid(value?.pid) && knownText(value?.startIdentity);
  const owner = (value: OwnerGeneration) => identity(value) && value.bootId === proof.bootId;
  const child = (value: Child) => identity(value) && ["verified", "run", "detached", "unclassified"].includes(value.kind);
  const hosted = (value: HostedCapture) => {
    const binding = value?.binding, terminal = value?.terminal;
    return binding && terminal && knownText(binding.runId) && isAbsolute(binding.directory) && knownText(binding.address) &&
      Number.isSafeInteger(binding.publishedAt) && binding.publishedAt >= terminal.createdAt && identity(binding.supervisor) && identity(binding.child) &&
      safePid(terminal.pid) && knownText(terminal.identity) && knownText(terminal.core?.coreId) && knownText(terminal.core?.socket) &&
      knownText(terminal.core?.sessionNamespace) && Number.isSafeInteger(terminal.createdAt) && terminal.createdAt > 0 && knownText(value.holderBirth) &&
      Array.isArray(value.members) && value.members.length >= 2 && value.members.every(child) &&
      sameProcess(value.members[0], binding.supervisor) && sameProcess(value.members[1], binding.child) &&
      binding.supervisor.pid !== binding.child.pid && value.members.every(member => member.pid !== terminal.pid && member.pid !== proof.capture?.owner.pid);
  };
  if (!Number.isSafeInteger(proof.observedAt) || proof.observedAt < 0 || !proof.evidence ||
      (proof.evidence.kind === "confirmed" ? proof.evidence.owner !== null && !owner(proof.evidence.owner)
        : proof.evidence.kind === "pending" ? !knownText(proof.evidence.reason) || !Array.isArray(proof.evidence.blockers)
        : proof.evidence.kind !== "checking") ||
      proof.carried !== undefined && (!Array.isArray(proof.carried) || !proof.carried.every(identity) ||
        proof.evidence.kind === "confirmed" && proof.carried.length > 0) ||
      proof.capture !== null && (!owner(proof.capture.owner) ||
        proof.capture.terminal !== null && !knownText(proof.capture.terminal) || !Array.isArray(proof.capture.children) ||
        !proof.capture.children.every(member => child(member) && member.pid !== proof.capture!.owner.pid)) ||
      proof.hosted !== undefined && (!Array.isArray(proof.hosted) || !proof.hosted.every(hosted))) throw new Error("Invalid Stop proof record");
  const evidence = proof.evidence.kind === "pending"
    ? { ...proof.evidence, blockers: proof.evidence.blockers.map(decodeStopBlocker) } : proof.evidence;
  return { ...proof, home: savedHome, evidence };
}

/** Doctor validates values as well as envelopes. Do not repair records here. */
export function invalidStopRecordRows(db: Db, machine: MachineId): { kind: StopRecordKind; key: string | null; stream: string }[] {
  return stopRecordKinds.flatMap(kind => {
    const rows = localRecordRows(db, kind);
    const counts = new Map<string, number>();
    for (const { key } of rows) if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
    return rows.filter(({ valid, key, value }) => {
      if (!valid || key === null || counts.get(key)! > 1) return true;
      try {
        if (kind === "relocate-stop-proof") decodeStopProof(value, key);
        else if (kind === "relocate-stop-mode") decodeStopMode(value, key);
        else decodeStopPlacement(value, key, machine);
        return false;
      } catch { return true; }
    }).map(({ key, stream }) => ({ kind, key, stream }));
  });
}

/** Replace only rows attributable to this key, leaving unknown and other sessions untouched. */
export function writeLocalRecord(db: Db, kind: string, key: string, value: unknown): void {
  const rows = localRecordRows(db, kind).filter(row => row.key === key);
  const stream = `spider-local:${kind}:` + JSON.stringify([key, value]);
  if (rows.length === 1 && rows[0].stream === stream) return;
  for (const row of rows) db.prepare("DELETE FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?").run("", row.stream);
  db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?, ?, 0)").run("", stream);
}
