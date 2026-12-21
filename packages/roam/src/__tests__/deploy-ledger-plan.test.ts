import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import nodeUrl from "node:url";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "@spider/db-core";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { roamingInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { collectToFile, inspectBundleFile } from "../ledger-upgrade-inventory";
import { confirmedManifest, releaseDigest, runLedgerUpgradeCli } from "../ledger-upgrade";
import { artifactPath, type Artifact, type Site } from "../deploy-wire";
import { collectPart, comparePlans, makePlan, type Inventory, type Pin, type PlanIO, type PlanScope } from "../deploy-ledger-plan";
import { bindColdCollector, bindColdPlanner } from "../deploy-ledger-prepare";

const inspectorFault = vi.hoisted(() => ({ missingImpact: false }));
vi.mock("../ledger-upgrade-inventory", async importOriginal => {
  const actual = await importOriginal<typeof import("../ledger-upgrade-inventory")>();
  return { ...actual, inspectBundleFile: (...args: Parameters<typeof actual.inspectBundleFile>) => {
    const result = actual.inspectBundleFile(...args);
    return inspectorFault.missingImpact ? { ...result, impacts: result.impacts.slice(1) } : result;
  } };
});

type ArchivedFile = {mode:string;scope:string;machineId:string;file:string;version:number;through?:number;throughs?:number[]};
let seedRoot = "", seeds:ArchivedFile[] = [];
beforeAll(() => {
  seedRoot = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!,"plan-seeds-"));
  const script = nodeUrl.fileURLToPath(new URL("../../../db-core/src/__tests__/fixtures/ledger-v14-process.mjs",import.meta.url));
  const child = spawnSync(process.execPath,[script,process.env.LEDGER_V14_SOURCE!,seedRoot,"exchange","presync"],{encoding:"utf8"});
  if (child.error) throw child.error;
  expect(child.status,child.stderr).toBe(0);
  seeds = JSON.parse(child.stdout) as ArchivedFile[];
  expect(seeds).toHaveLength(10);
  for (const seed of seeds) chmodSync(seed.file,0o400);
});
afterAll(() => {if (seedRoot) rmSync(seedRoot,{recursive:true,force:true});});

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const action = "a".repeat(64);
const at = { run, action, slot: "act" };
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const pinKey = (pin: Pin) => canonicalScopedJson(pin);
const ref = (tag: string) => ({ artifact: { name: "backup.json", sha256: hash(Buffer.from(`backup-${tag}`)), bytes: 1 },
  from: { run, action: hash(Buffer.from(`action-${tag}`)), slot: "act" } });

function fixture(mode: "first" | "unhomed", change?: (value: ReturnType<typeof roamingInput>) => void) {
  const f = roamingInput(mode, false, 1, seeds);
  chmodSync(f.control, 0o700);
  change?.(f);
  const cohort = `ledger-${run}`;
  const dir = join(f.control, "runs", run, action, "act");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const site: Site = { root: f.control, agentDir: f.control, machine: f.sources[0].machine, role: "hub", runDir: join(f.control, "runs") };
  const paths = new Map<string, string>();
  const parts: Pin[] = f.sources.map((source, i) => {
    chmodSync(join(source.globalRoot, "roam"), 0o700);
    if (source.repos.length) {
      const repo = openDb(source.repos[0].path, { fileMustExist: true });
      try { repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1"); } finally { repo.close(); }
    }
    const sources = join(f.control, `sources-${i}.json`), output = join(f.control, `part-${i}.json`);
    writeFileSync(sources, JSON.stringify(source), { mode: 0o600 });
    const result = collectToFile(cohort, sources, output, 2), bytes = readFileSync(output);
    expect(result.sha256).toBe(hash(bytes));
    const artifact = { name: `part-${i}.json`, sha256: result.sha256, bytes: bytes.length };
    const pin = { machine: source.machine, ref: { artifact, from: { run, action: String(i + 1).repeat(64), slot: "act" } } };
    paths.set(pinKey(pin), output);
    return pin;
  });
  const limits = Object.fromEntries(f.sources.map(source => [source.machine, { partBytes: 16 * 1024 * 1024, planBytes: 16 * 1024 * 1024 }]));
  const backups = Object.fromEntries(f.sources.map(source => [source.machine, { a: ref(`${source.machine}-a`), b: ref(`${source.machine}-b`) }]));
  const scope: PlanScope = { cohort: f.sources.map(source => source.machine), limits, backups };
  let calls = 0;
  const io: PlanIO = { materialize: async pin => { const path = paths.get(pinKey(pin)); if (!path) throw Error("unbound part"); return path; }, verifyB: async () => {},
    plan: () => { calls++; return 0; }, confirm: () => { throw Error("unexpected confirmation"); } };
  return { f, site, parts, scope, io, paths, calls: () => calls };
}

function realCli(f: ReturnType<typeof fixture>): string {
  const pkg = join(f.f.control, "package"), entries = join(pkg, "dist", "roam");
  mkdirSync(entries, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry");
  writeFileSync(join(entries, "cli-main.mjs"), "main");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  f.io.plan = runLedgerUpgradeCli;
  f.io.confirm = confirmedManifest;
  return pkg;
}

function anotherAction(f: ReturnType<typeof fixture>, digit: string) {
  const next = { run, action: digit.repeat(64), slot: "act" };
  mkdirSync(join(f.site.runDir, run, next.action, "act"), { recursive: true, mode: 0o700 });
  return next;
}


it("uses the archived seed without starting a new archived process", () => {
  vi.stubEnv("LEDGER_V14_SOURCE",join(seedRoot,"missing"));
  onTestFinished(() => {vi.unstubAllEnvs();});
  const f = fixture("first");
  expect(f.parts.length).toBeGreaterThan(0);
});

it("does not emit a plan when a file is held despite a zero CLI exit", async () => {
  const f = fixture("unhomed");
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  expect(f.calls()).toBe(0);
  expect(existsSync(artifactPath(f.site, run, action, "act", "plan.json"))).toBe(false);
});

it("does not plan when inspection omits a file impact", async () => {
  const f = fixture("first");
  inspectorFault.missingImpact = true;
  onTestFinished(() => { inspectorFault.missingImpact = false; });
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  expect(f.calls()).toBe(0);
  expect(existsSync(artifactPath(f.site, run, action, "act", "plan.json"))).toBe(false);
});

it("collects format 2 into distinct private action slots and binds the inventory", async () => {
  // The original and repeated parts must see the same directory inventory.
  const f = fixture("first",input=>mkdirSync(join(input.sources[0].globalRoot,"roam/deploy/runs"),{recursive:true,mode:0o700}));
  const source = f.f.sources[0], saved = f.parts[0];
  const content = JSON.parse(readFileSync(f.paths.get(pinKey(saved))!, "utf8"));
  const inventory: Inventory = { sources: source, stores: content.files.map((file: {path:string}) => file.path), state: [],
    replyBytes: f.scope.limits[source.machine].planBytes, digest: "e".repeat(64) };
  f.site.runDir=join(source.globalRoot,"roam","deploy","runs");
  const one = anotherAction(f, "1"), two = anotherAction(f, "2");
  let coldCalls = 0;
  const collect = bindColdCollector(async (site,location) => {
    expect(site).toEqual(f.site); expect(location).toEqual(one); coldCalls++;
    return {census:{valid:true,strictness:"migration",unknown:0,homes:[],turns:[],busy:[],writers:saved.ref.artifact},restarters:{ok:true,strictness:"migration"}};
  });
  const first = await collect(f.site, inventory, `ledger-${run}`, "first", one, f.scope);
  expect(coldCalls).toBe(1);
  const repeat = await collectPart(f.site, inventory, `ledger-${run}`, "repeat", two, f.scope);
  expect(JSON.parse(readFileSync(artifactPath(f.site,run,one.action,one.slot,first.name),'utf8'))).toEqual(content);
  expect(first.sha256).toBe(saved.ref.artifact.sha256);
  expect(repeat.sha256).toBe(first.sha256);
  expect(readFileSync(artifactPath(f.site, run, two.action, two.slot, repeat.name)).length).toBe(repeat.bytes);
  await expect(collectPart(f.site, { ...inventory, stores: [] }, `ledger-${run}`, "first", anotherAction(f, "3"), f.scope)).rejects.toThrow();
  const smallReply = await collectPart(f.site, { ...inventory, replyBytes: 1 }, `ledger-${run}`, "first", anotherAction(f, "4"), f.scope);
  expect(smallReply.sha256).toBe(first.sha256);
});

it("retains a format 2 part larger than four MiB without using stdout", async () => {
  const f = fixture("first", input => {
    const script = join(input.control, "deliver.mjs");
    writeFileSync(script, `
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.'))return n(s+'.ts',c);throw e;}}});
const [archive, first, second] = process.argv.slice(2);
const url = p => pathToFileURL(resolve(archive,'packages/db-core/src',p)).href;
const {openDb} = await import(url('db.ts'));
const {exportBatch} = await import(url('roam/export.ts'));
const {validateBatch} = await import(url('roam/codec.ts'));
const {applyBatch} = await import(url('roam/apply.ts'));
const {createReplicaEffects} = await import(url('roam/effects.ts'));
const a = openDb(first,{fileMustExist:true}), b = openDb(second,{fileMustExist:true});
const now = 4000000000000; Date.now = () => now;
try {
  a.prepare("UPDATE sessions SET summary=? WHERE id='parent'").run('x'.repeat(2*1024*1024+128*1024));
  let serial = 0;
  async function send(from,to,upload) {
    const {machine_id:machine,stream_id:stream,store_key:key} = from.prepare('SELECT * FROM roam_meta').get();
    const head = from.prepare('SELECT coalesce(max(seq),0) FROM roam_changes').pluck().get();
    let after = to.prepare('SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?').pluck().get(machine,stream) ?? 0;
    while (after < head) {
      const batch = await exportBatch(from,{after,targetBytes:16*1024*1024,batchId:'large-'+(++serial),relayRefs:upload},{encode:(_,body)=>body});
      const data = await validateBatch(batch,{storeKey:key,senderMachine:machine,senderStream:stream,now,peerToHub:upload});
      const receipt = applyBatch(to,data,{hubMachine:'11111111-1111-4111-8111-111111111111',now,effects:createReplicaEffects(()=>{}),
        sessionHome:sessionId=>({sessionId,epoch:1,machineId:'11111111-1111-4111-8111-111111111111',moveId:null,updatedAt:1})});
      if(receipt.through<=after)throw Error('delivery did not advance');
      after=receipt.through;
    }
  }
  await send(a,b,false); await send(b,a,true);
} finally { a.close(); b.close(); }
`, { mode: 0o600 });
    const child = spawnSync(process.execPath, [script, process.env.LEDGER_V14_SOURCE!, input.workFiles[0], input.workFiles[1]], { encoding: "utf8" });
    expect(child.status, child.stderr).toBe(0);
    const transcript = join(input.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
    appendFileSync(transcript, `${JSON.stringify({ type: "message", id: "history", parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z", payload: "history" })}\n`);
  });
  const saved = f.parts[0], value = JSON.parse(readFileSync(f.paths.get(pinKey(saved))!, "utf8"));
  expect(saved.ref.artifact.bytes).toBeGreaterThan(4 * 1024 * 1024);
  expect(value.errors).toEqual([]);
  expect(value.files.flatMap((file: {errors: unknown[]}) => file.errors)).toEqual([]);
  expect(value.files.some((file: {inventory?: {tables: {sessions?: {rows: {id:string;summary:string}[]}}}}) =>
    file.inventory?.tables.sessions?.rows.some(row => row.id === "parent" && row.summary?.length === 2 * 1024 * 1024 + 128 * 1024))).toBe(true);
  realCli(f);
  const limits = Object.fromEntries(f.scope.cohort.map(machine => [machine, { partBytes: 16 * 1024 * 1024, planBytes: 1024 * 1024 }]));
  const plan = await makePlan(f.site, f.parts, 1024 * 1024, f.io, at, { ...f.scope, limits });
  expect(plan.manifest.bytes).toBeGreaterThan(4 * 1024 * 1024);
  expect(plan.limit).toBe(1024 * 1024);
});

it("retains registered stale worktree rows and holds unproved placement", async () => {
  const f = fixture("first", input => {
    const source = input.sources[0], global = openDb(join(source.globalRoot, "spider.db"), { fileMustExist: true });
    let number = 0;
    const workTemplate = createReplica("worktree", source.machine), repoTemplate = createReplica("repo", source.machine);
    workTemplate.db.close(); repoTemplate.db.close();
    const common = join(input.root, "stubs-common", ".git"), repoDir = join(common, "spider"), repoFile = join(repoDir, "repo.db");
    mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(repoTemplate.root, "store.db"), repoFile);
    const repo = openDb(repoFile, { fileMustExist: true });
    try { repo.exec("PRAGMA synchronous=OFF"); repo.prepare("UPDATE roam_meta SET store_key='repo:fixture-stubs' WHERE id=1").run(); }
    finally { repo.close(); }
    try {
      for (let tree = 0; tree < 12; tree++) {
        const project = join(input.root, "stubs", String(tree)), directory = join(project, ".spider"), file = join(directory, "project.db");
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        copyFileSync(join(workTemplate.root, "store.db"), file);
        const db = openDb(file, { fileMustExist: true }), session = `stale-${tree}`;
        try {
          db.exec("PRAGMA synchronous=OFF");
          db.transaction(() => {
            db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(`worktree:fixture-stubs:workspace-${tree}`);
            db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(session, source.machine);
            const todo = db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at,done) VALUES (?,?,?,'retained item',1,?)");
            for (let i = 0; i < (tree === 11 ? 15 : 14); i++) {
              number++;
              todo.run(number.toString(16).padStart(32, "0"), session, i + 1, number <= 139 ? 1 : 0);
            }
            db.prepare("INSERT INTO run_events(uuid,session_id,ts,type) VALUES (?,?,1,'progress')").run(`event-${tree}`, session);
          })();
        } finally { db.close(); }
        source.repos.push({ path: repoFile, project });
        global.prepare("INSERT INTO projects(project_key,real_path,git_common_dir,repo_key,db_path,created_at,last_seen_at) VALUES (?,?,?,?,?,1,1)")
          .run(project, project, common, "fixture-stubs", file);
        source.projects.push({ path: file, project });
      }
      expect(number).toBe(169);
    } finally { global.close(); }
  });
  const part = JSON.parse(readFileSync(f.paths.get(pinKey(f.parts[0]))!, "utf8"));
  expect(part.errors).toEqual([]);
  expect(part.files.flatMap((file: {errors:unknown[]}) => file.errors)).toEqual([]);
  const files = part.files.filter((file: {path:string}) => file.path.includes("/stubs/") && file.path.endsWith("/project.db"));
  expect(files.map((file: {kind:string;errors:unknown[]}) => ({kind:file.kind, errors:file.errors}))).toEqual(Array.from({length:12}, () => ({kind:"present", errors:[]})));
  const rows = files.flatMap((file: {inventory: {tables: {todos: {rows: {done:number}[]}}}}) => file.inventory.tables.todos.rows);
  expect(files).toHaveLength(12);
  expect(rows).toHaveLength(169);
  expect(rows.filter((row: {done:number}) => row.done === 1)).toHaveLength(139);
  expect(rows.filter((row: {done:number}) => row.done === 0)).toHaveLength(30);
  expect(files.every((file: {inventory: {tables: {sessions: {rows: unknown[]};run_events: {projection: {total: number}}}}}) =>
    file.inventory.tables.sessions.rows.length === 1 && file.inventory.tables.run_events.projection.total === 1)).toBe(true);
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  const inspection = inspectBundleFile(artifactPath(f.site, run, action, "act", "manifest.json"));
  const stale = inspection.impacts.filter(impact => impact.file.includes("/stubs/") && impact.file.endsWith("/project.db"));
  expect(stale).toHaveLength(12);
  expect(stale.every(impact => impact.status === "hold")).toBe(true);
  expect(stale.every(impact => impact.reasons.includes("Missing or ambiguous original root file"))).toBe(true);
  expect(f.calls()).toBe(0);
});

it("refuses a part with a substituted digest or an absent limit", async () => {
  const f = fixture("first");
  const first = f.parts[0], wrong: Pin = { ...first, ref: { ...first.ref, artifact: { ...first.ref.artifact, sha256: "f".repeat(64) } } };
  f.paths.set(pinKey(wrong), f.paths.get(pinKey(first))!);
  await expect(makePlan(f.site, [wrong, ...f.parts.slice(1)], 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  const substituted: Pin = { ...first, ref: { ...first.ref, from: { ...first.ref.from, action: "f".repeat(64) } } };
  await expect(makePlan(f.site, [substituted, ...f.parts.slice(1)], 16 * 1024 * 1024, f.io, anotherAction(f, "9"), f.scope)).rejects.toThrow("unbound part");
  const limits = { ...f.scope.limits }; delete limits[first.machine];
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "4"), { ...f.scope, limits })).rejects.toThrow();
  const partial = structuredClone(f.scope);
  delete (partial.limits[first.machine] as Partial<{partBytes: number;planBytes: number}>).planBytes;
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "0"), partial)).rejects.toThrow();
  const backups = { ...f.scope.backups }; delete backups[first.machine];
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "5"), { ...f.scope, backups })).rejects.toThrow();
  const malformed = structuredClone(f.scope);
  delete (malformed.backups[first.machine].a.artifact as Partial<Artifact>).name;
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "b"), malformed)).rejects.toThrow();
  const smallPart = { ...f.scope.limits, [first.machine]: { ...f.scope.limits[first.machine], partBytes: first.ref.artifact.bytes - 1 } };
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "3"), { ...f.scope, limits: smallPart })).rejects.toThrow();
  const smaller = { ...f.scope.limits, [first.machine]: { ...f.scope.limits[first.machine], planBytes: 8 * 1024 * 1024 } };
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "6"), { ...f.scope, limits: smaller })).rejects.toThrow();
  expect(f.calls()).toBe(0);
});

it("refuses an evidence part beyond the 128 MiB cap", async () => {
  const f = fixture("first"), original = f.parts[0], file = join(f.f.control, "oversize.json");
  writeFileSync(file, "", { mode: 0o600 }); truncateSync(file, 128 * 1024 * 1024 + 1);
  const bad: Pin = { ...original, ref: { ...original.ref, artifact: { name: "oversize.json", sha256: "f".repeat(64), bytes: 128 * 1024 * 1024 + 1 } } };
  f.paths.set(pinKey(bad), file);
  const limits = Object.fromEntries(f.scope.cohort.map(machine => [machine, { partBytes: 256 * 1024 * 1024, planBytes: 16 * 1024 * 1024 }]));
  await expect(makePlan(f.site, [bad, ...f.parts.slice(1)], 16 * 1024 * 1024, f.io, at, { ...f.scope, limits })).rejects.toThrow();
  expect(f.calls()).toBe(0);
});

it("rejects materialized evidence in a non-private directory", async () => {
  const f = fixture("first");
  chmodSync(f.f.control, 0o755);
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  expect(f.calls()).toBe(0);
});

it("rejects mixed formats and omitted source files before planning", async () => {
  const f = fixture("first"), original = f.parts[0], path = f.paths.get(pinKey(original))!;
  const replace = (value: unknown, name: string): Pin => {
    const bytes = Buffer.from(`${canonicalScopedJson(value)}\n`), sha256 = hash(bytes), file = join(f.f.control, name);
    writeFileSync(file, bytes, { mode: 0o600 });
    const pin = { ...original, ref: { ...original.ref, artifact: { name, sha256, bytes: bytes.length } } };
    f.paths.set(pinKey(pin), file); return pin;
  };
  const mixed = JSON.parse(readFileSync(path, "utf8")); mixed.version = 1;
  await expect(makePlan(f.site, [replace(mixed, "mixed.json"), ...f.parts.slice(1)], 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  const missing = JSON.parse(readFileSync(path, "utf8"));
  missing.files = missing.files.filter((file: {path:string}) => file.path !== missing.sources.projects[0].path);
  await expect(makePlan(f.site, [replace(missing, "missing.json"), ...f.parts.slice(1)], 16 * 1024 * 1024, f.io,
    anotherAction(f, "7"), f.scope)).rejects.toThrow();
  expect(f.calls()).toBe(0);
});

it("checks backup pins independently and refuses an oversized plan", async () => {
  const f = fixture("first");
  const expected = f.scope.backups[f.parts[0].machine];
  f.io.verifyB = async (machine, pins) => { if (machine === f.parts[0].machine) { expect(pins).toEqual(expected); throw Error("backup mismatch"); } };
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow("backup mismatch");
  expect(f.calls()).toBe(0);
  f.io.verifyB = async () => {};
  const maximum = Math.max(...f.parts.map(part => part.ref.artifact.bytes)) + 1;
  const limits = { ...f.scope.limits, [f.parts[0].machine]: { partBytes: 16 * 1024 * 1024, planBytes: maximum } };
  f.io.plan = argv => { writeFileSync(argv[argv.length - 1], Buffer.alloc(maximum + 1), { mode: 0o600 }); return 0; };
  const location = anotherAction(f, "8");
  await expect(makePlan(f.site, f.parts, maximum, f.io, location, { ...f.scope, limits })).rejects.toThrow();
  expect(existsSync(artifactPath(f.site, run, location.action, location.slot, "plan.json"))).toBe(true);
});

it("uses independent part and plan limits from the scope", async () => {
  const f = fixture("first"); realCli(f);
  const limits = Object.fromEntries(f.scope.cohort.map((machine, index) => [machine, { partBytes: 16 * 1024 * 1024, planBytes: (index ? 1 : 2) * 1024 * 1024 }]));
  const scope: PlanScope = { ...f.scope, limits };
  const result = await makePlan(f.site, f.parts, 1024 * 1024, f.io, at, scope);
  expect(result.limit).toBe(1024 * 1024);
});

it("rejects scope changes while backup evidence is being verified", async () => {
  const f = fixture("first"); realCli(f);
  let calls = 0;
  f.io.verifyB = async (_machine, pins) => {
    calls++;
    if (calls > f.parts.length) pins.b.artifact.sha256 = "f".repeat(64);
  };
  await expect(makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
});

it("uses the canonical confirmation rather than the newline-terminated file hash", async () => {
  const f = fixture("first"), pkg = realCli(f);
  const result = await makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope);
  const manifestPath = artifactPath(f.site, run, action, "act", result.manifest.name);
  const planPath = artifactPath(f.site, run, action, "act", result.plan.name);
  const bytes = readFileSync(planPath), content = JSON.parse(bytes.toString());
  expect(result.confirm).toBe(hash(Buffer.from(canonicalScopedJson(content))));
  expect(result.plan.sha256).toBe(hash(bytes));
  expect(result.confirm).not.toBe(result.plan.sha256);
  expect(result.release).toBe(releaseDigest(pkg));
  expect(content.bundleSha256).toBe(inspectBundleFile(manifestPath).sha256);
});

it("binds the approved retirement digests into the apply plan", async () => {
  const f = fixture("first"); realCli(f);
  const machine=f.site.machine, retirement={expectSha256:"a".repeat(64),protectSha256:"b".repeat(64),
    counts:{absent:2,stub:1,legacy:0,staleBinding:0,orphanBinding:0}};
  const scope={...f.scope,retire:{[machine]:retirement}};
  const result=await makePlan(f.site,f.parts,16*1024*1024,f.io,at,scope);
  const expected={cohort:[...scope.cohort].sort(),limits:scope.limits,backups:scope.backups,retire:scope.retire};
  expect(result.scopeSha256).toBe(hash(Buffer.from(canonicalScopedJson(expected))));
  expect(()=>comparePlans(result,result,scope)).not.toThrow();
  const changed={...scope,retire:{[machine]:{...retirement,protectSha256:"c".repeat(64)}}};
  expect(()=>comparePlans(result,result,changed)).toThrow();
});

it("rejects a missing cohort machine, duplicate peer, and changed backup pin", async () => {
  const f = fixture("first"), pkg = realCli(f);
  void pkg;
  await expect(makePlan(f.site, f.parts.slice(0, -1), 16 * 1024 * 1024, f.io, at, f.scope)).rejects.toThrow();
  await expect(makePlan(f.site, [...f.parts, f.parts[0]], 16 * 1024 * 1024, f.io, anotherAction(f, "e"), f.scope)).rejects.toThrow();
  const valid = await makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, anotherAction(f, "f"), f.scope);
  const altered = { ...f.scope, backups: { ...f.scope.backups, [f.parts[0].machine]: { a: ref("b"), b: ref("d") } } };
  expect(() => comparePlans(valid, valid, altered)).toThrow();
  const changedLimit = { ...f.scope, limits: { ...f.scope.limits, [f.parts[0].machine]: { ...f.scope.limits[f.parts[0].machine], planBytes: 123 } } };
  expect(() => comparePlans(valid, valid, changedLimit)).toThrow();
  const oversized = { ...valid, parts: valid.parts.map((part, index) => index === 0 ? { ...part, bytes: 16 * 1024 * 1024 + 1 } : part) };
  expect(() => comparePlans(oversized, oversized, f.scope)).toThrow();
  const empty = { ...valid, plan: { ...valid.plan, bytes: 0 } };
  expect(() => comparePlans(empty, empty, f.scope)).toThrow();
  const wrongRun = { ...valid, cohort: "ledger-00000000-0000-4000-8000-000000000001" };
  expect(() => comparePlans(wrongRun, wrongRun, f.scope)).toThrow();
  const swapped = { ...valid, parts: [valid.parts[1], valid.parts[0], ...valid.parts.slice(2)] };
  expect(() => comparePlans(valid, swapped, f.scope)).toThrow();
});

it("accepts byte-identical fresh collections under the same scope", async () => {
  const f = fixture("first"); realCli(f);
  let coldCalls = 0;
  const plan = bindColdPlanner(async (site,location) => {
    expect(site).toEqual(f.site); expect(location).toEqual(at); coldCalls++;
    return {census:{valid:true,strictness:"migration",unknown:0,homes:[],turns:[],busy:[],writers:f.parts[0].ref.artifact},restarters:{ok:true,strictness:"migration"}};
  });
  const first = await plan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope);
  expect(coldCalls).toBe(1);
  const repeats: Pin[] = [];
  for (let index = 0; index < f.parts.length; index++) {
    const pin = f.parts[index], source = f.f.sources[index];
    const content = JSON.parse(readFileSync(f.paths.get(pinKey(pin))!, "utf8"));
    const inventory: Inventory = { sources: source, stores: content.files.map((file: {path:string}) => file.path), state: [],
      replyBytes: f.scope.limits[source.machine].planBytes, digest: "e".repeat(64) };
    const local = { ...f.site, machine: source.machine, role: source.machine === f.site.machine ? "hub" as const : "box" as const };
    const location = anotherAction(f, String(index + 1));
    const artifact = await collectPart(local, inventory, `ledger-${run}`, "repeat", location, f.scope);
    const repeatPin = { machine: source.machine, ref: { artifact, from: location } };
    f.paths.set(pinKey(repeatPin), artifactPath(local, run, location.action, location.slot, artifact.name));
    repeats.push(repeatPin);
  }
  const repeat = await makePlan(f.site, repeats, 16 * 1024 * 1024, f.io, anotherAction(f, "d"), f.scope);
  expect(() => comparePlans(first, repeat, f.scope)).not.toThrow();
  expect(first.manifest.sha256).toBe(repeat.manifest.sha256);
  expect(first.confirm).toBe(repeat.confirm);
  for (const changed of [
    { ...repeat, release: "9".repeat(64) },
    { ...repeat, confirm: "9".repeat(64) },
    { ...repeat, limit: repeat.limit - 1 },
    { ...repeat, manifest: { ...repeat.manifest, sha256: "9".repeat(64) } },
    { ...repeat, plan: { ...repeat.plan, sha256: "9".repeat(64) } },
    { ...repeat, parts: repeat.parts.map((part, index) => index ? part : { ...part, sha256: "9".repeat(64) }) },
  ]) expect(() => comparePlans(first, changed, f.scope)).toThrow();
});

it("detects a changed transcript in a new repeat collection", async () => {
  const f = fixture("first");
  realCli(f);
  const first = await makePlan(f.site, f.parts, 16 * 1024 * 1024, f.io, at, f.scope);
  const header = join(f.f.root, "sessions", "project", "2026-01-01T00-00-00-000Z_parent.jsonl");
  appendFileSync(header, `${JSON.stringify({ type: "message", id: "turn", parentId: null, timestamp: "2026-01-01T00:00:01.000Z" })}\n`);
  const source = f.f.sources[0], sourcePath = join(f.f.control, "repeat-sources.json"), output = join(f.f.control, "repeat-part.json");
  writeFileSync(sourcePath, JSON.stringify(source), { mode: 0o600 });
  const result = collectToFile(`ledger-${run}`, sourcePath, output, 2), bytes = readFileSync(output);
  const replacement: Pin = { machine: source.machine, ref: { artifact: { name: "repeat.json", sha256: result.sha256, bytes: bytes.length },
    from: { run, action: "9".repeat(64), slot: "act" } } };
  f.paths.set(pinKey(replacement), output);
  const next = anotherAction(f, "d"), repeat = await makePlan(f.site, [replacement, ...f.parts.slice(1)], 16 * 1024 * 1024, f.io, next, f.scope);
  expect(() => comparePlans(first, repeat, f.scope)).toThrow();
});

it("runs staged collection, inspection and planning through the migration command", async () => {
  const { runMigrationCommand } = await import("../ledger-migrate-command");
  const f = fixture("first"); realCli(f);
  const commands: string[] = [];
  const staged = async (argv: readonly string[]) => {
    commands.push(argv[0]);
    let output = "", error = "";
    const code = runMigrationCommand(argv, { out: text => { output += text; }, err: text => { error += text; } });
    expect(code, error).toBe(0);
    return output;
  };
  const pin = f.parts[0], source = f.f.sources[0];
  const part = JSON.parse(readFileSync(f.paths.get(pinKey(pin))!, "utf8"));
  const inventory: Inventory = { sources: source, stores: part.files.map((file: {path:string}) => file.path), state: [],
    replyBytes: f.scope.limits[source.machine].planBytes, digest: "e".repeat(64) };
  const collected = await collectPart(f.site, inventory, `ledger-${run}`, "repeat", anotherAction(f, "d"), f.scope, staged);
  expect(collected.sha256).toBe(pin.ref.artifact.sha256);
  const result = await makePlan(f.site, f.parts, 16 * 1024 * 1024, { ...f.io, staged }, at, f.scope);
  expect(result.confirm).toMatch(/^[a-f0-9]{64}$/);
  expect(commands).toEqual(["collect", "inspect", "plan"]);
});

it("holds before planning if staged inspection differs",async()=>{
  const f=fixture("first");realCli(f);
  const io={...f.io,staged:async()=>"{}\\n"};
  await expect(makePlan(f.site,f.parts,16*1024*1024,io,at,f.scope)).rejects.toThrow("ledger-inspect-mismatch");
});
