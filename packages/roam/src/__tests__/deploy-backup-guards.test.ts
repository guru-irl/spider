import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { artifactPath, type Site, type Stage } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";
import { backup, verifiedSyncChanges, verifiedSyncCopies, verifyBackupSet, type BackupPorts, type Inventory } from "../deploy-ledger-backup";

type At = Stage["manifest"]["from"];
const run = "00000000-0000-4000-8000-000000000001";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ledger-backup-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const source = join(root, "source"), state = join(source, "state"), runs = join(root, "runs");
  mkdirSync(source, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 }); mkdirSync(runs, { mode: 0o700 });
  const file = join(source, "store.db"), transcript = join(state, "conversation.jsonl");
  writeFileSync(transcript, "one\n", { mode: 0o600 });
  const site: Site = { ...deployFakes().site, root, agentDir: source, runDir: runs };
  const inventory: Inventory = { sources: { version: 1, machine: site.machine, globalRoot: root, projects: [], repos: [], transcriptRoots: [state], additional: [] }, stores: [file], state: [state], replyBytes: 1024, digest: "d".repeat(64) };
  const pins = new Map<string, string>(), pinJournal = new Set<string>();
  const p: BackupPorts = {
    async cold() { return { census: { homes: [], writers: { name: "writers.json", bytes: 0, sha256: "e".repeat(64) }, unknown: 0, turns: [], busy: [], strictness: "migration", valid: true }, restarters: { ok: true, strictness: "migration" } }; },
    async pin(_site, generation, digest) {
      if (!pinJournal.has(generation)) { pinJournal.add(generation); pins.set(generation, digest); }
      const saved = pins.get(generation);
      if (!saved) throw Error("pin missing");
      return saved;
    },
  };
  function action(letter: string): At {
    const at = { run, action: letter.repeat(64), slot: "act" };
    mkdirSync(dirname(artifactPath(site, at.run, at.action, at.slot, "backup.json")), { recursive: true, mode: 0o700 });
    return at;
  }
  return { root, source, state, file, transcript, site, inventory, p, pins, action };
}
// Capture the operation journal as state, as the v14 source inventory does.
it("does not provide a journal copy when its committed WAL is in state", async () => {
  const f = fixture();
  const store = new Database(f.file); store.exec("CREATE TABLE item(id INTEGER)"); store.close();
  const catalog = join(f.root, "spider.db"), journal = join(f.root, "roam/journal.db"), config = join(f.root, "roam/config.json");
  mkdirSync(dirname(journal), { mode: 0o700 });
  writeFileSync(catalog, "catalog", { mode: 0o600 });
  writeFileSync(config, "{}", { mode: 0o600 });
  const db = new Database(journal);
  onTestFinished(() => { db.close(); });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE work(id INTEGER)");
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("INSERT INTO work VALUES (42)");
  const mainOnly = join(f.root, "main-only.db");
  copyFileSync(journal, mainOnly);
  const old = new Database(mainOnly, { readonly: true });
  try { expect(old.prepare("SELECT id FROM work").all()).toEqual([]); } finally { old.close(); }
  expect(db.prepare("SELECT id FROM work").all()).toEqual([{ id: 42 }]);
  const inventory = { ...f.inventory, state: [...f.inventory.state, catalog, journal, `${journal}-wal`, `${journal}-shm`, config] };
  const at = f.action("a"), ref = { from: at, artifact: await backup(f.site, inventory, "A", f.p, at) };
  const slot = dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json"));
  const before = readdirSync(slot).sort().map(name => [name, hash(readFileSync(join(slot, name)))]);
  expect(() => verifiedSyncCopies(f.site, ref)).toThrow("backup-held");
  expect(readdirSync(slot).sort().map(name => [name, hash(readFileSync(join(slot, name)))] )).toEqual(before);
  expect(db.prepare("SELECT id FROM work").all()).toEqual([{ id: 42 }]);
});

it("rejects a captured store sidecar even after the live WAL disappears", async () => {
  const f = fixture(), db = new Database(f.file);
  onTestFinished(() => { if (db.open) db.close(); });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE item(id INTEGER)");
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("INSERT INTO item VALUES (42)");
  const at = f.action("a"), ref = { from: at, artifact: await backup(f.site, f.inventory, "A", f.p, at) };
  db.close();
  expect(readdirSync(f.source).filter(name => name.startsWith("store.db-"))).toEqual([]);
  const slot = dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json"));
  const saved = readFileSync(join(slot, "backup.json"));
  expect(JSON.parse(saved.toString()).files.some((row: {source:string}) => row.source === `${f.file}-wal`)).toBe(true);
  await expect(verifyBackupSet(f.site, ref, [], f.p, f.action("c"))).rejects.toThrow("backup-held");
  expect(readFileSync(join(slot, "backup.json"))).toEqual(saved);
});

it.each(["extra file", "file mode"] as const)("rejects an A/B layout mismatch: %s", async mismatch => {
  const f = fixture(), db = new Database(f.file);
  db.exec("CREATE TABLE item(id INTEGER)"); db.close();
  const a = f.action("a"), before = { from: a, artifact: await backup(f.site, f.inventory, "A", f.p, a) };
  if (mismatch === "extra file") writeFileSync(join(f.state, "zz-extra.jsonl"), "extra\n", { mode: 0o600 });
  else chmodSync(f.transcript, 0o400);
  const b = f.action("b"), after = { from: b, artifact: await backup(f.site, f.inventory, "B", f.p, b) };
  const aBytes = readFileSync(artifactPath(f.site, a.run, a.action, a.slot, "backup.json"));
  const bBytes = readFileSync(artifactPath(f.site, b.run, b.action, b.slot, "backup.json"));
  expect(() => verifiedSyncChanges(f.site, before, after)).toThrow("backup-held");
  expect(readFileSync(artifactPath(f.site, a.run, a.action, a.slot, "backup.json"))).toEqual(aBytes);
  expect(readFileSync(artifactPath(f.site, b.run, b.action, b.slot, "backup.json"))).toEqual(bBytes);
});
