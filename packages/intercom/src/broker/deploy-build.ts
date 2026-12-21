import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type LoadedBroker = { version: 1; pid: number; birth: string; boot: string; sha256: string };
export async function startWithBrokerBuild(directory: string, sha256: string | null, identity: () => Promise<{pid: number; birth: string; boot: string}>, start: () => void): Promise<void> {
  try {
    if (sha256) publishBrokerBuild(directory, { version: 1, ...await identity(), sha256 });
  } catch {
    // Missing evidence leaves adoption unproved without disabling ordinary intercom.
  }
  start();
}

/** Read the entry once at startup, not the current file at adoption time. */
export function captureBrokerBundle(file: string): string | null {
  try {
    if (!isAbsolute(file) || resolve(file) !== file || realpathSync(file) !== file) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > 64n * 1024n * 1024n ||
          (before.mode & 0o022n) !== 0n || (before.uid !== 0n && before.uid !== BigInt(process.getuid?.() ?? -1))) return null;
      const bytes = readFileSync(fd), after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
      if (before.size !== BigInt(bytes.length) || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs || before.dev !== named.dev || before.ino !== named.ino || named.nlink !== 1n || realpathSync(file) !== file) return null;
      return createHash("sha256").update(bytes).digest("hex");
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** Publish a private process-bound snapshot; a failed write cannot attest adoption. */
export function publishBrokerBuild(directory: string, build: LoadedBroker): void {
  const validText = (value: string) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
  if (!isAbsolute(directory) || resolve(directory) !== directory || realpathSync(directory) !== directory ||
      build.version !== 1 || !Number.isSafeInteger(build.pid) || build.pid <= 0 || !validText(build.birth) || !validText(build.boot) || !/^[a-f0-9]{64}$/.test(build.sha256)) throw Error("broker-build-invalid");
  const before = lstatSync(directory);
  if (!before.isDirectory() || before.uid !== process.getuid?.() || (before.mode & 0o7777) !== 0o700) throw Error("broker-build-invalid");
  const path = join(directory, "broker-build.json"), temporary = join(directory, `.broker-build-${randomBytes(16).toString("hex")}`);
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old && (!old.isFile() || old.nlink !== 1 || old.uid !== process.getuid?.() || (old.mode & 0o7777) !== 0o600)) throw Error("broker-build-invalid");
  const bytes = Buffer.from(JSON.stringify(build));
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    const after = lstatSync(directory);
    if (after.dev !== before.dev || after.ino !== before.ino || realpathSync(directory) !== directory) throw Error("broker-build-invalid");
    renameSync(temporary, path);
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(file), named = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600 ||
          info.dev !== named.dev || info.ino !== named.ino || !readFileSync(file).equals(bytes)) throw Error("broker-build-invalid");
    } finally { closeSync(file); }
    const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
