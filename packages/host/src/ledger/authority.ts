import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { parseLocationStores } from "@spider/db-core/roam/catalog";
import { storeScope } from "@spider/db-core/roam/codec";
import { assertBoundUpgrade, LedgerUpgradeHold, readBinding, type UpgradeHold } from "@spider/db-core/roam/upgrade-state";
import { roamStorePath } from "@spider/db-core/roam/reads";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";
import type { StoreKey } from "@spider/db-core/roam/types";
import { sessionHome } from "@spider/roam/homes";
import { isMachineId } from "@spider/roam/machine-id";
import { decodeManagedHome, readExactHome, sameManagedHome } from "@spider/roam/relocate/home";
import type { SessionId } from "@spider/roam/relocate/types";
import { type Reader, assertOwner, type Owner } from "@spider/ledger";
import type { Admission } from "../roam/admission";
import { ordinaryWorkAllowed } from "../roam/activation";
import { cwdOf, sessionIdOf } from "../session-context";

/** Live host context, not the action's target cwd or a tool-supplied session. */
export interface LedgerHostSession {
  kind: "parent" | "worker" | "reporter";
  ctx: { cwd: string; sessionManager: { getSessionId(): string } };
  admission: Admission;
  db: Db;
  globalDb: Db;
}

export interface LedgerGrant {
  db: Db;
  owner: Owner;
  reader: Extract<Reader, { kind: "parent" }>;
  assertCanWrite(): void;
}

function resolveOwner({ ctx, admission, db, globalDb }: LedgerHostSession): Owner | undefined {
  const sessionId = sessionIdOf(ctx), cwd = cwdOf(ctx);
  if (!sessionId || !cwd || !isAbsolute(cwd)) return;
  const selected = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  if (selected.catalogUnavailable || selected.dbPath !== db.raw.name) return;
  const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: StoreKey | null } | undefined;
  if (!meta?.machine_id || !globalDb.prepare(`SELECT 1 FROM roam_meta WHERE id=1 AND machine_id=? AND importing=0
      AND (store_key IS NULL OR store_key='global')`).get(meta.machine_id)) return;

  const key = meta.store_key;
  // Project resolution permits a native fallback for stale links. A managed
  // session needs proof of both original links, even at the same path.
  const placement = readLocalStorePlacement(globalDb, sessionId);
  if (placement) {
    if (selected.storeKeys?.worktree !== placement.worktreeKey || selected.storeKeys?.repo !== placement.repoKey) return;
  } else {
    // As in session history, a known replica is never replaced with a native
    // fallback. The roster can rule out this store but cannot grant access.
    const location = globalDb.prepare("SELECT stores_json FROM roam_locations WHERE session_id=?").get(sessionId) as
      { stores_json: string } | undefined;
    if (location && (!key || !parseLocationStores(JSON.parse(location.stores_json)).includes(key))) return;
  }
  if (selected.storeKeys) {
    if (selected.storeKeys.worktree !== key) return;
  } else if (key !== null && (storeScope(key) !== "worktree" || roamStorePath(globalDb, key) !== selected.dbPath)) return;

  // An absent row is distinct from a legacy row without a managed home.
  const record = readExactHome(globalDb, sessionId as SessionId);
  const admitted = admission.home;
  if (record.kind === "absent") {
    if (admitted !== null || placement || (selected.storage === "private" && !key)) return;
    return { sessionId, project: key ?? selected.projectKey, home: "native" };
  }
  if (!key || !admitted || admitted.machineId !== meta.machine_id) return;
  if (record.home) {
    if (record.home.state !== "running" || !sameManagedHome(decodeManagedHome({ ...admitted }), record.home)) return;
  } else {
    const legacy = sessionHome(globalDb, sessionId);
    if (placement || !legacy || legacy === "unknown" || !isMachineId(legacy.machineId) ||
        !Number.isSafeInteger(legacy.epoch) || legacy.epoch < 1 || !isDeepStrictEqual(legacy, admitted)) return;
  }
  return { sessionId, project: key, home: Object.freeze({ machineId: admitted.machineId, generation: admitted.epoch }) };
}

// SQLite's data_version tracks other connections. total_changes covers writes
// on this one, including changes outside the Ledger owner revision.
function stamp(db: Db): string {
  return `${db.prepare("PRAGMA data_version").pluck().get()}:${db.prepare("SELECT total_changes()").pluck().get()}`;
}

interface Binding {
  db: Db;
  globalDb: Db;
  owner: Owner;
  generation: string | undefined;
  snapshot?: string;
  indexRevision: number;
}

// The cursor signer is process-wide. A new host must not reuse another host's revision.
let nextRevision = 0;

/** Keep one resolver for the host lifetime. Borrow existing handles only. */
export function createLedgerAuthority(session: () => LedgerHostSession | undefined,
  onHold?: (hold: UpgradeHold) => void): () => LedgerGrant | undefined {
  let active: Binding | undefined;
  const files = new WeakMap<Db, string>();
  function stillBound(db: Db): boolean {
    const file = lstatSync(db.raw.name, { bigint: true });
    const id = `${file.dev}:${file.ino}`;
    if (!file.isFile() || files.has(db) && files.get(db) !== id) return false;
    files.set(db, id);
    return true;
  }

  function verified(): Binding | undefined {
    const host = session();
    if (host?.kind !== "parent" || process.env.PI_SUBAGENT_CHILD === "1" || !ordinaryWorkAllowed(host.admission)) return;
    const { db, globalDb } = host;
    if (db.raw.readonly || globalDb.raw.inTransaction || !stillBound(db) || !stillBound(globalDb)) return;
    const inspect = () => globalDb.raw.transaction(() => {
      const sessionId = sessionIdOf(host.ctx);
      if (!sessionId) return;
      assertBoundUpgrade(globalDb, db, sessionId);
      const owner = resolveOwner(host);
      if (!owner) return;
      assertOwner(db, owner);
      // A matched pair can be replaced by another valid generation without
      // changing the session, owner, or home epoch. Retire old prepared writes.
      const generation = readBinding(db)?.generation;
      if (active?.db === db && active.globalDb === globalDb && active.generation === generation &&
          isDeepStrictEqual(active.owner, owner)) return active;
      return { db, globalDb, owner: Object.freeze(owner), generation, indexRevision: 0 };
    }).deferred();
    return db.raw.inTransaction ? inspect() : db.raw.transaction(inspect).deferred();
  }

  function recheck(): Binding | undefined {
    try { active = verified(); }
    catch (error) {
      active = undefined;
      if (error instanceof LedgerUpgradeHold) onHold?.(error.hold);
    }
    return active;
  }

  return () => {
    const binding = recheck();
    if (!binding) return;
    const { db, globalDb, owner } = binding;
    try {
      const snapshot = `${stamp(db)}:${stamp(globalDb)}`;
      if (binding.snapshot !== snapshot) {
        binding.snapshot = snapshot;
        binding.indexRevision = ++nextRevision;
      }
    } catch {
      active = undefined;
      return;
    }
    return { db, owner, reader: { kind: "parent", owner, indexRevision: binding.indexRevision },
      assertCanWrite() {
        if (recheck() !== binding) throw Error("Ledger authority changed.");
      } };
  };
}
