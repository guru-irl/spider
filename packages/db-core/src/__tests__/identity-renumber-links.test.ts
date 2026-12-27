import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "../db";
import { migrate } from "../migrate";
import { canonicalScopedJson, readScopedStoreIdentity, scopedFileIdentity } from "../roam/scoped-prefix";
import { linkVerifiedStore, verifyAssociatedFolder, verifyStoreLink, type FolderAssociation } from "../roam/store-links";
import { repoKey, storeFixture, worktreeKey } from "./fixtures/store-links";

it("reopens a Linux linked store after a same-major device renumber only with its file proof", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "renumber-link-")), global = openDb(join(root, "global.db"));
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  onTestFinished(() => { Object.defineProperty(process, "platform", descriptor); global.close(); rmSync(root, { recursive: true, force: true }); });
  const machine = "11111111-1111-4111-8111-111111111111";
  migrate(global, "global", { machineId: machine, globalRoot: root });
  const link = storeFixture(global, repoKey);
  linkVerifiedStore(global, link);
  const physical = scopedFileIdentity(link.file), currentDev = statSync(link.file, { bigint: true }).dev;
  const major = currentDev & 0xfffff000000fff00n, candidate = major | 1n;
  const oldDev = String(candidate === currentDev ? major | 2n : candidate);
  expect(physical.birthtimeNs).not.toBeNull();
  const target = openDb(link.file, { fileMustExist: true });
  const proof = JSON.parse(target.prepare('SELECT proof FROM roam_ledger_upgrade WHERE k=?').pluck().get('["store"]') as string);
  const hash = (birth: string | null) => createHash("sha256").update(JSON.stringify(birth === null
    ? [physical.path, oldDev, physical.ino] : [physical.path, oldDev, physical.ino, birth])).digest("hex");
  try { target.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson({ ...proof, instance: hash(physical.birthtimeNs) }), '["store"]'); }
  finally { target.close(); }
  global.prepare("UPDATE roam_store_links SET dev=? WHERE store_key=?").run(oldDev, repoKey);
  Object.defineProperty(process, "platform", { ...descriptor, value: "linux" });
  const folderStat = statSync(root, { bigint: true });
  const folderMajor = folderStat.dev & 0xfffff000000fff00n, folderCandidate = folderMajor | 1n;
  const folderDev = String(folderCandidate === folderStat.dev ? folderMajor | 2n : folderCandidate);
  const folder: FolderAssociation = { path: root, dev: folderDev, ino: String(folderStat.ino), worktreeKey, repoKey };
  expect(() => verifyAssociatedFolder(folder)).not.toThrow();
  expect(() => verifyAssociatedFolder({ ...folder, ino: String(folderStat.ino + 1n) })).toThrow();
  expect(() => verifyStoreLink(global, repoKey)).not.toThrow();
  expect(() => linkVerifiedStore(global, link)).not.toThrow();
  const damaged = openDb(link.file, { fileMustExist: true });
  try { damaged.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson({ ...proof, instance: hash(null) }), '["store"]'); }
  finally { damaged.close(); }
  expect(() => verifyStoreLink(global, repoKey)).toThrow();
  const malformed = openDb(link.file, { fileMustExist: true });
  try {
    malformed.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?').run(canonicalScopedJson({ ...proof, kind: "invalid", instance: hash(physical.birthtimeNs) }), '["store"]');
    expect(() => readScopedStoreIdentity(malformed)).toThrow();
  } finally { malformed.close(); }
  expect(() => verifyStoreLink(global, repoKey)).toThrow();
  const inconsistent = openDb(link.file, { fileMustExist: true });
  try {
    const update = (value: unknown) => inconsistent.prepare('UPDATE roam_ledger_upgrade SET proof=? WHERE k=?')
      .run(canonicalScopedJson(value), '["store"]');
    update(proof);
    expect(() => verifyStoreLink(global, repoKey)).toThrow();
    update({ ...proof, instance: hash(physical.birthtimeNs), machine: "peer.example.invalid" });
    expect(() => verifyStoreLink(global, repoKey)).toThrow();
    update({ ...proof, instance: hash(physical.birthtimeNs), stream: "22222222-2222-4222-8222-222222222222" });
    expect(() => verifyStoreLink(global, repoKey)).toThrow();
  } finally { inconsistent.close(); }
});
