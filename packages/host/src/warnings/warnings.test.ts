import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { paths } from "@spider/db-core";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { backgroundWarning, openWarnings, registerWarningFooter, registerWarningsCommand, unseenWarnings } from "./index.js";

vi.mock("node:fs", { spy: true });

const dir = join(paths.globalRoot, "logs", "warnings");
function fixture(hasUI = true) {
  const id = randomUUID(), notify = vi.fn();
  const ctx = { hasUI, mode: hasUI ? "tui" : "print", cwd: paths.globalRoot, ui: { notify }, sessionManager: { getSessionId: () => id } } as unknown as ExtensionCommandContext;
  if (hasUI) registerWarningFooter(ctx.sessionManager, id, () => true);
  const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue({ code: 0, stdout: "", stderr: "", truncated: false, killed: false });
  const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
  const shutdown: Array<(event: { reason: string }, ctx: ExtensionCommandContext) => void> = [];
  const on = ((event: string, handler: typeof shutdown[number]) => {
    if (event === "session_shutdown") shutdown.push(handler);
    return () => {};
  }) as unknown as ExtensionAPI["on"];
  return { ctx, notify, exec, registerCommand, file: join(paths.globalRoot, "logs", "warnings", `${id}.log`), pi: { exec, registerCommand, on },
    shutdown: (reason: string) => { for (const handler of shutdown) handler({ reason }, ctx); } };
}
const globalRoot = paths.globalRoot;
afterEach(() => { paths.globalRoot = globalRoot; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

it("appends local timestamps and source tags to separate private session logs", () => {
  const a = fixture(), b = fixture();
  vi.stubEnv("TZ", "America/Los_Angeles");
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-07-04T20:01:02Z"));
  backgroundWarning(a.ctx, "Machine unavailable\nWill retry.", "herdr");
  vi.setSystemTime(new Date("2026-07-04T20:02:03Z"));
  backgroundWarning(a.ctx, "Admission declined", "roam");
  backgroundWarning(b.ctx, "Another session", "decisions");
  expect(readFileSync(a.file, "utf8")).toBe(
    "2026-07-04 13:01:02 -07:00 [herdr] Machine unavailable\n  Will retry.\n" +
    "2026-07-04 13:02:03 -07:00 [roam] Admission declined\n");
  expect(readFileSync(b.file, "utf8")).toBe("2026-07-04 13:02:03 -07:00 [decisions] Another session\n");
  expect(unseenWarnings(a.ctx.sessionManager.getSessionId())).toBe(2);
  expect(unseenWarnings(b.ctx.sessionManager.getSessionId())).toBe(1);
  if (process.platform !== "win32") {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(a.file).mode & 0o777).toBe(0o600);
  }
  expect(a.notify).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("tightens the permissions on an existing directory and log", () => {
  const root = join(paths.globalRoot, randomUUID());
  paths.globalRoot = root;
  const directory = join(root, "logs", "warnings"), f = fixture();
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o755);
  writeFileSync(f.file, "old warning\n");
  chmodSync(f.file, 0o644);
  expect(statSync(directory).mode & 0o777).toBe(0o755);
  expect(statSync(f.file).mode & 0o777).toBe(0o644);
  backgroundWarning(f.ctx, "private warning", "herdr");
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  expect(readFileSync(f.file, "utf8")).toMatch(/^old warning\n.*private warning\n$/);
});

it.each(["file in place of directory", "symlinked directory", "directory in place of log", "I/O error"])("warns inline without counting when logging fails: %s", obstruction => {
  const root = join(paths.globalRoot, randomUUID());
  paths.globalRoot = root;
  const folder = join(root, "logs", "warnings"), f = fixture();
  mkdirSync(join(root, "logs"), { recursive: true });
  if (obstruction === "file in place of directory") writeFileSync(folder, "not a directory");
  if (obstruction === "symlinked directory") symlinkSync(join(root, "logs"), folder, "dir");
  if (obstruction === "directory in place of log") mkdirSync(f.file, { recursive: true });
  if (obstruction === "I/O error") vi.spyOn(fs, "writeSync").mockImplementationOnce(() => { throw Object.assign(new Error("Disk full"), { code: "ENOSPC" }); });
  backgroundWarning(f.ctx, "Connection unavailable", "herdr");
  expect(f.notify).toHaveBeenCalledExactlyOnceWith("Connection unavailable", "warning");
  expect(unseenWarnings(f.ctx.sessionManager.getSessionId())).toBe(0);
  if (obstruction === "symlinked directory") expect(existsSync(join(root, "logs", `${f.ctx.sessionManager.getSessionId()}.log`))).toBe(false);
});

it("delivers a TUI child's warning inline", () => {
  const f = fixture();
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  backgroundWarning(f.ctx, "Child warning", "herdr");
  expect(f.notify).toHaveBeenCalledExactlyOnceWith("Child warning", "warning");
  expect(existsSync(f.file)).toBe(false);
});

it("keeps both records when two descriptors interleave appends", () => {
  const f = fixture();
  backgroundWarning(f.ctx, "Initial warning", "herdr");
  const other = openSync(f.file, "a");
  const write = writeSync;
  const contender = Buffer.from("A long record from another descriptor that must survive the shorter append intact.\n");
  try {
    vi.spyOn(fs, "writeSync").mockImplementationOnce((...args: Parameters<typeof writeSync>) => {
      writeFileSync(other, contender);
      return Reflect.apply(write, fs, args);
    });
    backgroundWarning(f.ctx, "Short", "herdr");
    expect(readFileSync(f.file, "utf8").split("\n")).toEqual([
      expect.stringContaining("Initial warning"), contender.toString().trimEnd(), expect.stringContaining("[herdr] Short"), "",
    ]);
  } finally { closeSync(other); }
});

it("rotates to a complete new log while a racing descriptor appends to the old one", () => {
  const f = fixture();
  for (let i = 0; i < 15; i++) backgroundWarning(f.ctx, `record ${i} ${"x".repeat(65_700)}`, "roam");
  const before = readFileSync(f.file, "utf8"), size = statSync(f.file).size;
  // Simulate a writer which already opened the old file and observed its EOF.
  const other = openSync(f.file, "r+");
  const write = writeSync, contender = Buffer.from("concurrent record\n");
  try {
    backgroundWarning(f.ctx, `rotation ${"y".repeat(65_700)}`, "roam");
    write(other, contender, 0, contender.length, size);
    const after = readFileSync(f.file, "utf8");
    expect(after).toContain("[roam] rotation");
    expect(after).not.toContain("\0");
    expect(Buffer.byteLength(after)).toBeLessThan(size);
    expect(readFileSync(other, "utf8") === before + contender.toString()).toBe(true);
  } finally { closeSync(other); }
});

it("drops the oldest half at a line boundary instead of growing past 1 MiB", () => {
  const f = fixture();
  for (let i = 0; i < 16; i++) backgroundWarning(f.ctx, `record ${String(i).padStart(2, "0")} ${"界".repeat(21_900)}`, "roam");
  const text = readFileSync(f.file, "utf8");
  expect(statSync(f.file).size).toBeLessThanOrEqual(1024 * 1024);
  const lines = text.trimEnd().split("\n");
  expect(lines).toHaveLength(8);
  expect(lines[0]).toMatch(/^\d{4}-.*\[roam\] record 08 界+/u);
  expect(lines.at(-1)).toMatch(/\[roam\] record 15 界+/u);
  expect(text).not.toContain("\uFFFD");
});

it("scrubs recognizable credentials before persisting a warning", () => {
  const f = fixture();
  const key = "fixture-value-not-for-the-log";
  backgroundWarning(f.ctx, `Could not connect: ${"API_KEY"}=${key}`, "roam");
  const text = readFileSync(f.file, "utf8");
  expect(text).toContain("Could not connect:");
  expect(text).not.toContain(key);
});

it("does not write a log for headless contexts or accept a path as a session ID", () => {
  const f = fixture(false), invalid = fixture();
  const id = `escape-${randomUUID()}`;
  invalid.ctx.sessionManager.getSessionId = () => `../${id}`;
  backgroundWarning(f.ctx, "No UI", "herdr");
  backgroundWarning(invalid.ctx, "Invalid session ID", "herdr");
  expect(existsSync(f.file)).toBe(false);
  expect(existsSync(join(dir, "..", `${id}.log`))).toBe(false);
});

it.each(["success", "error", "killed", "truncated", "rejected"] as const)("/warnings opens the session log and clears unseen warnings: %s", async outcome => {
  const f = fixture(), another = fixture();
  const id = f.ctx.sessionManager.getSessionId();
  backgroundWarning(f.ctx, "First warning", "herdr");
  backgroundWarning(another.ctx, "Not this session", "roam");
  if (outcome === "rejected") f.exec.mockRejectedValue(new Error("No opener"));
  else f.exec.mockResolvedValue({ code: outcome === "success" ? 0 : 1, stdout: "", stderr: "", truncated: outcome === "truncated", killed: outcome === "killed" || outcome === "truncated" });
  registerWarningsCommand(f.pi);
  expect(f.registerCommand.mock.calls[0]?.[0]).toBe("warnings");
  await f.registerCommand.mock.calls[0]![1].handler("", f.ctx);
  expect(f.exec).toHaveBeenCalledExactlyOnceWith(process.platform === "darwin" ? "open" : "xdg-open",
    process.platform === "darwin" ? ["-t", f.file] : [f.file], { cwd: dir, timeout: 5000 });
  expect(unseenWarnings(id)).toBe(0);
  expect(unseenWarnings(another.ctx.sessionManager.getSessionId())).toBe(1);
  expect(readFileSync(f.file, "utf8")).toContain("First warning");
  if (outcome === "success" || (outcome === "killed" && process.platform === "linux")) expect(f.notify).not.toHaveBeenCalled();
  else expect(f.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(f.file), "info");
});

it("clears the count only when a session shuts down for something other than reload", () => {
  const f = fixture(), another = fixture();
  const id = f.ctx.sessionManager.getSessionId();
  registerWarningsCommand(f.pi);
  backgroundWarning(f.ctx, "First warning", "herdr");
  backgroundWarning(another.ctx, "Another session", "roam");
  f.shutdown("reload");
  expect(unseenWarnings(id)).toBe(1);
  f.shutdown("new");
  expect(unseenWarnings(id)).toBe(0);
  expect(unseenWarnings(another.ctx.sessionManager.getSessionId())).toBe(1);
  expect(readFileSync(f.file, "utf8")).toContain("First warning");
});

it("does not report failure when Linux's opener stays attached until the timeout", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  try {
    const f = fixture();
    backgroundWarning(f.ctx, "First warning", "herdr");
    f.exec.mockResolvedValue({ code: 1, stdout: "", stderr: "", truncated: false, killed: true });
    await openWarnings(f.pi, f.ctx);
    expect(f.exec).toHaveBeenCalledExactlyOnceWith("xdg-open", [f.file], { cwd: dir, timeout: 5000 });
    expect(f.notify).not.toHaveBeenCalled();
    expect(unseenWarnings(f.ctx.sessionManager.getSessionId())).toBe(0);
  } finally { Object.defineProperty(process, "platform", platform); }
});

it("keeps warnings that arrive while the editor is opening unseen", async () => {
  const f = fixture();
  const id = f.ctx.sessionManager.getSessionId();
  backgroundWarning(f.ctx, "First warning", "herdr");
  f.exec.mockImplementation(async () => {
    backgroundWarning(f.ctx, "New warning", "herdr");
    return { code: 0, stdout: "", stderr: "", truncated: false, killed: false };
  });
  await openWarnings(f.pi, f.ctx);
  expect(unseenWarnings(id)).toBe(1);
});
