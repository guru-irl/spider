import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { assertParkedGeneration } from "../relocate/prepared-transcript";

it("accepts an old parked transcript generation after its device is renumbered", () => {
  const root = mkdtempSync(join(tmpdir(), "renumber-transcript-")), path = join(root, "session.jsonl");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path, "original transcript\n");
  const stat = statSync(path, { bigint: true });
  const major = process.platform === "darwin" ? stat.dev & ~0xffffffn : stat.dev & 0xfffff000000fff00n;
  const old = major | ((stat.dev & 0xffn) ^ 1n);
  const generation = createHash("sha256").update([old, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")).digest("hex");
  const base = { generation } as Parameters<typeof assertParkedGeneration>[1];
  expect(() => assertParkedGeneration(path, base)).not.toThrow();
  appendFileSync(path, "changed\n");
  expect(() => assertParkedGeneration(path, base)).toThrow();
});
