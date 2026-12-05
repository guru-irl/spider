import { expect, it, onTestFinished } from "vitest";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { getProvisionRemoteScript } from "../provision-remote-script";

const piLockfile = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("proper-lockfile") as {
  lockSync(file: string, options: { realpath: boolean }): () => void;
};

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("roam-look")), "look-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), agentDir = join(home, "agent"), globalRoot = join(home, "global"), npmPrefix = join(home, "prefix");
  mkdirSync(join(globalRoot, "roam"), { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const machineId = "00000000-0000-4000-8000-000000000002";
  writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const settings = join(agentDir, "settings.json"), config = join(globalRoot, "config.json"), themes = join(agentDir, "themes");
  const theme = join(themes, "sample.json");
  function install(look: unknown, operationId = "look-1", action = "install-look") {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", getProvisionRemoteScript()], {
      input: JSON.stringify({ action, operationId, machineId, home, agentDir, globalRoot, npmPrefix,
        maximum: 1024 * 1024, chunkBytes: 64 * 1024, look }),
      cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 5000,
    });
    expect(child.status, child.stderr || String(child.error ?? "")).toBe(0);
    return JSON.parse(child.stdout) as { value?: boolean | { changed: number }; error?: string };
  }
  return { root, home, agentDir, globalRoot, settings, config, themes, theme, install };
}
const mode = (file: string) => lstatSync(file).mode & 0o7777;
const json = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const file = '{"name":"sample", "colors":{}}\n';

it("merges only the look and writes private files and folders", () => {
  const f = fixture();
  mkdirSync(f.agentDir, { mode: 0o755 }); chmodSync(f.globalRoot, 0o755);
  mkdirSync(f.themes, { mode: 0o755 });
  writeFileSync(f.settings, '{"theme":"old","packages":["package.invalid"],"defaultModel":"local"}', { mode: 0o644 });
  writeFileSync(f.config, '{"ui.icons":"old","ui.local":false,"private":{"value":9007199254740993}}', { mode: 0o644 });
  const oldSettingsInode = lstatSync(f.settings).ino;
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ value: true });
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ value: true });
  expect(f.install({ kind: "ui", values: { "ui.icons": "nerd", "ui.spiderGlyphs": true } })).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "sample", packages: ["package.invalid"], defaultModel: "local" });
  expect(json(f.config)).toMatchObject({ "ui.icons": "nerd", "ui.spiderGlyphs": true, "ui.local": false });
  expect(readFileSync(f.config, "utf8")).toContain('"value": 9007199254740993');
  expect(readFileSync(f.theme, "utf8")).toBe(file);
  expect(lstatSync(f.settings).ino).not.toBe(oldSettingsInode);
  for (const path of [f.settings, f.theme, f.config]) expect(mode(path)).toBe(0o600);
  for (const path of [f.agentDir, f.themes, f.globalRoot]) expect(mode(path)).toBe(0o700);
  expect(f.install(undefined, "look-1", "permission-summary")).toMatchObject({ value: { changed: 3 } });
  if (process.getuid) for (const path of [f.agentDir, f.themes, f.globalRoot, f.settings, f.theme, f.config]) {
    expect(lstatSync(path).uid).toBe(process.getuid());
  }
  expect(readdirSync(f.agentDir).sort()).toEqual(["settings.json", "themes"]);
  expect(readdirSync(f.themes)).toEqual(["sample.json"]);
  expect(readdirSync(f.globalRoot).sort()).toEqual(["config.json", "roam"]);
});

it("creates missing settings, theme, and config files", () => {
  const f = fixture();
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ value: true });
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ value: true });
  expect(f.install({ kind: "ui", values: { "ui.scale": 2 } })).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "sample" });
  expect(json(f.config)).toEqual({ "ui.scale": 2 });
  expect(readFileSync(f.theme, "utf8")).toBe(file);
  for (const path of [f.settings, f.theme, f.config]) expect(mode(path)).toBe(0o600);
  for (const path of [f.agentDir, f.themes, f.globalRoot]) expect(mode(path)).toBe(0o700);
});

it.each([
  ["settings", { kind: "theme-setting", name: "sample" }],
  ["theme", { kind: "theme-file", name: "sample", file }],
  ["config", { kind: "ui", values: { "ui.icons": "nerd" } }],
] as const)("refuses a symlink at the %s target", (which, patch) => {
  const f = fixture(), outside = join(f.home, "outside.json"), target = f[which];
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(outside, '{"untouched":true}', { mode: 0o600 });
  symlinkSync(outside, target);
  expect(f.install(patch)).toMatchObject({ error: "unsafe-look-target" });
  expect(lstatSync(target).isSymbolicLink()).toBe(true);
  expect(readFileSync(outside, "utf8")).toBe('{"untouched":true}');
});

it("refuses a themes directory that resolves outside the agent directory", () => {
  const f = fixture(), outside = join(f.home, "outside");
  mkdirSync(f.agentDir, { mode: 0o700 }); mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, f.themes);
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ error: "unsafe-look-target" });
  expect(readdirSync(outside)).toEqual([]);
});

it.each([
  ["settings", '["local"]', { kind: "theme-setting", name: "sample" }],
  ["config", 'invalid json', { kind: "ui", values: { "ui.spiderGlyphs": true } }],
] as const)("reports and leaves %s unchanged when it isn't a JSON object", (which, bytes, patch) => {
  const f = fixture(), target = f[which];
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, bytes, { mode: 0o644 });
  expect(f.install(patch)).toMatchObject({ error: "invalid-look-target-json" });
  expect(readFileSync(target, "utf8")).toBe(bytes);
  expect(mode(target)).toBe(0o644);
});

it.each(["system", "with space"])("revalidates the theme name %j on the destination", name => {
  const f = fixture();
  expect(f.install({ kind: "theme-setting", name })).toMatchObject({ error: "invalid-look-name" });
  expect(existsSync(f.settings)).toBe(false);
});

it.each(["mismatched", "oversized"])("revalidates a %s theme file on the destination", condition => {
  const f = fixture(), file = condition === "mismatched" ? '{"name":"another"}' : JSON.stringify({ name: "sample", padding: "x".repeat(256 * 1024) });
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ error: "invalid-look-theme-file" });
  expect(existsSync(f.theme)).toBe(false);
});

it("filters the destination UI patch again before writing", () => {
  const f = fixture();
  expect(f.install({ kind: "ui", values: { "ui.icons": "nerd", "ui.spiderGlyphs": true, "ui.scale": 3,
    keep: "not a ui key", "ui.long": "x".repeat(65), "ui.nested": { x: 1 }, "ui.null": null } })).toMatchObject({ value: true });
  expect(json(f.config)).toEqual({ "ui.icons": "nerd", "ui.spiderGlyphs": true, "ui.scale": 3 });
  expect(existsSync(f.settings)).toBe(false);
});

it("retries the same look, but refuses a changed look under that operation ID", () => {
  const f = fixture(), patch = { kind: "theme-setting", name: "sample" };
  expect(f.install(patch)).toMatchObject({ value: true });
  const inode = lstatSync(f.settings).ino;
  expect(f.install(patch)).toMatchObject({ value: true });
  expect(lstatSync(f.settings).ino).toBe(inode);
  expect(f.install({ ...patch, name: "dark" })).toMatchObject({ error: "operation-arguments-changed" });
  expect(json(f.settings)).toEqual({ theme: "sample" });
});


it("accepts a theme setting pair but not a pair as a file name", () => {
  const f = fixture();
  expect(f.install({ kind: "theme-file", name: "day", file: '{"name":"day"}' })).toMatchObject({ value: true });
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ value: true });
  expect(f.install({ kind: "theme-setting", name: "day/sample" })).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "day/sample" });
  expect(readdirSync(f.themes).sort()).toEqual(["day.json", "sample.json"]);
  expect(f.install({ kind: "theme-file", name: "day/sample", file: '{"name":"day/sample"}' })).toMatchObject({ error: "invalid-look-name" });
});

it("keeps the first private backup when replacing a theme file", () => {
  const f = fixture(), old = '{"name":"sample","colors":{"accent":"red"}}', backup = f.theme + ".spider-roam.bak";
  mkdirSync(f.themes, { recursive: true, mode: 0o700 });
  writeFileSync(f.theme, old, { mode: 0o644 });
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ value: true });
  expect(readFileSync(f.theme, "utf8")).toBe(file);
  expect(readFileSync(backup, "utf8")).toBe(old);
  expect(mode(backup)).toBe(0o600);
  const next = '{"name":"sample","colors":{"accent":"blue"}}';
  expect(f.install({ kind: "theme-file", name: "sample", file: next }, "look-2")).toMatchObject({ value: true });
  expect(readFileSync(f.theme, "utf8")).toBe(next);
  expect(readFileSync(backup, "utf8")).toBe(old);
});

it("refuses a group-writable themes folder", () => {
  const f = fixture();
  mkdirSync(f.themes, { recursive: true, mode: 0o700 }); chmodSync(f.themes, 0o770);
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ error: "unsafe-look-target" });
  expect(readdirSync(f.themes)).toEqual([]);
  expect(mode(f.themes)).toBe(0o770);
});

it("refuses a hard-linked theme target", () => {
  const f = fixture(), other = join(f.home, "original.json");
  mkdirSync(f.themes, { recursive: true, mode: 0o700 });
  writeFileSync(other, "unchanged", { mode: 0o600 }); linkSync(other, f.theme);
  expect(f.install({ kind: "theme-file", name: "sample", file })).toMatchObject({ error: "unsafe-look-target" });
  expect(readFileSync(f.theme, "utf8")).toBe("unchanged");
  expect(lstatSync(f.theme).ino).toBe(lstatSync(other).ino);
});

it("refuses an unknown look write kind", () => {
  const f = fixture();
  expect(f.install({ kind: "unknown", name: "sample" })).toMatchObject({ error: "invalid-request" });
  expect(existsSync(f.settings)).toBe(false);
});

it("refuses while a fresh lock is held without modifying settings, and releases the lock after writing", () => {
  const f = fixture(), lock = f.settings + ".lock";
  mkdirSync(f.agentDir, { recursive: true, mode: 0o700 });
  writeFileSync(f.settings, '{"theme":"old"}', { mode: 0o600 });
  mkdirSync(lock, { mode: 0o700 });
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ error: "look-settings-lock-held" });
  expect(json(f.settings)).toEqual({ theme: "old" });
  expect(existsSync(lock)).toBe(true);
  // A 5-second-old lock is still fresh (proper-lockfile default stale threshold is 10s).
  const fiveSecondsAgo = new Date(Date.now() - 5_000);
  utimesSync(lock, fiveSecondsAgo, fiveSecondsAgo);
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ error: "look-settings-lock-held" });
  expect(json(f.settings)).toEqual({ theme: "old" });
  expect(existsSync(lock)).toBe(true);
  rmSync(lock, { recursive: true });
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "sample" });
  expect(existsSync(lock)).toBe(false);
  writeFileSync(f.settings, "not json", { mode: 0o600 });
  expect(f.install({ kind: "theme-setting", name: "sample" }, "look-2")).toMatchObject({ error: "invalid-look-target-json" });
  expect(existsSync(lock)).toBe(false);
});

it("refuses a lock held by Pi's real proper-lockfile", () => {
  const f = fixture();
  mkdirSync(f.agentDir, { recursive: true, mode: 0o700 });
  writeFileSync(f.settings, '{"theme":"old"}', { mode: 0o600 });
  const release = piLockfile.lockSync(f.settings, { realpath: false });
  onTestFinished(() => { try { release(); } catch { /* already released */ } });
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ error: "look-settings-lock-held" });
  expect(json(f.settings)).toEqual({ theme: "old" });
  release();
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "sample" });
});

it("reclaims a stale or future-dated empty settings.json.lock, and refuses non-empty, regular-file, or symlink locks", () => {
  const f = fixture(), lock = f.settings + ".lock";
  mkdirSync(f.agentDir, { recursive: true, mode: 0o700 });
  writeFileSync(f.settings, '{"theme":"old"}', { mode: 0o600 });
  const staleTime = new Date(Date.now() - 30_000);
  // A non-empty stale directory is refused terminally as unsafe-look-target with path details and preserved.
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, "keep"), "x", { mode: 0o600 });
  utimesSync(lock, staleTime, staleTime);
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ error: "unsafe-look-target", details: { path: lock } });
  expect(existsSync(join(lock, "keep"))).toBe(true);
  // A regular file at settings.json.lock is refused as unsafe-look-target and left unchanged.
  rmSync(lock, { recursive: true });
  writeFileSync(lock, "keep-file", { mode: 0o600 });
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ error: "unsafe-look-target", details: { path: lock } });
  expect(readFileSync(lock, "utf8")).toBe("keep-file");
  // A symlink at settings.json.lock is refused as unsafe, never unlinked.
  rmSync(lock);
  const outside = join(f.home, "outside-dir");
  mkdirSync(outside, { mode: 0o700 });
  utimesSync(outside, staleTime, staleTime);
  symlinkSync(outside, lock);
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ error: "unsafe-look-target", details: { path: lock } });
  expect(lstatSync(lock).isSymbolicLink()).toBe(true);
  // An empty stale owned lock directory (>10s old) is reclaimed so retries succeed.
  rmSync(lock);
  mkdirSync(lock, { mode: 0o700 });
  utimesSync(lock, staleTime, staleTime);
  expect(f.install({ kind: "theme-setting", name: "sample" })).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "sample" });
  expect(existsSync(lock)).toBe(false);
  // A future-dated lock (>60s ahead, e.g. after a backward clock step) is reclaimed as stale.
  const futureTime = new Date(Date.now() + 120_000);
  mkdirSync(lock, { mode: 0o700 });
  utimesSync(lock, futureTime, futureTime);
  expect(f.install({ kind: "theme-setting", name: "dark" }, "look-future")).toMatchObject({ value: true });
  expect(json(f.settings)).toEqual({ theme: "dark" });
  expect(existsSync(lock)).toBe(false);
});
