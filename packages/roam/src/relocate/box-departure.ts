// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statfsSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { privateDirectory } from "../staging";
import type { DeparturePriorityIssue } from "./box-departure-priority";
import { MoveRefusal } from "./logical-path";
import { departureInstallLock } from "./move-policy";

export function assertBoxDepartureSpace(root: string, bytes = 0n): void {
  try {
    const fs = statfsSync(root, { bigint: true });
    if (fs.bavail * fs.bsize >= 2n * 1024n ** 3n + bytes) return;
  } catch { /* Treat unavailable capacity as unproved. */ }
  throw new MoveRefusal("source-space-low", bytes > 0n
    ? "The box needs enough free space for the bulk export above its 2 GiB roaming floor."
    : "Leaving the box requires at least 2 GiB free on the filesystem that holds its roaming root.");
}

function installLockHeld(file: string): boolean {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st?.isFile() || st.uid !== BigInt(process.getuid!()) || realpathSync(file) !== file) return false;
  // Decode Linux dev_t as major/minor, as shown in /proc/locks. Ignore queued waiters ("->").
  const major = ((st.dev >> 8n) & 0xfffn) | ((st.dev >> 32n) & ~0xfffn);
  const minor = (st.dev & 0xffn) | ((st.dev >> 12n) & ~0xffn);
  return readFileSync("/proc/locks", "utf8").split("\n").some(line => {
    const lock = /^\d+:\s+FLOCK\s+\S+\s+(?:READ|WRITE)\s+\d+\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/i.exec(line);
    return lock && BigInt(`0x${lock[1]}`) === major && BigInt(`0x${lock[2]}`) === minor && BigInt(lock[3]) === st.ino;
  });
}

/** An owner notification, not admission. Never acquire or wait for the install lock. */
export function noteBoxDeparture(root: string, sessionId: string, moveId: string, priorityIssue?: DeparturePriorityIssue): void {
  try {
    const configured = process.platform === "linux" ? departureInstallLock(root, homedir()) : undefined;
    const lockPath = configured && installLockHeld(configured) ? configured : undefined;
    if (!lockPath && !priorityIssue) return;
    const directory = join(root, "roam");
    privateDirectory(directory);
    const file = join(directory, "leave-events.log");
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error("Unsafe departure log");
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid!() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600)
        throw new Error("Unsafe departure log");
      const event = lockPath ? "install-lock-held" : "priority-degraded";
      const record = JSON.stringify({ at: new Date().toISOString(), sessionId, moveId, event, lockPath, priorityIssue }) + "\n";
      if (writeSync(fd, record) !== Buffer.byteLength(record)) throw new Error("Incomplete departure log record");
    } finally { closeSync(fd); }
  } catch {
    // A bad log path or unavailable procfs must not trap a session on the box.
    console.error("Roam could not record the box departure diagnostic.");
  }
}
