import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import type { Db } from "@spider/db-core";
import type { BackfillDigest, BackfillPin, BackfillUndoEntry } from "../../context-backfill";

export const legacyReport = '{"heading":"é 😀 \u007f","markup":"\\n"}';
export const reportFingerprints = {
  3: "c15978ff3b626f4a8f8974af020ebcb9825435233db96d862e317827d3416409",
  7: "82a76d4c25a6afc2a99c5f9e035a33ab011b0a6cd27f3d3bd491d0e1c0f5bafd",
  9: "04bede9504d401671144673a6b78cceaba8a21a4739b98d5bf82c73aaba9c5e9",
} as const;
export const sessionFingerprint = "223132bbfa09aeac0604fe2619ea9eb2ed4b9ce841041a3489ddc00c7af62483";
export const messageFingerprint = "7f388612e2292961b3bb267a0e9141a6f884f67d444615ffa2c41b56ce3a34b0";
const session = "session-fixture";
const sha256 = (bytes: string): BackfillDigest => createHash("sha256").update(bytes).digest("hex") as BackfillDigest;

type LedgerFixture = {
  project: Db;
  repo: Db;
  header: { format: 1 | 2; stores: { project: readonly unknown[]; repo: readonly unknown[] };
    schemas?: { project: BackfillDigest; repo: BackfillDigest }; session?: string };
  committed: readonly unknown[];
  report: readonly unknown[];
  laterReport: readonly unknown[];
  publish(records: readonly unknown[], fragment?: string, entryId?: string): {
    file: string;
    undo: Pick<BackfillUndoEntry, "entryId" | "format" | "sha256">;
    entry: BackfillUndoEntry;
  };
};

// The rows above have independent Python ensure_ascii=True fingerprint vectors.
// No historical header fields or ledger bytes are loaded to construct this fixture.
export function legacyLedgerFixture(format: 1 | 2, stores: { project: BackfillPin; repo: BackfillPin }): LedgerFixture {
  function replica(scope: "worktree" | "repo", pin: BackfillPin): Db {
    const f = createReplica(scope, pin.machineId);
    onTestFinished(() => f.close());
    f.db.pragma("synchronous = OFF");
    f.db.prepare("UPDATE roam_meta SET store_key=?, stream_id=? WHERE id=1").run(pin.storeKey, pin.streamId);
    return f.db;
  }
  const project = replica("worktree", stores.project), repo = replica("repo", stores.repo);
  if (format === 1) {
    for (const name of ["decisions", "status_reports", "status_pull_requests"]) {
      project.exec(`DROP INDEX idx_${name}_roam_key; ALTER TABLE ${name} DROP COLUMN roam_key`);
    }
  }
  const version = format === 1 ? 3 : 7;
  const insert = project.prepare("INSERT INTO status_reports (session_id,version,report_json,created_at) VALUES (?,?,?,?)");
  insert.run(session, version, legacyReport, 42);
  insert.run(session, 9, '{"heading":"maple"}', 50);
  const at = "2000-01-01T00:00:00.000Z";
  repo.prepare("INSERT INTO conversation_sessions (session_id,rev,started_at,name,first_words) VALUES (?,2,?,'Synthetic legacy',NULL)")
    .run(session, at);
  const messages = repo.prepare(`INSERT INTO conversation_messages
    (id,seq,row_key,session_id,entry_at,entry_id,part,kind,label,text) VALUES (?,?,?,?,?,'entry',0,'user',NULL,?)`);
  messages.run(71, 4, "legacy-key", session, at, "sequoia é");
  messages.run(72, 5, "other-key", "session-sibling", at, "unrelated synthetic text");
  repo.exec("INSERT INTO conversation_fts (rowid,text) SELECT id,text FROM conversation_messages");

  const identity = (pin: BackfillPin, label: string) => [`/synthetic/${label}.db`, [pin.machineId, pin.streamId, pin.storeKey]];
  const header = { format, stores: { project: identity(stores.project, "project"), repo: identity(stores.repo, "repo") },
    ...(format === 2 ? { schemas: { project: sha256("synthetic historical project schema"), repo: sha256("synthetic historical repo schema") }, session } : {}) };
  const report = ["status_reports", [session, version], reportFingerprints[version], ...(format === 2 ? [1] : [])];
  const laterReport = ["status_reports", [session, 9], reportFingerprints[9]];
  const committed = [
    { prepare: [["conversation_sessions", [session], sessionFingerprint]] }, { commit: true },
    { prepare: [["conversation_messages", [71], messageFingerprint], ["conversation_messages", [72], sha256("unrequested sibling")]] }, { commit: true },
    { prepare: [report] }, { commit: true },
  ];

  const root = mkdtempSync(join(dirname(project.raw.name), "evidence-"));
  let next = 0;
  function publish(records: readonly unknown[], fragment = "", entryId = "00000000-0000-4000-8000-000000000099") {
    const file = join(root, `fixture-${++next}.jsonl`);
    const bytes = records.map(value => JSON.stringify(value) + "\n").join("") + fragment;
    writeFileSync(file + ".new", bytes, { flag: "wx", mode: 0o600 });
    renameSync(file + ".new", file);
    const undo = { entryId, format, sha256: sha256(bytes) };
    return { file, undo, entry: { ...undo, file, sessionId: session, bytes: Buffer.byteLength(bytes), stores } };
  }
  return { project, repo, header, committed, report, laterReport, publish };
}
