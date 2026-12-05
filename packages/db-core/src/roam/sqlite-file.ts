import { execFileSync } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from "node:fs";

interface FilePolicy {
  unsafe(): Error;
  singleLink?: boolean;
  canonical?: boolean;
}

function checkFile(stat: BigIntStats | undefined, policy: FilePolicy): BigIntStats {
  if (!stat?.isFile() || policy.singleLink && stat.nlink !== 1n ||
      typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) throw policy.unsafe();
  return stat;
}

function sqliteFileStat(file: string, policy: FilePolicy): BigIntStats | undefined {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    checkFile(stat, policy);
    if (policy.canonical && realpathSync(file) !== file) throw policy.unsafe();
    return stat;
  } catch (error) {
    if (["ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw policy.unsafe();
    throw error;
  }
}

const sameFile = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;
// Windows exposes the writable attribute through mode, not Unix ownership bits.
const privateMode = (stat: BigIntStats) => process.platform === "win32" ? (stat.mode & 0o200n) !== 0n : (stat.mode & 0o7777n) === 0o600n;

/** Obtain metadata for an owned regular file. Only a new inode is opened here. */
export function reserveSqliteFile(file: string, policy: FilePolicy): BigIntStats {
  const current = sqliteFileStat(file, policy);
  if (current) return current;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw policy.unsafe();
    if (code !== "EEXIST") throw error;
  }
  let created: BigIntStats | undefined;
  if (fd !== undefined) try {
    created = checkFile(fstatSync(fd, { bigint: true }), policy);
    if (process.platform !== "win32" && (created.mode & 0o7777n) !== 0o600n) fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
  const reserved = sqliteFileStat(file, policy);
  if (!reserved || created && !sameFile(created, reserved)) throw policy.unsafe();
  return reserved;
}

const repairModeProgram = `
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync } from "node:fs";
const { file, dev, ino, singleLink } = JSON.parse(readFileSync(0, "utf8"));
const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
try {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isFile() || stat.dev !== BigInt(dev) || stat.ino !== BigInt(ino) || singleLink && stat.nlink !== 1n ||
      typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) process.exitCode = 1;
  else if ((stat.mode & 0o7777n) !== 0o600n) fchmodSync(fd, 0o600);
} finally { closeSync(fd); }
`;

/** Repair the verified inode without dropping any of this process's SQLite locks. */
export function enforcePrivateSqliteMode(file: string, expected: BigIntStats, policy: FilePolicy): void {
  const current = sqliteFileStat(file, policy);
  if (!current || !sameFile(expected, current)) throw policy.unsafe();
  if (privateMode(current)) return;
  try {
    execFileSync(process.execPath, ["--input-type=module", "--eval", repairModeProgram], {
      input: JSON.stringify({ file, dev: String(current.dev), ino: String(current.ino), singleLink: policy.singleLink === true }),
      env: {}, stdio: ["pipe", "ignore", "pipe"], timeout: 5000, killSignal: "SIGKILL", maxBuffer: 4096, windowsHide: true,
    });
  } catch (cause) {
    const error = policy.unsafe();
    throw Object.assign(error, { cause });
  }
  const repaired = sqliteFileStat(file, policy);
  if (!repaired || !sameFile(expected, repaired) || !privateMode(repaired)) throw policy.unsafe();
}
