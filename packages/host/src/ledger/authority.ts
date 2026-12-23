import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ledgerProject, type Db, type ProjectInfo } from "@spider/db-core";
import { type Reader, assertOwner, type Owner } from "@spider/ledger";
import { cwdOf, sessionIdOf } from "../session-context";

/** The host supplies its live parent activation and already selected project. */
export interface LedgerHostSession {
  kind: "parent" | "worker" | "reporter";
  ctx: { cwd: string; sessionManager: { getSessionId(): string } };
  db: Db;
  project: ProjectInfo;
}

export interface LedgerGrant {
  db: Db;
  owner: Owner;
  reader: Extract<Reader, { kind: "parent" }>;
  assertCanWrite(): void;
}

interface Binding {
  db: Db;
  raw: Db["raw"];
  ctx: LedgerHostSession["ctx"];
  cwd: string;
  owner: Owner;
  indexRevision: number;
  cursorAuthority: string;
  snapshot?: string;
}

// Cursors cannot cross host activations even when their session IDs match.
let nextRevision = 0;
let nextCursorAuthority = 0;

/** Keep one resolver for the host lifetime. Borrow existing handles only. */
export function createLedgerAuthority(session: () => LedgerHostSession | undefined): () => LedgerGrant | undefined {
  let active: Binding | undefined;
  const files = new WeakMap<Db["raw"], string>();
  function verified(): Binding | undefined {
    const host = session();
    if (host?.kind !== "parent" || process.env.PI_SUBAGENT_CHILD === "1") return;
    const { db, ctx, project } = host;
    const raw = db.raw, sessionId = sessionIdOf(ctx), cwd = cwdOf(ctx);
    if (!sessionId || !cwd || !isAbsolute(cwd) || raw.readonly || raw.name !== project.dbPath) return;
    const file = lstatSync(raw.name, { bigint: true });
    const identity = `${file.dev}:${file.ino}`;
    if (!file.isFile() || files.has(raw) && files.get(raw) !== identity) return;
    files.set(raw, identity);
    const inspect = () => {
      const owner = { sessionId, project: ledgerProject(db, project.projectKey) };
      assertOwner(db, owner);
      if (active?.db === db && active.raw === raw && active.ctx === ctx && active.cwd === cwd &&
          active.owner.sessionId === owner.sessionId && active.owner.project === owner.project) return active;
      return { db, raw, ctx, cwd, owner: Object.freeze(owner), indexRevision: 0,
        cursorAuthority: String(++nextCursorAuthority) };
    };
    return raw.inTransaction ? inspect() : raw.transaction(inspect).deferred();
  }
  function recheck(): Binding | undefined {
    try { active = verified(); } catch { active = undefined; }
    return active;
  }
  return () => {
    const binding = recheck();
    if (!binding) return;
    const { db, owner } = binding;
    try {
      const snapshot = `${db.prepare("PRAGMA data_version").pluck().get()}:${db.prepare("SELECT total_changes()").pluck().get()}`;
      if (binding.snapshot !== snapshot) {
        binding.snapshot = snapshot;
        binding.indexRevision = ++nextRevision;
      }
    } catch { active = undefined; return; }
    return { db, owner, reader: { kind: "parent", owner, indexRevision: binding.indexRevision,
      cursorAuthority: binding.cursorAuthority },
      assertCanWrite() {
        if (recheck() !== binding) throw Error("Ledger authority changed.");
      } };
  };
}
