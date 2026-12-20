import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { canonicalJson, type Site } from "../deploy-wire";
import { localPublicationRecord, publicationMarkerBytes, publicationRecordBytes, publishedRecord } from "../deploy-publication-record";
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
    platformsSha256: hash(platforms), hub: "00000000-0000-4000-8000-000000000002", peers: [], controller: "controller" });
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
    platformsSha256: hash(platforms), hub: "00000000-0000-4000-8000-000000000002", peers: [], controller: "controller" });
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
  const meta = join(release, ".spider-deploy"), extra = join(meta, "extra");
  chmodSync(meta, 0o700); writeFileSync(extra, "unexpected", { mode: 0o600 }); chmodSync(meta, 0o500);
  await expect(publishedRecord(site)).rejects.toThrow();
  chmodSync(meta, 0o700); unlinkSync(extra); chmodSync(meta, 0o500);
  writeFileSync(pointer, JSON.stringify(pkg.replace(oldSha, newSha)));
  await expect(publishedRecord(site)).rejects.toThrow();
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
