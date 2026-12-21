import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { userInfo } from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { openSqliteRaw } from "@spider/db-core";
import * as dbCore from "@spider/db-core";
import { claimIdLock } from "@spider/herdr/sessions/id-lock";
import { canonicalJson } from "../deploy-wire";
import { setAdmission } from "../deploy-admission";
import { collectOffline } from "../ledger-upgrade-inventory";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { createRetireHolderPort, parseRetireLsof, parseRetireProcessTable, retireStores, selectRetireCandidates, verifyRetireAudit, verifyRetireCoverage } from "../store-retire";
import { linuxRetireScan, parseLinuxUidMin, productionHolders } from '../store-holders';
import { main as cliMain } from "../cli";

it('decodes raw lsof UTF-8 bytes and hexadecimal escapes without Unicode normalization',()=>{
  const nfd='Re\u0301sume\u0301.txt';
  const raw=Buffer.concat([Buffer.from('p42\0fcwd\0tDIR\0n/private\0f3r\0tREG\0D0x01\0i123\0n/private/R\\xc3\\xa9sum\\xc3\\xa9.txt\0f4r\0tREG\0D0x01\0i124\0n/private/'),Buffer.from(nfd),Buffer.from('\0')]);
  expect(parseRetireLsof(raw).map(row=>row.path)).toEqual(['/private','/private/Résumé.txt',`/private/${nfd}`]);
  const bad=Buffer.from('p42\0fcwd\0tDIR\0n/private/\\xzz\0');expect(()=>parseRetireLsof(bad)).toThrow();
});

it('uses Linux UID_MIN instead of the Darwin human-account threshold',async()=>{
  expect(parseLinuxUidMin('# comment\nUID_MIN 1200\n')).toBe(1200);
  expect(parseLinuxUidMin('# no setting\n')).toBe(1000);
  expect(()=>parseLinuxUidMin('UID_MIN nope\n')).toThrow();
  const rows=[{pid:1,uid:600},{pid:2,uid:1200}],probe=async()=> 'absent' as const;
  const result=await verifyRetireCoverage(rows,[],probe,501,[],1200);
  expect(result.trustedUids).toEqual({'600':1});expect(result.otherUids).toEqual({'1200':1});
});

const noHolders = { inspect: async () => ({ sessions: [] as string[], cwds: [] as string[] }) };
const main: typeof cliMain = (argv, io, options) => cliMain(argv, io, { ...options, retireHolders: noHolders });

const machine = "11111111-1111-4111-8111-111111111111";
const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function fixture(kind: "absent-registration" | "stub-store" = "absent-registration", privateStore = false) {
  const global = createReplica("global", machine);
  const anchor = join(global.root, "anchor");
  mkdirSync(anchor);
  const project = join(anchor, "deleted");
  const dbPath = privateStore ? join(global.root, "roam", "stores", "stub.db") : join(project, ".spider", "project.db");
  if (kind === "stub-store") {
    mkdirSync(project, { recursive: true });
    mkdirSync(privateStore ? join(global.root, "roam", "stores") : join(project, ".spider"), { recursive: true });
    const stub = openSqliteRaw(dbPath);
    stub.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); CREATE TABLE todos(id INTEGER PRIMARY KEY, done INTEGER NOT NULL); PRAGMA user_version=13");
    stub.close();
  }
  mkdirSync(join(global.root, "roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(global.root, "roam", "config.json"), "{}", { mode: 0o600 });
  global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
    .run(project, project, dbPath);
  const row = global.db.prepare("SELECT * FROM projects WHERE project_key=?").get(project);
  const rowDigest = createHash("sha256").update(canonicalJson(row)).digest("hex");
  const entry = { kind, projectKey: project, dbPath, realPath: project, rowDigest };
  global.db.close();
  renameSync(join(global.root, "store.db"), join(global.root, "spider.db"));
  const expectFile = join(global.root, "expect.json");
  writeFileSync(expectFile, canonicalJson([entry]), { mode: 0o600 });
  const protectFile = join(global.root, "default-protect.txt");
  writeFileSync(protectFile, "", { mode: 0o600 });
  const catalog = join(global.root, "spider.db");
  const edit = (sql: string, ...args: unknown[]) => {
    const db = openSqliteRaw(catalog, { fileMustExist: true });
    try { db.prepare(sql).run(...args); } finally { db.close(); }
  };
  const rows = (sql: string, ...args: unknown[]) => {
    const db = openSqliteRaw(catalog, { fileMustExist: true });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  return { root: global.root, anchor, project, dbPath, expectFile, protectFile, entry, edit, rows, holders: noHolders };
}

it("rejects a writable ancestor above the nearest absent-path parent",async()=>{
  const f=fixture(); chmodSync(f.root,0o775);
  try { await expect(retireStores(f)).rejects.toThrow("ancestor-unsafe"); }
  finally { chmodSync(f.root,0o700); }
});
it("keeps spaces at the end of protected paths",async()=>{
  const f=fixture(), protectedPath=f.project+" ";
  writeFileSync(f.protectFile,protectedPath+"\n");
  expect((await retireStores(f)).plan.protection.paths).toEqual([protectedPath]);
});
it("runs the cold callback before taking a catalog write descriptor",async()=>{
  const f=fixture(), preview=await retireStores(f);
  await setAdmission(f.root,run,"closed");
  const beforeCommit=vi.fn(async()=>{
    const probe=openSqliteRaw(join(f.root,"spider.db"),{fileMustExist:true});
    try {probe.pragma("busy_timeout=0");probe.exec("BEGIN IMMEDIATE; ROLLBACK");} finally {probe.close();}
  });
  await retireStores({...f,confirm:preview.digest,beforeCommit});
  expect(beforeCommit).toHaveBeenCalledOnce();
});
it("rechecks absence after the commit callback",async()=>{
  const f=fixture(), preview=await retireStores(f);
  await setAdmission(f.root,run,"closed");
  await expect(retireStores({...f,confirm:preview.digest,beforeCommit:async()=>{mkdirSync(f.project);}})).rejects.toThrow("path-present");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});
it("allows read-only access but not writes from other Linux users",async()=>{
  const f=fixture("stub-store"),uid=process.getuid!(); chmodSync(f.dbPath,0o644);
  const holders=createRetireHolderPort({
    scan:async()=>({platform:"linux",uid,processes:[{pid:10,uid},{pid:11,uid:uid+2000}],observed:[10],rows:[{pid:10,fd:"cwd",path:f.anchor}]}),
    probe:async()=>"live",birth:async()=>"birth",
  });
  chmodSync(dirname(f.dbPath),0o755);
  await expect(retireStores({...f,holders})).rejects.toThrow("cwd-unknown");
  chmodSync(f.dbPath,0o664);
  await expect(retireStores({...f,holders})).rejects.toThrow("holder-unknown");
});

it("holds a live binding and its dependent project while selecting an independent project", async () => {
  const f=fixture(), other=join(f.anchor,"other"), otherDb=join(other,".spider","project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)",other,other,otherDb);
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)","missing-session",f.project);
  const bindingRow=f.rows("SELECT * FROM session_bindings WHERE session_id=?","missing-session")[0];
  const otherRow=f.rows("SELECT * FROM projects WHERE project_key=?",other)[0];
  const binding={kind:"stale-binding",sessionId:"missing-session",worktreeRoot:f.project,rowDigest:rowHash(bindingRow)};
  const independent={kind:"absent-registration",projectKey:other,realPath:other,dbPath:otherDb,rowDigest:rowHash(otherRow)};
  const before=readFileSync(join(f.root,"spider.db"));
  const holders={inspect:async()=>({sessions:["missing-session"],cwds:[] as string[]})};
  const selected=await selectRetireCandidates(f.root,f.protectFile,holders);
  expect(selected.held).toEqual([{entry:f.entry,reason:"binding-live"},{entry:binding,reason:"binding-live"}]);
  expect(selected.entries).toEqual([independent]);
  expect(selected.counts).toEqual({absent:1,stub:0,legacy:0,staleBinding:0,orphanBinding:0});
  expect(readFileSync(join(f.root,"spider.db"))).toEqual(before);
});

it("records an unlocated transcript only after proving the stale binding root absent", async () => {
  const f = fixture();
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  const preview = await retireStores(f);
  expect(preview.plan.observations).toContainEqual(expect.objectContaining({
    entry: bindingEntry(f), liveness: expect.objectContaining({ transcript: "transcript-unlocated" }),
  }));
  mkdirSync(f.project);
  await expect(retireStores(f)).rejects.toThrow("path-present");
});

it.each(['absent-registration','stub-store'] as const)('holds %s cwd-dependent retirement for another macOS human',async kind=>{
  const f=fixture(kind),uid=process.getuid!(),foreign=uid===501?502:501;
  if (kind==='stub-store') {chmodSync(f.dbPath,0o600);chmodSync(dirname(f.dbPath),0o700);}
  if (kind==='absent-registration') {
    f.edit('INSERT INTO session_bindings VALUES (?,?,1)','session',f.project);
    writeFileSync(f.expectFile,canonicalJson([f.entry,bindingEntry(f)]),{mode:0o600});
  }
  const port=(users:readonly {pid:number;uid:number}[],cwd:string)=>createRetireHolderPort({
    scan:async()=>({platform:'darwin',uid,processes:users,observed:[10],rows:[{pid:10,fd:'cwd',path:cwd}]}),
    probe:async()=> 'live',birth:async()=> 'birth',
  });
  const rootOnly=[{pid:1,uid:0},{pid:10,uid}],other=[...rootOnly,{pid:11,uid:foreign}];
  await expect(retireStores({...f,holders:port(other,f.anchor)})).rejects.toThrow('cwd-unknown');
  const selected=await selectRetireCandidates(f.root,f.protectFile,port(other,f.anchor));
  expect(selected.entries).toEqual([]);expect(selected.held.every(item=>item.reason==='cwd-unknown')).toBe(true);
  await expect(retireStores({...f,holders:port(rootOnly,f.anchor)})).resolves.toBeDefined();
  if (kind==='absent-registration') {
    const deleted=createRetireHolderPort({scan:async()=>({platform:'darwin',uid,processes:rootOnly,observed:[10],rows:[{pid:10,fd:'cwd',path:`${join(f.project,'child')} (deleted)`,deleted:true}]}),probe:async()=> 'live',birth:async()=> 'birth'});
    await expect(retireStores({...f,holders:deleted})).rejects.toThrow('live-cwd-protected');
  } else await expect(retireStores({...f,holders:port(rootOnly,f.project)})).rejects.toThrow('live-cwd-protected');
});

it("holds only a deleted cwd inside a selected candidate", async () => {
  const f = fixture(), cwd = join(f.project, "child");
  const scan = (directory: string) => createRetireHolderPort({
    scan: async () => [{ pid: 123, fd: "cwd", path: `${directory} (deleted)` }], birth: async () => "birth",
  });
  await expect(retireStores({ ...f, holders: scan(cwd) })).rejects.toThrow("live-cwd-protected");
  await expect(retireStores({ ...f, holders: scan(join(f.anchor, "elsewhere")) })).resolves.toBeDefined();
});

it("does not mistake a live cwd ending in the deleted marker for another directory", async () => {
  const f=fixture("stub-store"), named=`${f.project} (deleted)`;
  renameSync(f.project,named);
  const dbPath=join(named,".spider","project.db");
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?",named,named,dbPath,f.project);
  const row=f.rows("SELECT * FROM projects WHERE project_key=?",named)[0];
  writeFileSync(f.expectFile,canonicalJson([{kind:"stub-store",projectKey:named,realPath:named,dbPath,rowDigest:rowHash(row)}]),{mode:0o600});
  const holders=createRetireHolderPort({scan:async()=>[{pid:123,fd:"cwd",path:named}],birth:async()=>"birth"});
  await expect(retireStores({...f,holders})).rejects.toThrow("live-cwd-protected");
});

it("previews an absent project without changing the catalog", async () => {
  const f = fixture(), catalog = join(f.root, "spider.db");
  const before = readFileSync(catalog);
  const plan = await retireStores(f);
  expect(plan.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(plan.entries).toHaveLength(1);
  expect(readFileSync(catalog)).toEqual(before);
  expect(existsSync(`${catalog}-wal`)).toBe(false);
  expect(existsSync(`${catalog}-shm`)).toBe(false);
});

it("refuses an absent registration when its root is still present", async () => {
  const f = fixture(); mkdirSync(f.project);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("does not prove absence for a case-aliased existing root", async () => {
  const f = fixture(), existing = join(f.anchor, "DELETED"), dbPath = join(f.project, "custom.db"); mkdirSync(existing);
  f.edit("UPDATE projects SET db_path=? WHERE project_key=?", dbPath, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, dbPath, rowDigest: rowHash(row) }]), { mode: 0o600 });
  const original = fs.lstatSync, originalReal = fs.realpathSync, alternate = join(f.root, "Anchor");
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) =>
    original(name === f.project ? existing : name === alternate ? f.anchor : name, options as never)) as typeof fs.lstatSync);
  vi.spyOn(fs, "realpathSync").mockImplementation(((name: fs.PathLike, options?: unknown) =>
    originalReal(name === f.project ? existing : name, options as never)) as typeof fs.realpathSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores(f)).rejects.toThrow("path-present");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("proves absence through a case-aliased ancestor on an insensitive volume", async () => {
  const f = fixture(), alias = join(f.root, "Anchor"), project = join(alias, "missing"), dbPath = join(project, "custom.db");
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?", project, project, dbPath, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, projectKey: project, realPath: project, dbPath, rowDigest: rowHash(row) }]), { mode: 0o600 });
  const original = fs.lstatSync, originalReal = fs.realpathSync, home = originalReal(userInfo().homedir);
  const homeName = basename(home), homeAlias = join(dirname(home), homeName.replace(/[A-Za-z]/, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
  const actual = (name: fs.PathLike) => name === homeAlias ? home : typeof name === "string" && (name === alias || name.startsWith(`${alias}/`)) ? `${f.anchor}${name.slice(alias.length)}` : name;
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => original(actual(name), options as never)) as typeof fs.lstatSync);
  vi.spyOn(fs, "realpathSync").mockImplementation(((name: fs.PathLike, options?: unknown) => originalReal(actual(name), options as never)) as typeof fs.realpathSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores(f)).resolves.toMatchObject({ entries: [{ projectKey: project }] });
});

it("rejects an absence proof through a symlinked ancestor", async () => {
  const f = fixture(), alias = join(f.root, "linked-anchor"), project = join(alias, "missing"), dbPath = join(project, "custom.db");
  symlinkSync(f.anchor, alias);
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?", project, project, dbPath, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, projectKey: project, realPath: project, dbPath, rowDigest: rowHash(row) }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("ancestor-unsafe");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it.each(["binding", "route"] as const)("refuses a %s reference without deleting it", async reference => {
  const f = fixture();
  if (reference === "binding") f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "s", f.project);
  else f.edit("INSERT INTO run_routes VALUES (?,?,?)", "r", "s", f.dbPath);
  await expect(retireStores(f)).rejects.toThrow(reference);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses the whole set when a path is protected", async () => {
  const f = fixture(), protectFile = join(f.root, "protect.txt");
  writeFileSync(protectFile, `# protected root\n${f.root}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses retirement without an explicit protect file", async () => {
  const f = fixture();
  // @ts-expect-error Exercise an untyped caller that omits the required file.
  await expect(retireStores({ root: f.root, expectFile: f.expectFile })).rejects.toThrow("protect-required");
});

it("protects canonical targets named through symlinks", async () => {
  const f = fixture(), alias = join(f.root, "alias"), protectFile = join(f.root, "protect-alias.txt");
  symlinkSync(f.anchor, alias);
  writeFileSync(protectFile, `${join(alias, "deleted")}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
});

function caseInsensitiveAnchor(anchor: string): void {
  const original = fs.lstatSync, alternate = join(dirname(anchor), "Anchor");
  // Model only the case probe; all other path operations use the real filesystem.
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) =>
    original(name === alternate ? anchor : name, options as never)) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
}

it("protects case variants on a case-insensitive volume", async () => {
  const f = fixture(), protectFile = join(f.root, "protect-case.txt");
  caseInsensitiveAnchor(f.anchor);
  writeFileSync(protectFile, `${join(f.anchor, "DELETED")}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
});

it("keeps distinct names separate on a case-sensitive volume", async () => {
  const f = fixture(), protectFile = join(f.root, "protect-sensitive.txt"), original = fs.lstatSync, alternate = join(f.root, "Anchor");
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    if (name === alternate) throw Object.assign(Error("not found"), { code: "ENOENT" });
    return original(name, options as never);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  writeFileSync(protectFile, `${join(f.anchor, "DELETED")}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).resolves.toMatchObject({ entries: [f.entry] });
});

it("holds a deleted cwd below a case- and Unicode-equivalent absent root", async () => {
  const f=fixture(),project=join(f.anchor,"e\u0301xample"),dbPath=join(project,".spider","project.db");
  caseInsensitiveAnchor(f.anchor);
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?",project,project,dbPath,f.project);
  const row=f.rows("SELECT * FROM projects WHERE project_key=?",project)[0];
  writeFileSync(f.expectFile,canonicalJson([{...f.entry,projectKey:project,realPath:project,dbPath,rowDigest:rowHash(row)}]),{mode:0o600});
  const holders=createRetireHolderPort({scan:async()=>[{pid:123,fd:"cwd",path:`${join(f.anchor,"ÉXAMPLE","child")} (deleted)`,deleted:true}],birth:async()=>"birth"});
  await expect(retireStores({...f,holders})).rejects.toThrow("live-cwd-protected");
});

it("protects canonically equivalent Unicode names on a case-insensitive volume", async () => {
  const f = fixture(), project = join(f.anchor, "e\u0301xample"), dbPath = join(project, ".spider", "project.db");
  caseInsensitiveAnchor(f.anchor);
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?", project, project, dbPath, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, projectKey: project, realPath: project, dbPath, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  const protectFile = join(f.root, "protect-unicode.txt");
  writeFileSync(protectFile, `${join(f.anchor, "ÉXAMPLE")}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
});

it("refuses a changed row or an incorrect plan digest at confirmation", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: "0".repeat(64) })).rejects.toThrow("plan-drift");
  f.edit("UPDATE projects SET name='changed' WHERE project_key=?", f.project);
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("binds the audit to the action and rejects artifact, admission, and post-state drift",async()=>{
  const f=fixture(),action="a".repeat(64),runDir=join(f.root,"deploy-runs"),slot=join(runDir,run,action,"act");
  mkdirSync(slot,{recursive:true,mode:0o700});
  const authorization={site:{root:f.root,agentDir:f.root,machine,role:"hub" as const,runDir},run,action,inputsSha256:"b".repeat(64),
    expectSha256:createHash("sha256").update(readFileSync(f.expectFile)).digest("hex"),protectSha256:createHash("sha256").update(readFileSync(f.protectFile)).digest("hex")};
  const preview=await retireStores({...f,authorization});
  await setAdmission(f.root,run,"closed");
  await expect(retireStores({...f,authorization:{...authorization,protectSha256:"c".repeat(64)},confirm:preview.digest})).rejects.toThrow();
  await expect(retireStores({...f,authorization:{...authorization,run:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"},confirm:preview.digest})).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  const result=await retireStores({...f,authorization,confirm:preview.digest});
  expect(result.audit).toBe(join(slot,"retire-audit.json"));
  expect(verifyRetireAudit(f.root,authorization)).toBe("committed");
  expect(()=>verifyRetireAudit(f.root,{...authorization,inputsSha256:"d".repeat(64)})).toThrow();
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)",join(f.anchor,"new"),join(f.anchor,"new"),join(f.anchor,"new","p.db"));
  expect(verifyRetireAudit(f.root,authorization)).toBe("drift");
});

it.each(["cold census", "catalog check"] as const)("marks the prepared audit rolled back after a %s failure", async failure => {
  const f = fixture(), action = "a".repeat(64), runDir = join(f.root, "deploy-runs"), slot = join(runDir, run, action, "act");
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  const authorization = { site: { root: f.root, agentDir: f.root, machine, role: "hub" as const, runDir }, run, action, inputsSha256: "b".repeat(64),
    expectSha256: createHash("sha256").update(readFileSync(f.expectFile)).digest("hex"), protectSha256: createHash("sha256").update(readFileSync(f.protectFile)).digest("hex") };
  const preview = await retireStores({ ...f, authorization });
  await setAdmission(f.root, run, "closed");
  const catalog = join(f.root, "spider.db"), extraLink = join(f.root, "catalog-extra-link");
  const original = dbCore.openSqliteRaw;
  let afterCensus = false;
  const spy = vi.spyOn(dbCore, "openSqliteRaw").mockImplementation(((file: string, ...args: unknown[]) => {
    const db = Reflect.apply(original, undefined, [file, ...args]);
    if (failure === "catalog check" && afterCensus && file === catalog) linkSync(catalog, extraLink);
    return db;
  }) as typeof dbCore.openSqliteRaw);
  onTestFinished(() => spy.mockRestore());
  await expect(retireStores({ ...f, authorization, confirm: preview.digest, beforeCommit: async () => {
    afterCensus = true;
    if (failure === "cold census") throw Error("fixture-census-failed");
  } })).rejects.toThrow(failure === "cold census" ? "fixture-census-failed" : "catalog-changed");
  spy.mockRestore();
  if (existsSync(extraLink)) rmSync(extraLink);
  expect(existsSync(join(slot, "retire-audit.rolled-back.json"))).toBe(true);
  expect(verifyRetireAudit(f.root, authorization)).toBe("not-committed");
  f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  expect(verifyRetireAudit(f.root, authorization)).toBe("drift");
});

it("refuses a prepared audit changed during the cold callback",async()=>{
  const f=fixture(),action="a".repeat(64),runDir=join(f.root,"deploy-runs"),slot=join(runDir,run,action,"act");
  mkdirSync(slot,{recursive:true,mode:0o700});
  const authorization={site:{root:f.root,agentDir:f.root,machine,role:"hub" as const,runDir},run,action,inputsSha256:"b".repeat(64),
    expectSha256:createHash("sha256").update(readFileSync(f.expectFile)).digest("hex"),protectSha256:createHash("sha256").update(readFileSync(f.protectFile)).digest("hex")};
  const preview=await retireStores({...f,authorization});await setAdmission(f.root,run,"closed");
  const audit=join(slot,"retire-audit.json");
  await expect(retireStores({...f,authorization,confirm:preview.digest,beforeCommit:async()=>{
    const probe=openSqliteRaw(join(f.root,"spider.db"),{fileMustExist:true});
    try {probe.pragma("busy_timeout=0");probe.exec("BEGIN IMMEDIATE; ROLLBACK");} finally {probe.close();}
    expect(existsSync(audit)).toBe(true);
    writeFileSync(audit,"{}");
  }})).rejects.toThrow("audit-changed");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  expect(()=>verifyRetireAudit(f.root,authorization)).toThrow();
});

it("refuses catalog drift after preparing a bound audit",async()=>{
  const f=fixture(),action="a".repeat(64),runDir=join(f.root,"deploy-runs"),slot=join(runDir,run,action,"act");
  mkdirSync(slot,{recursive:true,mode:0o700});
  const authorization={site:{root:f.root,agentDir:f.root,machine,role:"hub" as const,runDir},run,action,inputsSha256:"b".repeat(64),
    expectSha256:createHash("sha256").update(readFileSync(f.expectFile)).digest("hex"),protectSha256:createHash("sha256").update(readFileSync(f.protectFile)).digest("hex")};
  const preview=await retireStores({...f,authorization});await setAdmission(f.root,run,"closed");
  await expect(retireStores({...f,authorization,confirm:preview.digest,beforeCommit:async()=>{
    f.edit("UPDATE projects SET name='changed' WHERE project_key=?",f.project);
  }})).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  expect(verifyRetireAudit(f.root,authorization)).toBe("drift");
});

it("a prepared audit classifies a pre-commit interruption and rejects a corrupt rollback marker",async()=>{
  const f=fixture(),action="a".repeat(64),runDir=join(f.root,"deploy-runs"),slot=join(runDir,run,action,"act");
  mkdirSync(slot,{recursive:true,mode:0o700});
  const authorization={site:{root:f.root,agentDir:f.root,machine,role:"hub" as const,runDir},run,action,inputsSha256:"b".repeat(64),
    expectSha256:createHash("sha256").update(readFileSync(f.expectFile)).digest("hex"),protectSha256:createHash("sha256").update(readFileSync(f.protectFile)).digest("hex")};
  const preview=await retireStores({...f,authorization});await setAdmission(f.root,run,"closed");
  const audit=join(slot,"retire-audit.json"),marker=join(slot,"retire-audit.rolled-back.json"),original=fs.fsyncSync;
  let interrupted=false;
  vi.spyOn(fs,"fsyncSync").mockImplementation(fd=>{
    const descriptor=fs.fstatSync(fd);
    if (!interrupted && existsSync(audit)) {const st=statSync(audit);if(st.dev===descriptor.dev && st.ino===descriptor.ino){original(fd);interrupted=true;throw Error("interrupted-before-commit");}}
    original(fd);
  });
  syncBuiltinESMExports();onTestFinished(()=>{vi.restoreAllMocks();syncBuiltinESMExports();});
  await expect(retireStores({...f,authorization,confirm:preview.digest})).rejects.toThrow("interrupted-before-commit");
  expect(interrupted).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  expect(verifyRetireAudit(f.root,authorization)).toBe("not-committed");
  const saved=readFileSync(marker);writeFileSync(marker,"{}");
  expect(()=>verifyRetireAudit(f.root,authorization)).toThrow();
  writeFileSync(marker,saved);
  expect(verifyRetireAudit(f.root,authorization)).toBe("not-committed");
});

it("requires closed enrolled admission before confirmation", async () => {
  const f = fixture(), preview = await retireStores(f);
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("admission");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(result.audit).toBeTruthy();
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
});

it.each(["services", "roster", "normal"] as const)("refuses enrolled admission mode %s", async mode => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, mode);
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("admission-not-closed");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("rechecks admission inside the write transaction", async () => {
  const f = fixture(), preview = await retireStores(f), catalog = join(f.root, "spider.db");
  await setAdmission(f.root, run, "closed");
  const state = join(f.root, "roam", "deploy-admission.json"), original = fs.lstatSync;
  let calls = 0, changed = false;
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    const result = original(name, options as never);
    if (name === catalog && ++calls === 5) {
      const admission = JSON.parse(readFileSync(state, "utf8"));
      const next = `${state}.next`;
      writeFileSync(next, JSON.stringify({ ...admission, mode: "services" }), { mode: 0o600 });
      renameSync(next, state);
      changed = true;
    }
    return result;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("admission-changed");
  expect(changed).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses an expect file reached through a symlinked directory", async () => {
  const f = fixture(), alias = join(f.root, "input-alias");
  symlinkSync(f.root, alias);
  await expect(retireStores({ ...f, expectFile: join(alias, "expect.json") })).rejects.toThrow("input-invalid");
});

it("refuses an expect file readable by other users", async () => {
  const f = fixture();
  chmodSync(f.expectFile, 0o644);
  await expect(retireStores(f)).rejects.toThrow("input-unsafe");
});

it("refuses a writable absence-proof ancestor", async () => {
  const f = fixture(); chmodSync(f.anchor, 0o777);
  await expect(retireStores(f)).rejects.toThrow("ancestor-unsafe");
});

it("refuses a writable stub project directory", async () => {
  const f = fixture("stub-store"); chmodSync(f.project, 0o777);
  await expect(retireStores(f)).rejects.toThrow("stub-directory-unsafe");
});

it("refuses a stub project reached through a symlink", async () => {
  const f = fixture("stub-store"), alias = join(f.root, "stub-alias"), aliasDb = join(alias, ".spider", "project.db");
  symlinkSync(f.project, alias);
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?", alias, alias, aliasDb, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", alias)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, projectKey: alias, realPath: alias, dbPath: aliasDb, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("stub-directory-unsafe");
});

it("retires an empty stub without removing the file or rediscovering it", async () => {
  const f = fixture("stub-store"), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(existsSync(f.dbPath)).toBe(true);
  expect(result.audit).toBeTruthy();
  expect(statSync(result.audit!).mode & 0o777).toBe(0o600);
  const audit = JSON.parse(readFileSync(result.audit!, "utf8"));
  expect(JSON.stringify(audit)).toContain(f.project);
  const scratch = mkdtempSync(join(dirname(f.root), "collector-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const collected = collectOffline({ version: 1, machine, globalRoot: f.root, projects: [], repos: [], transcriptRoots: [], additional: [] },
    { cohort: "fixture", scratchRoot: scratch, format: 2 });
  expect(collected.files.some(file => file.path === f.dbPath)).toBe(false);
  const relevant = [...collected.errors, ...collected.files.flatMap(file => file.errors.map(error => ({ ...error, path: file.path })))];
  expect(relevant.filter(issue => ["not-declared", "missing"].includes(issue.code) &&
    (issue.path === f.dbPath || issue.path === f.project))).toEqual([]);
  expect(collected.errors.filter(issue => issue.code === "unverified-session-binding")).toEqual([]);
  expect(readdirSync(join(f.root, "roam"))).toContain("store-retire-audit");
});

it("holds an absence proof when an ancestor crosses a device boundary", async () => {
  const f = fixture();
  const original = fs.lstatSync;
  vi.spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
    const result = original(path, options as never);
    if (path !== f.anchor) return result;
    return Object.assign(Object.create(Object.getPrototypeOf(result)), result, { dev: Number(result.dev) + 1 });
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores(f)).rejects.toThrow("mount-boundary");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses an ancestor replaced after preview", async () => {
  const f = fixture(), preview = await retireStores(f);
  renameSync(f.anchor, `${f.anchor}-old`);
  mkdirSync(f.anchor);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses stubs inside the collector's private scan without deleting the file", async () => {
  const f = fixture("stub-store", true);
  await expect(retireStores(f)).rejects.toThrow("private");
  expect(existsSync(f.dbPath)).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it.each([
  ["sessions", "INSERT INTO sessions VALUES ('session')"],
  ["open todos", "INSERT INTO todos VALUES (1,0)"],
  ["unknown todo states", "INSERT INTO todos VALUES (1,2)"],
  ["ledger rows", "CREATE TABLE ledger_events (id TEXT); INSERT INTO ledger_events VALUES ('event')"],
  ["captured ledger changes", "CREATE TABLE roam_changes (entity TEXT); INSERT INTO roam_changes VALUES ('ledger_events')"],
])("refuses a stub with %s", async (_label, sql) => {
  const f = fixture("stub-store");
  await retireStores(f);
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec(sql); } finally { db.close(); }
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it.each(["runs", "run_events", "events", "decisions", "content", "roam_sessions", "sessions", "todos", "embed_queue", "unknown_data"])("refuses every row in stub table %s and names it", async name => {
  const f = fixture("stub-store");
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try {
    if (name === "sessions") db.exec("INSERT INTO sessions VALUES ('s')");
    else if (name === "todos") db.exec("INSERT INTO todos VALUES (1,1)");
    else db.exec(`CREATE TABLE "${name}" (id INTEGER); INSERT INTO "${name}" VALUES (1)`);
  } finally { db.close(); }
  await expect(retireStores(f)).rejects.toThrow(`stub-not-empty:${name}`);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("names a populated user table whose name contains spaces", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec('CREATE TABLE "odd table"(id INTEGER); INSERT INTO "odd table" VALUES (1)'); } finally { db.close(); }
  await expect(retireStores(f)).rejects.toThrow("stub-not-empty:odd table");
});

it("permits metadata and empty known FTS indexes with their SQLite housekeeping rows", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try {
    db.exec("CREATE TABLE roam_meta(id INTEGER PRIMARY KEY, store_key TEXT); INSERT INTO roam_meta VALUES (1,'worktree:fixture:empty'); CREATE TABLE content(id INTEGER); CREATE VIRTUAL TABLE content_fts USING fts5(body); CREATE VIRTUAL TABLE sessions_fts USING fts5(body); CREATE VIRTUAL TABLE todos_fts USING fts5(body)");
  } finally { db.close(); }
  expect((await retireStores(f)).entries).toHaveLength(1);
});

it("refuses a populated FTS table even when its ordinary base table is empty", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("CREATE VIRTUAL TABLE sessions_fts USING fts5(body); INSERT INTO sessions_fts(body) VALUES ('retained')"); } finally { db.close(); }
  await expect(retireStores(f)).rejects.toThrow("stub-not-empty:sessions_fts");
});

it("does not exempt an ordinary table named like an FTS shadow", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("CREATE TABLE sessions_fts_data(id INTEGER); INSERT INTO sessions_fts_data VALUES (1)"); } finally { db.close(); }
  await expect(retireStores(f)).rejects.toThrow("stub-not-empty:sessions_fts_data");
});

it("retires the selected linked rows but preserves unrelated links", async () => {
  const f = fixture();
  const work = "worktree:fixture:workspace", repo = "repo:fixture";
  const repoFile = join(f.root, "kept-repo.db");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", work, f.dbPath, "native", machine, run, "1", "11");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", repo, repoFile, "native", machine, run, "1", "12");
  f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", f.project, "1", "11", null, work, repo);
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "fixture", "workspace", f.project);
  const redirect = `spider-local:mapping-redirect:${JSON.stringify([work, f.dbPath])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", redirect);
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
  expect(f.rows("SELECT path FROM roam_workspace_maps")).toEqual([]);
  expect(f.rows("SELECT path FROM roam_folder_associations")).toEqual([]);
  expect(f.rows("SELECT store_key FROM roam_store_links")).toEqual([{ store_key: repo }]);
  expect(f.rows("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' ")).toEqual([]);
  const audit = readFileSync(result.audit!, "utf8");
  expect(audit).toContain(redirect.replaceAll('"', '\\"'));
  expect(audit).toContain(work);
  expect(audit).toContain(f.project);
});

it("syncs a full audit while the deletion is still uncommitted", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  const observed = new Set<string>();
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (existsSync(auditDir)) {
      const descriptor = fs.fstatSync(fd), directory = statSync(auditDir);
      for (const name of readdirSync(auditDir)) {
        const file = join(auditDir, name), fileStat = statSync(file), bytes = readFileSync(file, "utf8");
        if (!bytes) continue;
        const which = descriptor.dev === fileStat.dev && descriptor.ino === fileStat.ino ? "file" :
          descriptor.dev === directory.dev && descriptor.ino === directory.ino ? "directory" : null;
        if (!which) continue;
        expect(JSON.stringify(JSON.parse(bytes))).toContain(f.project);
        expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
        observed.add(which);
      }
    }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect([...observed].sort()).toEqual(["directory", "file"]);
  expect(result.audit).toBeTruthy();
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
});

it("rolls back if the audit file is replaced during sync", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  let replaced = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (!replaced && existsSync(auditDir)) {
      const files = readdirSync(auditDir);
      if (files.length) {
        const file = join(auditDir, files[0]);
        renameSync(file, `${file}.old`);
        writeFileSync(file, "{}", { mode: 0o600 });
        replaced = true;
      }
    }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("audit-changed");
  expect(replaced).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("rolls back if the audit bytes change in place during sync", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  let changed = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (!changed && existsSync(auditDir)) {
      const files = readdirSync(auditDir);
      if (files.length) {
        const file = join(auditDir, files[0]), size = statSync(file).size;
        writeFileSync(file, Buffer.alloc(size, 0x78));
        changed = true;
      }
    }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("audit-changed");
  expect(changed).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("marks the audit rolled-back when confirmation fails after audit creation", async () => {
  const f = fixture(), preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  let failed = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (!failed && existsSync(auditDir) && readdirSync(auditDir).length) { failed = true; throw Error("fixture-sync-failed"); }
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("fixture-sync-failed");
  const marker = readdirSync(auditDir).find(name => name.endsWith(".rolled-back.json"));
  expect(marker).toBeDefined();
  const record = JSON.parse(readFileSync(join(auditDir, marker!), "utf8"));
  expect(record.state).toBe("rolled-back");
  expect(record.digest).toBe(preview.digest);
  expect(record.prepared).toBe(join(auditDir, marker!.replace(/\.rolled-back\.json$/, ".json")));
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("rolls back every deletion if the audit cannot be synced", async () => {
  const f = fixture(), second = join(f.anchor, "second"), secondDb = join(second, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", second, second, secondDb);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", second)[0];
  const entry = { kind: "absent-registration", projectKey: second, realPath: second, dbPath: secondDb,
    rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const auditDir = join(f.root, "roam", "store-retire-audit"), original = fs.fsyncSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (existsSync(auditDir) && readdirSync(auditDir).length) throw Error("fixture-audit-fsync");
    original(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("rollback-audit-failed");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(2);
});

it("retires exactly two selected registrations and preserves an unrelated one", async () => {
  const f = fixture(), second = join(f.anchor, "second"), other = join(f.anchor, "other");
  const secondDb = join(second, ".spider", "project.db"), otherDb = join(other, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", second, second, secondDb);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", other, other, otherDb);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", second)[0];
  const entry = { kind: "absent-registration", projectKey: second, realPath: second, dbPath: secondDb,
    rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT project_key FROM projects")).toEqual([{ project_key: other }]);
  const audit = readFileSync(result.audit!, "utf8");
  expect(audit).toContain(f.project);
  expect(audit).toContain(second);
  expect(audit).not.toContain(other);
});

it("removes a missing registration from real collector discovery", async () => {
  const f = fixture();
  mkdirSync(join(f.root, "roam", "stores"), { recursive: true });
  const scratch = mkdtempSync(join(dirname(f.root), "collector-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const sources = { version: 1 as const, machine, globalRoot: f.root, projects: [], repos: [], transcriptRoots: [], additional: [] };
  const collect = () => collectOffline(sources, { cohort: "fixture", scratchRoot: scratch, format: 2 });
  const before = collect();
  expect(before.files.find(file => file.path === f.dbPath)?.errors.map(error => error.code)).toContain("missing");
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  const after = collect();
  expect(after.files.some(file => file.path === f.dbPath || file.path === join(f.project, ".spider", "repo.db"))).toBe(false);
  expect(after.errors.filter(error => ["missing", "not-declared"].includes(error.code) && error.path === f.project)).toEqual([]);
  expect(after.errors.filter(error => error.code === "unverified-session-binding")).toEqual([]);
});

it("refuses a location referencing a stub's own store key without a link", async () => {
  const f = fixture("stub-store");
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("CREATE TABLE roam_meta(id INTEGER PRIMARY KEY, store_key TEXT); INSERT INTO roam_meta VALUES (1,'worktree:stub:ws')"); } finally { db.close(); }
  f.edit("INSERT INTO roam_locations(session_id,stores_json) VALUES (?,?)", "s", JSON.stringify(["worktree:stub:ws"]));
  await expect(retireStores(f)).rejects.toThrow("location-reference");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses an elsewhere workspace map sharing a link key before collector rediscovery", async () => {
  const f = fixture(), key = "worktree:fixture:workspace", elsewhere = join(f.root, "elsewhere");
  mkdirSync(join(f.root, "roam", "stores"), { recursive: true });
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", key, f.dbPath, "native", machine, run, "1", "11");
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "fixture", "workspace", elsewhere);
  const scratch = mkdtempSync(join(dirname(f.root), "collector-"));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
  const sources = { version: 1 as const, machine, globalRoot: f.root, projects: [], repos: [], transcriptRoots: [], additional: [] };
  const collect = () => collectOffline(sources, { cohort: "fixture", scratchRoot: scratch, format: 2 });
  const missing = () => collect().files.filter(file => file.errors.some(error => error.code === "missing")).map(file => file.path);
  const before = missing();
  expect(before).not.toContain(join(elsewhere, ".spider", "project.db"));
  await expect(retireStores(f)).rejects.toThrow("shared-map");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
  f.edit("DELETE FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?", "fixture", "workspace");
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(missing().filter(path => !before.includes(path))).toEqual([]);
});

it("refuses catalog triggers on rows selected for deletion", async () => {
  const f = fixture();
  f.edit("CREATE TRIGGER project_delete AFTER DELETE ON projects BEGIN SELECT 1; END");
  await expect(retireStores(f)).rejects.toThrow("catalog-trigger-unsafe");
});

it("refuses another registration sharing a selected path", async () => {
  const f = fixture(), other = join(f.anchor, "other");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", other, f.project, join(other, ".spider", "project.db"));
  await expect(retireStores(f)).rejects.toThrow("shared-registration");
});

it("refuses a nested registration", async () => {
  const f = fixture(), nested = join(f.project, "nested");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", nested, nested, join(nested, ".spider", "project.db"));
  await expect(retireStores(f)).rejects.toThrow("nested-registration-reference");
});

it("refuses a surviving registration whose shared git root is retired", async () => {
  const f = fixture(), other = join(f.anchor, "other");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,?,1,1)", other, other, join(other, ".spider", "project.db"), join(f.project, ".git"));
  await expect(retireStores(f)).rejects.toThrow("shared-repo-root");
});

it("refuses an unaccounted derived repository outside the retired project", async () => {
  const f = fixture();
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", join(f.root, "external-git"), f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("repo-registration-unaccounted");
});

it("refuses a surviving folder sharing the selected link", async () => {
  const f = fixture(), work = "worktree:fixture:workspace", repo = "repo:fixture";
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", work, f.dbPath, "native", machine, run, "1", "11");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", repo, join(f.root, "other.db"), "native", machine, run, "1", "12");
  f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", join(f.root, "elsewhere"), "1", "11", null, work, repo);
  await expect(retireStores(f)).rejects.toThrow("shared-link");
});

it("refuses a surviving repo map sharing a retired link key", async () => {
  const f = fixture();
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "repo:fixture", f.dbPath, "native", machine, run, "1", "11");
  f.edit("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)", "fixture", join(f.root, "elsewhere"));
  await expect(retireStores(f)).rejects.toThrow("shared-map");
});

it("refuses a surviving redirect sharing an alias for the retired store", async () => {
  const f = fixture(), key = "worktree:fixture:alias";
  for (const target of [f.dbPath, join(f.root, "elsewhere.db")]) {
    f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", `spider-local:mapping-redirect:${JSON.stringify([key, target])}`);
  }
  await expect(retireStores(f)).rejects.toThrow("redirect-ambiguous");
});

it("refuses a nested workspace mapping that still references the removed root", async () => {
  const f = fixture();
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "repo", "other", join(f.project, "nested"));
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses an independent store link under a removed project", async () => {
  const f = fixture(), other = join(f.project, "nested", ".spider", "project.db");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:other:workspace", other, "native", machine, run, "1", "12");
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT store_key FROM roam_store_links")).toHaveLength(1);
});

it("refuses a managed placement referencing a selected worktree key", async () => {
  const f = fixture(), key = "worktree:fixture:workspace";
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "fixture", "workspace", f.project);
  const stream = `spider-local:relocate-managed:${JSON.stringify(["session", { version: 1, cwd: f.project, stores: [key, "repo:fixture"] }])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", stream);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("binds a preview to the actual catalog, not just equivalent rows", async () => {
  const first = fixture(), second = fixture();
  copyFileSync(join(first.root, "spider.db"), join(second.root, "spider.db"));
  const a = await retireStores(first);
  const b = await retireStores({ root: second.root, expectFile: first.expectFile, protectFile: first.protectFile, holders: noHolders });
  expect(b.digest).not.toBe(a.digest);
  await setAdmission(second.root, run, "closed");
  await expect(retireStores({ root: second.root, expectFile: first.expectFile, protectFile: first.protectFile, confirm: a.digest, holders: noHolders })).rejects.toThrow();
  expect(second.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("does not remove an unrelated redirect under a selected project", async () => {
  const f = fixture();
  const other = join(f.project, "another", ".spider", "project.db");
  const redirect = `spider-local:mapping-redirect:${JSON.stringify(["worktree:other:workspace", other])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", redirect);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' ")).toEqual([{ peer_stream: redirect }]);
});

it.each(["binding", "route"] as const)("refuses a noncanonical %s reference to the selected path", async reference => {
  const f = fixture();
  if (reference === "binding") f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "s", `${f.project}/.`);
  else f.edit("INSERT INTO run_routes VALUES (?,?,?)", "r", "s", `${f.dbPath}/../project.db`);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("does not silently cascade into an unobserved table", async () => {
  const f = fixture();
  f.edit("CREATE TABLE extra_refs(project_key TEXT REFERENCES projects(project_key) ON DELETE CASCADE)");
  f.edit("INSERT INTO extra_refs VALUES (?)", f.project);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM extra_refs")).toEqual([{ project_key: f.project }]);
});

it("preserves a repo independently discovered by a surviving project", async () => {
  const f = fixture(), common = join(f.root, "common"), other = join(f.anchor, "other");
  mkdirSync(join(common, "spider"), { recursive: true });
  const repoPath = join(common, "spider", "repo.db"), repo = openSqliteRaw(repoPath);
  try { repo.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('history')"); } finally { repo.close(); }
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", common, f.project);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,?,1,1)", other, other, join(other, ".spider", "project.db"), common);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(existsSync(repoPath)).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toEqual([{ project_key: other }]);
});

it("checks a derived repository when the selected database path differs in case", async () => {
  const f = fixture(), common = join(f.root, "common"), dbPath = join(f.project, ".SPIDER", "PROJECT.DB");
  caseInsensitiveAnchor(f.anchor); mkdirSync(join(common, "spider"), { recursive: true });
  const db = openSqliteRaw(join(common, "spider", "repo.db"));
  try { db.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('history')"); } finally { db.close(); }
  f.edit("UPDATE projects SET db_path=?,git_common_dir=? WHERE project_key=?", dbPath, common, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, dbPath, rowDigest: rowHash(row) }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("repo-registration-unaccounted");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("does not credit a case-aliased surviving database path as exact collector discovery", async () => {
  const f = fixture(), common = join(f.root, "common"), other = join(f.anchor, "other");
  caseInsensitiveAnchor(f.anchor); mkdirSync(join(common, "spider"), { recursive: true });
  const db = openSqliteRaw(join(common, "spider", "repo.db"));
  try { db.exec("CREATE TABLE retained(value TEXT); INSERT INTO retained VALUES ('history')"); } finally { db.close(); }
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", common, f.project);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,?,1,1)", other, other, join(other, ".SPIDER", "PROJECT.DB"), common);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: rowHash(row) }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("repo-registration-unaccounted");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(2);
});

it("recognizes a surviving case-aliased repository discovery", async () => {
  const f = fixture(), common = join(f.anchor, "common"), otherCommon = join(f.anchor, "COMMON"), other = join(f.anchor, "other");
  caseInsensitiveAnchor(f.anchor);
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", common, f.project);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,?,1,1)", other, other, join(other, ".spider", "project.db"), otherCommon);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: rowHash(row) }]), { mode: 0o600 });
  const preview = await retireStores(f); await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT project_key FROM projects")).toEqual([{ project_key: other }]);
});

it("does not count a private-pair project as native repo discovery", async () => {
  const f = fixture(), common = join(f.root, "common"), other = join(f.anchor, "other"), otherDb = join(other, ".spider", "project.db");
  mkdirSync(join(common, "spider"), { recursive: true });
  const repo = openSqliteRaw(join(common, "spider", "repo.db"));
  try { repo.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('history')"); } finally { repo.close(); }
  f.edit("UPDATE projects SET git_common_dir=? WHERE project_key=?", common, f.project);
  f.edit("INSERT INTO projects(project_key,real_path,db_path,repo_key,git_common_dir,created_at,last_seen_at) VALUES (?,?,?,'shared',?,1,1)", other, other, otherDb, common);
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:shared:workspace", otherDb, "private", machine, run, "1", "11");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "repo:shared", join(f.root, "private-repo.db"), "private", machine, run, "1", "12");
  f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", other, "1", "11", common, "worktree:shared:workspace", "repo:shared");
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", f.project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(2);
});

it("does not hide a present repository store when retiring an empty stub", async () => {
  const f = fixture("stub-store"), repoPath = join(f.project, ".spider", "repo.db");
  const repo = openSqliteRaw(repoPath);
  try { repo.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('history')"); } finally { repo.close(); }
  await expect(retireStores(f)).rejects.toThrow();
  expect(existsSync(repoPath)).toBe(true);
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it.each(["location", "redirect", "intent"] as const)("refuses a %s reference to a selected repository map", async kind => {
  const f = fixture(), key = "repo:shared", target = join(f.root, "other-repo.db");
  f.edit("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)", "shared", f.project);
  if (kind === "location") f.edit("INSERT INTO roam_locations(session_id,stores_json) VALUES (?,?)", "s", JSON.stringify([key]));
  else {
    const value = kind === "redirect" ? target : { store_key: key, target_path: target };
    const stream = `spider-local:mapping-${kind === "redirect" ? "redirect" : "intent"}:${JSON.stringify([key, value])}`;
    f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", stream);
  }
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT repo_key FROM roam_repo_maps")).toHaveLength(1);
});

it("does not delete a repository map shared with another registration", async () => {
  const f = fixture(), other = join(f.anchor, "other"), otherDb = join(other, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,repo_key,created_at,last_seen_at) VALUES (?,?,?,'shared',1,1)", other, other, otherDb);
  f.edit("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)", "shared", f.project);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT repo_key FROM roam_repo_maps")).toEqual([{ repo_key: "shared" }]);
});

it("refuses a WAL write that races the catalog snapshot and transaction", async () => {
  const f = fixture(), catalog = join(f.root, "spider.db");
  f.edit("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory','test','before',1)");
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const original = fs.lstatSync;
  let calls = 0, writer: ReturnType<typeof openSqliteRaw> | undefined;
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    const result = original(name, options as never);
    if (name === catalog && ++calls === 5) {
      writer = openSqliteRaw(catalog, { fileMustExist: true });
      writer.prepare("UPDATE global_memory SET content='after' WHERE uuid='memory'").run();
    }
    return result;
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { writer?.close(); vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("catalog-changed");
  expect(writer).toBeDefined();
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("refuses a reference added after preview", async () => {
  const f = fixture(), preview = await retireStores(f);
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("binding");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("binds the protection file contents between preview and confirmation", async () => {
  const f = fixture(), protectFile = join(f.root, "protect.txt");
  writeFileSync(protectFile, "# no protected entries\n", { mode: 0o600 });
  const preview = await retireStores({ ...f, protectFile });
  writeFileSync(protectFile, "# a different reviewed list\n", { mode: 0o600 });
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, protectFile, confirm: preview.digest })).rejects.toThrow("plan-drift");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(1);
});

it("retains an optional external evidence digest in the audit", async () => {
  const f = fixture(), evidenceDigest = "d".repeat(64);
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, evidenceDigest }]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(readFileSync(result.audit!, "utf8")).toContain(evidenceDigest);
});

it("refuses the whole selected set if any member is protected", async () => {
  const f = fixture(), second = join(f.anchor, "second"), secondDb = join(second, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", second, second, secondDb);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", second)[0];
  const entry = { kind: "absent-registration", projectKey: second, realPath: second, dbPath: secondDb,
    rowDigest: createHash("sha256").update(canonicalJson(row)).digest("hex") };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const protectFile = join(f.root, "protect.txt");
  writeFileSync(protectFile, `${second}\n`, { mode: 0o600 });
  await expect(retireStores({ ...f, protectFile })).rejects.toThrow("protected-path");
  expect(f.rows("SELECT project_key FROM projects")).toHaveLength(2);
});

it("writes a private digest-bound plan and prints bounded summaries", async () => {
  const f = fixture(), protectFile = join(f.root, "protect.txt"), outFile = join(f.root, "plan.json");
  writeFileSync(protectFile, "", { mode: 0o600 });
  const prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  const args = ["roam", "stores", "retire", "--expect", f.expectFile, "--protect", protectFile];
  expect(await main(args, io)).toBe(2);
  expect(await main([...args, "--out", outFile], io)).toBe(0);
  const summary = JSON.parse(out);
  expect(Object.keys(summary).sort()).toEqual(["counts", "digest", "out", "reason"]);
  expect(summary.reason).toBeNull();
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
  expect(out).not.toContain(f.project);
  expect(summary.out).toBe(outFile);
  expect(summary.counts.entries).toEqual({ "absent-registration": 1, "stub-store": 0, "legacy-store": 0, "stale-binding": 0, "orphan-binding": 0 });
  expect(statSync(outFile).mode & 0o777).toBe(0o600);
  expect(createHash("sha256").update(readFileSync(outFile)).digest("hex")).toBe(summary.digest);
  out = ""; err = "";
  expect(await main([...args, "--out", outFile], io)).toBe(1);
  expect(err).toContain("out-exists");
  writeFileSync(outFile, "changed");
  await setAdmission(f.root, run, "closed");
  out = ""; err = "";
  expect(await main([...args, "--confirm", summary.digest, "--out", outFile], io)).toBe(2);
  expect(await main([...args, "--confirm", summary.digest], io)).toBe(0);
  const confirmed = JSON.parse(out);
  expect(Object.keys(confirmed).sort()).toEqual(["counts", "digest", "out", "reason"]);
  expect(confirmed.out).toBeNull();
  expect(confirmed.reason).toBeNull();
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
  expect(out).not.toContain(f.project);
  expect(confirmed.digest).toBe(summary.digest);
  expect(confirmed.counts).toEqual(summary.counts);
});

it("refuses a plan changed during output directory sync", async () => {
  const f = fixture(), prior = process.env.SPIDER_GLOBAL_ROOT, outFile = join(f.root, "plan-raced.json");
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const original = fs.fsyncSync;
  let changed = false;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (!changed && existsSync(outFile) && fs.fstatSync(fd).isDirectory()) {
      writeFileSync(outFile, Buffer.alloc(statSync(outFile).size, 0x78)); changed = true;
    }
    original(fd);
  });
  syncBuiltinESMExports();
  let out = "";
  const io = { out: (s: string) => { out += s; }, err: (_s: string) => {} };
  expect(await main(["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile, "--out", outFile], io)).toBe(1);
  expect(changed).toBe(true);
  expect(JSON.parse(out).reason).toBe("out-changed");
});

it("prints a bounded table-specific refusal without source paths", async () => {
  const f = fixture("stub-store"), prior = process.env.SPIDER_GLOBAL_ROOT;
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("CREATE TABLE events(id INTEGER); INSERT INTO events VALUES(1)"); } finally { db.close(); }
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  expect(await main(["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile, "--out", join(f.root, "plan.json")], io)).toBe(1);
  expect(JSON.parse(out).reason).toBe("stub-not-empty:events");
  expect(err).toContain("stub-not-empty:events");
  expect(out).not.toContain(f.project);
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
});

it("keeps a path-shaped table name off stdout while naming it in the refusal", async () => {
  const f = fixture("stub-store"), prior = process.env.SPIDER_GLOBAL_ROOT, table = `${f.project}/odd\"table`;
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { const quoted = `"${table.replaceAll('"', '""')}"`; db.exec(`CREATE TABLE ${quoted}(id INTEGER); INSERT INTO ${quoted} VALUES(1)`); } finally { db.close(); }
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  expect(await main(["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile, "--out", join(f.root, "plan.json")], io)).toBe(1);
  expect(JSON.parse(out).reason).toBe("stub-not-empty");
  expect(out).not.toContain(f.project);
  expect(err).toContain(JSON.stringify(table));
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
});

it("lists required retire arguments in help and rejects a missing protect flag", async () => {
  const f = fixture(), prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  expect(await main(["roam", "--help"], io)).toBe(0);
  expect(out).toContain("--expect <file> --protect <file> (--out <file> | --confirm <digest>)");
  expect(await main(["roam", "stores", "retire", "--expect", f.expectFile, "--out", join(f.root, "plan.json")], io)).toBe(2);
  expect(err).toContain("--protect <file>");
});

it("refuses an output path too long for the bounded summary", async () => {
  const f = fixture(), prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "";
  const io = { out: (s: string) => { out += s; }, err: (_s: string) => {} };
  const file = join(f.root, ...Array(8).fill("a".repeat(150)), "plan.json");
  expect(await main(["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile, "--out", file], io)).toBe(1);
  expect(JSON.parse(out).reason).toBe("out-invalid");
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
});

it("refuses an existing output symlink, symlink parent and public parent", async () => {
  const f = fixture(), prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  const target = join(f.root, "target"), outputLink = join(f.root, "output-link"), dirLink = join(f.root, "dir-link"), publicDir = join(f.root, "public");
  writeFileSync(target, "kept", { mode: 0o600 });
  symlinkSync(target, outputLink); symlinkSync(f.root, dirLink); mkdirSync(publicDir, { mode: 0o755 }); chmodSync(publicDir, 0o755);
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  const args = ["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile];
  for (const [file, reason] of [[outputLink, "out-exists"], [join(dirLink, "plan"), "out-directory-unsafe"], [join(publicDir, "plan"), "out-directory-unsafe"]]) {
    out = ""; err = "";
    expect(await main([...args, "--out", file], io)).toBe(1);
    expect(JSON.parse(out).reason).toBe(reason);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
    expect(out).not.toContain(f.project);
  }
  expect(readFileSync(target, "utf8")).toBe("kept");
});

function rowHash(row: unknown): string { return createHash("sha256").update(canonicalJson(row)).digest("hex"); }
function legacyEntry(f: ReturnType<typeof fixture>) {
  return { ...f.entry, kind: "legacy-store", fileSha256: createHash("sha256").update(readFileSync(f.dbPath)).digest("hex"), userVersion: 13 };
}
function bindingEntry(f: ReturnType<typeof fixture>, sessionId = "session") {
  const row = f.rows("SELECT * FROM session_bindings WHERE session_id=?", sessionId)[0];
  return { kind: "stale-binding", sessionId, worktreeRoot: f.project, rowDigest: rowHash(row) };
}

it.each(["extra", "hash", "version", "missing"] as const)("rejects a malformed legacy candidate with %s", async bad => {
  const f = fixture("stub-store"), entry: Record<string, unknown> = legacyEntry(f);
  if (bad === "extra") entry.extra = true;
  if (bad === "hash") entry.fileSha256 = "not-a-hash";
  if (bad === "version") entry.userVersion = 14;
  if (bad === "missing") delete entry.userVersion;
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("expect-invalid");
});

it.each(["extra", "session", "root"] as const)("rejects a malformed stale binding candidate with %s", async bad => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const entry: Record<string, unknown> = bindingEntry(f);
  if (bad === "extra") entry.extra = true;
  if (bad === "session") entry.sessionId = "../session";
  if (bad === "root") entry.worktreeRoot = "relative";
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("expect-invalid");
});

it("retires a streamless legacy registration while preserving its nonempty file", async () => {
  const f = fixture("stub-store");
  const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("INSERT INTO sessions VALUES ('retained')"); } finally { db.close(); }
  const before = readFileSync(f.dbPath), entry = legacyEntry(f);
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT * FROM projects")).toEqual([]);
  expect(readFileSync(f.dbPath)).toEqual(before);
  for (const suffix of ["-wal", "-shm", "-journal"]) expect(existsSync(`${f.dbPath}${suffix}`)).toBe(false);
  expect(JSON.parse(readFileSync(result.audit!, "utf8")).plan.removed.projects[0].row.project_key).toBe(f.project);
});

it.each(["stream", "version", "sidecar", "link", "folder", "workspace", "repo", "redirect", "binding", "route"] as const)("refuses a legacy store with %s", async reason => {
  const f = fixture("stub-store");
  if (reason === "stream" || reason === "version") {
    const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
    try { db.exec(reason === "stream" ? "CREATE TABLE roam_meta(stream_id TEXT); INSERT INTO roam_meta VALUES ('stream')" : "PRAGMA user_version=14"); } finally { db.close(); }
  }
  if (reason === "sidecar") writeFileSync(`${f.dbPath}-wal`, "");
  if (reason === "link" || reason === "folder") f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:a:b", f.dbPath, "native", machine, run, "1", "12");
  if (reason === "folder") {
    f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "repo:a", join(f.root, "repo.db"), "native", machine, run, "1", "13");
    f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", f.project, "1", "12", null, "worktree:a:b", "repo:a");
  }
  if (reason === "workspace") f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "a", "b", f.project);
  if (reason === "repo") f.edit("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)", "a", f.project);
  if (reason === "redirect") f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", `spider-local:mapping-redirect:${JSON.stringify(["worktree:a:b", f.dbPath])}`);
  if (reason === "binding") f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  if (reason === "route") f.edit("INSERT INTO run_routes VALUES (?,?,?)", "run", "session", f.dbPath);
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  const reasons = { stream: "legacy-stream", version: "legacy-version", sidecar: "sqlite-sidecar", link: "legacy-reference", folder: "legacy-reference", workspace: "legacy-reference", repo: "legacy-reference", redirect: "legacy-reference", binding: "binding-reference", route: "route-reference" };
  await expect(retireStores(f)).rejects.toThrow(reasons[reason]);
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a legacy store whose owner is not the current user", async () => {
  const f = fixture("stub-store"), entry = legacyEntry(f), original = fs.lstatSync;
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    const info = original(name, options as never);
    if (name !== f.dbPath) return info;
    const uid = typeof info.uid === "bigint" ? BigInt(info.uid) + 1n : Number(info.uid) + 1;
    return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid });
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a hard-linked legacy store without changing either name", async () => {
  const f = fixture("stub-store"), other = join(f.root, "hardlink.db");
  const entry = legacyEntry(f), before = readFileSync(f.dbPath); linkSync(f.dbPath, other);
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(readFileSync(f.dbPath)).toEqual(before);
  expect(readFileSync(other)).toEqual(before);
});

it.each(["-wal", "-shm", "-journal", "-mj42"])("refuses legacy SQLite sidecar %s without modifying the database", async suffix => {
  const f = fixture("stub-store"), entry = legacyEntry(f), before = readFileSync(f.dbPath);
  writeFileSync(`${f.dbPath}${suffix}`, "sidecar");
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("sqlite-sidecar");
  expect(readFileSync(f.dbPath)).toEqual(before);
  expect(readFileSync(`${f.dbPath}${suffix}`, "utf8")).toBe("sidecar");
});

it("refuses a legacy file replaced after preview even when its bytes match", async () => {
  const f = fixture("stub-store");
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  const preview = await retireStores(f);
  const old = `${f.dbPath}.old`; renameSync(f.dbPath, old); copyFileSync(old, f.dbPath);
  await setAdmission(f.root, run, "closed");
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("rechecks legacy identity after the confirmation transaction begins", async () => {
  const f = fixture("stub-store"); writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  let replace = false;
  const holders = { inspect: async () => {
    if (replace) { const old = `${f.dbPath}.old`; renameSync(f.dbPath, old); copyFileSync(old, f.dbPath); replace = false; }
    return { sessions: [] as string[], cwds: [] as string[] };
  } };
  const preview = await retireStores({ ...f, holders }); await setAdmission(f.root, run, "closed"); replace = true;
  await expect(retireStores({ ...f, holders, confirm: preview.digest })).rejects.toThrow("plan-drift");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("rechecks the legacy file hash after the confirmation transaction begins", async () => {
  const f = fixture("stub-store"); writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  let change = false;
  const holders = { inspect: async () => {
    if (change) {
      const db = openSqliteRaw(f.dbPath, { fileMustExist: true });
      try { db.exec("INSERT INTO sessions VALUES ('new')"); } finally { db.close(); }
      change = false;
    }
    return { sessions: [] as string[], cwds: [] as string[] };
  } };
  const preview = await retireStores({ ...f, holders }); await setAdmission(f.root, run, "closed"); change = true;
  await expect(retireStores({ ...f, holders, confirm: preview.digest })).rejects.toThrow("legacy-drift");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a legacy registration inside the private store scan", async () => {
  const f = fixture("stub-store", true);
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("private-store");
  expect(existsSync(f.dbPath)).toBe(true);
});

it("retires a stale binding and its absent registration in one audited transaction", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f);
  writeFileSync(f.expectFile, canonicalJson([f.entry, binding]), { mode: 0o600 });
  const preview = await retireStores(f);
  await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT * FROM projects")).toEqual([]);
  expect(f.rows("SELECT * FROM session_bindings")).toEqual([]);
  expect(JSON.parse(readFileSync(result.audit!, "utf8")).plan.removed.session_bindings[0].row).toEqual({ session_id: "session", worktree_root: f.project, bound_at: 1 });
});

it("rechecks the session holder inside the confirmation transaction", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  let live = false;
  const holders = { inspect: async () => ({ sessions: live ? ["session"] : [], cwds: [] as string[] }) };
  const preview = await retireStores({ ...f, holders });
  await setAdmission(f.root, run, "closed"); live = true;
  await expect(retireStores({ ...f, holders, confirm: preview.digest })).rejects.toThrow("binding-live");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("retires a stale binding without a registered project", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  const preview = await retireStores(f); await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT * FROM session_bindings")).toEqual([]);
});

it.each([
  "CREATE TABLE Roam_Meta(Stream_ID TEXT); INSERT INTO Roam_Meta VALUES ('stream')",
  "CREATE VIEW roam_meta AS SELECT 'stream' AS stream_id",
  "CREATE TABLE roam_changes(origin_stream TEXT); INSERT INTO roam_changes VALUES ('stream')",
])("refuses legacy stream evidence in SQLite schema %s", async sql => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec(sql); } finally { db.close(); }
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("legacy-stream");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a legacy store whose own key is referenced by a location", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("CREATE TABLE roam_meta(stream_id TEXT, store_key TEXT); INSERT INTO roam_meta VALUES(NULL,'worktree:old:one')"); } finally { db.close(); }
  f.edit("INSERT INTO roam_locations(session_id,stores_json) VALUES (?,?)", "other", JSON.stringify(["worktree:old:one"]));
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a legacy store referenced by link device and inode at another path", async () => {
  const f = fixture("stub-store"), info = statSync(f.dbPath, { bigint: true });
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:other:one", join(f.root, "other.db"), "native", machine, run, String(info.dev), String(info.ino));
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("legacy-reference");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a legacy folder association with the same directory identity", async () => {
  const f = fixture("stub-store"), info = statSync(f.project, { bigint: true });
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:other:one", join(f.root, "work.db"), "native", machine, run, "1", "11");
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "repo:other", join(f.root, "repo.db"), "native", machine, run, "1", "12");
  f.edit("INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)", join(f.root, "other"), String(info.dev), String(info.ino), null, "worktree:other:one", "repo:other");
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("legacy-reference");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a legacy key used by another selected store link", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("CREATE TABLE roam_meta(stream_id TEXT, store_key TEXT); INSERT INTO roam_meta VALUES(NULL,'worktree:old:one')"); } finally { db.close(); }
  const other = join(f.anchor, "other"), otherDb = join(other, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", other, other, otherDb);
  f.edit("INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)", "worktree:old:one", otherDb, "native", machine, run, "1", "12");
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", other)[0];
  const entry = { ...f.entry, kind: "absent-registration", projectKey: other, realPath: other, dbPath: otherDb, rowDigest: rowHash(row) };
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f), entry]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(2);
});

it("refuses a differently cased legacy sidecar on an insensitive volume", async () => {
  const f = fixture("stub-store");
  const directory = dirname(f.dbPath), original = fs.lstatSync, alternate = join(f.project, ".Spider");
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) =>
    original(name === alternate ? directory : name, options as never)) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  writeFileSync(`${f.dbPath}-WAL`, "");
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a stale binding when a retained map still names its root", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "repo", "workspace", f.project);
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses a stale binding whose session has a managed placement", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  const stream = `spider-local:relocate-managed:${JSON.stringify(["session", { stores: [], cwd: f.root, file: join(f.root, "session.jsonl") }])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", stream);
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses stale binding retirement when catalog liveness rows cannot be attributed", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  f.edit("DROP TABLE roam_home_actions"); f.edit("CREATE TABLE roam_home_actions(unknown TEXT)");
  f.edit("INSERT INTO roam_home_actions VALUES ('ambiguous')");
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("catalog-schema-incomplete");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses a catalog view in place of a liveness table", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  f.edit("DROP TABLE roam_home_actions"); f.edit("CREATE VIEW roam_home_actions AS SELECT 'session' AS session_id");
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("catalog-schema-incomplete");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("detects a liveness table whose SQLite name differs in case", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  f.edit("DROP TABLE roam_home_actions"); f.edit("CREATE TABLE Roam_Home_Actions(session_id TEXT)");
  f.edit("INSERT INTO Roam_Home_Actions VALUES ('session')");
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("binding-live");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses a foreign key targeting a differently cased binding table", async () => {
  const f = fixture(); f.edit("DROP TABLE session_bindings");
  f.edit("CREATE TABLE Session_Bindings(session_id TEXT PRIMARY KEY, worktree_root TEXT NOT NULL, bound_at INTEGER NOT NULL)");
  f.edit("INSERT INTO Session_Bindings VALUES (?,?,1)", "session", f.project);
  f.edit("CREATE TABLE side_effects(session TEXT REFERENCES Session_Bindings(session_id) ON DELETE CASCADE)");
  f.edit("INSERT INTO side_effects VALUES ('session')");
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("catalog-foreign-reference");
  expect(f.rows("SELECT * FROM side_effects")).toEqual([{ session: "session" }]);
});

it("refuses triggers on a differently cased binding table", async () => {
  const f = fixture(); f.edit("DROP TABLE session_bindings");
  f.edit("CREATE TABLE Session_Bindings(session_id TEXT PRIMARY KEY, worktree_root TEXT NOT NULL, bound_at INTEGER NOT NULL)");
  f.edit("INSERT INTO Session_Bindings VALUES (?,?,1)", "session", f.project);
  f.edit("CREATE TABLE side_effects(value TEXT)");
  f.edit("CREATE TRIGGER binding_delete AFTER DELETE ON Session_Bindings BEGIN INSERT INTO side_effects VALUES ('changed'); END");
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("catalog-trigger-unsafe");
  expect(f.rows("SELECT * FROM side_effects")).toEqual([]);
});

it("refuses a stale binding referenced by a catalog home action", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  f.edit("INSERT INTO roam_home_actions(move_id,session_id,expected_epoch,args_digest) VALUES (?,?,1,?)", "move", "session", "digest");
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses a stale binding referenced by a session transition record", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  const stream = `spider-local:session-transition-operation:${JSON.stringify(["operation", { request: { sessionId: "session" }, state: "running" }])}`;
  f.edit("INSERT INTO roam_cursors VALUES (?,?,0)", "", stream);
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses a stale binding to a retained registered project", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  writeFileSync(f.expectFile, canonicalJson([bindingEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("binding-retained-project");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it.each(["holder", "home"] as const)("refuses a stale binding with %s liveness evidence", async reason => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  if (reason === "home") f.edit("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')", "session", machine);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  const holders = { inspect: async () => ({ sessions: reason === "holder" ? ["session"] : [], cwds: [] as string[] }) };
  await expect(retireStores({ ...f, holders })).rejects.toThrow();
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("permits an unopened located transcript but holds its open descriptor", async () => {
  const f = fixture(), transcript = join(f.root, "custom.txt");
  writeFileSync(transcript, "incomplete");
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  f.edit("INSERT INTO roam_locations(session_id,stores_json,file) VALUES (?,?,?)", "session", "[]", transcript);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  const preview = await retireStores(f);
  expect(preview.plan.observations).toContainEqual(expect.objectContaining({
    entry: bindingEntry(f), liveness: expect.objectContaining({ transcript: "no-open-holder" }),
  }));
  const rows = [heldRow(123, "3r", transcript), { pid: 123, fd: "cwd", path: f.anchor }];
  const holders = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  await expect(retireStores({ ...f, holders })).rejects.toThrow("binding-live");
});

function heldRow(pid: number, fd: string, file: string) {
  const info = statSync(file, { bigint: true });
  return { pid, fd, path: file, dev: String(info.dev), ino: String(info.ino) };
}

it("finds a held nonstandard transcript when its candidate path is supplied", async () => {
  const f = fixture(), transcript = join(f.root, "custom-name.txt"), cwd = f.anchor;
  writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "session" })}\n`);
  const rows = [heldRow(123, "3r", transcript), { pid: 123, fd: "cwd", path: cwd }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  expect(await port.inspect(["session"], [], undefined, [{sessionId:'session',path:transcript}])).toEqual({ sessions: ["session"], cwds: [cwd] });
});

it("holds a located transcript when a descriptor names its real path rather than its alias", async () => {
  const f=fixture(), actual=join(f.root,"actual.txt"), alias=join(f.root,"alias.txt");
  writeFileSync(actual,"incomplete");symlinkSync(actual,alias);
  const rows=[heldRow(123,"3r",actual),{pid:123,fd:"cwd",path:f.anchor}];
  const port=createRetireHolderPort({scan:async()=>rows,birth:async()=>"birth"});
  expect(await port.inspect(["session"],[],[f.project],[{sessionId:"session",path:alias}])).toMatchObject({sessions:["session"]});
});

it("holds an open located transcript regardless of its contents", async () => {
  const f = fixture(), transcript = join(f.root, "custom-name.txt");
  writeFileSync(transcript, "incomplete");
  const rows = [heldRow(123, "3r", transcript), { pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  expect(await port.inspect(["session"], [], [f.project], [{ sessionId: "session", path: transcript }]))
    .toMatchObject({ sessions: ["session"] });
});

it.each(['/', 'ancestor', 'unrelated'] as const)('reports an open selected store with %s cwd', async location => {
  const f=fixture('stub-store'), cwd=location==='/'?'/':location==='ancestor'?f.anchor:f.root;
  const rows=[heldRow(123,'3r',f.dbPath),{pid:123,fd:'cwd',path:cwd}];
  const port=createRetireHolderPort({scan:async()=>rows,birth:async()=>'birth'});
  expect(await port.inspect([], [f.dbPath], [f.project,f.dbPath])).toMatchObject({heldPaths:[f.dbPath]});
  await expect(retireStores({...f,holders:port})).rejects.toThrow('store-held');
});

it('reads only candidate session transcript paths during binding checks', async () => {
  const f=fixture(), selected=join(f.root,'timestamp_selected.jsonl'), unrelated=join(f.root,'timestamp_unrelated.jsonl');
  writeFileSync(selected,`${JSON.stringify({type:'session',id:'selected'})}\n`);
  writeFileSync(unrelated,`${JSON.stringify({type:'session',id:'unrelated'})}\n`);
  const otherInode=statSync(unrelated).ino, original=fs.readSync;let unrelatedReads=0;
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,...args:unknown[])=>{if(fs.fstatSync(fd).ino===otherInode) unrelatedReads++;return (original as Function)(fd,...args);}) as typeof fs.readSync);
  syncBuiltinESMExports();onTestFinished(()=>{vi.restoreAllMocks();syncBuiltinESMExports();});
  const rows=[heldRow(123,'3r',selected),heldRow(123,'4r',unrelated),{pid:123,fd:'cwd',path:f.anchor}];
  const port=createRetireHolderPort({scan:async()=>rows,birth:async()=>'birth'});
  expect(await port.inspect(['selected'],[],[f.project])).toMatchObject({sessions:['selected']});
  expect(unrelatedReads).toBe(0);
});

it("finds the cwd of a process holding a project database", async () => {
  const f = fixture("stub-store");
  const rows = [heldRow(123, "4u", f.dbPath), { pid: 123, fd: "cwd", path: f.project }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  expect(await port.inspect([], [f.dbPath])).toEqual({ sessions: [], cwds: [f.project], heldPaths: [f.dbPath] });
});

it("protects a process holding an unregistered SQLite store with a nonstandard filename", async () => {
  const f = fixture("stub-store"), renamed = join(f.root, "custom-store.bin");
  renameSync(f.dbPath, renamed);
  const rows = [heldRow(123, "3u", renamed), { pid: 123, fd: "cwd", path: f.project }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  expect(await port.inspect([], [])).toEqual({ sessions: [], cwds: [f.project] });
});

it("protects a process holding only a registered database sidecar", async () => {
  const f = fixture(), database = join(f.root, "custom.db");
  writeFileSync(`${database}-wal`, "");
  const rows = [heldRow(123, "4u", `${database}-wal`), { pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  expect(await port.inspect([], [database])).toEqual({ sessions: [], cwds: [f.anchor], heldPaths: [database] });
});

it("refuses holder inventory when an open database process has no cwd", async () => {
  const f = fixture("stub-store");
  const port = createRetireHolderPort({ scan: async () => [heldRow(123, "4u", f.dbPath)], birth: async () => "birth" });
  await expect(port.inspect([], [f.dbPath])).rejects.toThrow();
});

it("refuses holder inventory if the named file no longer has the open descriptor identity", async () => {
  const f = fixture("stub-store"), row = heldRow(123, "4u", f.dbPath), old = `${f.dbPath}.old`;
  renameSync(f.dbPath, old); copyFileSync(old, f.dbPath);
  const rows = [row, { pid: 123, fd: "cwd", path: f.project }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  await expect(port.inspect([], [f.dbPath])).rejects.toThrow();
});

it("refuses holder inventory when a relevant cwd changes between scans", async () => {
  const f = fixture("stub-store"); let scan = 0;
  const port = createRetireHolderPort({
    scan: async () => [{ pid: 123, fd: "cwd", path: ++scan === 1 ? f.project : f.anchor }],
    birth: async () => "birth",
  });
  await expect(port.inspect([], [], [f.project])).rejects.toThrow("holder-drift");
});

it("refuses holder inventory when the process birth changes during the scan", async () => {
  const f = fixture("stub-store"); let calls = 0;
  const rows = [heldRow(123, "4u", f.dbPath), { pid: 123, fd: "cwd", path: f.project }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => ++calls === 1 ? "first" : "second" });
  await expect(port.inspect([], [f.dbPath])).rejects.toThrow();
});

it("parses holder descriptors and keeps them attached to their processes", () => {
  expect(parseRetireLsof("p12\0fcwd\0tDIR\0n/project\0\nf3u\0tREG\0D0x7b\0i456\0n/project/.spider/project.db\0\np13\0fcwd\0tDIR\0n/other\0\n"))
    .toEqual([{ pid: 12, fd: "cwd", path: "/project" }, { pid: 12, fd: "3u", path: "/project/.spider/project.db", dev: "123", ino: "456" }, { pid: 13, fd: "cwd", path: "/other" }]);
});

it("reads the open descriptor of a synthetic database from lsof", () => {
  if (process.platform !== "darwin") {
    expect(parseRetireLsof("p1\0fcwd\0tDIR\0n/project\0\nf3\0tREG\0D0x7b\0i456\0n/project.db\0\n"))
      .toEqual([{ pid: 1, fd: "cwd", path: "/project" }, { pid: 1, fd: "3", path: "/project.db", dev: "123", ino: "456" }]);
    return;
  }
  const f = fixture("stub-store"), fd = openSync(f.dbPath, "r");
  onTestFinished(() => closeSync(fd));
  const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: f.root };
  let help = "";
  try { help = execFileSync("/usr/sbin/lsof", ["-h"], { encoding: "utf8", timeout: 5000, env, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (error) { const result = error as { stdout?: string; stderr?: string }; help = (result.stdout ?? "") + (result.stderr ?? ""); }
  const cacheArgs = /(?:^|\s)-D(?:\s|,|$)/m.test(help) ? ["-Di"] : [];
  const output = execFileSync("/usr/sbin/lsof", [...cacheArgs, "-nP", "-a", "-p", String(process.pid), "-F0pftnDi"], { encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024, env });
  expect(parseRetireLsof(output)).toContainEqual(heldRow(process.pid, String(fd), f.dbPath));
});

it("parses the process table and excludes the kernel task and zombies", () => {
  expect(parseRetireProcessTable("    0 0 Ss\n    1 0 Ss\n   12 501 Z\n   13 501 R+\n")).toEqual([{ pid: 1, uid: 0 }, { pid: 13, uid: 501 }]);
  expect(parseRetireProcessTable("12 501 ???\n13 501\n")).toEqual([{ pid: 12, uid: 501 }, { pid: 13, uid: 501 }]);
  expect(() => parseRetireProcessTable("12 not-a-uid S\n")).toThrow();
});

it("checks same-user process coverage through the holder port", async () => {
  const f = fixture(), uid = process.getuid!(), rows = [{ pid: 123, fd: "cwd", path: f.anchor }];
  let observed = [123];
  const port = createRetireHolderPort({
    scan: async () => ({ rows, processes: [{ pid: 123, uid }], observed, uid }),
    probe: async () => "unknown",
    birth: async () => "birth",
  });
  await expect(port.inspect([], [], [f.project])).resolves.toMatchObject({ sessions: [], cwds: [] });
  observed = [];
  await expect(port.inspect([], [], [f.project])).rejects.toThrow("holder-unavailable");
});

it("rejects a process table entry omitted by the holder scan unless it has exited", async () => {
  const expected = [{ pid: 12, uid: 501 }, { pid: 13, uid: 501 }];
  await expect(verifyRetireCoverage(expected, [12], async () => "live", 501, [])).rejects.toThrow();
  await expect(verifyRetireCoverage(expected, [12], async () => "unknown", 501, [])).rejects.toThrow();
  await expect(verifyRetireCoverage(expected, [12], async () => "absent", 501, [])).resolves.toEqual({ trustedUids: {}, otherUids: {}, unknownPaths: [], sidecarAliases: [] });
});

it.each(["p12\0\n", "p12\0f3\0tREG\0D0x1\0i2\0n/project/file\0\n", "p12\0f3u\0tREG\0n/project/file\0\n", "p12\0f3u\0tREG\0\n", "p12\0f3u\0tREG\0n/project/some\\\\040file\0\n", "p12\0f3u\0tunknown\0nunknown\0\n", "p12\0fNOFD\0\n"])("refuses an incomplete or escaped holder record", output => {
  expect(() => parseRetireLsof(output)).toThrow();
});

it.each(["equal", "descendant"] as const)("refuses a live project database holder cwd that is %s", async relation => {
  const f = fixture("stub-store"), cwd = relation === "equal" ? f.project : join(f.project, "active");
  const holders = { inspect: async () => ({ sessions: [] as string[], cwds: [cwd] }) };
  await expect(retireStores({ ...f, holders })).rejects.toThrow("live-cwd-protected");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("refuses a retained registration whose path differs only in case on an insensitive volume", async () => {
  const f = fixture(); caseInsensitiveAnchor(f.anchor);
  const other = join(f.anchor, "DELETED");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", other, other, join(other, ".spider", "project.db"));
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(2);
});

it("refuses a surviving mapping reached through a symlink alias", async () => {
  const f = fixture("stub-store"), alias = join(f.root, "alias");
  symlinkSync(f.project, alias);
  f.edit("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)", "repo", "other", alias);
  await expect(retireStores(f)).rejects.toThrow();
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("keeps distinct exact case-alias registrations as separate selected rows", async () => {
  const f = fixture(); caseInsensitiveAnchor(f.anchor);
  const other = join(f.anchor, "DELETED"), dbPath = join(other, ".spider", "project.db");
  f.edit("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)", other, other, dbPath);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", other)[0];
  const entry = { ...f.entry, projectKey: other, realPath: other, dbPath, rowDigest: rowHash(row) };
  writeFileSync(f.expectFile, canonicalJson([f.entry, entry]), { mode: 0o600 });
  const preview = await retireStores(f); await setAdmission(f.root, run, "closed");
  const result = await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT * FROM projects")).toEqual([]);
  expect(JSON.parse(readFileSync(result.audit!, "utf8")).plan.removed.projects).toHaveLength(2);
});

it("accepts and checks both project and real paths when the project is nested", async () => {
  const f = fixture(), project = join(f.project, "nested"), dbPath = join(project, ".spider", "project.db");
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?", project, f.project, dbPath, f.project);
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, projectKey: project, realPath: f.project, dbPath, rowDigest: rowHash(row) }]), { mode: 0o600 });
  await expect(retireStores(f)).resolves.toMatchObject({ entries: [{ projectKey: project, realPath: f.project }] });
});

it.each(["legacy-store", "stale-binding"] as const)("reports %s in CLI counts", async kind => {
  const f = fixture(kind === "legacy-store" ? "stub-store" : "absent-registration"), prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  if (kind === "legacy-store") writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  else {
    f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
    writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  }
  let out = "";
  const io = { out: (s: string) => { out += s; }, err: (_s: string) => {} };
  const args = ["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile];
  expect(await main([...args, "--out", join(f.root, "new-plan.json")], io)).toBe(0);
  const preview = JSON.parse(out);
  expect(preview.counts.entries[kind]).toBe(1);
  expect(preview.counts.removed.session_bindings).toBe(kind === "stale-binding" ? 1 : 0);
  expect(preview.counts.removed.projects).toBe(1);
  await setAdmission(f.root, run, "closed"); out = "";
  expect(await main([...args, "--confirm", preview.digest], io)).toBe(0);
  expect(JSON.parse(out).counts).toEqual(preview.counts);
});

it("checks references under the real path outside a nested project key", async () => {
  const f = fixture(), project = join(f.project, "nested"), dbPath = join(project, "custom.db");
  f.edit("UPDATE projects SET project_key=?,real_path=?,db_path=? WHERE project_key=?", project, f.project, dbPath, f.project);
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "retained", join(f.project, "other"));
  const row = f.rows("SELECT * FROM projects WHERE project_key=?", project)[0];
  writeFileSync(f.expectFile, canonicalJson([{ ...f.entry, projectKey: project, realPath: f.project, dbPath, rowDigest: rowHash(row) }]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("binding-reference");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("leaves a WAL-mode legacy file and its directory untouched through confirmation", async () => {
  const f = fixture("stub-store"), db = openSqliteRaw(f.dbPath, { fileMustExist: true });
  try { db.exec("PRAGMA journal_mode=WAL; INSERT INTO sessions VALUES ('retained')"); db.pragma("wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
  const bytes = readFileSync(f.dbPath), names = readdirSync(dirname(f.dbPath));
  expect([bytes[18], bytes[19]]).toEqual([2, 2]);
  expect(names).toEqual(["project.db"]);
  writeFileSync(f.expectFile, canonicalJson([legacyEntry(f)]), { mode: 0o600 });
  const preview = await retireStores(f);
  expect(readFileSync(f.dbPath)).toEqual(bytes);
  expect(readdirSync(dirname(f.dbPath))).toEqual(names);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(readFileSync(f.dbPath)).toEqual(bytes);
  expect(readdirSync(dirname(f.dbPath))).toEqual(names);
});

it("refuses an orphan binding whose worktree exists", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const entry = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  mkdirSync(f.project);
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("path-present");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses an edited binding row even when its session and root match", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  f.edit("UPDATE session_bindings SET bound_at=2 WHERE session_id=?", "session");
  await expect(retireStores(f)).rejects.toThrow("catalog-drift");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("refuses a session route even when it points outside the retired project", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  f.edit("INSERT INTO run_routes VALUES (?,?,?)", "run", "session", join(f.root, "other.db"));
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("binding-live");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("holds a binding while its session ID lock exists without an open transcript", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  let lock: Awaited<ReturnType<typeof claimIdLock>> | undefined;
  onTestFinished(async () => { await lock?.release(); });
  lock = await claimIdLock(join(f.root, "herdr"), "session", { pid: process.pid, startIdentity: "test-start" }, async () => ({ kind: "live", startIdentity: "test-start" }), { bootId: async () => "test-boot" });
  await expect(retireStores(f)).rejects.toThrow("binding-live");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("accepts an explicit orphan binding only when no project is registered", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const binding = { ...bindingEntry(f), kind: "orphan-binding" };
  writeFileSync(f.expectFile, canonicalJson([binding]), { mode: 0o600 });
  await expect(retireStores(f)).rejects.toThrow("binding-kind-mismatch");
  f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  const preview = await retireStores(f);
  expect(preview.entries).toMatchObject([{ kind: "orphan-binding" }]);
  await setAdmission(f.root, run, "closed");
  await retireStores({ ...f, confirm: preview.digest });
  expect(f.rows("SELECT * FROM session_bindings")).toEqual([]);
});

it("rechecks the session ID lock inside the confirmation transaction", async () => {
  const f = fixture(); f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  writeFileSync(f.expectFile, canonicalJson([f.entry, bindingEntry(f)]), { mode: 0o600 });
  let lock: Awaited<ReturnType<typeof claimIdLock>> | undefined;
  onTestFinished(async () => { await lock?.release(); });
  const preview = await retireStores(f); await setAdmission(f.root, run, "closed");
  lock = await claimIdLock(join(f.root, "herdr"), "session", { pid: process.pid, startIdentity: "test-start" }, async () => ({ kind: "live", startIdentity: "test-start" }), { bootId: async () => "test-boot" });
  await expect(retireStores({ ...f, confirm: preview.digest })).rejects.toThrow("binding-live");
  expect(f.rows("SELECT * FROM session_bindings")).toHaveLength(1);
});

it("reports an unregistered binding separately in preview counts", async () => {
  const f = fixture(), prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  f.edit("INSERT INTO session_bindings VALUES (?,?,1)", "session", f.project);
  const entry = bindingEntry(f); f.edit("DELETE FROM projects WHERE project_key=?", f.project);
  writeFileSync(f.expectFile, canonicalJson([entry]), { mode: 0o600 });
  let out = "";
  expect(await main(["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile, "--out", join(f.root, "orphan-plan.json")], { out: s => { out += s; }, err: () => {} })).toBe(0);
  expect(JSON.parse(out).counts.entries).toMatchObject({ "stale-binding": 0, "orphan-binding": 1 });
});

it("allows an ancestor cwd and protects a cwd of a process with no database open", async () => {
  const f = fixture("stub-store");
  await expect(retireStores({ ...f, holders: { inspect: async () => ({ sessions: [], cwds: [f.anchor] }) } })).resolves.toBeDefined();
  const rows = [{ pid: 123, fd: "cwd", path: f.project }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow("live-cwd-protected");
});

it("keeps typeless pathname descriptors as unknown and ignores non-file records", () => {
  const prefix = "p12\0fcwd\0tDIR\0n/project\0\n";
  expect(parseRetireLsof(`${prefix}f8u\0nprotocol unavailable\0\n`)).toEqual([{ pid: 12, fd: "cwd", path: "/project" }]);
  expect(parseRetireLsof(`${prefix}f8u\0n/project/unknown\0\n`)).toEqual([{ pid: 12, fd: "cwd", path: "/project" }, { pid: 12, fd: "8u", path: "/project/unknown", kind: "unknown" }]);
  expect(parseRetireLsof(`${prefix}f8u\0D0x7b\0i456\0nprotocol unavailable\0\n`)).toEqual([{ pid: 12, fd: "cwd", path: "/project" }]);
  expect(parseRetireLsof(`${prefix}f8u\0f9u\0D0x7b\0i456\0n/project/db\0\n`)).toEqual([
    { pid: 12, fd: "cwd", path: "/project" },
    { pid: 12, fd: "9u", path: "/project/db", dev: "123", ino: "456" },
  ]);
});

it("reports a typeless descriptor only for its relevant candidate", async () => {
  const f = fixture("stub-store");
  const rows = [{ pid: 123, fd: "cwd", path: f.anchor }, { pid: 123, fd: "3u", path: f.dbPath, kind: "unknown" as const }, { pid: 123, fd: "4u", path: join(f.root, "other"), kind: "unknown" as const }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  await expect(port.inspect([], [f.dbPath], [f.project, f.dbPath])).resolves.toMatchObject({ unknownPaths: [f.dbPath] });
});

it("ignores irrelevant lsof types and nameless pipes", () => {
  const output = "p12\0fcwd\0tDIR\0n/project\0\nf3u\0tNPOLICY\0\nf4\0tNEXUS\0\nf5\0tCHAN\0\nf6\0tPIPE\0n\0\nf7\0tREG\0D0x7b\0i456\0n/project/db\0\nf8r\0tDIR\0n/project/dir\0\n";
  expect(parseRetireLsof(output)).toEqual([{ pid: 12, fd: "cwd", path: "/project" }, { pid: 12, fd: "7", path: "/project/db", dev: "123", ino: "456" }, { pid: 12, fd: "8r", path: "/project/dir", kind: "directory" }]);
});

it("requires same-user coverage and verifies stores and sidecars independently of other UIDs", async () => {
  const f = fixture("stub-store"), uid = process.getuid!(), foreign = uid === 999 ? 998 : 999;
  chmodSync(f.dbPath, 0o600); chmodSync(dirname(f.dbPath), 0o700); chmodSync(f.anchor, 0o770);
  const rows = [{ pid: 1, uid: 0 }, { pid: 2, uid: 499 }, { pid: 3, uid: 500 }].filter(row => row.uid !== uid);
  rows.push({ pid: 12, uid }, { pid: 13, uid: foreign });
  const trustedUids = Object.fromEntries(rows.filter(row => row.uid !== uid && row.uid < 501).map(row => [String(row.uid), 1]));
  const otherUids = Object.fromEntries(rows.filter(row => row.uid !== uid && row.uid >= 501).map(row => [String(row.uid), 1]));
  const unknown = async () => "unknown" as const;
  await expect(verifyRetireCoverage(rows, [12], unknown, uid, [f.dbPath])).resolves.toEqual({ trustedUids, otherUids, unknownPaths: [], sidecarAliases: [] });
  await expect(verifyRetireCoverage(rows, [], unknown, uid, [f.dbPath])).rejects.toThrow("holder-unavailable");
  chmodSync(f.dbPath, 0o644);
  await expect(verifyRetireCoverage(rows, [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({ unknownPaths: [] });
  await expect(verifyRetireCoverage(rows.filter(row => row.uid !== foreign && row.uid !== 500), [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({ unknownPaths: [] });
  if (uid!==500) await expect(verifyRetireCoverage([{pid:12,uid},{pid:14,uid:500}], [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({unknownPaths:[]});
  if (uid!==501) await expect(verifyRetireCoverage([{pid:12,uid},{pid:14,uid:501}], [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({unknownPaths:[]});
  chmodSync(f.dbPath, 0o600); writeFileSync(`${f.dbPath}-wal`, "", { mode: 0o644 });
  await expect(verifyRetireCoverage(rows, [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({ unknownPaths: [] });
  chmodSync(`${f.dbPath}-wal`, 0o664);
  await expect(verifyRetireCoverage(rows, [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({ unknownPaths: [f.dbPath] });
  await expect(verifyRetireCoverage([{ pid: 12, uid }], [12], unknown, uid, [f.dbPath])).resolves.toMatchObject({ unknownPaths: [f.dbPath] });
});

it.each(["wal", "shm", "journal", "normalization", "master-journal"] as const)("reports a %s sidecar alias even without another human UID", async kind => {
  const f = fixture("stub-store"), file = kind === "normalization" ? join(dirname(f.dbPath), "caf\u00e9.db") : f.dbPath;
  if (kind === "normalization") writeFileSync(file, "main", { mode: 0o600 });
  const suffix = kind === "master-journal" ? "-mj123" : kind === "normalization" ? "-wal" : `-${kind}`;
  const alias = kind === "normalization" ? join(dirname(file), "cafe\u0301.db-wal") : `${file}${suffix.toUpperCase()}`;
  writeFileSync(alias, "sidecar", { mode: 0o600 });
  const exact = file + suffix, original = fs.lstatSync;
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => original(name === exact ? alias : name, options as never)) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const uid = process.getuid!();
  await expect(verifyRetireCoverage([{ pid: 12, uid }], [12], async () => "live", uid, [file])).resolves.toMatchObject({ sidecarAliases: [file] });
});

it("refuses the plan with sidecar-alias for an aliased candidate", async () => {
  const f = fixture("stub-store");
  const holders = { inspect: async () => ({ sessions: [] as string[], cwds: [] as string[], sidecarAliases: [f.dbPath] }) };
  await expect(retireStores({ ...f, holders })).rejects.toThrow("sidecar-alias");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("treats privacy denial on a candidate as holder-unknown, not a raw filesystem error", async () => {
  const f = fixture("stub-store"), original = fs.lstatSync;
  const port = createRetireHolderPort({ scan: async () => [], birth: async () => "birth" });
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    if (name === f.dbPath) throw Object.assign(new Error("privacy"), { code: "EPERM" });
    return original(name, options as never);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(port.inspect([], [f.dbPath])).resolves.toMatchObject({ unknownPaths: [f.dbPath] });
});

it("holds only the relevant candidate when reading its open descriptor is denied", async () => {
  const f = fixture("stub-store"), rows = [heldRow(123, "3r", f.dbPath), { pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  vi.spyOn(fs, "readSync").mockImplementation(() => { throw Object.assign(new Error("privacy"), { code: "EPERM" }); });
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(port.inspect(["session"], [f.dbPath], [f.project, f.dbPath])).resolves.toMatchObject({ unknownPaths: [f.dbPath] });
});

it("refuses a cwd that aliases a candidate root by case", async () => {
  const f = fixture(); caseInsensitiveAnchor(f.anchor);
  const holders = { inspect: async () => ({ sessions: [] as string[], cwds: [join(f.anchor, "DELETED", "child")] }) };
  await expect(retireStores({ ...f, holders })).rejects.toThrow("live-cwd-protected");
});

it.each(["unrelated", "candidate"] as const)("scopes a privacy denial for a %s cwd", async location => {
  const f = fixture("stub-store"), cwd = location === "candidate" ? join(f.project, "private") : join(f.root, "private");
  mkdirSync(cwd);
  const rows = [{ pid: 123, fd: "cwd", path: cwd }], original = fs.lstatSync;
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    if (name === cwd) throw Object.assign(new Error("privacy"), { code: "EPERM" });
    return original(name, options as never);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const result = port.inspect([], [], [f.project]);
  if (location === "candidate") await expect(result).resolves.toMatchObject({ unknownPaths: [f.project] });
  else await expect(result).resolves.toMatchObject({ sessions: [], cwds: [] });
});

it("ignores an unrelated open file that starts with an incomplete JSON object", async () => {
  const f = fixture("stub-store"), other = join(f.root, "other.json");
  writeFileSync(other, "{not a session record");
  const rows = [heldRow(123, "3r", other), { pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  await expect(port.inspect(["session"], [f.dbPath], [f.project, f.dbPath])).resolves.toMatchObject({ sessions: [], cwds: [] });
});

it("reports a privacy denial for a selected journal as a candidate hold", async () => {
  const f = fixture("stub-store"), journal = `${f.dbPath}-journal`;
  writeFileSync(journal, "journal");
  const rows = [heldRow(123, "3r", journal), { pid: 123, fd: "cwd", path: f.anchor }], original = fs.readSync, inode = statSync(journal).ino;
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    if (fs.fstatSync(args[0]).ino === inode) throw Object.assign(new Error("privacy"), { code: "EPERM" });
    return original(...args);
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(port.inspect([], [f.dbPath], [f.project, f.dbPath])).resolves.toMatchObject({ unknownPaths: [f.dbPath] });
});

it("refuses the plan with holder-unknown when the candidate descriptor cannot be read", async () => {
  const f = fixture("stub-store"), rows = [heldRow(123, "3r", f.dbPath), { pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  const original = fs.readSync, inode = statSync(f.dbPath).ino;
  vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    if (fs.fstatSync(args[0]).ino === inode) throw Object.assign(new Error("privacy"), { code: "EPERM" });
    return original(...args);
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow("holder-unknown");
  expect(f.rows("SELECT * FROM projects")).toHaveLength(1);
});

it("does not hold a candidate for a privacy denial on an unrelated open file", async () => {
  const f = fixture("stub-store"), other = join(f.root, "other-private"), original = fs.lstatSync;
  writeFileSync(other, "private");
  const rows = [heldRow(123, "3r", other), { pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => rows, birth: async () => "birth" });
  vi.spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
    if (name === other) throw Object.assign(new Error("privacy"), { code: "EPERM" });
    return original(name, options as never);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  await expect(port.inspect(["session"], [f.dbPath], [f.project, f.dbPath])).resolves.toMatchObject({ sessions: [], cwds: [] });
});

it("records the other-human flag rather than UID counts in the plan digest", async () => {
  const f = fixture(), rows = [{ pid: 123, fd: "cwd", path: f.anchor }];
  const processes = [...Array.from({ length: 4 }, (_, i) => ({ pid: i + 1, uid: 0 })), ...Array.from({ length: 3 }, (_, i) => ({ pid: i + 5, uid: 200 })), ...Array.from({ length: 2 }, (_, i) => ({ pid: i + 8, uid: 999 }))];
  const port = createRetireHolderPort({ scan: async () => ({ rows, processes, observed: [], uid: 12345 }), probe: async () => "unknown", birth: async () => "birth" });
  const result = await retireStores({ ...f, holders: port });
  expect(result.plan.observations).toContainEqual({ holders: { otherHuman: true, heldPaths: [] } });
});

it("ignores volatile per-UID process counts but binds the other-human flag", async () => {
  const f=fixture(), uid=process.getuid!(), other=uid===501?502:501;let calls=0;
  const port=createRetireHolderPort({async scan(){
    const processes=[{pid:123,uid},{pid:124,uid:other},...Array.from({length:++calls%3},(_,i)=>({pid:200+i,uid:0}))];
    return {rows:[{pid:123,fd:'cwd',path:f.anchor}],processes,observed:[123],uid};
  },probe:async()=> 'absent',birth:async()=> 'birth'});
  const a=await retireStores({...f,holders:port}), b=await retireStores({...f,holders:port});
  expect(a.digest).toBe(b.digest);
  const clear=await retireStores({...f,holders:{inspect:async()=>({sessions:[],cwds:[],otherHuman:false})}});
  expect(a.digest).not.toBe(clear.digest);
});

it("records an explicit false other-human flag in the private plan", async () => {
  const f = fixture(), rows = [{ pid: 123, fd: "cwd", path: f.anchor }];
  const port = createRetireHolderPort({ scan: async () => ({ rows, processes: [{ pid: 123, uid: 12345 }], observed: [123], uid: 12345 }), probe: async () => "unknown", birth: async () => "birth" });
  const result = await retireStores({ ...f, holders: port });
  expect(result.plan.observations).toContainEqual({ holders: { otherHuman: false, heldPaths: [] } });
});

it.each(
  (['absent-registration','stub-store','legacy-store'] as const).flatMap(kind=>
    (['root','ancestor','unrelated'] as const).map(location=>({kind,location})))
)('refuses a child-held $kind store with $location cwd', async ({kind,location}) => {
  const f=fixture(kind==='absent-registration'?'absent-registration':'stub-store',true);
  mkdirSync(dirname(f.dbPath),{recursive:true});
  const held=kind==='stub-store'?f.dbPath:`${f.dbPath}-wal`;
  if (held!==f.dbPath) writeFileSync(held,'sidecar',{mode:0o600});
  if (kind==='legacy-store') writeFileSync(f.expectFile,canonicalJson([legacyEntry(f)]),{mode:0o600});
  const cwd=location==='root'?'/':location==='ancestor'?f.anchor:f.root;
  const child=spawn(process.execPath,['-e',`const fs=require('node:fs'); fs.openSync(process.argv[1],'r'); console.log('ready'); setInterval(()=>{},10000);`,held],{cwd,stdio:['ignore','pipe','pipe']});
  onTestFinished(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit');}});
  const [message]=await once(child.stdout!,'data');expect(String(message)).toContain('ready');
  await expect(retireStores({...f,holders:undefined})).rejects.toThrow('store-held');
});

it.each(
  (['absent-registration','stub-store','legacy-store'] as const).flatMap(kind=>
    (['root','ancestor','unrelated'] as const).map(location=>({kind,location})))
)('Linux shared proc adapter refuses a $kind descriptor with $location cwd',async({kind,location})=>{
  const f=fixture(kind==='absent-registration'?'absent-registration':'stub-store',true);
  mkdirSync(dirname(f.dbPath),{recursive:true});
  const held=kind==='stub-store'?f.dbPath:`${f.dbPath}-wal`;
  if (held!==f.dbPath) writeFileSync(held,'sidecar',{mode:0o600});
  if (kind==='legacy-store') writeFileSync(f.expectFile,canonicalJson([legacyEntry(f)]),{mode:0o600});
  const proc=join(f.root,'fake-proc'),dir=join(proc,'101'),loginDefs=join(f.root,'login.defs');
  mkdirSync(join(dir,'fd'),{recursive:true});writeFileSync(join(proc,'mounts'),'proc /proc proc rw,relatime 0 0\n');
  writeFileSync(join(proc,'locks'),'');writeFileSync(loginDefs,'UID_MIN 1000\n');
  const uid=process.getuid!();writeFileSync(join(dir,'stat'),'101 (child) S 1 1\n');
  writeFileSync(join(dir,'status'),`Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  symlinkSync(location==='root'?'/':location==='ancestor'?f.anchor:f.root,join(dir,'cwd'));
  symlinkSync(held,join(dir,'fd','3'));
  const port=createRetireHolderPort({
    scan:async(_candidates,_dbPaths,ids=[],locations=[])=>linuxRetireScan(proc,ids,locations,loginDefs),
    holders:paths=>productionHolders(paths,{platform:'linux',procRoot:proc,loginDefs}),
    probe:async()=> 'live',birth:async()=> 'birth',
  });
  await expect(retireStores({...f,holders:port})).rejects.toThrow('store-held');
});

function deniedLinuxRetireFixture() {
  const f = fixture('stub-store'), proc = join(f.root, 'fake-proc'), defs = join(f.root, 'login.defs');
  mkdirSync(proc); writeFileSync(join(proc, 'mounts'), 'proc /proc proc rw,relatime 0 0\n');
  writeFileSync(join(proc, 'locks'), ''); writeFileSync(defs, 'UID_MIN 1000\n');
  const denied = new Set<string>(), uid = process.getuid!(), originalLink = fs.readlinkSync, originalDir = fs.readdirSync;
  vi.spyOn(fs, 'readlinkSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (denied.has(String(file))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return Reflect.apply(originalLink, fs, [file, ...args]);
  }) as typeof fs.readlinkSync);
  vi.spyOn(fs, 'readdirSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (denied.has(String(file))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return Reflect.apply(originalDir, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports(); onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  const addProcess = (pid: number, argv: string[] | null, options: { uid?: number; cwd?: boolean; fd?: boolean; held?: string } = {}) => {
    const dir = join(proc, String(pid)), account = options.uid ?? uid;
    mkdirSync(join(dir, 'fd'), { recursive: true });
    writeFileSync(join(dir, 'stat'), `${pid} (fixture) S 1 1\n`);
    writeFileSync(join(dir, 'status'), `Uid:\t${account}\t${account}\t${account}\t${account}\n`);
    if (argv) {writeFileSync(join(dir, 'cmdline'), `${argv.join('\0')}\0`);writeFileSync(join(dir,'comm'),`${basename(argv[0])}\n`);}
    symlinkSync(f.anchor, join(dir, 'cwd'));
    if (options.held) symlinkSync(options.held, join(dir, 'fd', '3'));
    if (options.cwd) denied.add(join(dir, 'cwd'));
    if (options.fd) denied.add(join(dir, 'fd'));
  };
  const lock = (file: string, pid: number) => {
    const { dev, ino } = statSync(file, { bigint: true });
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    writeFileSync(join(proc, 'locks'), `1: POSIX ADVISORY READ ${pid} ${major.toString(16)}:${minor.toString(16)}:${ino} 0 EOF\n`);
  };
  const port = createRetireHolderPort({
    scan: async (_candidates, _dbPaths, ids = [], locations = []) => linuxRetireScan(proc, ids, locations, defs),
    holders: paths => productionHolders(paths, { platform: 'linux', procRoot: proc, loginDefs: defs }),
    probe: async () => 'live', birth: async () => 'birth',
  });
  return { f, proc, addProcess, lock, port };
}

it.each(['cwd', 'fd'] as const)('allows an inaccessible same-uid non-Pi %s when no selected file is locked', async kind => {
  const { f, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/systemd', '--user'], { [kind]: true });
  await expect(retireStores({ ...f, holders: port })).resolves.toMatchObject({ entries: [expect.objectContaining({ kind: 'stub-store' })] });
});

it('requires a shared lock scan before accepting an inaccessible non-Pi process', async () => {
  const { f, proc, addProcess } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/systemd', '--user'], { cwd: true });
  const port = createRetireHolderPort({
    scan: async (_candidates, _dbPaths, ids = [], locations = []) => linuxRetireScan(proc, ids, locations, join(f.root, 'login.defs')),
    probe: async () => 'live', birth: async () => 'birth',
  });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
});

it('holds a process with an explicitly unreadable cmdline', async () => {
  const { f, proc, addProcess, port } = deniedLinuxRetireFixture(), original = fs.readFileSync;
  addProcess(101, ['/usr/bin/systemd', '--user'], { cwd: true });
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(file) === join(proc, '101', 'cmdline')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return Reflect.apply(original, fs, [file, ...args]);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
});

it('reports store-held when a non-dumpable process only has a selected shm DMS lock', async () => {
  const {f,proc,addProcess,lock}=deniedLinuxRetireFixture(),shm=`${f.dbPath}-shm`,wal=`${f.dbPath}-wal`;
  writeFileSync(shm,'shm');writeFileSync(wal,'');
  addProcess(101,['/usr/bin/systemd','--user'],{cwd:true,fd:true});
  lock(shm,101);
  writeFileSync(join(proc,'locks'),readFileSync(join(proc,'locks'),'utf8').replace(' 0 EOF',' 128 128'));
  let scanned:readonly string[]=[];
  const port=createRetireHolderPort({
    scan:async(_candidates,_dbPaths,ids=[],locations=[])=>linuxRetireScan(proc,ids,locations,join(f.root,'login.defs')),
    holders:paths=>{scanned=[...paths];return productionHolders(paths,{platform:'linux',procRoot:proc,loginDefs:join(f.root,'login.defs')});},
    probe:async()=> 'live',birth:async()=> 'birth',
  });
  await expect(retireStores({...f,holders:port})).rejects.toThrow('store-held');
  expect(scanned).toEqual(expect.arrayContaining([f.dbPath,wal,shm]));
});

it('holds an inaccessible same-uid non-Pi process with a selected sidecar lock', async () => {
  const { f, addProcess, lock, port } = deniedLinuxRetireFixture();
  const shm = `${f.dbPath}-shm`; writeFileSync(shm, 'sidecar');
  addProcess(101, ['/usr/bin/systemd', '--user'], { cwd: true, fd: true }); lock(shm, 101);
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('store-held');
});

it.each(([
  ['Pi', ['/usr/bin/node', '/opt/pi/bin/pi.js']],
  ['Spider', ['/usr/bin/node', '/opt/spider/dist/roam/cli.mjs']],
  ['deploy worker', ['/usr/bin/node', '/opt/deploy-site-worker.mjs']],
  ['unreadable command', null],
] as const).flatMap(([label, argv]) => (['cwd', 'fd'] as const).map(kind => ({ label, argv, kind }))))
('holds an inaccessible same-uid $label process with denied $kind as unknown', async ({ argv, kind }) => {
  const { f, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, argv ? [...argv] : null, { [kind]: true });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
});

it('keeps a definite store holder when another observed process disappears before its birth is read',async()=>{
  const f=fixture('stub-store');
  const port=createRetireHolderPort({
    holders:()=>new Map([[f.dbPath,[202]]]),
    scan:async()=>[{pid:101,fd:'cwd',path:f.project}],
    birth:async()=>null,
  });
  await expect(retireStores({...f,holders:port})).rejects.toThrow('store-held');
});

it('keeps a definite store holder discovered on the second scan despite drift',async()=>{
  const f=fixture('stub-store');let calls=0;
  const port=createRetireHolderPort({
    holders:()=>++calls===1?new Map():new Map([[f.dbPath,[202]]]),
    scan:async()=>[],birth:async()=> 'birth',
  });
  await expect(retireStores({...f,holders:port})).rejects.toThrow('store-held');
});

it('reports a definite store holder before an inaccessible Pi process', async () => {
  const { f, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/node', '/opt/pi/bin/pi.js'], { cwd: true, fd: true });
  addProcess(202, ['/usr/bin/node', 'holder.js'], { held: f.dbPath });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('store-held');
});

it('reports a definite descriptor even when the lock list is unavailable', async () => {
  const { f, proc, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/node', 'holder.js'], { held: f.dbPath });
  rmSync(join(proc, 'locks'));
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('store-held');
});

it('refuses an unavailable lock list when no definite descriptor is found', async () => {
  const { f, proc, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/systemd', '--user'], { cwd: true });
  rmSync(join(proc, 'locks'));
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-scan-failed');
});

it('reports a definite store holder when the supplemental scan fails', async () => {
  const f = fixture('stub-store');
  const port = createRetireHolderPort({
    holders: () => Object.assign(new Map([[f.dbPath, [202]]]), { linux: true }),
    scan: async () => { throw Error('holder-unavailable'); }, birth: async () => 'birth',
  });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('store-held');
});

it('reports a definite macOS store holder when the supplemental scan fails', async () => {
  const f = fixture('stub-store');
  const port = createRetireHolderPort({
    holders: () => new Map([[f.dbPath, [202]]]),
    scan: async () => { throw Error('holder-unavailable'); }, birth: async () => 'birth',
  });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('store-held');
});

it('holds when the shared holder scan is incomplete even if the supplemental scan is clear', async () => {
  const f = fixture('stub-store');
  const port = createRetireHolderPort({
    holders: () => Object.assign(new Map<string, readonly number[]>(), { fallbackProcesses: 1 }),
    scan: async () => [], birth: async () => 'birth',
  });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
});

it('skips an inaccessible trusted system account', async () => {
  const { f, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, null, { uid: 0, cwd: true, fd: true });
  await expect(retireStores({ ...f, holders: port })).resolves.toMatchObject({ entries: [expect.objectContaining({ kind: 'stub-store' })] });
});

it('reports a private store with an inaccessible other human as cwd-unknown, unless a holder is known', async () => {
  const { f, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/editor'], { uid: 60000, cwd: true, fd: true });
  chmodSync(dirname(f.dbPath),0o700);chmodSync(f.dbPath,0o600);
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('cwd-unknown');
  chmodSync(f.dbPath,0o644);chmodSync(dirname(f.dbPath),0o755);
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('cwd-unknown');
  for(const mode of [0o664,0o666]){
    chmodSync(f.dbPath,mode);
    await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
  }
  chmodSync(f.dbPath,0o644);
  for(const mode of [0o775,0o777]){
    chmodSync(dirname(f.dbPath),mode);
    await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
  }
  addProcess(202, ['/usr/bin/editor'], { held: f.dbPath });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('store-held');
});

it('holds an inaccessible other-human process even when its command is not Pi', async () => {
  const { f, addProcess, port } = deniedLinuxRetireFixture();
  addProcess(101, ['/usr/bin/systemd', '--user'], { uid: 60000, cwd: true, fd: true });
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('cwd-unknown');
  chmodSync(f.dbPath,0o664);
  await expect(retireStores({ ...f, holders: port })).rejects.toThrow('holder-unknown');
});

it.skipIf(process.platform !== "darwin")("runs the real holder adapter for an unrelated synthetic candidate", async () => {
  const previousRoot = process.env.SPIDER_GLOBAL_ROOT!, previousTmp = process.env.TMPDIR;
  const testTmp = mkdtempSync(join(previousRoot, "real-holder-"));
  onTestFinished(() => {
    process.env.SPIDER_GLOBAL_ROOT = previousRoot;
    if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
    rmSync(testTmp, { recursive: true, force: true });
  });
  process.env.SPIDER_GLOBAL_ROOT = testTmp; process.env.TMPDIR = testTmp;
  const f = fixture();
  const result = await retireStores({ root: f.root, expectFile: f.expectFile, protectFile: f.protectFile });
  expect(result.entries.length).toBe(1);
});

it("dispatches retire through the CLI and rejects duplicate flags", async () => {
  const f = fixture();
  const prior = process.env.SPIDER_GLOBAL_ROOT;
  process.env.SPIDER_GLOBAL_ROOT = f.root;
  onTestFinished(() => { if (prior === undefined) delete process.env.SPIDER_GLOBAL_ROOT; else process.env.SPIDER_GLOBAL_ROOT = prior; });
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  const args = ["roam", "stores", "retire", "--expect", f.expectFile, "--protect", f.protectFile], outFile = join(f.root, "plan-cli.json");
  expect(await main([...args, "--out", outFile], io)).toBe(0);
  const preview = JSON.parse(out);
  expect(preview.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(await main([...args, "--out", join(f.root, "unused"), "--expect", f.expectFile], io)).toBe(2);
  rmSync(outFile);
  await setAdmission(f.root, run, "closed");
  out = ""; err = "";
  expect(await main([...args, "--confirm", preview.digest], io)).toBe(0);
  expect(JSON.parse(out).digest).toBe(preview.digest);
  expect(err).toBe("");
  expect(f.rows("SELECT project_key FROM projects")).toEqual([]);
});

function populatedDisposable() {
  const f=fixture('stub-store'),store=openSqliteRaw(f.dbPath,{fileMustExist:true});
  try {
    store.exec(`PRAGMA user_version=14; INSERT INTO sessions VALUES ('private-session');
      INSERT INTO todos VALUES(1,0),(2,1); CREATE TABLE decisions(body TEXT);
      INSERT INTO decisions VALUES ('private-decision'); CREATE TABLE runs(id INTEGER); INSERT INTO runs VALUES (1),(2),(3);`);
  } finally {store.close();}
  return f;
}

it('retires populated disposable registrations across all seven tables without touching store bytes',async()=>{
  const f=populatedDisposable(),prefix=join(f.root,'example','.spider','scratch'),other=join(prefix,'nested');
  const repo=join(f.project,'.spider','repo.db'),store=join(other,'project.db');
  mkdirSync(other,{recursive:true});copyFileSync(f.dbPath,store);
  f.edit('INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,2,2)',other,other,store);
  f.edit('INSERT INTO session_bindings VALUES (?,?,1)','session',f.project);
  f.edit('INSERT INTO run_routes VALUES (?,?,?)','r','session',f.dbPath);
  f.edit('INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)','worktree:a:b',f.dbPath,'native',machine,run,'1','11');
  f.edit('INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)','repo:a',repo,'native',machine,run,'1','12');
  f.edit('INSERT INTO roam_folder_associations VALUES (?,?,?,?,?,?)',f.project,'1','13',null,'worktree:a:b','repo:a');
  f.edit('INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)','a','b',f.project);
  f.edit('INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)','a',f.project);
  const tables={projects:2,session_bindings:1,run_routes:1,roam_store_links:2,roam_folder_associations:1,roam_workspace_maps:1,roam_repo_maps:1};
  const old=Object.entries(tables).map(([table])=>[table,f.rows(`SELECT * FROM ${table} ORDER BY rowid`)] as const);
  const before=readFileSync(f.dbPath),disposablePrefixes=[f.anchor,prefix].sort();
  const result=await selectRetireCandidates(f.root,f.protectFile,noHolders,disposablePrefixes);
  expect(result.counts).toMatchObject({disposable:9,tables,content:{stores:2,openTodos:2,todos:4,decisions:2,runs:6,sessions:2}});
  expect(result.entries.every(e=>e.kind==='disposable-registration')).toBe(true);
  expect(canonicalJson(result)).not.toContain('private-decision');
  const expectFile=join(f.root,'selected.json');writeFileSync(expectFile,canonicalJson(result.entries),{mode:0o600});
  await setAdmission(f.root,run,'closed');
  await expect(retireStores({...f,expectFile})).rejects.toThrow();
  const options={...f,expectFile,disposablePrefixes},preview=await retireStores(options);
  const done=await retireStores({...options,confirm:preview.digest});
  const removed=JSON.parse(readFileSync(done.audit!,'utf8')).plan.removed;
  for(const [table,rows] of old){
    expect(f.rows(`SELECT * FROM ${table}`)).toEqual([]);
    expect(removed[table].map((saved:{row:unknown})=>saved.row)).toEqual(rows);
  }
  expect(readFileSync(f.dbPath)).toEqual(before);expect(readFileSync(store)).toEqual(before);
});

it.each(['protected-path','store-held','live-cwd-protected','cwd-unknown','shared-registration'])('holds a disposable group for %s but selects an independent row',async reason=>{
  const f=populatedDisposable(),other=join(f.anchor,'independent');
  f.edit('INSERT INTO session_bindings VALUES (?,?,1)','independent',other);
  f.edit('INSERT INTO run_routes VALUES (?,?,?)','run','session',f.dbPath);
  if(reason==='protected-path') writeFileSync(f.protectFile,f.project);
  if(reason==='shared-registration') {
    f.edit('INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)','worktree:a:b',f.dbPath,'native',machine,run,'1','11');
    f.edit('INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)','a','b',join(f.root,'real'));
  }
  const port=reason==='store-held'?createRetireHolderPort({scan:async()=>[],birth:async()=>'birth',
    holders:files=>new Map(files.filter(file=>file===`${f.dbPath}-shm`).map(file=>[file,[25]]))}):
    {inspect:async()=>({sessions:[],cwds:reason==='live-cwd-protected'?[join(f.project,'sub')]:[],cwdUnknown:reason==='cwd-unknown'})};
  if(reason==='store-held') writeFileSync(`${f.dbPath}-shm`,'');
  const selected=await selectRetireCandidates(f.root,f.protectFile,port,[f.anchor]);
  expect(selected.held.map(item=>item.reason)).toEqual(Array(reason==='shared-registration'||reason==='cwd-unknown'?3:2).fill(reason));
  expect(selected.entries.map(e=>e.kind)).toEqual(reason==='cwd-unknown'?[]:['disposable-registration']);
  expect(f.rows('SELECT * FROM projects')).toHaveLength(1);
});

it('rechecks disposable store counts and holder status inside the transaction',async()=>{
  const f=populatedDisposable(),disposablePrefixes=[f.anchor];
  const selection=await selectRetireCandidates(f.root,f.protectFile,noHolders,disposablePrefixes);
  expect(selection.entries).toHaveLength(1);
  const expectFile=join(f.root,'selected.json');writeFileSync(expectFile,canonicalJson(selection.entries),{mode:0o600});
  await setAdmission(f.root,run,'closed');
  const options={...f,expectFile,disposablePrefixes},preview=await retireStores(options);
  const holders={inspect:async()=>({sessions:[],cwds:[],heldPaths:[f.dbPath]})};
  await expect(retireStores({...options,holders,confirm:preview.digest})).rejects.toThrow();
  const db=openSqliteRaw(f.dbPath,{fileMustExist:true});try{db.exec('UPDATE todos SET done=1');}finally{db.close();}
  await expect(retireStores({...options,confirm:preview.digest})).rejects.toThrow();
  expect(f.rows('SELECT * FROM projects')).toHaveLength(1);
});

it('counts a cold disposable store without settling an empty WAL or deleting its SHM',async()=>{
  const f=populatedDisposable();
  writeFileSync(`${f.dbPath}-wal`,'');writeFileSync(`${f.dbPath}-shm`,'index');
  const result=await selectRetireCandidates(f.root,f.protectFile,noHolders,[f.anchor]);
  expect(result.counts).toMatchObject({disposable:1,content:{stores:1,openTodos:1,todos:2,decisions:1,runs:3,sessions:1}});
  expect(readFileSync(`${f.dbPath}-wal`)).toHaveLength(0);
  expect(readFileSync(`${f.dbPath}-shm`,'utf8')).toBe('index');
  const next=join(f.anchor,'next');writeFileSync(next,'unsettled');renameSync(next,`${f.dbPath}-wal`);
  expect((await selectRetireCandidates(f.root,f.protectFile,noHolders,[f.anchor])).entries).toEqual([]);
});

it('checks the native store of a disposable binding without a project row',async()=>{
  const f=populatedDisposable();
  f.edit('DELETE FROM projects');f.edit('INSERT INTO session_bindings VALUES (?,?,1)','alone',f.project);
  const port=createRetireHolderPort({scan:async()=>[],birth:async()=>'birth',
    holders:files=>new Map(files.filter(file=>file===f.dbPath).map(file=>[file,[72]]))});
  const held=await selectRetireCandidates(f.root,f.protectFile,port,[f.anchor]);
  expect(held.entries).toEqual([]);expect(held.held.map(row=>row.reason)).toEqual(['store-held']);
  const selected=await selectRetireCandidates(f.root,f.protectFile,noHolders,[f.anchor]);
  expect(selected.counts).toMatchObject({disposable:1,content:{stores:1,todos:2}});
});

it('holds a disposable registration whose store identity is retained by a real link',async()=>{
  const f=populatedDisposable(),st=statSync(f.dbPath,{bigint:true});
  f.edit('INSERT INTO roam_store_links VALUES (?,?,?,?,?,?,?)','worktree:a:b',join(f.root,'real.db'),'native',machine,run,String(st.dev),String(st.ino));
  const result=await selectRetireCandidates(f.root,f.protectFile,noHolders,[f.anchor]);
  expect(result.entries).toEqual([]);
  expect(result.held.map(item=>item.reason)).toEqual(['shared-registration']);
});

it('holds a disposable store referenced through a retained route alias',async()=>{
  const f=populatedDisposable(),alias=join(f.root,'retained');
  symlinkSync(f.project,alias);
  f.edit('INSERT INTO run_routes VALUES (?,?,?)','run','external',join(alias,'.spider','project.db'));
  const result=await selectRetireCandidates(f.root,f.protectFile,noHolders,[f.anchor]);
  expect(result.entries).toEqual([]);
  expect(result.held.map(item=>item.reason)).toEqual(['shared-registration']);
});

it('refuses an unmapped holder observation for a disposable store',async()=>{
  const f=populatedDisposable(),port={inspect:async()=>({sessions:[],cwds:[],heldPaths:[join(f.root,'unmapped.db')]})};
  await expect(selectRetireCandidates(f.root,f.protectFile,port,[f.anchor])).rejects.toThrow('holder-unavailable');
});


it.each(['','-wal'])('marks a hard-linked retirement candidate or sidecar unknown: %s',async suffix=>{
  const f=fixture('stub-store'),uid=process.getuid!(),file=f.dbPath+suffix;
  if(suffix)writeFileSync(file,'sidecar',{mode:0o600});
  const coverage=()=>verifyRetireCoverage([{pid:12,uid}],[12],async()=>'unknown',uid,[f.dbPath]);
  expect((await coverage()).unknownPaths).toEqual([]);
  linkSync(file,join(f.root,'other-name'));
  expect((await coverage()).unknownPaths).toEqual([f.dbPath]);
});
