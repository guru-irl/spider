import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import fs, { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import Database from "better-sqlite3";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { assertVisibleProcMounts, planSettle, productionHolders, runSettleCli, settleDigest, settleOne, settleStores } from "../store-settle";
import { linuxRetireScan, productionAllHolders } from '../store-holders';
import { main } from "../cli";
import { collectOffline } from "../ledger-upgrade-inventory";

function fixture(): string {
  const root = mkdtempSync(join(process.env.TMPDIR!, "settle-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "store.db");
}
function leftover(path: string): void {
  execFileSync(process.execPath, ["-e", `
    const Database = require('better-sqlite3');
    const db = new Database(process.argv[1]);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE data (value INTEGER); INSERT INTO data VALUES (1)');
    db.pragma('wal_checkpoint(TRUNCATE)');
    process.exit(0);
  `, path]);
  for (const suffix of ["", "-wal", "-shm"]) chmodSync(`${path}${suffix}`, 0o600);
}
const noHolders = { holders: () => new Map<string, readonly number[]>() };

it("refuses recovery in a replaceable sidecar directory",()=>{
  const path=fixture(); leftover(path); chmodSync(dirname(path),0o775);
  expect(planSettle([path],noHolders)).toMatchObject([{kind:"hold",reason:"owner"}]);
});
it("refuses output below a writable ancestor before reserving a file",()=>{
  const path=fixture(),root=dirname(path),dir=join(root,"out"),input=join(dir,"paths.txt"),file=join(dir,"plan.json");
  mkdirSync(dir,{mode:0o700}); writeFileSync(input,path+"\n",{mode:0o600}); leftover(path);
  chmodSync(root,0o775);
  expect(runSettleCli(["--paths-file",input,"--out",file],{out:()=>{},err:()=>{}},noHolders)).not.toBe(0);
  expect(existsSync(file)).toBe(false);
});

it("reserves output in the opened directory even if its path is replaced", () => {
  const path = fixture(), root = dirname(path), dir = join(root, "out"), moved = join(root, "original"), input = join(root, "paths.txt"), output = join(dir, "plan.json");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  leftover(path);
  const open = fs.openSync, fstat = fs.fstatSync;
  let directoryFd = -1, swapped = false;
  const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(open, fs, [file, ...args]);
    if (file === dir) directoryFd = fd;
    return fd;
  }) as typeof fs.openSync);
  const statSpy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...args: unknown[]) => {
    const result = Reflect.apply(fstat, fs, [fd, ...args]);
    if (fd === directoryFd && !swapped) {
      swapped = true;
      renameSync(dir, moved);
      mkdirSync(dir, { mode: 0o700 });
    }
    return result;
  }) as typeof fs.fstatSync);
  syncBuiltinESMExports();
  onTestFinished(() => { openSpy.mockRestore(); statSpy.mockRestore(); syncBuiltinESMExports(); });
  expect(runSettleCli(["--paths-file", input, "--out", output], { out() {}, err() {} }, noHolders)).toBe(1);
  expect(swapped).toBe(true);
  expect(existsSync(output)).toBe(false);
  if (process.platform === "linux" || process.platform === "darwin") expect(readFileSync(join(moved, "plan.json"), "utf8")).toBe("");
  else expect(existsSync(join(moved, "plan.json"))).toBe(false);
});

it("loads the standalone source with native TypeScript stripping", () => {
  const url = pathToFileURL(join(process.cwd(), "packages/roam/src/store-settle.ts")).href;
  const output = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `const m = await import(${JSON.stringify(url)}); process.stdout.write(typeof m.runSettleCli);`], { encoding: "utf8" });
  expect(output).toBe("function");
});

it("plans a cold empty WAL and SHM without opening the store", () => {
  const path = fixture(); leftover(path);
  expect(statSync(`${path}-wal`).size).toBe(0);
  expect(existsSync(`${path}-shm`)).toBe(true);
  const before = readFileSync(path);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "settle" }]);
  expect(readFileSync(path)).toEqual(before);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(existsSync(`${path}-shm`)).toBe(true);
});

it("settles an SHM without a WAL", () => {
  const path = fixture(); leftover(path);
  unlinkSync(`${path}-wal`);
  const before = readFileSync(path);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "settle" }]);
  expect(settleOne(path, noHolders).kind).toBe("settled");
  expect(existsSync(`${path}-shm`)).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(readFileSync(path)).toEqual(before);
});

it("refuses overlapping store and sidecar paths before any action", () => {
  const path = fixture(); leftover(path);
  expect(() => planSettle([path, `${path}-wal`], noHolders)).toThrow("overlapping-paths");
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(existsSync(`${path}-shm`)).toBe(true);
});

it("holds an absent store even when its parent is missing", () => {
  const path = join(dirname(fixture()), "missing", "store.db");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "not-regular" }]);
});

it("classifies a store with no sidecars as clean", () => {
  const path = fixture();
  const db = new Database(path); db.exec("CREATE TABLE data (value INTEGER)"); db.close();
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "clean" }]);
});

it('does not call an open store clean just because it has no sidecars',()=>{
  const path=fixture();const db=new Database(path);db.exec('CREATE TABLE data(value INTEGER)');db.close();
  const holders=(paths:readonly string[])=>new Map(paths.includes(path)?[[path,[123]]]:[]);
  expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'held:1'}]);
});

it("holds a store not owned by the current user", () => {
  const path = fixture(); leftover(path);
  const uid = process.getuid!();
  const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
  onTestFinished(() => spy.mockRestore());
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "owner" }]);
});

it("holds an unowned main even when its sidecars are owned", () => {
  const path = fixture(); leftover(path);
  const original = fs.lstatSync.bind(fs);
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    const stat = Reflect.apply(original, fs, [file, ...args]);
    return String(file) === path ? Object.assign(Object.create(stat as object), { uid: process.getuid!() + 1 }) : stat;
  }) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "owner" }]);
});

it("refuses unsafe sidecar links", () => {
  const path = fixture(); leftover(path);
  unlinkSync(`${path}-wal`);
  symlinkSync(path, `${path}-wal`);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "symlink" }]);
  unlinkSync(`${path}-wal`);
  linkSync(path, `${path}-wal`);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "multi-link" }]);
});

it("holds nonempty WALs and hot journals without opening them", () => {
  const path = fixture(); leftover(path);
  appendFileSync(`${path}-wal`, "pending");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "wal-nonempty" }]);
  const wal = readFileSync(`${path}-wal`), before = readFileSync(path);
  expect(settleOne(path, noHolders)).toEqual({ path, kind: "held-after", reason: "wal-nonempty" });
  expect(readFileSync(`${path}-wal`)).toEqual(wal);
  expect(readFileSync(path)).toEqual(before);
  unlinkSync(`${path}-wal`);
  writeFileSync(`${path}-journal`, "hot");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "hot-journal" }]);
  unlinkSync(`${path}-journal`);
  writeFileSync(`${path}-mj-test`, "hot");
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "hot-journal" }]);
});

it("refuses symbolic and hard-linked main files", () => {
  const path = fixture(); leftover(path);
  const alias = `${path}.alias`;
  symlinkSync(path, alias);
  expect(planSettle([alias], noHolders)).toEqual([{ path: alias, kind: "hold", reason: "symlink" }]);
  unlinkSync(alias);
  linkSync(path, alias);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "multi-link" }]);
});

it("binds the other-human flag and held paths, but not holder counts, to settlement approval", () => {
  const held = { path: '/store/a', kind: 'hold' as const, reason: 'held:1' as const };
  const more = { ...held, reason: 'held:3' as const };
  const pending = { path: '/store/b', kind: 'settle' as const };
  expect(settleDigest([held, pending], false)).toBe(settleDigest([more, pending], false));
  expect(settleDigest([held, pending], false)).not.toBe(settleDigest([held, pending], true));
  expect(settleDigest([held, pending], false)).not.toBe(settleDigest([{...held,path:'/store/c'}, pending], false));
});

it('reports a deleted Linux cwd even when a session transcript is unlocated',()=>{
  const root=dirname(fixture()), proc=join(root,'proc'), dir=join(proc,'101'), cwd=join(root,'gone','child');
  mkdirSync(join(dir,'fd'),{recursive:true});
  writeFileSync(join(proc,'mounts'),'proc /proc proc rw,relatime 0 0\n');
  const uid=process.getuid!();
  writeFileSync(join(dir,'stat'),'101 (test) S 1 1\n');
  writeFileSync(join(dir,'status'),`Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  symlinkSync(`${cwd} (deleted)`,join(dir,'cwd'));
  const scan=linuxRetireScan(proc,['session'],[]);
  expect(scan.rows).toEqual([{pid:101,fd:'cwd',path:`${cwd} (deleted)`,deleted:true}]);
});

it('scans Linux cwd and only candidate session descriptors, ignoring zombies',()=>{
  const root=dirname(fixture()), proc=join(root,'proc'), selected=join(root,'timestamp_selected.jsonl'), other=join(root,'timestamp_other.jsonl');
  mkdirSync(proc);writeFileSync(join(proc,'mounts'),'proc /proc proc rw,relatime 0 0\n');
  writeFileSync(selected,'selected');writeFileSync(other,'other');
  const uid=process.getuid!();
  for(const [pid,state] of [[101,'S'],[102,'Z']] as const){
    const dir=join(proc,String(pid));mkdirSync(join(dir,'fd'),{recursive:true});
    writeFileSync(join(dir,'stat'),`${pid} (test) ${state} 1 1\n`);
    writeFileSync(join(dir,'status'),`Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    symlinkSync(root,join(dir,'cwd'));symlinkSync(selected,join(dir,'fd','3'));symlinkSync(other,join(dir,'fd','4'));
  }
  const scan=linuxRetireScan(proc,['selected'],[]);
  expect(scan.processes).toEqual([{pid:101,uid}]);expect(scan.observed).toEqual([101]);
  expect(scan.rows.map(row=>row.path).sort()).toEqual([root,selected].sort());
});

it('includes a foreign user cwd in the Linux retirement scan',()=>{
  const root=dirname(fixture()),proc=join(root,'proc'),dir=join(proc,'101'),cwd=join(root,'work');
  mkdirSync(join(dir,'fd'),{recursive:true});mkdirSync(cwd);writeFileSync(join(proc,'mounts'),'proc /proc proc rw,relatime 0 0\n');
  const uid=process.getuid!()===1001?1002:1001;writeFileSync(join(dir,'stat'),'101 (test) S 1 1\n');
  writeFileSync(join(dir,'status'),`Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);symlinkSync(cwd,join(dir,'cwd'));
  expect(linuxRetireScan(proc,[],[],join(proc,'absent-login-defs')).rows).toContainEqual({pid:101,fd:'cwd',path:cwd});
});

it('finds a located transcript through an inode alias in the Linux scan',()=>{
  const root=dirname(fixture()),proc=join(root,'proc'),dir=join(proc,'101'),actual=join(root,'actual.txt'),alias=join(root,'alias.txt');
  mkdirSync(join(dir,'fd'),{recursive:true});writeFileSync(join(proc,'mounts'),'proc /proc proc rw,relatime 0 0\n');
  const uid=process.getuid!();writeFileSync(join(dir,'stat'),'101 (test) S 1 1\n');
  writeFileSync(join(dir,'status'),`Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  writeFileSync(actual,'data');symlinkSync(actual,alias);symlinkSync(root,join(dir,'cwd'));symlinkSync(actual,join(dir,'fd','3'));
  expect(linuxRetireScan(proc,['session'],[{sessionId:'session',path:alias}]).rows.map(row=>row.path)).toContain(actual);
});

it("rejects Linux proc mounts that can hide holder processes", () => {
  expect(() => assertVisibleProcMounts("proc /proc proc rw,relatime 0 0\n")).not.toThrow();
  expect(() => assertVisibleProcMounts("proc /proc proc rw,hidepid=2 0 0\n")).toThrow("holder-scan-unavailable");
  expect(() => assertVisibleProcMounts("proc /proc proc rw,hidepid=invisible 0 0\n")).toThrow("holder-scan-unavailable");
  expect(() => assertVisibleProcMounts("")).toThrow("holder-scan-unavailable");
  expect(() => assertVisibleProcMounts("proc /proc proc\n")).toThrow("holder-scan-unavailable");
});

it("identifies a real holder without holding an unrelated cold store", async () => {
  const held = fixture(), cold = fixture(); leftover(held); leftover(cold);
  const child = spawn(process.execPath, ["-e", `
    const db = new (require('better-sqlite3'))(process.argv[1]);
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    process.stdout.write('ready'); process.stdin.resume();
  `, held], { stdio: ["pipe", "pipe", "pipe"] });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill(); await exited;
    }
  });
  const [ready] = await once(child.stdout, "data");
  expect(ready.toString()).toBe("ready");
  expect(planSettle([held, cold], { holders: productionHolders })).toEqual([
    { path: held, kind: "hold", reason: "held:1" },
    { path: cold, kind: "settle" },
  ]);
});

it("rechecks the WAL before opening a previously planned store", () => {
  const path = fixture(); leftover(path);
  expect(planSettle([path], noHolders)[0].kind).toBe("settle");
  appendFileSync(`${path}-wal`, "changed");
  expect(settleOne(path, noHolders)).toEqual({ path, kind: "held-after", reason: "wal-nonempty" });
  expect(readFileSync(`${path}-wal`).toString()).toBe("changed");
});

it("plans a hold if the WAL grows during the holder scan", () => {
  const path = fixture(); leftover(path);
  expect(planSettle([path], { holders: () => {
    appendFileSync(`${path}-wal`, "changed"); return new Map();
  } })).toEqual([{ path, kind: "hold", reason: "wal-nonempty" }]);
});

it("holds a WAL that grows during the final holder scan", () => {
  const path = fixture(); leftover(path);
  let scans = 0;
  const result = settleOne(path, { holders: () => {
    if (++scans === 2) appendFileSync(`${path}-wal`, "changed");
    return new Map();
  }, open: () => { throw new Error("opened-growing-wal"); } });
  expect(result).toEqual({ path, kind: "held-after", reason: "wal-nonempty" });
});

it("bounds hashing if the main file grows during the read", () => {
  const path = fixture(); leftover(path);
  const ino = statSync(path).ino, original = fs.readSync.bind(fs);
  let reads = 0;
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: unknown[]) => {
    if (fs.fstatSync(fd).ino !== ino) return Reflect.apply(original, fs, [fd, ...args]);
    if (++reads > 2) throw new Error("unbounded-read");
    const count = Reflect.apply(original, fs, [fd, ...args]);
    appendFileSync(path, "x");
    return count;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => settleOne(path, noHolders)).toThrow("main-changed");
});

it("refuses a main-file replacement before opening SQLite", () => {
  const path = fixture(); leftover(path);
  copyFileSync(path, `${path}.replacement`);
  let scans = 0;
  expect(() => settleOne(path, { holders: () => {
    if (++scans === 2) { renameSync(path, `${path}.original`); renameSync(`${path}.replacement`, path); }
    return new Map();
  }, open: () => { throw new Error("opened-replacement"); } })).toThrow("main-changed");
});

it("treats a main changed to a symlink during recheck as a hard error", () => {
  const path = fixture(); leftover(path);
  let scans = 0;
  expect(() => settleOne(path, { holders: () => {
    if (++scans === 2) { renameSync(path, `${path}.original`); symlinkSync(`${path}.original`, path); }
    return new Map();
  } })).toThrow("main-changed");
});

it("reports held-after when another connection remains open", () => {
  const path = fixture(); leftover(path);
  let other: Database.Database | undefined;
  onTestFinished(() => { other?.close(); });
  const result = settleOne(path, { ...noHolders, open(file) {
    const first = new Database(file, { fileMustExist: true });
    other = new Database(file, { fileMustExist: true });
    other.prepare("SELECT count(*) FROM sqlite_schema").get();
    return first;
  } });
  expect(result).toEqual({ path, kind: "held-after", reason: "sidecars-remain" });
  expect(existsSync(`${path}-wal`) || existsSync(`${path}-shm`)).toBe(true);
});

it("stops the batch if the main file changes", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second);
  const entries = planSettle([first, second], noHolders);
  expect(() => settleStores(entries, { ...noHolders, open(path) {
    const db = new Database(path, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() {
      db.close(); if (path === first) appendFileSync(path, "changed");
    } };
  } })).toThrow("main-changed: concurrent writer or unexpected write; run stopped");
  expect(existsSync(`${second}-wal`)).toBe(true);
  expect(existsSync(`${second}-shm`)).toBe(true);
});

it("returns a canonical deploy artifact containing settled hashes and holds", () => {
  const ready = fixture(), hot = fixture(); leftover(ready); leftover(hot);
  appendFileSync(`${hot}-wal`, "pending");
  const hash = createHash("sha256").update(readFileSync(ready)).digest("hex");
  const entries = planSettle([hot, ready], noHolders);
  expect(settleStores(entries, noHolders)).toEqual({ version: 1, digest: settleDigest(entries), clean: [],
    settled: [{ path: ready, mainSha256: hash }], held: [{ path: hot, reason: "wal-nonempty" }] });
  expect(existsSync(`${ready}-shm`)).toBe(false);
  expect(existsSync(`${hot}-wal`)).toBe(true);
});

it("plans privately and requires the digest before acting", async () => {
  const path = fixture(); leftover(path);
  const root = join(path, ".."), input = join(root, "paths.txt");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  const run = (output: string, confirm?: string) => main(["roam", "stores", "settle", "--paths-file", input, "--out", output, ...(confirm ? ["--confirm", confirm] : [])], io);
  const preview = join(root, "plan.json");
  expect(await run(preview)).toBe(0);
  const plan = JSON.parse(readFileSync(preview, "utf8"));
  expect(plan.entries).toEqual([{ path, kind: "settle" }]);
  expect(plan.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(statSync(preview).mode & 0o777).toBe(0o600);
  expect(out.join("")).toContain(plan.digest);
  expect(Buffer.byteLength(out.join(""))).toBeLessThanOrEqual(2048);
  expect(out.join("")).not.toContain(path);
  expect(await run(join(root, "wrong.json"), "0".repeat(64))).toBe(1);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(await run(join(root, "confirmed.json"), plan.digest)).toBe(0);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
  expect(err.join("")).not.toContain(path);
});

it("reports post-plan hold reasons in bounded path-free output", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), planFile = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  let output = "", other: Database.Database | undefined;
  onTestFinished(() => { other?.close(); });
  const io = { out: (text: string) => { output = text; }, err: (text: string) => { throw new Error(text); } };
  expect(runSettleCli(["--paths-file", input, "--out", planFile], io, noHolders)).toBe(0);
  const { digest } = JSON.parse(readFileSync(planFile, "utf8"));
  const deps = { ...noHolders, open(file: string) {
    const db = new Database(file, { fileMustExist: true });
    other = new Database(file, { fileMustExist: true });
    other.prepare("SELECT count(*) FROM sqlite_schema").get();
    return db;
  } };
  expect(runSettleCli(["--paths-file", input, "--out", join(root, "result.json"), "--confirm", digest], io, deps)).toBe(0);
  expect(JSON.parse(output).results).toEqual({ settled: 0, held: 1, clean: 0, reasons: { "sidecars-remain": 1 } });
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2048);
  expect(output).not.toContain(path);
});

it("reports a changed main file as a hard stop without exposing its path", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), planFile = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  let output = "", error = "";
  const io = { out: (text: string) => { output += text; }, err: (text: string) => { error += text; } };
  expect(runSettleCli(["--paths-file", input, "--out", planFile], io, noHolders)).toBe(0);
  const { digest } = JSON.parse(readFileSync(planFile, "utf8")); output = "";
  const deps = { ...noHolders, open(file: string) {
    const db = new Database(file, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() { db.close(); appendFileSync(file, "changed"); } };
  } };
  expect(runSettleCli(["--paths-file", input, "--out", join(root, "result.json"), "--confirm", digest], io, deps)).toBe(1);
  expect(error).toContain("main-changed: concurrent writer or unexpected write; run stopped");
  expect(error).not.toContain(path);
  expect(output).toBe("");
});

it("refuses a path list readable by other users", async () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 }); chmodSync(input, 0o644);
  const io = { out: (_text: string) => {}, err: (_text: string) => {} };
  expect(await main(["roam", "stores", "settle", "--paths-file", input, "--out", output], io)).toBe(1);
  expect(existsSync(output)).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(true);
});

it("refuses an existing output or a non-private output directory", async () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "out.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  writeFileSync(output, "keep", { mode: 0o600 });
  const messages: string[] = [];
  const io = { out: (text: string) => messages.push(text), err: (text: string) => messages.push(text) };
  const args = ["roam", "stores", "settle", "--paths-file", input, "--out"];
  expect(await main([...args, output], io)).toBe(1);
  expect(readFileSync(output, "utf8")).toBe("keep");
  chmodSync(root, 0o755);
  expect(await main([...args, join(root, "unsafe.json")], io)).toBe(1);
  expect(existsSync(join(root, "unsafe.json"))).toBe(false);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(messages.join("")).not.toContain(path);
});

it("allows the format-2 collector to retain a settled store", () => {
  const path = fixture(); leftover(path);
  const globalRoot = dirname(fixture()), scratchRoot = dirname(fixture());
  const sources = { version: 1 as const, machine: "11111111-1111-4111-8111-111111111111", globalRoot,
    projects: [], repos: [], transcriptRoots: [], additional: [{ path, scope: "global" as const }] };
  const collect = () => collectOffline(sources, { format: 2, cohort: "fixture", scratchRoot });
  const before = collect().files.find(file => file.path === path);
  expect(before).toMatchObject({ kind: "refused", errors: expect.arrayContaining([expect.objectContaining({ code: "sqlite-sidecar" })]) });
  expect(settleOne(path, noHolders).kind).toBe("settled");
  const after = collect().files.find(file => file.path === path);
  expect(after).toMatchObject({ kind: "present" });
  expect(after?.errors ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "sqlite-sidecar" })]));
});

function fakeProc(): string {
  const root = dirname(fixture()), proc = join(root, "proc");
  mkdirSync(proc); writeFileSync(join(proc, "mounts"), "proc /proc proc rw,relatime 0 0\n");
  writeFileSync(join(proc, "locks"), "");
  return proc;
}
function procProcess(proc: string, pid: number, uid: number): string {
  const root = join(proc, String(pid)); mkdirSync(root); mkdirSync(join(root, "fd"));
  writeFileSync(join(root, "status"), `Name:\tfixture\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  writeFileSync(join(root, "stat"), `${pid} (fixture) S 1 1 1\n`);
  writeFileSync(join(root, "comm"), "fixture\n");
  return join(root, "fd");
}
function lockLine(path: string, pid: number): string {
  const { dev, ino } = statSync(path, { bigint: true });
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return `1: POSIX ADVISORY READ ${pid} ${major.toString(16)}:${minor.toString(16)}:${ino} 0 EOF\n`;
}

it("holds a foreign process lock by device and inode and records skipped uids", () => {
  const path = fixture(); leftover(path);
  for (const file of [path, `${path}-wal`, `${path}-shm`]) chmodSync(file, 0o600);
  const proc = fakeProc(), foreignFd = procProcess(proc, 101, 60000); procProcess(proc, 102, 0);
  const original = fs.readdirSync.bind(fs);
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === foreignFd) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return Reflect.apply(original, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  writeFileSync(join(proc, "locks"), lockLine(`${path}-wal`, 101));
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "linux", procRoot: proc });
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "hold", reason: "held:1" }]);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  expect(runSettleCli(["--paths-file", input, "--out", output], { out() {}, err() {} }, { holders })).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ skippedUids: { "0": 1, "60000": 1 }, fallbackProcesses: 0 });
});

it("scans readable same-uid descriptors", () => {
  const path = fixture(); leftover(path);
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!());
  symlinkSync(`${path}-shm`, join(fd, "4"));
  expect(planSettle([path], { holders: paths => productionHolders(paths, { platform: "linux", procRoot: proc }) }))
    .toEqual([{ path, kind: "hold", reason: "held:1" }]);
});

it("uses locks for an inaccessible same-uid descriptor directory and records the fallback", () => {
  const path = fixture(); writeFileSync(path, "main", { mode: 0o600 }); writeFileSync(`${path}-shm`, "", { mode: 0o600 });
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!());
  writeFileSync(join(proc, "locks"), lockLine(`${path}-shm`, 111));
  const original = fs.readdirSync.bind(fs);
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === fd) throw Object.assign(new Error("private path"), { code: "EACCES" });
    return Reflect.apply(original, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "linux", procRoot: proc });
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  expect(runSettleCli(["--paths-file", input, "--out", output], { out() {}, err() {} }, { holders })).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ entries: [{ path, kind: "hold", reason: "held:1" }], fallbackProcesses: 1 });
});

it("uses locks for an inaccessible same-uid descriptor without double-counting the process", () => {
  const path = fixture(); writeFileSync(path, "main", { mode: 0o600 }); writeFileSync(`${path}-shm`, "", { mode: 0o600 });
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!());
  symlinkSync(path, join(fd, "4")); symlinkSync(`${path}-shm`, join(fd, "5")); symlinkSync(path, join(fd, "6"));
  writeFileSync(join(proc, "locks"), lockLine(`${path}-shm`, 111));
  const original = fs.readlinkSync.bind(fs);
  const spy = vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if ([join(fd, "5"), join(fd, "6")].includes(String(file))) throw Object.assign(new Error("private path"), { code: "EPERM" });
    return Reflect.apply(original, fs, [file, ...args]);
  }) as typeof fs.readlinkSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "linux", procRoot: proc });
  const input = join(dirname(path), "paths.txt"), output = join(dirname(path), "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  expect(runSettleCli(["--paths-file", input, "--out", output], { out() {}, err() {} }, { holders })).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ entries: [{ path, kind: "hold", reason: "held:1" }], fallbackProcesses: 1 });
});

it("does not hide unexpected descriptor errors after a permission failure", () => {
  const path = fixture(); writeFileSync(path, "main", { mode: 0o600 }); writeFileSync(`${path}-shm`, "", { mode: 0o600 });
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!());
  symlinkSync(path, join(fd, "4")); symlinkSync(path, join(fd, "5"));
  const original = fs.readlinkSync.bind(fs);
  const spy = vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === join(fd, "4")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    if (String(file) === join(fd, "5")) throw Object.assign(new Error("io"), { code: "EIO" });
    return Reflect.apply(original, fs, [file, ...args]);
  }) as typeof fs.readlinkSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(() => productionHolders([path], { platform: "linux", procRoot: proc })).toThrow("holder-scan-failed:EIO");
});

it("ignores vanished descriptor entries and process directories", () => {
  const path = fixture(); writeFileSync(path, "main");
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!()), gone = procProcess(proc, 112, process.getuid!());
  symlinkSync(path, join(fd, "4")); symlinkSync(path, join(fd, "5")); symlinkSync(path, join(fd, "6"));
  const originalRead = fs.readdirSync.bind(fs), originalLink = fs.readlinkSync.bind(fs);
  vi.spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === gone) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return Reflect.apply(originalRead, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === join(fd, "4")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    if (String(file) === join(fd, "5")) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return Reflect.apply(originalLink, fs, [file, ...args]);
  }) as typeof fs.readlinkSync);
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const found = productionHolders([path], { platform: "linux", procRoot: proc });
  expect(found.get(path)).toEqual([111]);
  expect(found.fallbackProcesses).toBe(0);
});

it.each(["readdir", "readlink"])("reports a bounded errno when descriptor %s fails unexpectedly", operation => {
  const path = fixture(); writeFileSync(path, "main", { mode: 0o600 }); writeFileSync(`${path}-shm`, "", { mode: 0o600 });
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!()); symlinkSync(path, join(fd, "4"));
  const originalRead = fs.readdirSync.bind(fs), originalLink = fs.readlinkSync.bind(fs);
  vi.spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (operation === "readdir" && String(file) === fd) throw Object.assign(new Error(`secret ${path}`), { code: "EIO" });
    return Reflect.apply(originalRead, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (operation === "readlink" && String(file) === join(fd, "4")) throw Object.assign(new Error(`secret ${path}`), { code: "EIO" });
    return Reflect.apply(originalLink, fs, [file, ...args]);
  }) as typeof fs.readlinkSync);
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "linux", procRoot: proc });
  const input = join(dirname(path), "paths.txt"), output = join(dirname(path), "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  let error = "";
  expect(runSettleCli(["--paths-file", input, "--out", output], { out() {}, err(text) { error += text; } }, { holders })).toBe(1);
  expect(error).toBe("Settle refused: holder-scan-failed:EIO.\n");
  expect(existsSync(output)).toBe(false);
});

it("scans a process whose effective UID matches the current user", () => {
  const path = fixture(); leftover(path);
  const proc = fakeProc(), fd = procProcess(proc, 111, 60000), uid = process.getuid!();
  writeFileSync(join(proc, "111", "status"), `Name:\tfixture\nUid:\t60000\t${uid}\t${uid}\t${uid}\n`);
  symlinkSync(`${path}-shm`, join(fd, "4"));
  expect(planSettle([path], { holders: paths => productionHolders(paths, { platform: "linux", procRoot: proc }) }))
    .toEqual([{ path, kind: "hold", reason: "held:1" }]);
});

it("refuses an unreadable lock list when foreign processes exist", () => {
  const path = fixture(); leftover(path);
  const proc = fakeProc(); procProcess(proc, 101, 60000); unlinkSync(join(proc, "locks"));
  expect(() => productionHolders([path], { platform: "linux", procRoot: proc })).toThrow("holder-scan-failed");
});

it("ignores a zombie before attempting to read its inaccessible status or descriptors", () => {
  const path = fixture(); writeFileSync(path, "main");
  const proc = fakeProc(), fd = procProcess(proc, 111, process.getuid!());
  writeFileSync(join(proc, "111", "stat"), "111 (fixture ) name) Z 1 1 1\n");
  const originalRead = fs.readFileSync.bind(fs), originalDir = fs.readdirSync.bind(fs);
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(file) === join(proc, "111", "status")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return Reflect.apply(originalRead, fs, [file, ...args]);
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === fd) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return Reflect.apply(originalDir, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const found = productionHolders([path], { platform: "linux", procRoot: proc });
  expect(found.has(path)).toBe(false);
  expect(found.fallbackProcesses).toBe(0);
});

it.each(["stat", "status"])("uses locks when process %s is inaccessible", file => {
  const path = fixture(); writeFileSync(path, "main", { mode: 0o600 }); writeFileSync(`${path}-shm`, "", { mode: 0o600 });
  const proc = fakeProc(); procProcess(proc, 111, process.getuid!());
  writeFileSync(join(proc, "locks"), lockLine(`${path}-shm`, 111));
  const original = fs.readFileSync.bind(fs);
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((name: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (String(name) === join(proc, "111", file)) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return Reflect.apply(original, fs, [name, ...args]);
  }) as typeof fs.readFileSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const found = productionHolders([path, `${path}-shm`], { platform: "linux", procRoot: proc });
  expect(found.get(`${path}-shm`)).toEqual([111]);
  expect(found.fallbackProcesses).toBe(1);
});

it("fails closed on malformed lock records", () => {
  const path = fixture(); writeFileSync(path, "main");
  const proc = fakeProc(); procProcess(proc, 111, process.getuid!());
  writeFileSync(join(proc, "locks"), "not a lock record\n");
  expect(() => productionHolders([path], { platform: "linux", procRoot: proc })).toThrow("holder-scan-failed");
});

it('finds macOS selected files in typeless lsof records and ignores unrelated typeless entries',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const info=statSync(path,{bigint:true}),uid=process.getuid!();
  const table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n`;
  let output=Buffer.from(`p101\0fcwd\0tDIR\0n/\0f4r\0nkqueue\0f5r\0f6r\0n${path}\0`);
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string)=>command==='/bin/ps'
    ? {pid:103,status:0,signal:null,stdout:table,stderr:''}
    : {status:0,signal:null,stdout:output,stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(productionAllHolders([path],{platform:'darwin'}).get(path)).toEqual([101]);
  output=Buffer.from(`p101\0fcwd\0tDIR\0n/\0f3r\0D0x${info.dev.toString(16)}\0i${info.ino}\0n/other-alias\0`);
  expect(productionAllHolders([path],{platform:'darwin'}).get(path)).toEqual([101]);
  output=Buffer.from('p101\0fcwd\0tDIR\0n/\0f3r\0nkqueue\0f4r\0');
  expect(productionAllHolders([path],{platform:'darwin'}).has(path)).toBe(false);
  output=Buffer.from(`p101\0fcwd\0tDIR\0n/\0f3r\0D0x${info.dev.toString(16)}\0i${info.ino}\0`);
  expect(productionAllHolders([path],{platform:'darwin'}).get(path)).toEqual([101]);
  output=Buffer.from('p101\0fcwd\0tDIR\0n/\0f4r\0Dbad\0ibad\0');
  expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow('invalid-identity');
});

it('checks a late same-user macOS holder directly when other processes keep starting',()=>{
  const path=fixture();leftover(path);const uid=process.getuid!();
  const row=(pid:number)=>`${pid} ${uid} S Thu Dec 20 12:00:00 2026\n`;let calls=0;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? args.includes('ucomm=') ? {pid:199,status:0,signal:null,stdout:'fixture\n',stderr:''}
      : args.includes('-p') ? {pid:199,status:0,signal:null,stdout:row(102),stderr:''}
        : {pid:199,status:0,signal:null,stdout:row(101)+(++calls%2===0?row(102):''),stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(args.includes('-p')
      ? `p102\0fcwd\0tDIR\0n/\0f3r\0n${path}\0`
      : 'p101\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(planSettle([path],{holders:paths=>productionAllHolders(paths,{platform:'darwin'})}))
    .toEqual([{path,kind:'hold',reason:'held:1'}]);
});

it('holds when targeted macOS lsof fails even if it lists the process',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const uid=process.getuid!();let calls=0;
  const row=(pid:number)=>`${pid} ${uid} S Thu Dec 20 12:00:00 2026\n`;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? args.includes('ucomm=') ? {pid:199,status:0,signal:null,stdout:'fixture\n',stderr:''}
      : {pid:199,status:0,signal:null,stdout:args.includes('-p')?row(102):row(101)+(++calls===1?'':row(102)),stderr:''}
    : args.includes('-p') ? {status:2,signal:null,stdout:Buffer.from('p102\0fcwd\0tDIR\0n/\0'),stderr:Buffer.from('error')}
      : {status:0,signal:null,stdout:Buffer.from('p101\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow('target-lsof-error');
});

it('finds a selected store held by a reused macOS PID',()=>{
  const path=fixture();leftover(path);const uid=process.getuid!();let calls=0;
  const row=(pid:number,birth='00')=>`${pid} ${uid} S Thu Dec 20 12:00:${birth} 2026\n`;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? {pid:199,status:0,signal:null,stdout:args.includes('-p')?row(102,'01'):row(101)+row(102,++calls===1?'00':'01'),stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(args.includes('-p')
      ? `p102\0fcwd\0tDIR\0n/\0f3r\0n${path}\0`
      : 'p101\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(planSettle([path],{holders:paths=>productionAllHolders(paths,{platform:'darwin'})}))
    .toEqual([{path,kind:'hold',reason:'held:1'}]);
});

it('rejects a PID that targeted macOS lsof was not asked to inspect',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const uid=process.getuid!();let calls=0;
  const row=(pid:number)=>`${pid} ${uid} S Thu Dec 20 12:00:00 2026\n`;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? {pid:199,status:0,signal:null,stdout:row(101)+(++calls===1?'':row(102)),stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(args.includes('-p')?'p303\0fcwd\0tDIR\0n/\0':'p101\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow('holder-scan-failed');
});

it('finds a macOS holder that appears during lsof',()=>{
  const path=fixture();leftover(path);const uid=process.getuid!();
  const row=(pid:number)=>`${pid} ${uid} S Thu Dec 20 12:00:00 2026\n`;
  let psCalls=0,lsofCalls=0;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? {pid:199,status:0,signal:null,stdout:args.includes('-p')?row(102):row(101)+(++psCalls===1?'':row(102)),stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(++lsofCalls===1
      ? 'p101\0fcwd\0tDIR\0n/\0'
      : `p102\0fcwd\0tDIR\0n/\0f3r\0n${path}\0`),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const holders=(paths:readonly string[])=>productionAllHolders(paths,{platform:'darwin'});
  expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'held:1'}]);
});

it('rescans a macOS process whose reported birth is after scan start',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const uid=process.getuid!();
  const table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n`;
  const start=Date.parse('Thu Dec 20 11:59:59 2026 UTC');let lsofCalls=0;
  const clock=vi.spyOn(Date,'now').mockReturnValueOnce(start).mockReturnValue(start+3000);
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string)=>command==='/bin/ps'
    ? {pid:199,status:0,signal:null,stdout:table,stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(++lsofCalls===1?'p101\0fcwd\0tDIR\0n/\0':`p101\0fcwd\0tDIR\0n/\0f3r\0n${path}\0`),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{clock.mockRestore();spy.mockRestore();syncBuiltinESMExports();});
  expect(productionAllHolders([path],{platform:'darwin'}).get(path)).toEqual([101]);
});

it('keeps a definite holder found before a macOS retry',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const uid=process.getuid!();
  const row=(pid:number)=>`${pid} ${uid} S Thu Dec 20 12:00:00 2026\n`;let psCalls=0,lsofCalls=0;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? {pid:199,status:0,signal:null,stdout:args.includes('-p')?row(102):row(101)+(++psCalls===1?'':row(102)),stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(++lsofCalls===1
      ? `p101\0fcwd\0tDIR\0n/\0f3r\0n${path}\0`
      : 'p102\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(productionAllHolders([path],{platform:'darwin'}).get(path)).toEqual([101]);
});

it.each(['same birth','vanished','new birth'] as const)('handles a late macOS process missing from targeted lsof: %s',state=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const uid=process.getuid!();let calls=0;
  const row=(pid:number,birth='00')=>`${pid} ${uid} S Thu Dec 20 12:00:${birth} 2026\n`;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? args.includes('ucomm=') ? {pid:199,status:0,signal:null,stdout:'fixture\n',stderr:''}
      : args.includes('-p') ? {pid:199,status:state==='vanished'?1:0,signal:null,stdout:state==='vanished'?'':row(102,state==='new birth'?'01':'00'),stderr:''}
        : {pid:199,status:0,signal:null,stdout:row(101)+(++calls===1?'':row(102)),stderr:''}
    : args.includes('-p') ? {status:1,signal:null,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)}
      : {status:0,signal:null,stdout:Buffer.from('p101\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  if (state==='vanished') expect(()=>productionAllHolders([path],{platform:'darwin'})).not.toThrow();
  else expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow(state==='new birth'?'target-birth-changed':'target-missing-lsof');
});

it('rechecks missing macOS same-user processes and reports the names of those still alive',()=>{
  const path=fixture(),uid=process.getuid!();writeFileSync(path,'data',{mode:0o600});
  const row=(pid:number,birth='00')=>`${pid} ${uid} S Thu Dec 20 12:00:${birth} 2026\n`;
  const old=row(101)+row(102), replacement=row(101)+row(102,'01')+row(104);
  let tables=[old,row(101)], outputs=['p101\0fcwd\0tDIR\0n/\0'];
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? args.includes('ucomm=') ? {pid:105,status:0,signal:null,stdout:'/usr/sbin/sshd\n',stderr:''}
      : {pid:103,status:0,signal:null,stdout:tables.shift() ?? '',stderr:''}
    : {status:0,signal:null,stdout:Buffer.from(outputs.shift() ?? ''),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(()=>productionAllHolders([path],{platform:'darwin'})).not.toThrow();
  tables=[old,replacement,row(102,'01')+row(104)];
  outputs=['p101\0fcwd\0tDIR\0n/\0','p102\0fcwd\0tDIR\0n/\0p104\0fcwd\0tDIR\0n/\0'];
  expect(()=>productionAllHolders([path],{platform:'darwin'})).not.toThrow();
  tables=[old,old];outputs=['p101\0fcwd\0tDIR\0n/\0'];
  expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow(/holder-scan-failed.*102:sshd:missing-lsof/);
});

it('preserves a definite macOS holder even when another same-user process is missing',()=>{
  const path=fixture(),uid=process.getuid!();writeFileSync(path,'data',{mode:0o600});
  const table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n102 ${uid} S Thu Dec 20 12:00:00 2026\n`;
  const output=Buffer.from(`p101\0fcwd\0tDIR\0n/\0f3r\0n${path}\0`);
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? args.includes('-p') ? {pid:103,status:0,signal:null,stdout:'sshd\n',stderr:''} : {pid:103,status:0,signal:null,stdout:table,stderr:''}
    : {status:0,signal:null,stdout:output,stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const result=productionAllHolders([path],{platform:'darwin'});
  expect(result.get(path)).toEqual([101]);expect(result.fallbackProcesses).toBeGreaterThan(0);
});

it('trusts unseen macOS system processes but still scans every same-user process',()=>{
  const path=fixture(); writeFileSync(path,'data',{mode:0o600});
  const uid=process.getuid!(), info=statSync(path,{bigint:true});
  const table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n102 0 S Thu Dec 20 12:00:00 2026\n`;
  let output=Buffer.from(`p101\0fcwd\0tDIR\0n/\0f3r\0tREG\0D0x${info.dev.toString(16)}\0i${info.ino}\0n${path}\0`);
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string)=>command==='/bin/ps'
    ? {pid:103,status:0,signal:null,stdout:table,stderr:''}
    : {status:0,signal:null,stdout:output,stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const result=productionAllHolders([path],{platform:'darwin'});
  expect(result.get(path)).toEqual([101]); expect(result.skippedUids).toEqual({'0':1});
  output=Buffer.from('p102\0fcwd\0tDIR\0n/\0');
  expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow('holder-scan-failed');
});

it('allows a non-dumpable sshd-like same-user process only with readable safe identity and no selected lock',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const proc=fakeProc(),uid=process.getuid!(),fd=procProcess(proc,111,uid);
  writeFileSync(join(proc,'111','stat'),`111 (sshd) S ${Array(18).fill('1').join(' ')} 12345\n`);
  writeFileSync(join(proc,'111','cmdline'),Buffer.from('sshd: user@notty\0\0\0'));
  writeFileSync(join(proc,'111','comm'),'sshd\n');
  const original=fs.readdirSync.bind(fs);
  const spy=vi.spyOn(fs,'readdirSync').mockImplementation(((file:fs.PathLike,...args:unknown[])=>{
    if (String(file)===fd) throw Object.assign(new Error('denied'),{code:'EACCES'});
    return Reflect.apply(original,fs,[file,...args]);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const scan=()=>productionAllHolders([path],{platform:'linux',procRoot:proc,loginDefs:join(proc,'absent')});
  expect(scan().fallbackProcesses).toBe(0);
  writeFileSync(join(proc,'111','comm'),'pi\n');expect(scan().fallbackProcesses).toBeGreaterThan(0);
  writeFileSync(join(proc,'111','comm'),'sshd\n');writeFileSync(join(proc,'locks'),lockLine(path,111));
  expect(scan().get(path)).toEqual([111]);
});

it('trusts inaccessible Linux system processes but holds unreadable same-user writers',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const proc=fakeProc(),uid=process.getuid!();
  const system=procProcess(proc,101,0),own=procProcess(proc,102,uid);
  for (const pid of [101,102]) writeFileSync(join(proc,String(pid),'stat'),`${pid} (fixture) S ${Array(18).fill('1').join(' ')} ${pid}\n`);
  const original=fs.readdirSync.bind(fs);
  const spy=vi.spyOn(fs,'readdirSync').mockImplementation(((file:fs.PathLike,...args:unknown[])=>{
    if ([system,own].includes(String(file))) throw Object.assign(new Error('denied'),{code:'EACCES'});
    return Reflect.apply(original,fs,[file,...args]);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  let result=productionAllHolders([path],{platform:'linux',procRoot:proc,loginDefs:join(proc,'absent')});
  expect(result.skippedUids).toEqual({'0':1});expect(result.fallbackProcesses).toBe(1);
  writeFileSync(join(proc,'102','cmdline'),Buffer.from('/usr/bin/editor\0'));
  result=productionAllHolders([path],{platform:'linux',procRoot:proc,loginDefs:join(proc,'absent')});
  expect(result.fallbackProcesses).toBe(0);
  writeFileSync(join(proc,'locks'),lockLine(path,102));
  result=productionAllHolders([path],{platform:'linux',procRoot:proc,loginDefs:join(proc,'absent')});
  expect(result.get(path)).toEqual([102]);
});

it('requires complete macOS same-user coverage and reports other humans',()=>{
  const path=fixture(),uid=process.getuid!(),other=uid===601?602:601;writeFileSync(path,'data',{mode:0o600});const info=statSync(path,{bigint:true});
  let table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n`,later:string|undefined,psCalls=0,output=Buffer.from(`p101\0fcwd\0tDIR\0n/\0f3r\0tREG\0D0x${info.dev.toString(16)}\0i${info.ino}\0n${path}\0`);
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? {pid:103,status:0,signal:null,stdout:(args.includes('-p') && later ? later : ++psCalls%2===0 && later?later:table)+(args.includes('-p')?'':`103 ${uid} S Thu Dec 20 12:00:01 2026\n`),stderr:''}
    : {status:0,signal:null,stdout:output,stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(productionAllHolders([path],{platform:'darwin'}).get(path)).toEqual([101]);
  later=`101 ${uid} S Thu Dec 20 12:00:01 2026\n`;expect(()=>productionAllHolders([path],{platform:'darwin'})).not.toThrow();later=undefined;
  table+=`102 ${other} S Thu Dec 20 12:00:01 2026\n`;expect(productionAllHolders([path],{platform:'darwin'})).toMatchObject({otherHuman:true,requiresPrivate:true});
  table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n`;output=Buffer.from('p101\0fcwd\0tDIR\0n/\0f3r\0npermission-denied\0');
  expect(productionAllHolders([path],{platform:'darwin'}).has(path)).toBe(false);
  output=Buffer.from('p101\0fNOFD\0npermission-denied\0');
  expect(()=>productionAllHolders([path],{platform:'darwin'})).toThrow('holder-scan-failed');
});

it('detects an open database descriptor owned by another UID in the all-process scan',()=>{
  const path=fixture();writeFileSync(path,'data',{mode:0o600});const proc=fakeProc();
  const uid=process.getuid!(),other=uid===1001?1002:1001;procProcess(proc,101,other);
  const procStat=(birth:string)=>`101 (fixture) S ${Array(18).fill('1').join(' ')} ${birth}\n`;
  writeFileSync(join(proc,'101','stat'),procStat('12345'));symlinkSync(path,join(proc,'101','fd','3'));
  const holders=productionAllHolders([path],{platform:'linux',procRoot:proc,loginDefs:join(proc,'no-login-defs')});
  expect(holders.get(path)).toEqual([101]);expect(holders.fallbackProcesses).toBe(0);
  const original=fs.readFileSync.bind(fs);let reads=0;
  const spy=vi.spyOn(fs,'readFileSync').mockImplementation(((file:fs.PathOrFileDescriptor,...args:unknown[])=>
    String(file)===join(proc,'101','stat') && ++reads===2 ? procStat('67890') : Reflect.apply(original,fs,[file,...args])) as typeof fs.readFileSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(productionAllHolders([path],{platform:'linux',procRoot:proc,loginDefs:join(proc,'no-login-defs')}).fallbackProcesses).toBeGreaterThan(0);
});

it('holds unreadable same-user writers unless the non-Pi lock fallback proves them safe',()=>{
  const path=fixture();leftover(path);const proc=fakeProc(),fd=procProcess(proc,111,process.getuid!());
  const original=fs.readdirSync.bind(fs);
  const spy=vi.spyOn(fs,'readdirSync').mockImplementation(((file:fs.PathLike,...args:unknown[])=>{
    if (String(file)===fd) throw Object.assign(new Error('denied'),{code:'EACCES'});
    return Reflect.apply(original,fs,[file,...args]);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const holders=(paths:readonly string[])=>productionHolders(paths,{platform:'linux',procRoot:proc,loginDefs:join(proc,'absent')});
  expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'holder-unknown'}]);
  writeFileSync(join(proc,'111','cmdline'),Buffer.from('/usr/bin/editor\0'));
  expect(planSettle([path],{holders})).toEqual([{path,kind:'settle'}]);
  writeFileSync(join(proc,'locks'),lockLine(path,111));
  expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'held:1'}]);
});

it('checks file and directory integrity for an inaccessible other human',()=>{
  const path=fixture();leftover(path);const proc=fakeProc(),fd=procProcess(proc,101,60000);
  const original=fs.readdirSync.bind(fs);
  const spy=vi.spyOn(fs,'readdirSync').mockImplementation(((file:fs.PathLike,...args:unknown[])=>{
    if (String(file)===fd) throw Object.assign(new Error('denied'),{code:'EACCES'});
    return Reflect.apply(original,fs,[file,...args]);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  const holders=(paths:readonly string[])=>productionHolders(paths,{platform:'linux',procRoot:proc,loginDefs:join(proc,'absent')});
  expect(planSettle([path],{holders})).toEqual([{path,kind:'settle'}]);
  chmodSync(path,0o644);chmodSync(dirname(path),0o755);
  expect(planSettle([path],{holders})).toEqual([{path,kind:'settle'}]);
  for(const mode of [0o664,0o666]){
    chmodSync(path,mode);
    expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'holder-unknown'}]);
  }
  chmodSync(path,0o644);
  for(const mode of [0o775,0o777]){
    chmodSync(dirname(path),mode);
    expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'owner'}]);
  }
  chmodSync(dirname(path),0o755);
  writeFileSync(join(proc,'locks'),lockLine(path,101));
  expect(planSettle([path],{holders})).toEqual([{path,kind:'hold',reason:'held:1'}]);
});

it("holds writable Linux stores for other humans and still reports definite locks first", () => {
  const path = fixture(); leftover(path);
  chmodSync(path, 0o664);
  const proc = fakeProc(); procProcess(proc, 101, 60000);
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "linux", procRoot: proc });
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "hold", reason: "holder-unknown" }]);
  writeFileSync(join(proc, "locks"), lockLine(`${path}-shm`, 101));
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "hold", reason: "held:1" }]);
});

it('refuses incomplete same-user macOS coverage in the settlement scan',()=>{
  const path=fixture();leftover(path);const uid=process.getuid!();
  const table=`101 ${uid} S Thu Dec 20 12:00:00 2026\n102 ${uid} S Thu Dec 20 12:00:00 2026\n`;
  const spy=vi.spyOn(childProcess,'spawnSync').mockImplementation(((command:string,args:string[])=>command==='/bin/ps'
    ? args.includes('ruid=') ? {status:0,signal:null,stdout:`${uid}\n`,stderr:''}
      : args.includes('-p') ? {status:0,signal:null,stdout:'sshd\n',stderr:''}
        : {pid:103,status:0,signal:null,stdout:table,stderr:''}
    : args.includes('-a') ? {status:1,signal:null,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)}
      : {status:0,signal:null,stdout:Buffer.from('p101\0fcwd\0tDIR\0n/\0'),stderr:Buffer.alloc(0)}) as typeof childProcess.spawnSync);
  syncBuiltinESMExports();onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});
  expect(()=>productionHolders([path],{platform:'darwin'})).toThrow('holder-scan-failed');
});

it("allows safe readable stores but not writable data with another macOS user present", () => {
  const path = fixture(); leftover(path);
  const current = process.getuid!(), other = current === 501 ? 502 : 501;
  const row=(pid:number,uid:number)=>`${pid} ${uid} S Thu Dec 20 12:00:00 2026\n`;
  let processes = row(1,0)+row(2,499)+row(3,500)+row(101,current);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(((command: string) => command === "/bin/ps"
    ? { pid:199,status: 0, signal: null, stdout: processes, stderr: "" }
    : { status: 0, signal: null, stdout: Buffer.from('p101\0fcwd\0tDIR\0n/\0'), stderr: Buffer.alloc(0) }) as typeof childProcess.spawnSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "darwin" });
  chmodSync(path, 0o644);
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "settle" }]);
  processes += row(102,other);
  chmodSync(dirname(path), 0o755);
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "settle" }]);
  chmodSync(path, 0o664);
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "hold", reason: "holder-unknown" }]);
  chmodSync(path, 0o600); chmodSync(dirname(path), 0o770);
  onTestFinished(() => chmodSync(dirname(path), 0o700));
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "hold", reason: "owner" }]);
  chmodSync(dirname(path), 0o700);
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "settle" }]);
  chmodSync(`${path}-shm`, 0o640);
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "settle" }]);
  chmodSync(`${path}-shm`, 0o666);
  expect(planSettle([path], { holders })).toEqual([{ path, kind: "hold", reason: "holder-unknown" }]);
});

it("rechecks foreign-user exclusion immediately before opening", () => {
  const path = fixture(); leftover(path);
  const ino = statSync(path).ino, original = fs.readSync.bind(fs);
  const holders = () => Object.assign(new Map<string, readonly number[]>(), { requiresPrivate: true });
  const entries = planSettle([path], { holders });
  const spy = vi.spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: unknown[]) => {
    const count = Reflect.apply(original, fs, [fd, ...args]);
    if (fs.fstatSync(fd).ino === ino) chmodSync(`${path}-shm`, 0o664);
    return count;
  }) as typeof fs.readSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(settleStores(entries, { holders, open: () => { throw new Error("must not open"); } }).held)
    .toEqual([{ path, reason: "holder-unknown" }]);
  expect(existsSync(`${path}-wal`)).toBe(true);
});

it.each(["", "-wal", "-shm"])("rejects writable SQLite input %s without relying on another user's presence", suffix => {
  const path = fixture(); leftover(path);
  chmodSync(path + suffix, 0o664);
  expect(planSettle([path], { holders: () => new Map() })).toEqual([{ path, kind: "hold", reason: "holder-unknown" }]);
});

it("matches Linux locks with a high-bit major and minor device number", () => {
  const path = fixture(); leftover(path);
  const proc = fakeProc(); procProcess(proc, 101, 60000);
  const wal = `${path}-wal`, original = fs.lstatSync.bind(fs);
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    const stat = Reflect.apply(original, fs, [file, ...args]);
    const options = args[0] as { bigint?: boolean } | undefined;
    return String(file) === wal && options?.bigint ? Object.assign(Object.create(stat as object), { dev: 0x100023423456n, ino: 777n }) : stat;
  }) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  // Linux makedev(0x1234, 0x23456) is 0x100023423456.
  writeFileSync(join(proc, "locks"), "1: POSIX ADVISORY READ 101 1234:23456:777 0 EOF\n");
  expect(productionHolders([wal], { platform: "linux", procRoot: proc }).get(wal)).toEqual([101]);
  writeFileSync(join(proc, "locks"), "1: POSIX ADVISORY READ 101 0234:23456:777 0 EOF\n");
  expect(productionHolders([wal], { platform: "linux", procRoot: proc }).has(wal)).toBe(false);
});

it("distinguishes locks on each sidecar by both device and inode", () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = fixture(); leftover(path);
    const proc = fakeProc(); procProcess(proc, 101, 60000);
    const scan = (paths: readonly string[]) => productionHolders(paths, { platform: "linux", procRoot: proc });
    const line = lockLine(`${path}${suffix}`, 101);
    writeFileSync(join(proc, "locks"), line.replace(/([0-9a-f]+):([0-9a-f]+):(\d+)/, (_m, major, minor, ino) => `${major}:${(BigInt(`0x${minor}`) + 1n).toString(16)}:${ino}`));
    expect(planSettle([path], { holders: scan })[0].kind).toBe("settle");
    writeFileSync(join(proc, "locks"), line);
    expect(planSettle([path], { holders: scan })).toEqual([{ path, kind: "hold", reason: "held:1" }]);
  }
});

it("checks a sidecar's owner and link count independently of the main file", () => {
  const path = fixture(); leftover(path);
  const original = fs.lstatSync.bind(fs);
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    const stat = Reflect.apply(original, fs, [file, ...args]);
    return String(file) === `${path}-wal` ? Object.assign(Object.create(stat as object), { uid: process.getuid!() + 1 }) : stat;
  }) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "owner" }]);
  spy.mockRestore(); syncBuiltinESMExports();
  unlinkSync(`${path}-wal`); const unrelated = `${path}.unrelated`; writeFileSync(unrelated, ""); linkSync(unrelated, `${path}-wal`);
  expect(statSync(path).nlink).toBe(1);
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "multi-link" }]);
});

it("records foreign process counts for the macOS lsof plan", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "plan.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(((command: string) => command === "/bin/ps"
    ? { pid:199,status: 0, signal: null, stdout: `1 0 S Thu Dec 20 12:00:00 2026\n2 60000 S Thu Dec 20 12:00:00 2026\n3 60000 S Thu Dec 20 12:00:00 2026\n101 ${process.getuid!()} S Thu Dec 20 12:00:00 2026\n`, stderr: "" }
    : { status: 0, signal: null, stdout: Buffer.from('p101\0fcwd\0tDIR\0n/\0'), stderr: Buffer.alloc(0) }) as typeof childProcess.spawnSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  const holders = (paths: readonly string[]) => productionHolders(paths, { platform: "darwin" });
  expect(runSettleCli(["--paths-file", input, "--out", output], { out() {}, err() {} }, { holders })).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8")).skippedUids).toEqual({ "0": 1, "60000": 2 });
});

it("fails closed on lsof errors, stderr and unmapped fields", () => {
  const path = fixture(); leftover(path);
  const spy = vi.spyOn(childProcess, "spawnSync");
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  for (const result of [
    { status: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from('denied') },
    { status: 2, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
    { status: 0, signal: null, stdout: Buffer.from('p101\0f3\0qunexpected\0'), stderr: Buffer.alloc(0) },
  ]) {
    spy.mockImplementation(((command: string) => command === "/bin/ps"
      ? { pid:199,status: 0, signal: null, stdout: `101 ${process.getuid!()} S Thu Dec 20 12:00:00 2026\n`, stderr: "" }
      : result) as typeof childProcess.spawnSync);
    expect(() => productionHolders([path], { platform: "darwin" })).toThrow(/holder-scan-(failed|invalid)/);
  }
});

it("holds a sidecar resolved through a normalization alias", () => {
  const path = join(dirname(fixture()), "caf\u00e9.db");
  writeFileSync(path, "main", { mode: 0o600 });
  const alias = `${path.normalize("NFD")}-wal`, exact = `${path}-wal`;
  writeFileSync(alias, "pending");
  const original = fs.lstatSync.bind(fs);
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    Reflect.apply(original, fs, [String(file) === exact ? alias : file, ...args])) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "sidecar-alias" }]);
  expect(readFileSync(alias, "utf8")).toBe("pending");
});

it("reports remaining sidecars if a normalization alias appears on close", () => {
  const path = join(dirname(fixture()), "caf\u00e9.db"); leftover(path);
  const alias = `${path.normalize("NFD")}-wal`, exact = `${path}-wal`;
  const original = fs.lstatSync.bind(fs);
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    Reflect.apply(original, fs, [String(file) === exact && existsSync(alias) ? alias : file, ...args])) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(settleOne(path, { ...noHolders, open(file) {
    const db = new Database(file, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() { db.close(); writeFileSync(alias, "new"); } };
  } })).toEqual({ path, kind: "held-after", reason: "sidecars-remain" });
  expect(readFileSync(alias, "utf8")).toBe("new");
});

it.skipIf(process.platform !== "darwin")("holds an NFD WAL for an NFC store on APFS", ({ skip }) => {
  const path = join(dirname(fixture()), "caf\u00e9.db");
  const volume = childProcess.spawnSync("/bin/df", ["-T", "apfs", dirname(path)], { encoding: "utf8" });
  if (volume.status === 1 && !volume.stdout && !volume.stderr) skip();
  if (volume.status !== 0 || volume.error || volume.stderr) throw new Error("APFS probe failed");
  writeFileSync(path, "main", { mode: 0o600 });
  const alias = `${path.normalize("NFD")}-wal`, exact = `${path}-wal`;
  writeFileSync(alias, "pending");
  if (!existsSync(exact) || fs.readdirSync(dirname(path)).includes(`caf\u00e9.db-wal`)) skip();
  expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "sidecar-alias" }]);
  expect(readFileSync(alias, "utf8")).toBe("pending");
});

it("holds case-variant SQLite sidecars before opening", () => {
  for (const suffix of ["-WAL", "-sHm", "-JOURNAL", "-Mj-123"]) {
    const path = fixture(); leftover(path);
    unlinkSync(`${path}-wal`); unlinkSync(`${path}-shm`);
    const variant = `${path}${suffix}`;
    writeFileSync(variant, "foreign bytes");
    expect(planSettle([path], noHolders)).toEqual([{ path, kind: "hold", reason: "case-variant" }]);
    expect(settleOne(path, { ...noHolders, open: () => { throw new Error("must not open"); } }))
      .toEqual({ path, kind: "held-after", reason: "case-variant" });
    expect(readFileSync(variant, "utf8")).toBe("foreign bytes");
  }
});

it("reports a clean store separately from holds and binds the plan digest", () => {
  const path = fixture(); leftover(path);
  const entries = planSettle([path], noHolders), digest = settleDigest(entries);
  unlinkSync(`${path}-wal`); unlinkSync(`${path}-shm`);
  expect(settleStores(entries, noHolders)).toEqual({ version: 1, digest, settled: [], held: [], clean: [path] });
});

it("does not report a previously clean store as clean after sidecars appear", () => {
  const path = fixture();
  const db = new Database(path); db.exec("CREATE TABLE data (value INTEGER)"); db.close();
  const entries = planSettle([path], noHolders);
  expect(entries).toEqual([{ path, kind: "clean" }]);
  writeFileSync(`${path}-wal`, "pending");
  const result = settleStores(entries, { ...noHolders, open: () => { throw new Error("must not open"); } });
  expect(result).toEqual({ version: 1, digest: settleDigest(entries), settled: [], clean: [], held: [{ path, reason: "wal-nonempty" }] });
  expect(readFileSync(`${path}-wal`, "utf8")).toBe("pending");
});

it("keeps completed results in the outcome when a later store changes", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second);
  const entries = planSettle([first, second], noHolders), digest = settleDigest(entries);
  let failure: any;
  try { settleStores(entries, { ...noHolders, open(path) {
    const db = new Database(path, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() { db.close(); if (path === second) appendFileSync(path, "changed"); } };
  } }); } catch (error) { failure = error; }
  expect(failure?.message).toContain("main-changed");
  expect(failure?.artifact).toMatchObject({ version: 1, digest, settled: [{ path: first }], held: [], clean: [], stopped: { path: second, code: "main-changed" } });
  expect(existsSync(`${first}-wal`)).toBe(false);
});

it("holds an SQLite open error without losing other outcomes or exposing its message", () => {
  const path = fixture(); leftover(path);
  const entries = planSettle([path], noHolders), before = readFileSync(path);
  const result = settleStores(entries, { ...noHolders, open: () => { throw new Error("secret detail"); } });
  expect(result).toEqual({ version: 1, digest: settleDigest(entries), settled: [], clean: [], held: [{ path, reason: "open-failed" }] });
  expect(JSON.stringify(result)).not.toContain("secret detail");
  expect(readFileSync(path)).toEqual(before);
  expect(existsSync(`${path}-wal`)).toBe(true);
});

it("writes confirmed outcomes with the plan and protects the output", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), preview = join(root, "preview.json"), output = join(root, "result.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  const io = { out: (_text: string) => {}, err: (_text: string) => {} };
  expect(runSettleCli(["--paths-file", input, "--out", preview], io, noHolders)).toBe(0);
  const plan = JSON.parse(readFileSync(preview, "utf8"));
  expect(runSettleCli(["--paths-file", input, "--out", output, "--confirm", plan.digest], io, noHolders)).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ plan: { digest: plan.digest }, results: { digest: plan.digest, settled: [{ path }], held: [], clean: [] } });
  expect(statSync(output).mode & 0o777).toBe(0o600);
  expect(runSettleCli(["--paths-file", input, "--out", output, "--confirm", plan.digest], io, noHolders)).toBe(1);
});

it("writes an empty outcome with the error when the confirmation digest differs", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "result.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 });
  const digest = settleDigest(planSettle([path], noHolders));
  let error = "";
  expect(runSettleCli(["--paths-file", input, "--out", output, "--confirm", "0".repeat(64)], { out() {}, err(s) { error += s; } }, noHolders)).toBe(1);
  expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({
    plan: { digest }, results: { version: 1, digest, settled: [], held: [], clean: [] }, error: { code: "digest-mismatch" },
  });
  expect(error).toBe("Settle refused: digest-mismatch.\n");
  expect(statSync(output).mode & 0o777).toBe(0o600);
  expect(existsSync(`${path}-wal`)).toBe(true);
});

it("persists a partial result and bounded reason when a later store changes", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second);
  const input = join(root, "paths.txt"), preview = join(root, "preview.json"), output = join(root, "result.json");
  writeFileSync(input, `${first}\n${second}\n`, { mode: 0o600 });
  let error = ""; const io = { out() {}, err: (s: string) => { error += s; } };
  expect(runSettleCli(["--paths-file", input, "--out", preview], io, noHolders)).toBe(0);
  const { digest } = JSON.parse(readFileSync(preview, "utf8"));
  const deps = { ...noHolders, open(path: string) {
    const db = new Database(path, { fileMustExist: true });
    return { prepare: (sql: string) => db.prepare(sql), close() { db.close(); if (path === second) appendFileSync(path, "changed"); } };
  } };
  expect(runSettleCli(["--paths-file", input, "--out", output, "--confirm", digest], io, deps)).toBe(1);
  expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ plan: { digest }, results: { digest, settled: [{ path: first }], stopped: { path: second, code: "main-changed" } } });
  expect(error).toContain("main-changed"); expect(error).not.toContain(root);
  expect(statSync(output).mode & 0o777).toBe(0o600);
});

it("uses a bounded reason code even for invalid argument syntax", () => {
  let error = "";
  expect(runSettleCli(["--paths-file", "/private/path"], { out() {}, err(s) { error += s; } }, noHolders)).toBe(2);
  expect(error).toBe("Invalid settle arguments: invalid-input.\n");
  expect(error).not.toContain("/private/path");
});

it("refuses an existing confirmation output before any store is opened", () => {
  const path = fixture(); leftover(path);
  const root = dirname(path), input = join(root, "paths.txt"), output = join(root, "result.json");
  writeFileSync(input, `${path}\n`, { mode: 0o600 }); writeFileSync(output, "keep", { mode: 0o600 });
  let error = "";
  const digest = settleDigest(planSettle([path], noHolders));
  expect(runSettleCli(["--paths-file", input, "--out", output, "--confirm", digest], { out() {}, err(s) { error += s; } }, noHolders)).toBe(1);
  expect(readFileSync(output, "utf8")).toBe("keep"); expect(existsSync(`${path}-wal`)).toBe(true);
  expect(error).toBe("Settle refused: invalid-input.\n");
});

it("holds one store if a sidecar vanishes during the initial inspection", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second);
  const original = fs.lstatSync.bind(fs);
  let vanished = false;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (!vanished && String(file) === `${second}-wal`) { vanished = true; return undefined; }
    return Reflect.apply(original, fs, [file, ...args]);
  }) as typeof fs.lstatSync);
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); }); syncBuiltinESMExports();
  expect(planSettle([first, second], noHolders)).toEqual([
    { path: first, kind: "settle" }, { path: second, kind: "hold", reason: "changed" },
  ]);
});

it("rechecks each store after a chunk scan before opening it", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second);
  const entries = planSettle([first, second], noHolders), opened: string[] = [];
  const result = settleStores(entries, { ...noHolders, open(path) {
    opened.push(path);
    if (path === first) appendFileSync(`${second}-wal`, "pending");
    return new Database(path, { fileMustExist: true });
  } });
  expect(opened).toEqual([first]);
  expect(result.held).toEqual([{ path: second, reason: "wal-nonempty" }]);
  expect(readFileSync(`${second}-wal`, "utf8")).toBe("pending");
});

it("holds only a store whose holder appears after the chunk scan", () => {
  const root = dirname(fixture()), first = join(root, "a.db"), second = join(root, "b.db");
  leftover(first); leftover(second); unlinkSync(`${second}-shm`);
  const entries = planSettle([first, second], noHolders), opened: string[] = [];
  let other: Database.Database | undefined;
  onTestFinished(() => { other?.close(); });
  const result = settleStores(entries, { ...noHolders, open(path) {
    opened.push(path);
    if (path === first) {
      other = new Database(second, { fileMustExist: true });
      other.prepare("SELECT count(*) FROM sqlite_schema").get();
    }
    return new Database(path, { fileMustExist: true });
  } });
  expect(opened).toEqual([first]);
  expect(result.settled.map(row => row.path)).toEqual([first]);
  expect(result.held).toEqual([{ path: second, reason: "changed" }]);
});

it("preserves earlier chunks if a later holder scan fails", () => {
  const root = dirname(fixture()), seed = join(root, "seed.db"); leftover(seed);
  const paths = Array.from({ length: 51 }, (_, n) => join(root, `${String(n).padStart(3, "0")}.db`));
  for (const path of paths) for (const suffix of ["", "-wal", "-shm"]) copyFileSync(`${seed}${suffix}`, `${path}${suffix}`);
  const entries = planSettle(paths, noHolders); let scans = 0, failure: any;
  try { settleStores(entries, { holders: () => { if (++scans === 2) throw new Error("holder-scan-failed"); return new Map(); } }); }
  catch (error) { failure = error; }
  expect(failure?.artifact).toMatchObject({ digest: settleDigest(entries), stopped: { path: paths[50], code: "holder-scan-failed" } });
  expect(failure?.artifact.settled).toHaveLength(50);
  expect(existsSync(`${paths[50]}-wal`)).toBe(true);
});

it("holds only a store whose sidecars appear during the scan", () => {
  const root = dirname(fixture()), cold = join(root, "a.db"), changed = join(root, "b.db");
  leftover(cold); leftover(changed); unlinkSync(`${changed}-wal`); unlinkSync(`${changed}-shm`);
  expect(planSettle([cold, changed], { holders: () => { writeFileSync(`${changed}-wal`, ""); return new Map(); } })).toEqual([
    { path: cold, kind: "settle" }, { path: changed, kind: "hold", reason: "changed" },
  ]);
});

it("scans once per chunk of at most fifty stores during confirmation", () => {
  const root = dirname(fixture()), seed = join(root, "seed.db"); leftover(seed);
  const paths = Array.from({ length: 51 }, (_, n) => join(root, `${String(n).padStart(3, "0")}.db`));
  for (const path of paths) for (const suffix of ["", "-wal", "-shm"]) copyFileSync(`${seed}${suffix}`, `${path}${suffix}`);
  const entries = planSettle(paths, noHolders);
  const scans: number[] = [];
  const result = settleStores(entries, { holders: files => { scans.push(files.length); return new Map(); } });
  expect(scans).toEqual([150, 3]);
  expect(result.settled).toHaveLength(51);
});

it("settles cold sidecars with unchanged main bytes", () => {
  const path = fixture(); leftover(path);
  const before = readFileSync(path);
  const hash = createHash("sha256").update(before).digest("hex");
  const statements: string[] = [];
  const result = settleOne(path, { ...noHolders, open(file) {
    const db = new Database(file, { fileMustExist: true });
    return { prepare(sql: string) { statements.push(sql); return db.prepare(sql); }, close() { db.close(); } };
  } });
  expect(result).toEqual({ path, kind: "settled", mainSha256: hash });
  expect(statements).toEqual(["SELECT count(*) FROM sqlite_schema"]);
  expect(readFileSync(path)).toEqual(before);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
});
