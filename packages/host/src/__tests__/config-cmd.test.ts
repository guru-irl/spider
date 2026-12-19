import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { openDbAt, paths } from "@spider/db-core";
import { readInjectionSnapshot } from "../injection-snapshot.js";
import { applyConfigEdit, applyConfigUnset } from "../control/config-cmd.js";
import { getField } from "@spider/ui";
import { UI_CONFIG_SCHEMA } from "../ui-thinking";
import { productionReaders } from "./config-reader-analysis.js";
import { resolve } from "node:path";
import { readOrganismConfig } from "@spider/organism";
import { configValues, controlConfig } from "../control.js";

const scratch = join(process.cwd(), ".spider/scratch/host-tests/config-cmd");
mkdirSync(scratch, { recursive: true });
const fixtures: string[] = [];
function fixture(): string {
  const dir = mkdtempSync(join(scratch, "cfg-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fixtures.push(dir);
  return dir;
}
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("applyConfigEdit round-trip", () => {
  it("protects routing from local and tool overrides", () => {
    const dir = mkdtempSync(join(scratch, "routing-"));
    fixtures.push(dir);
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    const enabled = "models.workerRouting", cap = "models.workerPremiumLimit";
    try {
      expect(configValues(dir, dir).config).toMatchObject({ [enabled]: true, [cap]: 8 });
      expect(getField(enabled, UI_CONFIG_SCHEMA)).toMatchObject({ type: "boolean", scope: "global", default: true });
      expect(getField(cap, UI_CONFIG_SCHEMA)).toMatchObject({ type: "number", scope: "global", default: 8, integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });
      for (const key of [enabled, cap]) {
        for (const scope of ["local", "global"] as const) {
          expect(applyConfigEdit(dir, key, key === cap ? "9" : "true", scope)).toMatchObject({ ok: false, error: expect.stringContaining("protected") });
          expect(applyConfigUnset(dir, key, scope)).toMatchObject({ ok: false, error: expect.stringContaining("protected") });
        }
        expect(() => controlConfig("set", dir, key, key === cap ? 9 : false)).toThrow(/global-only/);
      }
      expect(() => controlConfig("set", dir, enabled, "false", "global")).toThrow(/boolean/);
      controlConfig("set", dir, enabled, false, "global");
      controlConfig("set", dir, cap, 0, "global");
      for (const value of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, null]) {
        expect(() => controlConfig("set", dir, cap, value, "global")).toThrow(/nonnegative safe integer/);
      }
      writeFileSync(join(dir, "config.json"), JSON.stringify({ [enabled]: true, [cap]: 99 }), { flag: "wx" });
      const settings = configValues(dir, dir);
      expect(settings.config).toMatchObject({ [enabled]: false, [cap]: 0 });
      for (const key of [enabled, cap]) expect(settings.warnings).toContainEqual(expect.stringContaining(`${key} in`));
    } finally { paths.globalRoot = previous; }
  });
  it("enables copy buttons by default and reads a persisted disable setting", () => {
    const dir = fixture();
    expect(controlConfig("get", dir, "copyButtons.enabled")).toBe(true);
    expect(applyConfigEdit(dir, "copyButtons.enabled", "false").ok).toBe(true);
    expect(controlConfig("get", dir, "copyButtons.enabled")).toBe(false);
  });
  it("enables automatic reload by default and applies an editable override", () => {
    const dir = fixture();
    expect(controlConfig("get", dir, "reload.auto")).toBe(true);
    expect(applyConfigEdit(dir, "reload.auto", "false").ok).toBe(true);
    expect(controlConfig("get", dir, "reload.auto")).toBe(false);
    expect(applyConfigEdit(dir, "reload.auto", "true").ok).toBe(true);
    expect(controlConfig("get", dir, "reload.auto")).toBe(true);
  });
  it("coerces, writes and reads back a boolean", () => {
    const dir = fixture();
    const r = applyConfigEdit(dir, "ui.footer", "false");
    expect(r.ok).toBe(true);
    expect(controlConfig("get", dir, "ui.footer")).toBe(false);
  });
  it("allows disabling conversation indexing only at global scope", () => {
    const dir = fixture();
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      expect(applyConfigEdit(dir, "conversations.enabled", "false")).toEqual({
        ok: false, error: 'conversations.enabled is global-only; use scope:"global"',
      });
      expect(applyConfigEdit(dir, "conversations.enabled", "false", "global")).toMatchObject({ ok: true, scope: "global" });
      expect(controlConfig("get", dir, "conversations.enabled")).toBe(false);
    } finally { paths.globalRoot = previous; }
  });
  it("writes native config at the original path with the default folder mode", () => {
    const dir = fixture();
    const reference = join(dir, "default-mode");
    mkdirSync(reference);
    const result = controlConfig("set", dir, "ui.footer", false);
    expect(result.file).toBe(join(dir, ".spider", "config.json"));
    expect(readFileSync(result.file, "utf8")).toBe('{\n  "ui.footer": false\n}');
    expect(statSync(join(dir, ".spider")).mode & 0o777).toBe(statSync(reference).mode & 0o777);
  });
  it("creates a missing native cwd for a config write", () => {
    const cwd = join(fixture(), "not-created-yet");
    const result = controlConfig("set", cwd, "ui.footer", false);
    expect(result.file).toBe(join(cwd, ".spider", "config.json"));
    expect(JSON.parse(readFileSync(result.file, "utf8"))).toEqual({ "ui.footer": false });
  });
  it("creates a missing native cwd through an alias", () => {
    const dir = fixture();
    const alias = join(dir, "native-alias");
    const target = join(dir, "native-target");
    mkdirSync(target);
    symlinkSync(target, alias, "dir");
    const cwd = join(alias, "not-created-yet");
    const result = controlConfig("set", cwd, "ui.footer", false);
    expect(result.file).toBe(join(cwd, ".spider", "config.json"));
    expect(JSON.parse(readFileSync(join(target, "not-created-yet", ".spider", "config.json"), "utf8"))).toEqual({ "ui.footer": false });
  });
  it("writes native config through an existing .spider symlink", () => {
    const dir = fixture();
    const target = join(dir, "shared-config");
    mkdirSync(target);
    symlinkSync(target, join(dir, ".spider"), "dir");
    const result = controlConfig("set", dir, "ui.footer", false);
    expect(result.file).toBe(join(dir, ".spider", "config.json"));
    expect(JSON.parse(readFileSync(join(target, "config.json"), "utf8"))).toEqual({ "ui.footer": false });
  });
  it("rejects an out-of-range number without writing", () => {
    const dir = fixture();
    const r = applyConfigEdit(dir, "memory.snapshotCharCap", "999999999");
    expect(r.ok).toBe(false);
    expect(controlConfig("get", dir, "memory.snapshotCharCap")).toBeUndefined();
  });
  it("clears a configured snapshot cap back to unlimited through the UI edit path", () => {
    const dir = fixture();
    expect(applyConfigEdit(dir, "memory.snapshotCharCap", "500").ok).toBe(true);
    expect(controlConfig("get", dir, "memory.snapshotCharCap")).toBe(500);
    expect(applyConfigEdit(dir, "memory.snapshotCharCap", "unlimited").ok).toBe(true);
    expect(controlConfig("get", dir, "memory.snapshotCharCap")).toBeUndefined();
  });
  it("clears the UI cap despite a global cap, leaving an unlimited override", () => {
    const dir = fixture();
    const previousGlobalRoot = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    mkdirSync(paths.globalRoot, { recursive: true });
    writeFileSync(join(paths.globalRoot, "config.json"), JSON.stringify({ "memory.snapshotCharCap": 100 }));
    try {
      const db = openDbAt(join(dir, ".git", "spider", "repo.db"), "repo");
      db.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('long', 'insight', ?, 'active', 'user', 1)").run("X".repeat(500));
      db.close();
      expect(readInjectionSnapshot(dir).capped).toBe(true);
      expect(applyConfigEdit(dir, "memory.snapshotCharCap", "500").ok).toBe(true);
      expect(applyConfigEdit(dir, "memory.snapshotCharCap", "").ok).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, ".spider", "config.json"), "utf8"))["memory.snapshotCharCap"]).toBe("unlimited");
      const snapshot = readInjectionSnapshot(dir);
      expect(snapshot.capped).toBe(false);
      expect(snapshot.counts.repo.injected).toBe(1);
    } finally { paths.globalRoot = previousGlobalRoot; }
  });
  it.each([
    { global: { "organism.passes.runMemoryTodo": false, organism: { passes: { todoMemory: false } } },
      local: { organism: { selfNaming: false } }, runMemory: false, completedWorkMemory: false, source: "global" },
    { global: { "organism.passes.runMemory": true, "organism.passes.completedWorkMemory": true },
      local: { organism: { passes: { runMemoryTodo: false } }, "organism.passes.todoMemory": false },
      runMemory: false, completedWorkMemory: false, source: "local" },
    { global: { "organism.passes.runMemoryTodo": false },
      local: { "organism.passes.runMemoryTodo": false, "organism.passes.runMemory": true,
        "organism.passes.todoMemory": true, organism: { passes: { completedWorkMemory: false } } },
      runMemory: true, completedWorkMemory: false, source: "local" },
  ])("preserves learning pass settings and their source without rewriting either layer (%#)", ({ global, local, runMemory, completedWorkMemory, source }) => {
    const dir = mkdtempSync(join(scratch, "passes-"));
    fixtures.push(dir);
    const globalRoot = join(dir, "global");
    const localRoot = join(dir, "local");
    const stored = [[globalRoot, JSON.stringify(global)], [localRoot, JSON.stringify({ ...local, "ui.footer": false })]] as const;
    for (const [root, json] of stored) {
      mkdirSync(root);
      writeFileSync(join(root, "config.json"), json, { flag: "wx" });
    }
    const { config, sources } = configValues(dir, localRoot, globalRoot);
    expect(readOrganismConfig(config).passes).toMatchObject({ runMemory, completedWorkMemory });
    expect(config).toMatchObject({ "ui.footer": false, "organism.passes.runMemory": runMemory, "organism.passes.completedWorkMemory": completedWorkMemory });
    expect(sources).toMatchObject({ "organism.passes.runMemory": source, "organism.passes.completedWorkMemory": source });
    for (const [root, json] of stored) expect(readFileSync(join(root, "config.json"), "utf8")).toBe(json);
  });
  it.each([
    ["organism.enabled", "false"], ["organism.passes.runMemory", "false"],
    ["organism.passes.completedWorkMemory", "false"], ["organism.passes.learning", "false"],
    ["organism.passes.consolidation", "false"], ["organism.passes.reflection", "false"],
    ["organism.passes.insights", "false"], ["organism.selfNaming", "false"],
    ["organism.autoWriteBudget", "4"], ["curator.staleAfterDays", "10"],
    ["curator.archiveAfterDays", "20"], ["curator.minIntervalHours", "12"],
    ["curator.consolidate", "false"], ["routing.secret_scrub", "false"],
    ["routing.injection_scan", "false"], ["routing.auto_index_threshold", "10000"],
    ["memory.reviewer.thinking", "max"], ["skills.reviewer.thinking", "off"],
    ["models.defaults", '{"worker":"github-copilot/example"}'],
    ["auxiliary.background_review.provider", "provider"],
    ["auxiliary.background_review.model", "model"],
  ])("accepts production reader %s through control config set", (key, raw) => {
    const dir = fixture();
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      const routingSafety = ["routing.secret_scrub", "routing.injection_scan"].includes(key);
      if (routingSafety) expect(applyConfigEdit(dir, key, "false")).toMatchObject({ ok: false });
      const scope = key.includes(".reviewer.") || routingSafety ? "global" : "local";
      expect(applyConfigEdit(dir, key, raw, scope)).toMatchObject({ ok: true, scope, file: join(scope === "global" ? paths.globalRoot : join(dir, ".spider"), "config.json") });
      expect(controlConfig("get", dir, key)).toEqual((key.startsWith("auxiliary.") || key.endsWith(".thinking")) ? raw : JSON.parse(raw));
    } finally { paths.globalRoot = previous; }
  });
  it.each(["decisions.openKey", "decisions.statusKey"])("remaps and disables %s through config set", (key) => {
    const dir = fixture();
    expect(applyConfigEdit(dir, key, "ALT+SHIFT+K").ok).toBe(true);
    expect(controlConfig("get", dir, key)).toBe("alt+shift+k");
    expect(applyConfigEdit(dir, key, "off").ok).toBe(true);
    expect(controlConfig("get", dir, key)).toBe("off");
  });
  it("every reachable production reader has a schema field accepted by config set except user-only security settings", () => {
    const dir = fixture();
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      const declared = new Set(UI_CONFIG_SCHEMA.flatMap(group => group.fields.map(field => field.key)));
      for (const key of productionReaders(resolve("packages"))) {
        expect(declared.has(key), key).toBe(true);
        const field = getField(key, UI_CONFIG_SCHEMA)!;
        const raw = field.type === "model-ref" ? "fixture/model" : field.type === "model-map" ? "{}" : ["absolute-path-list", "tool-selector-list"].includes(field.type) ? "[]" : field.type === "number" ? String(field.exclusiveMin !== undefined ? field.exclusiveMin + 1 : field.min ?? field.default) : field.type === "enum" ? String(field.enum?.[0]) : field.type === "boolean" ? String(["routing.secret_scrub", "routing.injection_scan"].includes(key)) : typeof field.default === "string" && field.default ? field.default : "example";
        if (["exec.enforce", "subagents.extensions", "subagents.profiles.reviewer.excludeTools", "herdr.config", "herdr.enabled", "models.workerRouting", "models.workerPremiumLimit"].includes(key)) {
          expect(applyConfigEdit(dir, key, raw).ok, key).toBe(false);
          expect(applyConfigEdit(dir, key, raw, "global").ok, key).toBe(false);
        } else if (field.scope === "global") {
          expect(applyConfigEdit(dir, key, raw).ok, key).toBe(false);
          expect(applyConfigEdit(dir, key, raw, "global"), key).toMatchObject({ ok: true, scope: "global", file: join(paths.globalRoot, "config.json") });
        } else {
          expect(applyConfigEdit(dir, key, raw), key).toMatchObject({ ok: true, scope: "local", file: join(dir, ".spider", "config.json") });
        }
      }
    } finally { paths.globalRoot = previous; }
  });
  it("rejects an unknown key", () => {
    const dir = fixture();
    expect(applyConfigEdit(dir, "nope.nope", "x").ok).toBe(false);
  });
});
