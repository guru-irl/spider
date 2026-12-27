import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as prefix from "../roam/scoped-prefix";

type FileIdentity = ReturnType<typeof prefix.scopedFileIdentity>;
const match = (prefix as typeof prefix & { matchingSavedFileIdentity?:
  (file: FileIdentity, saved: string, platform: string) => FileIdentity | undefined }).matchingSavedFileIdentity;
const hash = (path: string, dev: string, ino: string, birth: string | null) => createHash("sha256")
  .update(JSON.stringify(birth === null ? [path, dev, ino] : [path, dev, ino, birth])).digest("hex");
const file = (dev: bigint, path = "/fixture/store.db", ino = "97", birth: string | null = "1700000000000000012"): FileIdentity =>
  ({ path, dev: String(dev), ino, birthtimeNs: birth, instance: hash(path, String(dev), ino, birth) });
const linuxDev = (major: bigint, minor: bigint) => (minor & 0xffn) | ((major & 0xfffn) << 8n) |
  ((minor & ~0xffn) << 12n) | ((major & ~0xfffn) << 32n);

describe("saved store identity after device renumber", () => {
  it.each([
    ["darwin", (1n << 24n) + 16n, (1n << 24n) + 0n],
    ["darwin", (1n << 24n) + 16n, (1n << 24n) + 255n],
    ["linux", linuxDev(0x1234n, 301n), linuxDev(0x1234n, 0n)],
    ["linux", linuxDev(0x1234n, 301n), linuxDev(0x1234n, 255n)],
  ])("retains a saved %s identity within the allowed range", (platform, now, old) => {
    const current = file(now), previous = file(old);
    expect(match?.(current, previous.instance, platform)).toEqual(previous);
  });

  it.each([
    ["another major", file((2n << 24n) + 3n)],
    ["a minor outside the range", file((1n << 24n) + 256n)],
    ["another path", file((1n << 24n) + 3n, "/fixture/other.db")],
    ["another inode", file((1n << 24n) + 3n, "/fixture/store.db", "98")],
    ["another birth time", file((1n << 24n) + 3n, "/fixture/store.db", "97", "1700000000000000013")],
    ["a proof without birth time", file((1n << 24n) + 3n, "/fixture/store.db", "97", null)],
  ])("refuses %s", (_reason, previous) => {
    expect(match?.(file((1n << 24n) + 16n), previous.instance, "darwin")).toBeUndefined();
  });

  it("refuses a mismatch when the current file has no birth time", () => {
    expect(match?.(file((1n << 24n) + 16n, "/fixture/store.db", "97", null),
      file((1n << 24n) + 3n, "/fixture/store.db", "97", null).instance, "darwin")).toBeUndefined();
  });
});
