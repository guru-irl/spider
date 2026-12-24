import type { Db } from "../db";
import { SCHEMA_VERSION } from "../schema-version";
import { isRoamUuid, normalizeHomeProjection } from "./codec";
import { canonicalScopedJson, portableEnvelope, scopedHomeDigest, type ScopedLedgerRow } from "./scoped-prefix";
import type { HomeHistory, Sha } from "./upgrade-contracts";
import type { JsonObject, MachineId, ReplicationHome, StoredRecord } from "./types";

function follows(old: JsonObject | undefined, next: JsonObject): boolean {
  if (!old) return next.move_id === null && next.state !== "moving" && (next.epoch === 1 ||
    next.state === null && typeof next.epoch === "number" && Number.isSafeInteger(next.epoch) && next.epoch >= 1);
  const same = next.machine_id === old.machine_id;
  if (old.state === null) return same && old.move_id === null && next.move_id === null &&
    next.state === "running" && next.epoch === old.epoch;
  if (next.epoch !== Number(old.epoch) + 1 || next.state === null) return false;
  if (old.state === "moving") return next.state !== "moving" && next.move_id === old.move_id &&
    (same || next.machine_id === old.destination);
  if (next.state === "moving") return same && next.move_id !== old.move_id;
  return same && next.move_id === old.move_id && next.state !== old.state;
}

/** The local sequence orders the records but is not part of their portable identity. */
export function checkHomeChain(records: readonly StoredRecord[], hub: MachineId, stream: string, root: string,
  live: JsonObject | undefined): HomeHistory {
  let prior: StoredRecord | undefined;
  const ids = new Set<string>();
  for (const record of records) {
    const { clock, body } = record;
    if (record.entity !== "session_homes" || record.rowKey !== root || !body || !isRoamUuid(body.machine_id) ||
        clock.machine !== hub || clock.stream !== stream || ids.has(record.changeId) ||
        (prior && (record.seq <= prior.seq || clock.ms < prior.clock.ms ||
          (clock.ms === prior.clock.ms && clock.count <= prior.clock.count))) || !follows(prior?.body ?? undefined, body)) {
      throw new Error("Invalid original home history");
    }
    ids.add(record.changeId);
    prior = record;
  }
  if (records.length === 1 && prior?.body?.state === null && prior.body.epoch !== 1) throw new Error("Invalid original home history");
  if (!prior || !live || canonicalScopedJson(prior.body) !== canonicalScopedJson(normalizeHomeProjection(live))) {
    throw new Error("Home history does not end at the live home");
  }
  const { count, sha256 } = scopedHomeDigest(records);
  return { count, sha256: sha256 as Sha };
}

function readHomeHistory(db: Db, hub: MachineId, root: string) {
  const meta = db.prepare("SELECT machine_id,stream_id,store_key FROM main.roam_meta WHERE id=1").get() as
    { machine_id: string; stream_id: string; store_key: string };
  if (meta.store_key !== "global") throw new Error("Expected global home history");
  const rows = db.prepare(`SELECT *, coalesce(wire_json,body_json) AS portable_json FROM main.roam_changes
    WHERE entity='session_homes' AND row_key=? ORDER BY seq`).all(root) as ScopedLedgerRow[];
  const live = db.prepare("SELECT * FROM main.session_homes WHERE session_id=?").get(root) as JsonObject | undefined;
  const stream = meta.machine_id === hub ? meta.stream_id : rows[0]?.origin_stream;
  const records = rows.map(row => portableEnvelope(row, "global"));
  const tip = checkHomeChain(records, hub, stream, root, live);
  return { machine: meta.machine_id, records, tip };
}

export function homeHistory(db: Db, hub: MachineId, root: string, previous?: HomeHistory): HomeHistory {
  const read = () => {
    const { records, tip } = readHomeHistory(db, hub, root);
    if (previous && canonicalScopedJson(scopedHomeDigest(records.slice(0, previous.count))) !== canonicalScopedJson(previous)) {
      throw new Error("Home history does not extend the previous release");
    }
    return tip;
  };
  return db.raw.inTransaction ? read() : db.raw.transaction(read)();
}

/** A Stop/Start can leave work in transit, but a move ends this writer's tenure. */
export function runningEpochsAtHome(db: Db, hub: MachineId, home: Extract<ReplicationHome, object>): ReadonlySet<number> {
  const read = () => {
    const { machine, records } = readHomeHistory(db, hub, home.sessionId);
    const tip = records.at(-1)?.body;
    if (machine !== hub || !tip || tip.machine_id !== home.machineId || tip.epoch !== home.epoch ||
        tip.move_id !== home.moveId || tip.updated_at !== home.updatedAt || tip.state !== home.state ||
        tip.destination !== home.destination) throw new Error("Ledger home history does not prove the current home");
    const epochs = new Set<number>();
    for (let i = records.length - 1; i >= 0; i--) {
      const { body, schema } = records[i];
      if (schema !== SCHEMA_VERSION || !body || body.machine_id !== home.machineId || body.move_id !== home.moveId ||
          (body.state !== "running" && body.state !== "stopped")) break;
      if (body.state === "running" && typeof body.epoch === "number") epochs.add(body.epoch);
    }
    return epochs;
  };
  return db.raw.inTransaction ? read() : db.raw.transaction(read)();
}

export function assertHomeHistory(db: Db, hub: MachineId, root: string, expected: HomeHistory): void {
  const actual = homeHistory(db, hub, root);
  if (actual.count !== expected.count || actual.sha256 !== expected.sha256) throw new Error("Home history mismatch");
}
