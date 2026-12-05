import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { FILE_IDENTITY, OBJECT_NAME, openCheckedPublishDir, type CheckedDirectory, type PublishBinding } from "./checked-writer.js";

export const SHA256_HEX: RegExp = /^[a-f0-9]{64}(?![\s\S])/;
const SCOPE_ID = /^[a-zA-Z0-9._:-]{1,128}(?![\s\S])/;
const MAX_RECORD_BYTES = 4096;

/** Admission, placement and route authority stay with the caller. */
export interface ObjectScope {
  readonly kind: "move" | "prepared";
  readonly operation: string;
  readonly source: string;
  readonly destination: string;
  readonly enrollment: string;
  readonly artifactDigest: string;
  readonly generation: number;
}

export function canonicalScope(scope: ObjectScope): ObjectScope {
  const { kind, operation, source, destination, enrollment, artifactDigest, generation } = scope;
  if ((kind !== "move" && kind !== "prepared") ||
      ![operation, source, destination, enrollment].every(value => typeof value === "string" && SCOPE_ID.test(value)) ||
      typeof artifactDigest !== "string" || !SHA256_HEX.test(artifactDigest) ||
      !Number.isSafeInteger(generation) || generation < 1) throw new Error("Invalid synced-folder scope");
  return { kind, operation, source, destination, enrollment, artifactDigest, generation };
}

type Creation = { state: "reserved" } | { state: "created" | "published"; fileIdentity: string };
export type ObjectEntry = Readonly<{
  relativePath: string;
  tempName: string;
  directoryIdentity: string;
  rootIdentity: string;
  scope: ObjectScope;
  cleanup: "pending" | "unconfirmed";
} & Creation>;

export function requirePrivateDirectory(directory: string): void {
  if (!isAbsolute(directory)) throw new Error("Private synced-folder storage unavailable");
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Private synced-folder storage unavailable");
  }
}

const validIdentity = (identity: unknown): identity is string => typeof identity === "string" && FILE_IDENTITY.test(identity);
const tempName = (relativePath: string) => `.${relativePath}.tmp`;

/** Single local owner, in a private directory outside the synced tree. */
export class ObjectLedger {
  constructor(readonly directory: string) { requirePrivateDirectory(directory); }

  reserve(relativePath: string, directory: Pick<CheckedDirectory, "identity" | "rootIdentity">, scope: ObjectScope): ObjectEntry {
    if (!OBJECT_NAME.test(relativePath) || !validIdentity(directory.identity) || !validIdentity(directory.rootIdentity)) {
      throw new Error("Invalid ledger reservation");
    }
    const entry: ObjectEntry = { relativePath, tempName: tempName(relativePath), directoryIdentity: directory.identity, rootIdentity: directory.rootIdentity,
      scope: canonicalScope(scope), cleanup: "pending", state: "reserved" };
    this.#save(entry, true);
    return entry;
  }

  recordCreated(entry: ObjectEntry, fileIdentity: string): ObjectEntry {
    const current = this.read(entry.relativePath);
    if (current.state !== "reserved" || current.cleanup !== "pending" || !validIdentity(fileIdentity)) {
      throw new Error("Invalid ledger creation proof");
    }
    const updated = { ...current, state: "created" as const, fileIdentity };
    this.#save(updated);
    return updated;
  }

  recordPublished(entry: ObjectEntry): ObjectEntry {
    const current = this.read(entry.relativePath);
    if (current.state !== "created" || current.cleanup !== "pending") throw new Error("Invalid ledger publication proof");
    const updated = { ...current, state: "published" as const };
    this.#save(updated);
    return updated;
  }

  pending(): ObjectEntry[] {
    // Only the private ledger is enumerated. Unknown files never authorize cleanup.
    return readdirSync(this.directory).flatMap(name => {
      const object = name.endsWith(".json") ? name.slice(0, -5) : "";
      return OBJECT_NAME.test(object) ? [this.read(object)] : [];
    });
  }

  read(relativePath: string): ObjectEntry {
    const file = openSync(this.#path(relativePath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0 || stat.size > MAX_RECORD_BYTES) {
        throw new Error("Invalid synced-folder ledger record");
      }
      const data = Buffer.alloc(MAX_RECORD_BYTES + 1);
      let count = 0;
      for (;;) {
        const n = readSync(file, data, count, data.length - count, null);
        if (n === 0) break;
        count += n;
        if (count > MAX_RECORD_BYTES) throw new Error("Invalid synced-folder ledger record");
      }
      const raw = JSON.parse(data.toString("utf8", 0, count)) as ObjectEntry;
      if (raw.relativePath !== relativePath || raw.tempName !== tempName(relativePath) ||
          !validIdentity(raw.directoryIdentity) || !validIdentity(raw.rootIdentity) || (raw.cleanup !== "pending" && raw.cleanup !== "unconfirmed")) {
        throw new Error("Invalid synced-folder ledger record");
      }
      const base = { relativePath, tempName: raw.tempName, directoryIdentity: raw.directoryIdentity, rootIdentity: raw.rootIdentity,
        scope: canonicalScope(raw.scope), cleanup: raw.cleanup };
      if (raw.state === "reserved") return { ...base, state: raw.state };
      if ((raw.state === "created" || raw.state === "published") && validIdentity(raw.fileIdentity)) {
        return { ...base, state: raw.state, fileIdentity: raw.fileIdentity };
      }
      throw new Error("Invalid synced-folder ledger record");
    } finally { closeSync(file); }
  }

  markUnconfirmed(relativePath: string): void {
    const current = this.read(relativePath);
    if (current.cleanup !== "unconfirmed") this.#save({ ...current, cleanup: "unconfirmed" });
  }

  forgetRetired(relativePath: string): void {
    unlinkSync(this.#path(relativePath));
    this.#sync();
  }

  #path(relativePath: string): string {
    if (!OBJECT_NAME.test(relativePath)) throw new Error("Invalid ledger object name");
    return join(this.directory, `${relativePath}.json`);
  }

  #sync(): void {
    const fd = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
  }

  #save(entry: ObjectEntry, exclusive = false): void {
    const path = this.#path(entry.relativePath);
    const temp = join(this.directory, `.write-${randomBytes(16).toString("hex")}`);
    const file = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(file, JSON.stringify(entry) + "\n");
        fsyncSync(file);
      } finally { closeSync(file); }
      if (exclusive) {
        linkSync(temp, path);
        unlinkSync(temp);
      } else renameSync(temp, path);
      this.#sync();
    } finally {
      try { unlinkSync(temp); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}

/** Call only after a receipt or a proved fence, or on restart after old writers are gone. */
export function retireObject(ledger: ObjectLedger, root: PublishBinding, entry: ObjectEntry): "retired" | "unconfirmed" {
  const record = ledger.read(entry.relativePath);
  let dir: CheckedDirectory | undefined;
  try {
    dir = openCheckedPublishDir(root);
    if (dir.rootIdentity === record.rootIdentity && dir.identity === record.directoryIdentity) {
      const expected = record.state === "reserved" ? undefined : record.fileIdentity;
      const remove = (name: string) => {
        try { return dir!.retireName(name, expected); }
        catch { return false; }
      };
      const temporary = remove(record.tempName);
      const final = remove(record.relativePath);
      dir.sync();
      dir.assertCurrent();
      if (temporary && final) {
        ledger.forgetRetired(record.relativePath);
        return "retired";
      }
    }
  } catch {
    // A changed/missing mapping or failed sync is not a deletion receipt.
  } finally { dir?.close(); }
  try { ledger.markUnconfirmed(record.relativePath); }
  catch { /* Do not confirm cleanup when private storage cannot record it. */ }
  return "unconfirmed";
}
