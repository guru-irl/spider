import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { canonicalJson, type Request, type Site } from "../deploy-wire";
import { inertNotice } from "../deploy-legacy-shim";
import { localPublicationRecord, publicationMarkerBytes, publicationRecordBytes, publishedBoxRecord, publishedInertRecord, publishedRecord } from "../deploy-publication-record";
import { createLedgerPublication, type Cut, type LegacyEvidence, type PublicationPorts } from "../deploy-ledger-publication";
import { deployFakes } from "./deploy-fakes";
import { verifyMacPublication, type InstalledInputs } from "../deploy-installed";

const run = "00000000-0000-4000-8000-000000000001", oldSha = "1".repeat(64), newSha = "2".repeat(64);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const encode = (value: unknown) => Buffer.from(canonicalJson(value));
function fixture(role: Site["role"]) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "publication-record-")), fake = deployFakes();
  const site: Site = { ...fake.site, role, root, agentDir: join(root, "agent"), runDir: join(root, "roam/deploy/runs") };
  const protectedDirs: string[] = [];
  onTestFinished(() => { for (const dir of protectedDirs) { try { chmodSync(dir, 0o700); } catch { /* A rename moved it. */ } } rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, "roam/deploy"), { recursive: true, mode: 0o700 });
  return { root, site, protectedDirs };
}
function record(dir: string, sha: string, protectedDirs: string[]) {
  const manifest = JSON.stringify({ version: 1, archiveSha256: sha, entries: [] }), manifestSha256 = hash(Buffer.from(manifest));
  const platforms = JSON.stringify({ version: 1, archiveSha256: sha, manifestSha256, platforms: [] });
  const bytes = encode({ version: 1, run, archiveSha256: sha, manifestSha256, manifest,
    platformsSha256: hash(Buffer.from(platforms)), platforms, approvalSha256: "f".repeat(64) });
  const meta = join(dir, ".spider-deploy"), path = join(meta, "published.json");
  mkdirSync(meta, { mode: 0o700 }); writeFileSync(path, bytes, { mode: 0o400 }); chmodSync(meta, 0o500); protectedDirs.push(meta);
  return { path, sha, manifestSha256, recordSha256: hash(bytes) };
}
function marker(site: Site, packageDir: string, row: ReturnType<typeof record>) {
  const path = join(site.root, "roam/deploy", `published-${site.machine.slice(0, 8)}.json`);
  writeFileSync(path, encode({ version: 1, machine: site.machine, packageDir, archiveSha256: row.sha,
    manifestSha256: row.manifestSha256, recordSha256: row.recordSha256 }), { mode: 0o600 });
  return path;
}

it("builds a publication record only from matching approved sidecars", () => {
  const manifest = Buffer.from(JSON.stringify({ version: 1, archiveSha256: oldSha, entries: [] }));
  const platforms = Buffer.from(JSON.stringify({ version: 1, archiveSha256: oldSha, manifestSha256: hash(manifest), platforms: [] }));
  const approval = encode({ version: 1, attempt: run, archiveSha256: oldSha, manifestSha256: hash(manifest),
    platformsSha256: hash(platforms), hub: "00000000-0000-4000-8000-000000000002", peers: [], controller: piSessionId(1) });
  const bytes = publicationRecordBytes(run, oldSha, approval, manifest, platforms), parsed = JSON.parse(bytes.toString());
  expect(parsed).toMatchObject({ run, archiveSha256: oldSha, approvalSha256: hash(approval), manifestSha256: hash(manifest),
    manifest: manifest.toString(), platformsSha256: hash(platforms), platforms: platforms.toString() });
  expect(() => publicationRecordBytes(run, oldSha, approval, Buffer.from("{}"), platforms)).toThrow();
  expect(() => publicationRecordBytes(run, newSha, approval, manifest, platforms)).toThrow();
});

it("binds a Mac marker to the exact approved record and active package path", () => {
  const { root, site, protectedDirs } = fixture("hub"), pkg = join(root, "spider"); mkdirSync(pkg, { mode: 0o700 });
  const row = record(pkg, oldSha, protectedDirs), bytes = readFileSync(row.path);
  expect(JSON.parse(publicationMarkerBytes(site, pkg, bytes).toString())).toEqual({ version: 1, machine: site.machine, packageDir: pkg,
    archiveSha256: oldSha, manifestSha256: row.manifestSha256, recordSha256: row.recordSha256 });
  expect(() => publicationMarkerBytes({ ...site, role: "box" }, pkg, bytes)).toThrow();
  expect(() => publicationMarkerBytes(site, pkg, Buffer.from("{}"))).toThrow();
});

it("publishes the immutable record exclusively and discards only its uncommitted preparation", async () => {
  const { root, protectedDirs } = fixture("box"), target = join(root, "release"); mkdirSync(target, { mode: 0o700 });
  const manifest = Buffer.from(JSON.stringify({ version: 1, archiveSha256: oldSha, entries: [] }));
  const platforms = Buffer.from(JSON.stringify({ version: 1, archiveSha256: oldSha, manifestSha256: hash(manifest), platforms: [] }));
  const approval = encode({ version: 1, attempt: run, archiveSha256: oldSha, manifestSha256: hash(manifest),
    platformsSha256: hash(platforms), hub: "00000000-0000-4000-8000-000000000002", peers: [], controller: piSessionId(1) });
  const bytes = publicationRecordBytes(run, oldSha, approval, manifest, platforms), files = localPublicationRecord("record", target, bytes);
  expect(await files.read("record")).toBeNull();
  const aborted = await files.prepare("record", null, hash(bytes));
  expect(readdirSync(target)).toEqual([]);
  aborted.abort();
  expect(existsSync(join(target, ".spider-deploy"))).toBe(false);
  expect(readdirSync(target).filter(name => name.startsWith(".spider-publication-"))).toEqual([]);
  const op = await files.prepare("record", null, hash(bytes)); try { op.commit(); } finally { op.abort(); }
  const dir = join(target, ".spider-deploy"); protectedDirs.push(dir);
  expect(lstatSync(dir).mode & 0o777).toBe(0o500);
  expect(lstatSync(join(dir, "published.json")).mode & 0o777).toBe(0o400);
  expect(await files.read("record")).toBe(hash(bytes));
  await expect(files.prepare("record", null, hash(bytes))).rejects.toThrow();
});

it("binds the unchanged box pointer to its hash-named release and read-only record", async () => {
  const { root, site, protectedDirs } = fixture("box"), release = join(root, "runtime/spider-releases", oldSha);
  const pkg = join(release, "node_modules/@guru-irl/spider"); mkdirSync(pkg, { recursive: true, mode: 0o700 });
  const row = record(release, oldSha, protectedDirs), pointer = join(root, "roam/active-release.json");
  writeFileSync(pointer, JSON.stringify(pkg), { mode: 0o600 });
  expect(await publishedRecord(site)).toEqual({ sha: oldSha, manifestSha256: row.manifestSha256, path: row.path });
  const expected = {packageDir:pkg,archiveSha256:oldSha,manifestSha256:row.manifestSha256};
  expect(await publishedBoxRecord(site,run,expected)).toEqual({sha:oldSha,manifestSha256:row.manifestSha256,path:row.path});
  await expect(publishedBoxRecord(site,"00000000-0000-4000-8000-000000000099",expected)).rejects.toThrow();
  await expect(publishedBoxRecord(site,run,{...expected,packageDir:root})).rejects.toThrow();
  await expect(publishedBoxRecord(site,run,{...expected,archiveSha256:newSha})).rejects.toThrow();
  const meta = join(release, ".spider-deploy"), extra = join(meta, "extra");
  chmodSync(meta, 0o700); writeFileSync(extra, "unexpected", { mode: 0o600 }); chmodSync(meta, 0o500);
  await expect(publishedRecord(site)).rejects.toThrow();
  chmodSync(meta, 0o700); unlinkSync(extra); chmodSync(meta, 0o500);
  writeFileSync(pointer, JSON.stringify(pkg.replace(oldSha, newSha)));
  await expect(publishedRecord(site)).rejects.toThrow();
});

it("verifies a Mac record with the independently pinned inert shim, without changing ordinary verification", async () => {
  const {root,site,protectedDirs} = fixture("hub"), pkg = join(root,"spider"); mkdirSync(pkg,{mode:0o700});
  mkdirSync(join(site.agentDir,"extensions"),{recursive:true,mode:0o700});
  const shim = join(site.agentDir,"extensions/spider.ts"), inert = Buffer.from("inert loader\n");
  writeFileSync(shim,inert,{mode:0o600});
  const row = record(pkg,oldSha,protectedDirs); marker(site,pkg,row);
  const input = {name:"inputs.json",sha256:hash(Buffer.from("input")),bytes:5};
  const q:Request = {version:1,run,target:site.machine,action:"a".repeat(64),parent:run,ordinal:0,revision:0,intentAt:10,
    step:"install",verb:"install",role:"act",nonce:run,specSha256:"b".repeat(64),workerSha256:"c".repeat(64),inputsSha256:input.sha256,input};
  const cut:Cut = {id:"ledger-v15",mode:"apply",attempt:run,approval:"d".repeat(64),scope:"e".repeat(64),release:newSha,
    old:{[site.machine]:oldSha},helperManifestSha256:'a'.repeat(64),helper:helperPins([site.machine],"f".repeat(64)),policy:"1".repeat(64),window:{start:1,end:20},environment:"isolated"};
  const ref = (name:string) => ({artifact:{name,sha256:hash(Buffer.from(name)),bytes:name.length},from:{run,action:q.action,slot:"act"}});
  const evidence:LegacyEvidence = {run,machine:site.machine,attempt:cut.attempt,schema:14,build:oldSha,
    prior:{tree:ref("tree.json"),sha:oldSha,path:join(root,"prior")},inert:{bytes:inert,sha256:hash(inert),successor:ref("successor.json")}};
  let committed = true;
  const ports:PublicationPorts = {
    async committed(){return committed ? {ok:true} : {ok:false,reason:"unverified"};}, async legacy(){return evidence;},
    async installReady(){throw Error("unused");},async verifyPrior(){throw Error("unused");},async readShim(){throw Error("unused");},
    async switchCold(){throw Error("unused");},async installHistory(){throw Error("unused");},async siteRole(){throw Error("unused");},
    async installContext(){throw Error("unused");},async installCold(){throw Error("unused");},
    async publicationBinding(){throw Error("unused");},async installed(){throw Error("unused");},async boxRecord(){throw Error("unused");},
  };
  const publication = await createLedgerPublication(ports).ledgerPublication(site,q,cut);
  const expected = {packageDir:pkg,archiveSha256:oldSha,manifestSha256:row.manifestSha256};
  await expect(publishedRecord(site)).rejects.toThrow();
  expect(await publishedInertRecord(site,q,publication,expected)).toEqual({sha:oldSha,manifestSha256:row.manifestSha256,path:row.path});
  const otherRun = "00000000-0000-4000-8000-000000000099", otherQ = {...q,run:otherRun};
  const otherEvidence:LegacyEvidence = {...evidence,run:otherRun,
    prior:{...evidence.prior,tree:{...evidence.prior.tree,from:{...evidence.prior.tree.from,run:otherRun}}},
    inert:{...evidence.inert,successor:{...evidence.inert.successor,from:{...evidence.inert.successor.from,run:otherRun}}}};
  ports.legacy = async()=>otherEvidence;
  const otherPublication = await createLedgerPublication(ports).ledgerPublication(site,otherQ,cut);
  await expect(publishedInertRecord(site,otherQ,otherPublication,expected)).rejects.toThrow();
  ports.legacy = async()=>evidence;
  committed = false; await expect(publishedInertRecord(site,q,publication,expected)).rejects.toThrow(); committed = true;
  await expect(publishedInertRecord(site,{...q,run:"00000000-0000-4000-8000-000000000099"},publication,expected)).rejects.toThrow();
  await expect(publishedInertRecord(site,q,publication,{...expected,archiveSha256:newSha})).rejects.toThrow();
  await expect(publishedInertRecord(site,q,publication,{...expected,packageDir:root})).rejects.toThrow();
  await expect(publishedInertRecord(site,q,publication,{...expected,manifestSha256:newSha})).rejects.toThrow();
  const drifting = {...publication,async inert(actual:Site,request:Request) {
    const value = await publication.inert(actual,request); actual.root = join(root,"other"); return value;
  }};
  await expect(publishedInertRecord(site,q,drifting,expected)).rejects.toThrow();
  writeFileSync(shim,"active loader\n"); await expect(publishedInertRecord(site,q,publication,expected)).rejects.toThrow();
  writeFileSync(shim,inert); chmodSync(shim,0o664); await expect(publishedInertRecord(site,q,publication,expected)).rejects.toThrow(); chmodSync(shim,0o600);
  writeFileSync(marker(site,pkg,row),"{}"); await expect(publishedInertRecord(site,q,publication,expected)).rejects.toThrow();
});

it("holds on an interrupted second Mac rename until the matching marker is committed", async () => {
  const { root, site, protectedDirs } = fixture("hub"), current = join(root, "package/spider"), previous = join(root, "package/spider-prev"), sibling = join(root, "package/.spider-new");
  mkdirSync(current, { recursive: true, mode: 0o700 }); mkdirSync(sibling, { mode: 0o700 });
  mkdirSync(join(site.agentDir, "extensions"), { recursive: true, mode: 0o700 });
  const shim = join(site.agentDir, "extensions/spider.ts");
  writeFileSync(shim, `// spider STABLE shim, generated from scripts/extension-shim.mjs.\n  const bundle = ${JSON.stringify(join(current, "dist/extension.js"))};\n`, { mode: 0o644 });
  chmodSync(shim, 0o644);
  const before = record(current, oldSha, protectedDirs), after = record(sibling, newSha, protectedDirs);
  const markerFile = marker(site, current, before);
  expect(await publishedRecord(site)).toEqual({ sha: oldSha, manifestSha256: before.manifestSha256, path: before.path });
  const active=readFileSync(shim);
  writeFileSync(shim,inertNotice(run));
  await expect(publishedRecord(site)).rejects.toThrow();
  await expect(publishedRecord(site,{run,mode:"inert"})).resolves.toMatchObject({path:before.path});
  await expect(publishedRecord(site,{run:"11111111-1111-4111-8111-111111111111",mode:"inert"})).rejects.toThrow();
  writeFileSync(shim,active);
  const markerBytes = readFileSync(markerFile), input = {installedRoot:current,archiveSha256:oldSha,
    pointer:{path:markerFile,sha256:hash(markerBytes)},releaseManifest:{artifact:{sha256:before.manifestSha256}}} as unknown as InstalledInputs;
  expect(await verifyMacPublication(site,input,markerBytes)).toBe(true);
  expect(await verifyMacPublication(site,{...input,archiveSha256:newSha},markerBytes)).toBe(false);
  chmodSync(shim, 0o664); await expect(publishedRecord(site)).rejects.toThrow(); chmodSync(shim, 0o644);
  renameSync(current, previous); protectedDirs.push(join(previous, ".spider-deploy"));
  await expect(publishedRecord(site)).rejects.toThrow();
  renameSync(sibling, current); protectedDirs.push(join(current, ".spider-deploy"));
  await expect(publishedRecord(site)).rejects.toThrow();
  marker(site, current, after);
  expect(await publishedRecord(site)).toEqual({ sha: newSha, manifestSha256: after.manifestSha256, path: join(current, ".spider-deploy/published.json") });
});
