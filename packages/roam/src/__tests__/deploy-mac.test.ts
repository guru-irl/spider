import fs, {symlinkSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error The source adapter is shared by the standalone script.
import { filesystemSwitchoverPorts } from "../switchover-files.mjs";
import { filesystemSwitchoverPorts as scriptPorts } from "../../../../scripts/intercom-switchover.mjs";
import { legacyMacTree, verifyLegacyMacTree, localDirectoryRenames, publishMac, verifyInstalledTree, type InstalledEntry } from "../deploy-mac";
import { observeReplacements, type InstallInputs, type InstallRef, type PublicationDriver, type ReplacementPorts } from "../deploy-box";
import { canonicalJson, type Request, type Stage } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";

it("resumes between two proved directory renames in a new action", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "mac-renames-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const current = join(root, "spider"), previous = join(root, "spider-prev"), sibling = join(root, ".spider-new");
  mkdirSync(current, { mode: 0o700 }); mkdirSync(sibling, { mode: 0o700 });
  writeFileSync(join(current, "version"), "old", { mode: 0o600 }); writeFileSync(join(sibling, "version"), "new", { mode: 0o600 });
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex"), tree = (dir: string) => sha(readFileSync(join(dir, "version")));
  const old = tree(current), next = tree(sibling), run = "00000000-0000-4000-8000-000000000001", worker = "1".repeat(64), origin = "2".repeat(64);
  const ref = (name: string): InstallRef => ({ artifact: { name, bytes: 42, sha256: worker }, from: { run, action: origin, slot: "in" } });
  const inputs: InstallInputs = { version: 1, archiveSha256: worker, stage: ref("tree.json"), node: ref("node.json"),
    priorTree: { ...ref("prior-tree.json"), artifact: { ...ref("prior-tree.json").artifact, sha256: old } },
    approval: ref("approval.json"), manifest: ref("manifest.json"), platforms: ref("platforms.json"), roster: ref("roster.json"),
    inhibition: { prior: ref("external.json"), journal: ref("journal.json") }, strictness: "compatible",
    route: { socket: "/site/core.sock", coreId: "core" }, shimSha256: worker,
    before: { unit: worker, shim: worker, launcher: null, link: worker, pointer: worker, tree: old },
    peers: [{ machine: "00000000-0000-4000-8000-000000000003", outcome: "held", proof: null, beforeSha256: worker }],
    mac: { policySha256: worker, configSha256: worker } };
  const fake = deployFakes(), site = { ...fake.site, role: "hub" as const, root, runDir: join(root, "runs"), agentDir: join(root, "agent") };
  const request = (action: string, ordinal: number): Request => ({ version: 1, run, action, parent: run, ordinal, revision: ordinal,
    intentAt: 1, step: "install", verb: "install", role: "act", target: site.machine,
    nonce: "00000000-0000-4000-8000-000000000003", specSha256: worker, workerSha256: worker,
    inputsSha256: null,
    input: { name: "spec.json", sha256: worker, bytes: 42 } });
  const first = request("3".repeat(64), 1), second = request("4".repeat(64), 2), store = new Map<string, Buffer>();
  let journal: InstallRef | undefined, interruption = true, gates = 0;
  const renames = localDirectoryRenames({
    "rename-old": { source: current, target: previous, observe: "target", sourceSha256: old },
    "rename-new": { source: sibling, target: current, observe: "source", sourceSha256: next },
  }, tree);
  const ports: ReplacementPorts = { ...renames, async gate() {}, async beforePublish() { gates++; },
    async step(_q, _ordinal, _expected, work) { await work(); if (interruption) { interruption = false; throw Error("interrupted"); } },
    async save(q, name, bytes) {
      const slot = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-", "")}`, key = `${q.action}/${slot}/${name}`;
      if (store.has(key)) throw Error("duplicate"); store.set(key, Buffer.from(bytes));
      const result = { artifact: { name, bytes: bytes.length, sha256: sha(bytes) }, from: { run, action: q.action, slot } };
      if (name === "replacement.json" && q.action === first.action) journal = result;
      return result;
    },
    async load(ref) { const data = store.get(`${ref.from.action}/${ref.from.slot}/${ref.artifact.name}`); if (!data) throw Error("missing"); return data; },
  };
  const plan = [{ name: "rename-old", before: null, after: old, publication: true },
    { name: "rename-new", before: next, after: null, publication: true }];
  let bound = inputs;
  const stage: Stage = { archiveSha256: worker, workerSha256: worker, node: { path: "/node", sha256: worker }, manifest: inputs.stage };
  const driver: PublicationDriver = {
    readInputs(_site, _q, parse) { return parse(bound); }, async readStage() { return stage; },
    async materials() { return { record: Buffer.from("record"), priorTree: {}, jobs: [] }; },
    async verifyStage() { return { ok: true }; }, async beforePublish() { gates++; },
    async prepare() { return { plan, replacements: ports,
      jobPorts: { async definition() { throw Error("unexpected"); }, async program() { throw Error("unexpected"); } },
      async verifyTarget() { if (tree(sibling) !== next) throw Error("stage-drift"); },
      async verifyFinal() { if (tree(current) !== next || tree(previous) !== old) throw Error("switch-drift"); },
      async readJob() { throw Error("unexpected"); } }; },
  };
  await expect(publishMac(site, first, driver)).rejects.toThrow("interrupted");
  expect(existsSync(current)).toBe(false); expect(tree(previous)).toBe(old); expect(tree(sibling)).toBe(next);
  const observation = await observeReplacements(site, { ...first, role: "observe", nonce: "00000000-0000-4000-8000-000000000004" }, journal!, ports);
  bound = { ...inputs, prior: { journal: journal!, observation } };
  expect((await publishMac(site, second, driver)).name).toBe("publication.json");
  expect(tree(current)).toBe(next); expect(tree(previous)).toBe(old); expect(existsSync(sibling)).toBe(false); expect(gates).toBe(2);
});

it("rejects extra files and live database data in an old package", () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "mac-old-tree-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex"), data = Buffer.from("old package");
  writeFileSync(join(root, "package.json"), data, { mode: 0o600 });
  const rows: InstalledEntry[] = [{ path: "package.json", kind: "file", sha256: hash(data), mode: 0o600, exec: false }];
  const tree = (entries: InstalledEntry[]) => ({ version: 1 as const, entries }), pin = (entries: InstalledEntry[]) => hash(Buffer.from(canonicalJson(tree(entries))));
  expect(verifyInstalledTree(root, tree(rows), pin(rows))).toBe(pin(rows));
  writeFileSync(join(root, "unmanaged"), "not approved", { mode: 0o600 });
  expect(() => verifyInstalledTree(root, tree(rows), pin(rows))).toThrow();
  rmSync(join(root, "unmanaged"));
  const db = Buffer.from("SQLite format 3\0live"), dbName = "data.bin";
  writeFileSync(join(root, dbName), db, { mode: 0o600 });
  const withDb: InstalledEntry[] = [{ path: dbName, kind: "file", sha256: hash(db), mode: 0o600, exec: false }, ...rows];
  expect(() => verifyInstalledTree(root, tree(withDb), pin(withDb))).toThrow();
});

it("does not rename a tree under a replaceable ancestor", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "mac-ancestor-")), outer = join(root, "outer"), parent = join(outer, "parent");
  mkdirSync(parent, { recursive: true, mode: 0o700 }); const source = join(parent, "current"), target = join(parent, "previous");
  mkdirSync(source, { mode: 0o700 }); writeFileSync(join(source, "content"), "original", { mode: 0o600 }); chmodSync(outer, 0o777);
  onTestFinished(() => { chmodSync(outer, 0o700); rmSync(root, { recursive: true, force: true }); });
  const tree = (dir: string) => createHash("sha256").update(readFileSync(join(dir, "content"))).digest("hex"), expected = tree(source);
  const ports = localDirectoryRenames({ move: { source, target, observe: "target", sourceSha256: expected } }, tree);
  await expect(ports.prepare("move", null, expected)).rejects.toThrow();
  expect(existsSync(source)).toBe(true); expect(existsSync(target)).toBe(false);
});

it("does not rename a tree whose bytes changed after preparation", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "mac-drift-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "current"), target = join(root, "previous"); mkdirSync(source, { mode: 0o700 });
  const file = join(source, "content"); writeFileSync(file, "original", { mode: 0o600 });
  const tree = (dir: string) => createHash("sha256").update(readFileSync(join(dir, "content"))).digest("hex"), expected = tree(source);
  const ports = localDirectoryRenames({ move: { source, target, observe: "target", sourceSha256: expected } }, tree);
  const op = await ports.prepare("move", null, expected);
  writeFileSync(file, "modified");
  expect(() => op.commit()).toThrow(); op.abort();
  expect(existsSync(source)).toBe(true); expect(existsSync(target)).toBe(false);
});

it("the script and shared adapter safely publish and compare file bytes", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "publish-file-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const active = join(root, "active.json"), file = join(root, "settings.json"), backup = join(root, "before.bak");
  writeFileSync(file, "original", { mode: 0o600 });
  const adapter = filesystemSwitchoverPorts(active);
  expect(await adapter.activeRelease()).toBe(null);
  await adapter.backup(backup, "original");
  expect(await adapter.compareAndSwap(file, "wrong", "changed")).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("original");
  expect(await adapter.compareAndSwap(file, "original", "changed")).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("changed");
  expect(readFileSync(backup, "utf8")).toBe("original");
  await adapter.activate("/verified/release");
  expect(await scriptPorts(active).activeRelease()).toBe("/verified/release");
});


function checkout(){
  const home=mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'old-mac-'));
  vi.stubEnv('HOME',home);
  onTestFinished(()=>{vi.restoreAllMocks();syncBuiltinESMExports();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
  const root=join(home,'.local/share/spider');
  mkdirSync(root,{recursive:true,mode:0o700});
  writeFileSync(join(root,'package.json'),'{}',{mode:0o600});
  return root;
}

it('only the old Mac checkout excludes owned top-level metadata without walking it',()=>{
  const root=checkout(),tree=legacyMacTree(root),sha=createHash('sha256').update(canonicalJson(tree)).digest('hex');
  for(const name of ['.git','.spider']){
    mkdirSync(join(root,name),{mode:0o700});
    writeFileSync(join(root,name,'live.db'),'SQLite format 3\0',{mode:0o600});
  }
  const list=fs.readdirSync;
  vi.spyOn(fs,'readdirSync').mockImplementation(((dir:string,...args:[])=>{
    if(dir===join(root,'.git') || dir===join(root,'.spider'))throw Error('metadata traversal');
    return list(dir,...args);
  }) as typeof fs.readdirSync);syncBuiltinESMExports();
  expect(verifyLegacyMacTree(root,tree,sha)).toBe(sha);
  const published={version:1 as const,entries:[{kind:'file' as const,path:'package.json',exec:false,mode:0o600,
    sha256:createHash('sha256').update('{}').digest('hex')}]};
  expect(()=>verifyInstalledTree(root,published,createHash('sha256').update(canonicalJson(published)).digest('hex'))).toThrow();
  writeFileSync(join(root,'extra'),'new',{mode:0o600});
  expect(()=>verifyLegacyMacTree(root,tree,sha)).toThrow(/extra/);
});

it.each(['git-link','state-file','foreign-owner','nested','alias'] as const)('refuses %s in the old Mac tree by name',kind=>{
  const root=checkout();
  if(kind==='git-link')symlinkSync(root,join(root,'.git'));
  if(kind==='state-file')writeFileSync(join(root,'.spider'),'not state');
  if(kind==='nested')mkdirSync(join(root,'lib/.spider'),{recursive:true,mode:0o700});
  if(kind==='alias'){
    mkdirSync(join(root,'.git'),{mode:0o700});symlinkSync('.git/private',join(root,'alias'));
  }
  if(kind==='foreign-owner'){
    const path=join(root,'.spider'),stat=fs.lstatSync;
    mkdirSync(path,{mode:0o700});
    vi.spyOn(fs,'lstatSync').mockImplementation(((file:string,options:Parameters<typeof stat>[1])=>{
      const result=stat(file,options)!;
      if(file===path)Object.defineProperty(result,'uid',{value:typeof result.uid==='bigint'?BigInt(process.getuid!()+1):process.getuid!()+1});
      return result;
    }) as typeof stat);syncBuiltinESMExports();
  }
  expect(()=>legacyMacTree(root)).toThrow(kind==='git-link'?/\.git/:kind==='alias'?/alias/:/\.spider/);
});
