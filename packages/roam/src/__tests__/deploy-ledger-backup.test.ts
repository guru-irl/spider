import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, onTestFinished, vi } from "vitest";
import * as ledger from '../deploy-ledger-backup';
import type {MigrationState,Pin} from '../fleet-migration';
import { canonicalJson,artifactPath, type Artifact, type Site, type Stage } from "../deploy-wire";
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
function snapshot(dir: string) {
  return readdirSync(dir).sort().filter(name => name.startsWith("store.db")).map(name => {
    const bytes = readFileSync(join(dir, name)); return { name, bytes: bytes.length, sha256: hash(bytes) };
  });
}
function manifest(site: Site, at: At, artifact: Artifact) {
  const bytes = readFileSync(artifactPath(site, at.run, at.action, at.slot, artifact.name));
  expect(hash(bytes)).toBe(artifact.sha256);
  return JSON.parse(bytes.toString()) as { files: Array<{ source: string; name: string }>; versions: Array<{ source: string; version: number | null }> };
}

// A main-file-only copy loses the committed row that exists solely in the WAL.
it("committed WAL is preserved", async () => {
  const f = fixture(), db = new Database(f.file);
  onTestFinished(() => { db.close(); });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items (id INTEGER)");
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("INSERT INTO items VALUES (42)");
  const before = snapshot(f.source), at = f.action("a");
  const artifact = await backup(f.site, f.inventory, "A", f.p, at);
  const set = manifest(f.site, at, artifact);
  expect(statSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, artifact.name))).mode & 0o7777).toBe(0o700);
  for (const row of set.files) expect(statSync(artifactPath(f.site, at.run, at.action, at.slot, row.name)).mode & 0o7777).toBe(0o600);
  const restore = join(f.root, "restore"); mkdirSync(restore, { mode: 0o700 });
  for (const row of set.files.filter(row => row.source.startsWith(f.file))) {
    copyFileSync(artifactPath(f.site, at.run, at.action, at.slot, row.name), join(restore, `store.db${row.source.slice(f.file.length)}`));
  }
  const restored = new Database(join(restore, "store.db"), { readonly: true, fileMustExist: true });
  try { expect(restored.prepare("SELECT id FROM items").all()).toEqual([{ id: 42 }]); } finally { restored.close(); }
  expect(snapshot(f.source)).toEqual(before);
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], f.p, f.action("c"))).rejects.toThrow();
});

// Checking only file sizes or Ledger tables misses changes to unrelated pages.
it("same-size non-Ledger page drift fails B", async () => {
  const f = fixture();
  const db = new Database(f.file); db.exec("CREATE TABLE note (value TEXT); INSERT INTO note VALUES ('before')"); db.close();
  const at = f.action("b"), artifact = await backup(f.site, f.inventory, "B", f.p, at);
  await verifyBackupSet(f.site, { artifact, from: at }, [f.file, f.transcript], f.p, f.action("c"));
  const size = statSync(f.file).size, changed = new Database(f.file);
  changed.exec("UPDATE note SET value='after!'"); changed.close();
  expect(statSync(f.file).size).toBe(size);
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file, f.transcript], f.p, f.action("d"))).rejects.toThrow();
});

// A crash before the final manifest must leave no independently verifiable set.
it("crash before publication leaves no valid set", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), p: BackupPorts = { ...f.p, async pin() { throw Error("interrupted"); } };
  await expect(backup(f.site, f.inventory, "A", p, at)).rejects.toThrow();
  const staged = readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")));
  expect(staged.some(name => name.startsWith("entry-"))).toBe(true);
  expect(staged).not.toContain("backup.json");
  const absent: Artifact = { name: "backup.json", sha256: "0".repeat(64), bytes: 1 };
  await expect(verifyBackupSet(f.site, { artifact: absent, from: at }, [f.file], f.p, f.action("c"))).rejects.toThrow();
});

// A fresh child transcript changes coverage even if every old file still matches.
it("does not expose raw pin errors", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const p: BackupPorts = { ...f.p, async pin() { throw Error("sensitive detail"); } };
  await expect(backup(f.site, f.inventory, "A", p, f.action("a"))).rejects.toThrow(/^backup-held$/);
});

it("rejects an added transcript under an untouched root", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  writeFileSync(join(f.state, "child.jsonl"), "child\n", { mode: 0o600 });
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.state], f.p, f.action("c"))).rejects.toThrow();
});

it("rejects a missing saved transcript", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  const row = manifest(f.site, at, artifact).files.find(item => item.source === f.transcript)!;
  unlinkSync(artifactPath(f.site, at.run, at.action, at.slot, row.name));
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.state], f.p, f.action("c"))).rejects.toThrow();
});

it("rejects a backup from a different run", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  const later = { ...f.action("c"), run: "00000000-0000-4000-8000-000000000003" };
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], f.p, later)).rejects.toThrow();
});

it("accepts overlapping inventory paths without losing coverage", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const inventory = { ...f.inventory, state: [f.source, f.state, f.transcript] };
  const at = f.action("a"), artifact = await backup(f.site, inventory, "A", f.p, at);
  const paths = manifest(f.site, at, artifact).files.map(row => row.source);
  expect(paths.filter(path => path === f.file)).toHaveLength(1);
  expect(paths.filter(path => path === f.transcript)).toHaveLength(1);
  await verifyBackupSet(f.site, { artifact, from: at }, [f.source], f.p, f.action("c"));
});

it("rejects quiet evidence invalidated by the final pin read", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  let reads = 0, becameBusy = false;
  const p: BackupPorts = { ...f.p,
    async pin(site, generation, digest) {
      if (++reads === 2) becameBusy = true;
      return f.p.pin(site, generation, digest);
    },
    async cold(site, where) {
      const proof = await f.p.cold(site, where);
      return becameBusy ? { ...proof, census: { ...proof.census, unknown: 1 } } : proof;
    },
  };
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], p, f.action("c"))).rejects.toThrow();
});

it("rejects a missing hub pin rather than recreating it", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  f.pins.delete("A");
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], f.p, f.action("c"))).rejects.toThrow();
  expect(f.pins.has("A")).toBe(false);
});

it("rejects a changed hub pin", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  f.pins.set("A", "f".repeat(64));
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], f.p, f.action("c"))).rejects.toThrow();
});

it("rejects a same-size modification to a saved member", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("b"), artifact = await backup(f.site, f.inventory, "B", f.p, at);
  const row = manifest(f.site, at, artifact).files.find(item => item.source === f.transcript)!;
  writeFileSync(artifactPath(f.site, at.run, at.action, at.slot, row.name), "two\n");
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.state], f.p, f.action("c"))).rejects.toThrow();
});

it("rejects a new shared-memory sidecar", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("b"), artifact = await backup(f.site, f.inventory, "B", f.p, at);
  writeFileSync(`${f.file}-shm`, "new", { mode: 0o600 });
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], f.p, f.action("c"))).rejects.toThrow();
  expect(readFileSync(`${f.file}-shm`, "utf8")).toBe("new");
});

it.each(["", "-wal", "-shm", "-journal"].flatMap(suffix => [0o660, 0o602].map(mode => ({ suffix, mode })))) ("refuses writable source $suffix mode $mode without modifying it", async ({ suffix, mode }) => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  if (suffix) writeFileSync(f.file + suffix, "unsafe", { mode: 0o600 });
  chmodSync(f.file + suffix, mode);
  const before = snapshot(f.source), at = f.action("a");
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).toEqual([]);
});

it("keeps independent A and B snapshots across a delivered edit", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("PRAGMA user_version=14; CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('before')"); db.close();
  const a = f.action("a"), first = await backup(f.site, f.inventory, "A", f.p, a);
  const changed = new Database(f.file); changed.exec("UPDATE item SET value='after!'"); changed.close();
  const b = f.action("b"), second = await backup(f.site, f.inventory, "B", f.p, b);
  await verifyBackupSet(f.site, { artifact: first, from: a }, [f.state], f.p, f.action("c"));
  await verifyBackupSet(f.site, { artifact: second, from: b }, [f.file, f.state], f.p, f.action("d"));
  const readValue = (at: At, artifact: Artifact) => {
    const row = manifest(f.site, at, artifact).files.find(item => item.source === f.file)!;
    const restored = join(f.root, `${at.action[0]}-restored.db`);
    copyFileSync(artifactPath(f.site, at.run, at.action, at.slot, row.name), restored);
    const copy = new Database(restored, { readonly: true });
    try { return copy.prepare("SELECT value FROM item").get(); } finally { copy.close(); }
  };
  expect(manifest(f.site, a, first).versions).toEqual([{ source: f.file, version: 14 }]);
  expect(readValue(a, first)).toEqual({ value: "before" });
  expect(readValue(b, second)).toEqual({ value: "after!" });
});

it("refuses hard-linked source members", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  linkSync(f.file, join(f.source, "alias.db"));
  const at = f.action("a"), before = snapshot(f.source);
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).toEqual([]);
});

it.each([0o770, 0o702])("refuses an unsafe source ancestor mode %s", async mode => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  chmodSync(f.source, mode);
  const before = snapshot(f.source), at = f.action("a");
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).toEqual([]);
});

it("rejects a database with mismatched WAL header bytes", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE item(id INTEGER)"); db.close();
  const bytes = readFileSync(f.file); expect([...bytes.subarray(18, 20)]).toEqual([2, 2]);
  bytes[19] = 1; writeFileSync(f.file, bytes);
  const before = snapshot(f.source), at = f.action("a");
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).not.toContain("backup.json");
});

it("stops after a destination write makes no progress", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  let attempts = 0;
  const spy = vi.spyOn(fs, "writeSync").mockImplementation(() => {
    if (++attempts === 1) return 0;
    throw Error("write repeated");
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const at = f.action("a");
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(attempts).toBe(1);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).not.toContain("backup.json");
});

it("holds before copying when the destination lacks space", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const spy = vi.spyOn(fs, "statfsSync").mockImplementation(() => ({ bavail: 0n, bsize: 1n }) as never);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const at = f.action("a"), before = snapshot(f.source);
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).toEqual([]);
});

it("refuses an unsafe stopped census", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const p: BackupPorts = { ...f.p, async cold(site, at) {
    const proof = await f.p.cold(site, at); return { ...proof, census: { ...proof.census, unknown: 1 } };
  } };
  const at = f.action("a"), before = snapshot(f.source);
  await expect(backup(f.site, f.inventory, "A", p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).toEqual([]);
});

it("does not publish when strict restarter evidence is lost after pinning", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  let pinned = false;
  const p: BackupPorts = { ...f.p,
    async pin(site, generation, digest) { pinned = true; return f.p.pin(site, generation, digest); },
    async cold(site, at) {
      const proof = await f.p.cold(site, at);
      return pinned ? { ...proof, restarters: { ok: false, reason: "unavailable", strictness: "migration" } } : proof;
    },
  };
  const at = f.action("a");
  await expect(backup(f.site, f.inventory, "A", p, at)).rejects.toThrow();
  expect(pinned).toBe(true);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).not.toContain("backup.json");
});

it.each(["-journal", "-mj123456789"]) ("preserves %s but will not qualify it for migration", async suffix => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  writeFileSync(f.file + suffix, "journal data", { mode: 0o600 });
  const before = snapshot(f.source), at = f.action("a"), artifact = await backup(f.site, f.inventory, "A", f.p, at);
  const row = manifest(f.site, at, artifact).files.find(item => item.source === f.file + suffix);
  expect(row).toBeDefined();
  expect(readFileSync(artifactPath(f.site, at.run, at.action, at.slot, row!.name), "utf8")).toBe("journal data");
  await expect(verifyBackupSet(f.site, { artifact, from: at }, [f.file], f.p, f.action("c"))).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
});

it("refuses a database with a foreign key violation", async () => {
  const f = fixture(), db = new Database(f.file);
  db.exec("PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(pid INTEGER REFERENCES parent(id)); INSERT INTO child VALUES(9)"); db.close();
  const at = f.action("a"), before = snapshot(f.source);
  await expect(backup(f.site, f.inventory, "A", f.p, at)).rejects.toThrow();
  expect(snapshot(f.source)).toEqual(before);
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).not.toContain("backup.json");
});

it("does not publish when the source changes while its pin is recorded", async () => {
  const f = fixture(), db = new Database(f.file); db.exec("CREATE TABLE item (id INTEGER)"); db.close();
  const at = f.action("a"), p: BackupPorts = { ...f.p, async pin(site, generation, digest) {
    writeFileSync(f.transcript, "two\n"); return f.p.pin(site, generation, digest);
  } };
  await expect(backup(f.site, f.inventory, "A", p, at)).rejects.toThrow();
  expect(readFileSync(f.transcript, "utf8")).toBe("two\n");
  expect(readdirSync(dirname(artifactPath(f.site, at.run, at.action, at.slot, "backup.json")))).not.toContain("backup.json");
});


it('sync reads the exact A copies, never a replacement file or the live catalog',async()=>{
  const f=fixture(),at=f.action('a');
  const catalog=join(f.root,'spider.db'),journal=join(f.root,'roam/journal.db'),config=join(f.root,'roam/config.json');
  mkdirSync(dirname(journal),{mode:0o700});
  for(const file of [catalog,journal]){
    const db=new Database(file);db.exec('CREATE TABLE item (id INTEGER)');db.close();chmodSync(file,0o600);
  }
  writeFileSync(config,'{}',{mode:0o600});
  const inventory={...f.inventory,stores:[catalog,journal],state:[...f.inventory.state,config]};
  const ref={from:at,artifact:await backup(f.site,inventory,'A',f.p,at)};
  const copies=verifiedSyncCopies(f.site,ref);
  expect(copies.catalog).not.toBe(catalog);
  expect(copies.journal).not.toBe(journal);
  expect([...copies.stores()].sort()).toEqual([copies.catalog,copies.journal].sort());
  expect(readFileSync(copies.catalog)).toEqual(readFileSync(catalog));
  expect(readFileSync(copies.journal)).toEqual(readFileSync(journal));
  expect(copies.configSha256).toBe(hash(Buffer.from('{}')));
  writeFileSync(copies.journal,'changed');
  expect(()=>verifiedSyncCopies(f.site,ref)).toThrow('backup-held');
});

it('pins the candidate once, verifies it after worker restart and never recreates a missing pin',async()=>{
  const f=fixture(),from=f.action('a'),read=f.action('b');
  const db=new Database(f.file);db.exec('CREATE TABLE items(id INTEGER)');db.close();
  const at=(name:string)=>artifactPath(f.site,run,from.action,'act',name);
  const write=ledger.candidatePorts(f.site,from,'A',f.p.cold,'capture');
  const artifact=await backup(f.site,f.inventory,'A',write,from),ref={artifact,from};
  expect(JSON.parse(readFileSync(at('backup-pin.json'),'utf8'))).toEqual({machine:f.site.machine,from,generation:'A',sha256:artifact.sha256});
  const reopen=()=>ledger.candidatePorts(f.site,from,'A',f.p.cold,'readback');
  await verifyBackupSet(f.site,ref,[f.file],reopen(),read);
  await expect(write.pin(f.site,'A',artifact.sha256)).rejects.toThrow();
  await expect(reopen().pin(f.site,'B',artifact.sha256)).rejects.toThrow();
  unlinkSync(at('backup-pin.json'));
  await expect(verifyBackupSet(f.site,ref,[f.file],reopen(),read)).rejects.toThrow('backup-held');
  expect(()=>readFileSync(at('backup-pin.json'))).toThrow();
});

it.each(['A','B'] as const)('checks all eight original %s manifests and the exact transferred bytes before hub publication',async generation=>{
  const f=fixture(),from=f.action('a'),parent='9'.repeat(64),hub=f.site.machine;
  f.site.role='hub';
  const db=new Database(f.file);db.exec('CREATE TABLE items(id INTEGER)');db.close();
  const artifact=await backup(f.site,f.inventory,generation,f.p,from);
  const base=manifest(f.site,from,artifact);
  const backups:Pin[]=[{machine:hub,ref:{from,artifact}}],source=[...backups];
  const transfers:{kind:'transfer';parent:string;source:Pin;pin:Pin}[]=[];
  for(let i=1;i<=7;i++){
    const machine=`11111111-1111-4111-8111-00000000000${i}`,origin={...from,action:hash(Buffer.from(machine))};
    const local={run,action:String(i).repeat(64),slot:'in'};
    const path=artifactPath(f.site,run,local.action,local.slot,'backup.json');
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    const data=Buffer.from(canonicalJson({...base,machine,from:origin}));writeFileSync(path,data,{mode:0o600});
    const file={name:'backup.json',bytes:data.length,sha256:hash(data)};
    backups.push({machine,ref:{from:local,artifact:file}});source.push({machine,ref:{from:origin,artifact:file}});
    transfers.push({kind:'transfer',parent,source:source[i],pin:{machine:hub,ref:backups[i].ref}});
  }
  const machines=source.map(p=>p.machine),verb=generation==='A'?'db:backup-a':'db:backup-b';
  const children=source.map(pin=>({target:pin.machine,parent,action:pin.ref.from.action,verb,result:{outcome:'success',pin}}));
  const state={spec:{machines,hub,run},children,transfers} as unknown as MigrationState;
  const check=()=>ledger.backupIndex(f.site,state,parent,generation,{version:1,generation,backups});
  expect(check()).toEqual({version:1,generation,run,parent,backups:source});
  transfers[2].parent='1'.repeat(64);expect(check).toThrow();transfers[2].parent=parent;
  const copy=backups[2];backups[2]=backups[3];expect(check).toThrow();backups[2]=copy;
  const last=backups[7].ref;writeFileSync(artifactPath(f.site,run,last.from.action,'in','backup.json'),'{}');
  expect(check).toThrow();
});


it.each([false,true])('selects only changed stores for table validation, transcript drift %s',async drift=>{
  const f=fixture(),db=new Database(f.file);
  db.exec('CREATE TABLE items (id INTEGER)');db.close();
  const a=f.action('a'),b=f.action('b');
  const before={from:a,artifact:await backup(f.site,f.inventory,'A',f.p,a)};
  const next=new Database(f.file);next.exec('INSERT INTO items VALUES (1)');next.close();
  if(drift)writeFileSync(f.transcript,'changed');
  const after={from:b,artifact:await backup(f.site,f.inventory,'B',f.p,b)};
  const changed=()=>verifiedSyncChanges(f.site,before,after);
  if(drift){expect(changed).toThrow('backup-held');return;}
  const pairs=changed();expect(pairs).toHaveLength(1);
  expect(pairs[0].before).not.toBe(f.file);expect(pairs[0].after).not.toBe(f.file);
  expect(readFileSync(pairs[0].after)).toEqual(readFileSync(f.file));
  expect(()=>verifiedSyncChanges(f.site,after,before)).toThrow();
  writeFileSync(pairs[0].before,'substitution');expect(changed).toThrow();
});


it.each(['copy','slot'])('rejects a readable but non-private backup %s',async kind=>{
  const f=fixture(),db=new Database(f.file);db.exec('CREATE TABLE item(id INTEGER)');db.close();
  const at=f.action('a'),artifact=await backup(f.site,f.inventory,'A',f.p,at);
  const row=manifest(f.site,at,artifact).files.find(entry=>entry.source===f.transcript)!;
  const copy=artifactPath(f.site,at.run,at.action,at.slot,row.name);
  await verifyBackupSet(f.site,{artifact,from:at},[f.state],f.p,f.action('b'));
  if(kind==='copy')chmodSync(copy,0o644);else chmodSync(dirname(copy),0o755);
  await expect(verifyBackupSet(f.site,{artifact,from:at},[f.state],f.p,f.action('c'))).rejects.toThrow('backup-held');
});


// The temporary validation copy is not a wire artifact. It needs the same
// output protection even without the independent artifact path check.
it.each(['file','directory'])('holds a non-private validation %s before pinning',async kind=>{
  const f=fixture(),db=new Database(f.file);db.exec('CREATE TABLE item(id INTEGER)');db.close();
  const at=f.action('a'),make=fs.mkdtempSync,chmod=fs.fchmodSync;
  let validation:string|undefined;
  const directory=vi.spyOn(fs,'mkdtempSync').mockImplementation(((prefix:string)=>{
    const dir=make(prefix);
    if(prefix.endsWith('.validate-')){
      validation=dir;
      if(kind==='directory')chmodSync(dir,0o755);
    }
    return dir;
  }) as typeof fs.mkdtempSync);
  const file=vi.spyOn(fs,'fchmodSync').mockImplementation((fd,mode)=>{
    if(validation && kind==='file'){validation=undefined;chmod(fd,0o644);}else chmod(fd,mode);
  });
  onTestFinished(()=>{directory.mockRestore();file.mockRestore();syncBuiltinESMExports();});syncBuiltinESMExports();
  await expect(backup(f.site,f.inventory,'A',f.p,at)).rejects.toThrow('backup-held');
  expect(f.pins.size).toBe(0);
});
