import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, symlinkSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { persistReviewError } from "../review-diagnostics";
let root: string;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

it.each(["directory", "file", "hard link"])("skips a diagnostics %s link", kind => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "review-log-"));
  execFileSync("git", ["init", "-q", root]);
  const dir = join(root, ".spider", "logs");
  const targetDir = join(root, "fixture-target");
  const file = join(targetDir, "reviewer-errors.jsonl");
  mkdirSync(targetDir);
  mkdirSync(join(root, ".spider"));
  writeFileSync(file, "original\n");
  chmodSync(file, 0o644);
  const fileMode = statSync(file).mode;
  const dirMode = statSync(targetDir).mode;
  if (kind === "directory") symlinkSync(targetDir, dir, "dir");
  else {
    mkdirSync(dir);
    const destination = join(dir, "reviewer-errors.jsonl");
    if (kind === "hard link") linkSync(file, destination);
    else symlinkSync(file, destination, "file");
  }
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  expect(() => persistReviewError(root, "skill", "fixture warning", "fixture reply")).not.toThrow();
  expect.soft(readFileSync(file, "utf8")).toBe("original\n");
  expect.soft(statSync(file).mode).toBe(fileMode);
  expect.soft(statSync(targetDir).mode).toBe(dirMode);
  expect.soft(readdirSync(targetDir)).toEqual(["reviewer-errors.jsonl"]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("reviewer-errors.jsonl"));
});
it("rotates diagnostics at 1 MiB and redacts provider error text", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true }); root = mkdtempSync(join(scratch, "review-log-")); execFileSync("git", ["init", "-q", root]);
  const dir = join(root, ".spider", "logs"); mkdirSync(dir, { recursive: true });
  const file = join(dir, "reviewer-errors.jsonl"); writeFileSync(file, "x".repeat(1024*1024));
  persistReviewError(root, "skill", "api_key=SECRET password=HIDDEN Bearer AUTH", "raw reply");
  expect(statSync(file).size).toBeLessThanOrEqual(1024*1024);
  const record = JSON.parse(readFileSync(file, "utf8"));
  expect(record.error).not.toMatch(/SECRET|HIDDEN|AUTH/); expect(record.error).toContain("redacted"); expect(record.rawReply).toBe("raw reply");
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
