import { fork } from "node:child_process";
import { on } from "node:events";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

const shared = ["1073741826", "1073742335"] as const;
const dms = ["128", "128"] as const;
const fakeIdentity = { ino: 42n, dev: 0x1000_0010_100en };

it.each(["wrong device", "undecodable device"])("reports %s in a /proc/locks row as unchecked", scenario => {
  const device = scenario === "wrong device" ? "1010:10f" : "not-hex:10e";
  const row = `1: POSIX ADVISORY READ 17 ${device}:42 1073741826 1073742335\n`;
  expect(lockState(row, 17, fakeIdentity, shared)).toBe("unchecked");
});

it("decodes high device bits in a /proc/locks row", () => {
  const row = "1: POSIX ADVISORY READ 17 1010:10e:42 128 128\n";
  expect(lockState(row, 17, fakeIdentity, dms)).toBe("held");
  expect(lockState(row, 18, fakeIdentity, dms)).toBe("missing");
});

describe.skipIf(process.platform !== "linux")("Linux kernel SQLite locks", () => {
  it("observes lock loss after the second SQLite image closes", async () => {
    await verifyLocks(2, ["missing", "missing"]);
  });

  it("retains both locks with one SQLite image", async () => {
    await verifyLocks(1, ["held", "held"]);
  });
});


type FileIdentity = { ino: bigint; dev: bigint };
type LockState = "held" | "missing" | "unchecked";

function lockState(locks: string | undefined, pid: number, identity: FileIdentity, [start, end]: readonly [string, string]): LockState {
  if (locks === undefined || (locks !== "" && !locks.endsWith("\n"))) return "unchecked";
  const { dev, ino } = identity;
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  let held = false;
  for (const line of locks.split("\n")) {
    const [, type, advisory, mode, owner, file, from, to] = line.trim().split(/\s+/);
    if (type !== "POSIX" || advisory !== "ADVISORY" || mode !== "READ" || owner !== String(pid)) continue;
    // An undecodable row for this owner cannot prove absence. The inode is decimal.
    const identityRow = /^([^:]+):([^:]+):([0-9]+)$/.exec(file ?? "");
    if (!identityRow || from === undefined || to === undefined) return "unchecked";
    if (BigInt(identityRow[3]) !== ino) continue;
    if (!identityRow.slice(1, 3).every(part => /^[0-9a-f]+$/i.test(part))) return "unchecked";
    if (BigInt("0x" + identityRow[1]) !== major || BigInt("0x" + identityRow[2]) !== minor) return "unchecked";
    if (from === start && to === end) held = true;
  }
  return held ? "held" : "missing";
}

function readText(file: string): string | undefined {
  try { return readFileSync(file, "utf8"); } catch { return undefined; }
}

function mappedAddonCount(pid: number): number {
  const maps = readFileSync(`/proc/${pid}/maps`, "utf8");
  const images = [...maps.matchAll(/^[0-9a-f]+-[0-9a-f]+ [rwxps-]{4} [0-9a-f]+ ([0-9a-f]+:[0-9a-f]+) +([0-9]+) +[^\n]+\/better_sqlite3\.node$/gm)];
  return new Set(images.map(([, device, inode]) => `${device}:${inode}`)).size;
}

const require = createRequire(import.meta.url);

function copyWrapper(root: string, name: string): string {
  const installed = dirname(require.resolve("better-sqlite3/package.json"));
  const addon = "build/Release/better_sqlite3.node";
  const target = join(root, name, "better-sqlite3");
  mkdirSync(join(target, "build/Release"), { recursive: true });
  copyFileSync(join(installed, "package.json"), join(target, "package.json"));
  cpSync(join(installed, "lib"), join(target, "lib"), { recursive: true });
  copyFileSync(join(installed, addon), join(target, addon));
  return target;
}

async function verifyLocks(images: 1 | 2, afterClose: [LockState, LockState]) {
  const root = mkdtempSync(join(tmpdir(), "sqlite-locks-"));
  let stopWriter: (() => Promise<unknown>) | undefined;
  onTestFinished(async () => {
    try { await stopWriter?.(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = join(root, "store.db");
  const first = copyWrapper(root, "first");
  const second = images === 2 ? copyWrapper(root, "second") : first;
  // The writer is the sole SQLite user. This process only reads kernel evidence.
  // The wrappers still resolve their installed, pure JavaScript bindings helper.
  const modulePath = dirname(dirname(require.resolve("bindings/package.json")));
  const child = fork(new URL("./fixtures/sqlite-addon-lock-probe.cjs", import.meta.url), [db, first, second], {
    cwd: root, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { HOME: root, NODE_PATH: modulePath },
  });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  stopWriter = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    return closed;
  };
  const messages = on(child, "message", { close: ["disconnect"] });
  const receive = async (phase: string) => {
    const message = await messages.next();
    expect(message.done ?? false).toBe(false);
    // The event's second argument is an optional sendHandle, not part of the payload.
    expect(message.value?.[0]).toEqual({ phase, pid: child.pid, firstOpen: true });
  };
  try {
    await receive("baseline");
    const pid = child.pid!;
    const files = [db, `${db}-shm`] as const;
    const initial = files.map(file => {
      const { dev, ino } = statSync(file, { bigint: true });
      return { dev, ino };
    });
    const locks = () => {
      const inventory = readText("/proc/locks");
      return files.map((file, index) => {
        const { dev, ino } = statSync(file, { bigint: true });
        expect({ dev, ino }).toEqual(initial[index]);
        return lockState(inventory, pid, initial[index], index === 0 ? shared : dms);
      });
    };
    expect(locks()).toEqual(["held", "held"]);
    child.send({ ack: "baseline" });
    await receive("both-open");
    expect(mappedAddonCount(pid)).toBe(images);
    expect(locks()).toEqual(["held", "held"]);
    child.send({ ack: "both-open" });
    await receive("second-closed");
    expect(locks()).toEqual(afterClose);
    child.send({ ack: "second-closed" });
    expect(await closed).toBe(0);
  } finally {
    await messages.return?.();
  }
}
