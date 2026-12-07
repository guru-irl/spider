import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { dms, fileIdentity, imageIdentity, lockState, observeSqlite, shared, startWriter, type LockState } from "./fixtures/sqlite-lock-observer";
import { stageSqliteWrapper } from "./fixtures/sqlite-test-package";

const require = createRequire(import.meta.url);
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


async function verifyLocks(imageCount: 1 | 2, afterClose: [LockState, LockState]) {
  const root = mkdtempSync(join(tmpdir(), "sqlite-locks-"));
  let child: ReturnType<typeof startWriter> | undefined;
  onTestFinished(async () => {
    try { await child?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = join(root, "store.db");
  const first = join(root, "first", "better-sqlite3");
  const second = imageCount === 2 ? join(root, "second", "better-sqlite3") : first;
  const firstImage = imageIdentity(fileIdentity(stageSqliteWrapper(first)));
  const bothImages = imageCount === 2 ? [firstImage, imageIdentity(fileIdentity(stageSqliteWrapper(second)))].sort() : [firstImage];
  // The writer is the sole SQLite user. This process only reads kernel evidence.
  const modulePath = dirname(dirname(require.resolve("bindings/package.json")));
  child = startWriter(new URL("./fixtures/sqlite-addon-lock-probe.cjs", import.meta.url), [db, first, second], {
    cwd: root, env: { HOME: root, NODE_PATH: modulePath },
  });
  await child.receive("baseline");
  const initial = observeSqlite(child.pid, db);
  expect(initial.images).toEqual([firstImage]);
  expect(initial.locks).toEqual(["held", "held"]);
  child.ack("baseline");
  await child.receive("both-open");
  expect(observeSqlite(child.pid, db)).toEqual({ files: initial.files, images: bothImages, locks: ["held", "held"] });
  child.ack("both-open");
  await child.receive("second-closed");
  expect(observeSqlite(child.pid, db)).toEqual({ files: initial.files, images: bothImages, locks: afterClose });
  child.ack("second-closed");
  expect(await child.closed).toBe(0);
}
