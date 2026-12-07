import { fork, type ForkOptions } from "node:child_process";
import { on } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { expect } from "vitest";

export const shared = ["1073741826", "1073742335"] as const;
export const dms = ["128", "128"] as const;
type FileIdentity = { ino: bigint; dev: bigint };
export type LockState = "held" | "missing" | "unchecked";

function device(dev: bigint) {
  return [((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n), (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n)];
}

export function lockState(locks: string | undefined, pid: number, { dev, ino }: FileIdentity, [start, end]: readonly [string, string]): LockState {
  if (locks === undefined || (locks !== "" && !locks.endsWith("\n"))) return "unchecked";
  const [major, minor] = device(dev);
  let held = false;
  for (const line of locks.split("\n")) {
    const [, type, advisory, mode, owner, file, from, to] = line.trim().split(/\s+/);
    if (type !== "POSIX" || advisory !== "ADVISORY" || mode !== "READ" || owner !== String(pid)) continue;
    // An undecodable row for this owner cannot prove absence. The inode is decimal.
    const row = /^([^:]+):([^:]+):([0-9]+)$/.exec(file ?? "");
    if (!row || from === undefined || to === undefined) return "unchecked";
    if (BigInt(row[3]) !== ino) continue;
    if (!row.slice(1, 3).every(part => /^[0-9a-f]+$/i.test(part))) return "unchecked";
    if (BigInt("0x" + row[1]) !== major || BigInt("0x" + row[2]) !== minor) return "unchecked";
    if (from === start && to === end) held = true;
  }
  return held ? "held" : "missing";
}

export function fileIdentity(file: string): FileIdentity {
  const { dev, ino } = statSync(file, { bigint: true });
  return { dev, ino };
}

export function imageIdentity({ dev, ino }: FileIdentity): string {
  return [...device(dev), ino].join(":");
}

type SqliteObservation = { files: FileIdentity[]; images: string[]; locks: LockState[] };

export function observeSqlite(pid: number, db: string): SqliteObservation {
  const maps = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(`/proc/${pid}/maps`));
  if (!maps.endsWith("\n")) throw new Error("Incomplete writer maps");
  const images = new Set<string>();
  for (const line of maps.slice(0, -1).split("\n")) {
    const row = /^[0-9a-f]+-[0-9a-f]+ [r-][w-][x-][ps] [0-9a-f]+ ([0-9a-f]+):([0-9a-f]+) +([0-9]+) *(.*)$/.exec(line);
    if (!row) throw new Error("Undecodable writer maps");
    if (/\/better_sqlite3\.node(?: \(deleted\))?$/.test(row[4])) {
      images.add([BigInt(`0x${row[1]}`), BigInt(`0x${row[2]}`), BigInt(row[3])].join(":"));
    }
  }
  const files = [db, `${db}-wal`, `${db}-shm`].map(fileIdentity);
  const locks = readFileSync("/proc/locks", "utf8");
  return { files, images: [...images].sort(), locks: [lockState(locks, pid, files[0], shared), lockState(locks, pid, files[2], dms)] };
}

interface WriterProbe {
  pid: number;
  closed: Promise<number | null>;
  stop(): Promise<void>;
  receive(phase: string, evidence?: Record<string, unknown>): Promise<void>;
  ack(phase: string): void;
}

export function startWriter(script: URL, args: string[], options: ForkOptions): WriterProbe {
  const child = fork(script, args, { ...options, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  const messages = on(child, "message", { close: ["disconnect"] });
  return {
    pid: child.pid!,
    closed,
    async stop() {
      // Terminate only this case's own child, then let the observer stop.
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      await messages.return?.();
    },
    async receive(phase: string, evidence: Record<string, unknown> = { firstOpen: true }) {
      const message = await messages.next();
      if (message.done) throw new Error(`Writer disconnected before ${phase} (exit ${await closed})`);
      // The second argument is an optional send handle, not part of the payload.
      expect(message.value[0]).toEqual({ phase, pid: child.pid, ...evidence });
    },
    ack(phase: string) { child.send({ ack: phase }); },
  };
}
