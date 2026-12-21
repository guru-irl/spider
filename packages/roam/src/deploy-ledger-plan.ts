import type { At, Pin } from './deploy-migration';
export type { Pin } from './deploy-migration';
import type { Inventory } from './deploy-ledger-sources';
export type { Inventory } from './deploy-ledger-sources';
import { validRetireScopes, type PlanScope } from './deploy-cut-approval';
export type { PlanScope } from './deploy-cut-approval';
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseRoamJson } from "@spider/db-core/roam/codec";
import { EVIDENCE_PART_LIMIT } from "@spider/db-core/roam/upgrade-budget";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "./machine-id";
import { artifactPath, type Artifact, type IO, type Site } from "./deploy-wire";
import type { Digest } from "./fleet-record";
import type { InhibitionJournal as Ref } from "./deploy-inhibit";
import { assertEvidenceBudget, checkPart, collectToFile, EVIDENCE_COMPACT_BUNDLE_LIMIT, inspectBundleFile, partSha256, type ManifestPart } from "./ledger-upgrade-inventory";
import type { InventoryBundle, Manifest } from "./ledger-upgrade-contracts";

export type LedgerPlan = { cohort: string; manifest: Artifact; plan: Artifact; confirm: Digest; parts: readonly Artifact[]; release: Digest; limit: number;
  scopeSha256: Digest; backups: Readonly<Record<MachineId, { a: Digest; b: Digest }>> };
export type StagedLedger = (argv:readonly string[])=>Promise<string>;
export type PlanIO = { staged?:StagedLedger; materialize(pin: Pin): Promise<string>; verifyB(machine: MachineId, backups: {a: Ref; b: Ref}): Promise<void>;
  plan(argv: readonly string[], io: IO): number; confirm(manifest: string, plan: string): Manifest };

const digest = (bytes: Buffer | string): Digest => createHash("sha256").update(bytes).digest("hex");
const isDigest = (value: unknown): value is Digest => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const uint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const encode = (value: unknown) => Buffer.from(`${canonicalScopedJson(value)}\n`);
function insist(ok: unknown): asserts ok { if (!ok) throw Error("ledger-plan-unverified"); }
function validArtifact(a: Artifact): void {
  insist(!!a && typeof a.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) && isDigest(a.sha256) &&
    Number.isSafeInteger(a.bytes) && a.bytes >= 0);
}
function validRef(ref: Ref, run?: string): void {
  insist(!!ref && !!ref.from && typeof ref.from.run === "string" && isMachineId(ref.from.run) &&
    (run === undefined || ref.from.run === run) && isDigest(ref.from.action) &&
    (ref.from.slot === "in" || ref.from.slot === "act" || /^observe-[a-f0-9]{32}$/.test(ref.from.slot)));
  validArtifact(ref.artifact);
}
function scopeData(scope: PlanScope, run?: string) {
  insist(!!scope && Array.isArray(scope.cohort) && scope.cohort.length > 0 && scope.cohort.length <= 10000 &&
    scope.cohort.every(isMachineId) && new Set(scope.cohort).size === scope.cohort.length && !!scope.limits && !!scope.backups);
  const machines = [...scope.cohort].sort(order), limits: Record<string, {partBytes:number;planBytes:number}> = {},
    backups: Record<string, {a:Ref;b:Ref}> = {};
  insist(Object.keys(scope.limits).sort(order).join("\n") === machines.join("\n") &&
    Object.keys(scope.backups).sort(order).join("\n") === machines.join("\n"));
  const scopeRun = scope.backups[machines[0]]?.a?.from?.run;
  insist(typeof scopeRun === "string" && (run === undefined || run === scopeRun));
  for (const machine of machines) {
    const limit = scope.limits[machine], pins = scope.backups[machine];
    insist(!!limit && uint(limit.partBytes) && uint(limit.planBytes) && !!pins);
    validRef(pins.a, scopeRun); validRef(pins.b, scopeRun);
    insist(canonicalScopedJson(pins.a) !== canonicalScopedJson(pins.b));
    limits[machine] = { partBytes: limit.partBytes, planBytes: limit.planBytes };
    backups[machine] = structuredClone({ a: pins.a, b: pins.b });
  }
  if (Object.hasOwn(scope,"retire")) insist(validRetireScopes(scope.retire,machines));
  return { cohort: machines, limits, backups, ...(Object.hasOwn(scope,"retire") ? {retire:structuredClone(scope.retire)} : {}) };
}
function scopeHash(scope: ReturnType<typeof scopeData>): Digest { return digest(canonicalScopedJson(scope)); }
export function planScopeSha256(scope:PlanScope):Digest { return scopeHash(scopeData(scope)); }
function backupDigests(scope: ReturnType<typeof scopeData>): Record<string, {a:Digest;b:Digest}> {
  return Object.fromEntries(scope.cohort.map(machine => [machine, {
    a: scope.backups[machine].a.artifact.sha256, b: scope.backups[machine].b.artifact.sha256,
  }]));
}

/** Read the exact, bounded private bytes once and reject replacement during the read. */
function privateBytes(path: string, limit: number): Buffer {
  insist(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path);
  const parent = lstatSync(dirname(path), { bigint: true });
  insist(parent.isDirectory() && (!process.getuid || parent.uid === BigInt(process.getuid())) && (parent.mode & 0o7777n) === 0o700n);
  const before = lstatSync(path, { bigint: true });
  insist(before.isFile() && before.nlink === 1n && before.size <= BigInt(limit) &&
    (!process.getuid || before.uid === BigInt(process.getuid())) && (before.mode & 0o7777n) === 0o600n);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    insist(opened.dev === before.dev && opened.ino === before.ino && opened.size === before.size);
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      insist(count > 0); offset += count;
    }
    const after = fstatSync(fd, { bigint: true }), current = lstatSync(path, { bigint: true }),
      parentAfter = lstatSync(dirname(path), { bigint: true });
    insist(after.dev === before.dev && after.ino === before.ino && after.size === before.size &&
      after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs && current.dev === before.dev &&
      current.ino === before.ino && current.nlink === 1n && parentAfter.dev === parent.dev && parentAfter.ino === parent.ino &&
      parentAfter.mode === parent.mode && parentAfter.uid === parent.uid && bytes.length === Number(before.size));
    return bytes;
  } finally { closeSync(fd); }
}
function parse(bytes: Buffer): unknown { return parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
function syncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function syncFile(file: string): void {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(dirname(file));
}
function writeExclusive(path: string, bytes: Buffer): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(dirname(path));
}
function artifact(name: string, bytes: Buffer): Artifact { return { name, sha256: digest(bytes), bytes: bytes.length }; }
function checkedPart(bytes: Buffer, expected: Artifact, cohort: string, machine: MachineId): ManifestPart {
  validArtifact(expected);
  insist(bytes.length === expected.bytes && digest(bytes) === expected.sha256);
  const part = parse(bytes);
  checkPart(part, cohort);
  insist(part.version === 2 && part.machine === machine && partSha256(part) === expected.sha256 && bytes.equals(encode(part)) &&
    part.errors.length === 0 && part.files.every(file => file.kind === "present" && file.errors.length === 0));
  const files = new Set(part.files.map(file => file.path));
  insist([join(part.sources.globalRoot, "spider.db"), ...part.sources.projects.map(file => file.path),
    ...part.sources.repos.map(file => file.path), ...part.sources.additional.map(file => file.path)].every(path => files.has(path)));
  return part;
}

export async function collectPart(site: Site, inventory: Inventory, cohort: string, pass: "first" | "repeat", at: At, scope: PlanScope, staged?:StagedLedger): Promise<Artifact> {
  const checked = scopeData(scope, at.run);
  insist(checked.cohort.includes(site.machine) && inventory.sources.machine === site.machine &&
    cohort === `ledger-${at.run}` && (pass === "first" || pass === "repeat") &&
    uint(inventory.replyBytes) && isDigest(inventory.digest));
  const name = `part-${pass}.json`, out = artifactPath(site, at.run, at.action, at.slot, name);
  assertEvidenceBudget(inventory.sources, 4 * 1024 * 1024);
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "ledger-collection-"));
  const source = join(temp,"sources.json"), collected = join(temp,name);
  try {
    writeExclusive(source, encode(inventory.sources));
    const result = staged ? await staged(["collect","--cohort",cohort,"--sources",source,"--out",collected,"--format","2"]) : collectToFile(cohort,source,collected,2);
    const bytes = privateBytes(collected, Math.min(EVIDENCE_PART_LIMIT, checked.limits[site.machine].partBytes));
    const ref = artifact(name, bytes), part = checkedPart(bytes, ref, cohort, site.machine);
    insist(typeof result==="string" ? result===`Collected ${part.files.length} files with 0 holds. SHA256 ${ref.sha256}\n` :
      result.holds === 0 && result.sha256 === ref.sha256 && result.files === part.files.length);
    insist(
      new Set(inventory.stores).size === inventory.stores.length &&
      canonicalScopedJson([...inventory.stores].sort(order)) === canonicalScopedJson(part.files.map(file => file.path).sort(order)));
    writeExclusive(out,bytes);
    insist(privateBytes(out,bytes.length).equals(bytes));
    return ref;
  } finally {
    for (const file of [source,collected]) try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    rmdirSync(temp);
  }
}

export async function makePlan(site: Site, parts: readonly Pin[], limit: number, p: PlanIO, at: At, scope: PlanScope): Promise<LedgerPlan> {
  const checked = scopeData(scope, at.run), binding = scopeHash(checked), cohort = `ledger-${at.run}`,
    supplied = structuredClone(parts), suppliedBytes = canonicalScopedJson(supplied), location = { ...at };
  const unchanged = () => insist(scopeHash(checked) === binding && scopeHash(scopeData(scope, location.run)) === binding &&
    canonicalScopedJson(parts) === suppliedBytes && canonicalScopedJson(supplied) === suppliedBytes &&
    canonicalScopedJson(at) === canonicalScopedJson(location));
  insist(site.role === "hub" && checked.cohort.includes(site.machine) && supplied.length === checked.cohort.length &&
    uint(limit) && limit === Math.min(...checked.cohort.map(machine => checked.limits[machine].planBytes)));
  const seen = new Set<string>(), contents: InventoryBundle["parts"] = [];
  let totalPartBytes = 0;
  for (const pin of supplied) {
    insist(checked.cohort.includes(pin.machine) && !seen.has(pin.machine));
    seen.add(pin.machine); validRef(pin.ref, at.run);
    totalPartBytes += pin.ref.artifact.bytes;
    insist(Number.isSafeInteger(totalPartBytes) && totalPartBytes <= EVIDENCE_COMPACT_BUNDLE_LIMIT);
    await p.verifyB(pin.machine, checked.backups[pin.machine]); unchanged();
    const localPath = await p.materialize(pin); unchanged();
    const bytes = privateBytes(localPath, Math.min(EVIDENCE_PART_LIMIT, checked.limits[pin.machine].partBytes));
    contents.push({ sha256: pin.ref.artifact.sha256, content: checkedPart(bytes, pin.ref.artifact, cohort, pin.machine) });
  }
  insist(seen.size === checked.cohort.length);
  contents.sort((a, b) => order(a.sha256, b.sha256));
  const refs = contents.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = new Map<string, Set<string>>();
  for (const part of contents) for (const file of part.content.files) {
    const key = file.inventory?.storeKey;
    insist(!!key);
    const set = holders.get(key) ?? new Set<string>(); set.add(part.sha256); holders.set(key, set);
  }
  const byJson = (a: unknown, b: unknown) => order(canonicalScopedJson(a), canonicalScopedJson(b));
  refs.sort(byJson);
  const bundle: InventoryBundle = { version: 1, cohort, parts: contents, writers: refs, stores: [...refs],
    holders: [...holders].map(([key, values]) => ({ key, parts: [...values].sort(order) })).sort((a, b) => order(a.key, b.key)), resolutions: [] };
  const manifestName = "manifest.json", planName = "plan.json", manifestPath = artifactPath(site, at.run, at.action, at.slot, manifestName),
    planPath = artifactPath(site, at.run, at.action, at.slot, planName);
  assertEvidenceBudget(bundle, EVIDENCE_COMPACT_BUNDLE_LIMIT);
  const manifestBytes = encode(bundle);
  insist(manifestBytes.length <= EVIDENCE_COMPACT_BUNDLE_LIMIT);
  writeExclusive(manifestPath, manifestBytes);
  const inspected = inspectBundleFile(manifestPath);
  if (p.staged && await p.staged(["inspect","--manifest",manifestPath])!==`${JSON.stringify(inspected)}\n`) throw Error("ledger-inspect-mismatch");
  insist(privateBytes(manifestPath, EVIDENCE_COMPACT_BUNDLE_LIMIT).equals(manifestBytes) &&
    inspected.sha256 === digest(canonicalScopedJson(bundle)) && inspected.impacts.length === refs.length);
  const impactMap = new Map(inspected.impacts.map(impact => [canonicalScopedJson([impact.machine, impact.file]), impact]));
  insist(impactMap.size === refs.length);
  for (const part of contents) for (const file of part.content.files) {
    const impact = impactMap.get(canonicalScopedJson([part.content.machine, file.path]));
    insist(!!impact && (impact.status === "candidate" || impact.status === "context") &&
      impact.delayedRoots.length === 0 && impact.roots.every(root => root.status === "candidate") &&
      (impact.status !== "context" || file.scope !== "worktree" || inspected.verdicts.some(v =>
        v.machine === part.content.machine && v.file === file.path && v.impact.retired === true)));
  }
  const argv=["plan", "--manifest", manifestPath, "--limit", String(limit), "--out", planPath];
  if (p.staged) await p.staged(argv);
  else insist(p.plan(argv,{out(){},err(){}})===0);
  const planLimit = Math.min(limit, ...checked.cohort.map(machine => checked.limits[machine].planBytes));
  const planBytes = privateBytes(planPath, planLimit), value = parse(planBytes);
  const confirmed = p.confirm(manifestPath, planPath), plan = confirmed.evidence?.plan;
  insist(!!plan && canonicalScopedJson(value) === canonicalScopedJson(plan) && planBytes.equals(encode(plan)) &&
    confirmed.cohort === cohort && plan.bundleSha256 === inspected.sha256 && plan.limit === limit &&
    plan.hub === site.machine && isDigest(plan.releaseDigest) && plan.resolutions.length === 0 &&
    privateBytes(manifestPath, EVIDENCE_COMPACT_BUNDLE_LIMIT).equals(manifestBytes) && privateBytes(planPath, planLimit).equals(planBytes));
  for (const machine of checked.cohort) { await p.verifyB(machine, checked.backups[machine]); unchanged(); }
  insist(privateBytes(manifestPath, EVIDENCE_COMPACT_BUNDLE_LIMIT).equals(manifestBytes) && privateBytes(planPath, planLimit).equals(planBytes));
  syncFile(planPath);
  return { cohort, manifest: artifact(manifestName, manifestBytes), plan: artifact(planName, planBytes),
    confirm: digest(canonicalScopedJson(plan)), parts: [...supplied].sort((a, b) => order(a.machine, b.machine)).map(pin => pin.ref.artifact), release: plan.releaseDigest, limit,
    scopeSha256: binding, backups: backupDigests(checked) };
}

export function comparePlans(first: LedgerPlan, repeat: LedgerPlan, scope: PlanScope): void {
  const checked = scopeData(scope), bound = scopeHash(checked), backups = canonicalScopedJson(backupDigests(checked));
  for (const value of [first, repeat]) {
    insist(!!value && value.scopeSha256 === bound && canonicalScopedJson(value.backups) === backups &&
      value.cohort === `ledger-${checked.backups[checked.cohort[0]].a.from.run}` && isDigest(value.confirm) && isDigest(value.release) &&
      value.limit === Math.min(...checked.cohort.map(machine => checked.limits[machine].planBytes)) &&
      value.parts.length === checked.cohort.length);
    validArtifact(value.manifest); validArtifact(value.plan); value.parts.forEach(validArtifact);
    insist(value.manifest.bytes > 0 && value.manifest.bytes <= EVIDENCE_COMPACT_BUNDLE_LIMIT && value.plan.bytes > 0 &&
      value.plan.bytes <= Math.min(value.limit, ...checked.cohort.map(machine => checked.limits[machine].planBytes)) &&
      value.parts.every((part, index) => part.bytes > 0 && part.bytes <= Math.min(EVIDENCE_PART_LIMIT, checked.limits[checked.cohort[index]].partBytes)) &&
      new Set(value.parts.map(part => part.sha256)).size === value.parts.length);
  }
  const artifacts = (items: readonly Artifact[]) => items.map(item => [item.sha256, item.bytes]);
  insist(first.cohort === repeat.cohort && first.release === repeat.release && first.limit === repeat.limit && first.confirm === repeat.confirm &&
    first.manifest.sha256 === repeat.manifest.sha256 && first.manifest.bytes === repeat.manifest.bytes &&
    first.plan.sha256 === repeat.plan.sha256 && first.plan.bytes === repeat.plan.bytes &&
    canonicalScopedJson(artifacts(first.parts)) === canonicalScopedJson(artifacts(repeat.parts)));
}
