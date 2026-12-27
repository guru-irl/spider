import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { assertParkedGeneration } from "../relocate/prepared-transcript";

it("refuses an old transcript generation after a renumber without saved birth time", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "renumber-transcript-"))), path = join(root, "session.jsonl");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path, "original transcript\n");
  const stat = statSync(path, { bigint: true });
  const major = process.platform === "darwin" ? stat.dev & ~0xffffffn : stat.dev & 0xfffff000000fff00n;
  const old = major | ((stat.dev & 0xffn) ^ 1n);
  const generation = (dev: bigint) => createHash("sha256").update([dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")).digest("hex");
  const base = { generation: generation(stat.dev) } as Parameters<typeof assertParkedGeneration>[1];
  expect(() => assertParkedGeneration(path, base)).not.toThrow();
  expect(() => assertParkedGeneration(path, { ...base, generation: generation(old) })).toThrow();
  appendFileSync(path, "changed\n");
  expect(() => assertParkedGeneration(path, base)).toThrow();
});
