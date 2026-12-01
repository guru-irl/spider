import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { paths } from "@spider/db-core";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { backgroundWarning, openWarnings, registerWarningsCommand, unseenWarnings } from "./index.js";
const dir = join(paths.globalRoot, "logs", "warnings");
function fixture(hasUI = true) {
  const id = randomUUID(), notify = vi.fn();
  const ctx = { hasUI, ui: { notify }, sessionManager: { getSessionId: () => id } } as unknown as ExtensionCommandContext;
  const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue({ code: 0, stdout: "", stderr: "", truncated: false, killed: false });
  const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
  return { ctx, notify, exec, registerCommand, file: join(dir, `${id}.log`), pi: { exec, registerCommand } };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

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

it.each(["success", "error", "killed", "rejected"] as const)("/warnings opens the session log and clears unseen warnings: %s", async outcome => {
  const f = fixture(), another = fixture();
  const id = f.ctx.sessionManager.getSessionId();
  backgroundWarning(f.ctx, "First warning", "herdr");
  backgroundWarning(another.ctx, "Not this session", "roam");
  if (outcome === "rejected") f.exec.mockRejectedValue(new Error("No opener"));
  else f.exec.mockResolvedValue({ code: outcome === "error" ? 1 : 0, stdout: "", stderr: "", truncated: false, killed: outcome === "killed" });
  registerWarningsCommand(f.pi);
  expect(f.registerCommand.mock.calls[0]?.[0]).toBe("warnings");
  await f.registerCommand.mock.calls[0]![1].handler("", f.ctx);
  expect(f.exec).toHaveBeenCalledExactlyOnceWith(process.platform === "darwin" ? "open" : "xdg-open",
    process.platform === "darwin" ? ["-t", f.file] : [f.file], { cwd: dir, timeout: 5000 });
  expect(unseenWarnings(id)).toBe(0);
  expect(unseenWarnings(another.ctx.sessionManager.getSessionId())).toBe(1);
  expect(readFileSync(f.file, "utf8")).toContain("First warning");
  if (outcome === "success") expect(f.notify).not.toHaveBeenCalled();
  else expect(f.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(f.file), "info");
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
