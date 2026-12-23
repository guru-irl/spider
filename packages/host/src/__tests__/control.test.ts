// packages/host/src/__tests__/control.test.ts
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, existsSync, realpathSync, renameSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDbAt, setGlobalDbPathForTests, paths, assertTestConfigPath } from "@spider/db-core";
import { configValues, controlDoctor, controlConfig } from "../control";
import { applyConfigEdit } from "../control/config-cmd";
import { buildConfigModel, getField } from "@spider/ui";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync), writeFileSync: vi.fn(actual.writeFileSync), renameSync: vi.fn(actual.renameSync) };
});

const scratchParent = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".spider", "scratch");
let scratch: string;
function configFixture(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}
beforeEach(() => {
  mkdirSync(scratchParent, { recursive: true });
  scratch = mkdtempSync(join(scratchParent, "ctrl-"));
  setGlobalDbPathForTests(join(scratch, "global.db"));
});
afterEach(() => { vi.unstubAllEnvs(); setGlobalDbPathForTests(null); rmSync(scratch, { recursive: true, force: true }); });

describe("control doctor", () => {
  it("reports native deps, DB health, sqlite-vec, and registry", () => {
    const dir = join(scratch, "proj"); mkdirSync(dir, { recursive: true });
    vi.stubEnv("GIT_CEILING_DIRECTORIES", scratch);
    openDbAt(join(scratch, "global.db"), "global").close();
    const res = controlDoctor(dir);
    const text = res.lines.join("\n");
    expect(text).toMatch(/better-sqlite3/);
    expect(text).toMatch(/sqlite-vec/);
    expect(text).toMatch(/migrations|schema/i);
    expect(text).toMatch(/registry/i);
    expect(typeof res.ok).toBe("boolean");
  });
});

describe("control config", () => {
  it("keeps leftover structured settings harmless in the screen and doctor", () => {
    const dir = configFixture("old-tools");
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      mkdirSync(paths.globalRoot, { recursive: true });
      const file = join(paths.globalRoot, "config.json");
      const original = JSON.stringify({ "tools.structured": { old: true } });
      writeFileSync(file, original);
      const local = controlConfig("set", dir, "tools.structured", true, "local");
      const localOriginal = readFileSync(local.file, "utf8");
      const values = configValues(dir);
      expect(values.errors).toEqual([]);
      expect(getField("tools.structured")).toBeUndefined();
      const fields = buildConfigModel(values.config).flatMap(group => group.rows.map(row => row.field.key));
      expect(fields).not.toContain("tools.structured");
      expect(controlDoctor(dir).lines.join("\n")).not.toMatch(/config: FAILED|tools\.structured/);
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(readFileSync(local.file, "utf8")).toBe(localOriginal);
    } finally { paths.globalRoot = previous; }
  });

  it("treats the retired status reminder interval as an inert unknown key", () => {
    const globalRoot = join(scratch, "global");
    const localRoot = join(scratch, "local");
    mkdirSync(globalRoot, { recursive: true });
    mkdirSync(localRoot, { recursive: true });
    const key = "decisions.statusNudgeMinutes";
    const empty = configValues(scratch, localRoot, globalRoot);
    expect(empty.config[key]).toBeUndefined();
    expect(empty.sources[key]).toBeUndefined();

    const file = join(localRoot, "config.json");
    const original = JSON.stringify({ [key]: -1 });
    writeFileSync(file, original);
    const legacy = configValues(scratch, localRoot, globalRoot);
    expect(legacy.config[key]).toBe(-1);
    expect(legacy.sources[key]).toBe("local");
    expect(legacy.errors).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(original);

    const previous = paths.globalRoot;
    const project = { stateRoot: localRoot } as Parameters<typeof configValues>[0];
    paths.globalRoot = globalRoot;
    try {
      expect(() => controlConfig("set", project, key, 0, "global")).not.toThrow();
      expect(JSON.parse(readFileSync(join(globalRoot, "config.json"), "utf8"))[key]).toBe(0);
    } finally { paths.globalRoot = previous; }
  });

  it("refuses a malformed global file without changing any bytes", () => {
    const dir = configFixture("bad-global");
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    mkdirSync(paths.globalRoot, { recursive: true });
    const file = join(paths.globalRoot, "config.json");
    const original = '{"exec.enforce":false,"organism.enabled":false, }\n';
    writeFileSync(file, original);
    try {
      expect(() => controlConfig("set", dir, "models.defaults", { worker: "provider/model" }, "global")).toThrow(/config\.json.*parse|parse.*config\.json/i);
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(readdirSync(paths.globalRoot)).toEqual(["config.json"]);
    } finally { paths.globalRoot = previous; }
  });

  it("writes a same-directory temporary config then renames it over the target", () => {
    const dir = configFixture("atomic-global");
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      vi.mocked(renameSync).mockClear();
      controlConfig("set", dir, "models.defaults", { worker: "provider/model" }, "global");
      const file = join(paths.globalRoot, "config.json");
      expect(vi.mocked(renameSync)).toHaveBeenCalledWith(expect.stringMatching(/global\/config\.json\..+\.tmp$/), file);
      expect(JSON.parse(readFileSync(file, "utf8"))["models.defaults"]).toEqual({ worker: "provider/model" });
    } finally { paths.globalRoot = previous; }
  });

  it.each(["local", "global"] as const)("unsets a model id in %s by removing it, not storing unlimited", (scope) => {
    const dir = configFixture(`unset-model-${scope}`);
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      controlConfig("set", dir, "example.model", "provider/global", "global");
      controlConfig("set", dir, "example.model", "provider/local");
      controlConfig("unset", dir, "example.model", undefined, scope);
      const file = join(scope === "global" ? paths.globalRoot : paths.projectRoot(dir), "config.json");
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("example.model");
      expect(controlConfig("get", dir, "example.model")).toBe(scope === "global" ? "provider/local" : "provider/global");
    } finally { paths.globalRoot = previous; }
  });

  it.each(["set", "unset"] as const)("rejects an invalid writer scope for %s before creating a config directory", (op) => {
    const dir = configFixture(`bad-scope-${op}`);
    const localRoot = paths.projectRoot(dir);
    expect(() => controlConfig(op, dir, "ui.footer", false, "globla" as never)).toThrow(/scope.*global.*local|scope.*local.*global/i);
    expect(existsSync(localRoot)).toBe(false);
  });

  it("returns a default when unset, then round-trips a set", () => {
    const dir = configFixture("cfg");
    controlConfig("set", dir, "ui.footer", true);
    expect(controlConfig("get", dir, "ui.footer")).toBe(true);
    controlConfig("set", dir, "ui.footer", false);
    expect(controlConfig("get", dir, "ui.footer")).toBe(false);
  });

  it("rejects config reads and writes through a symlink escaping the fixture", () => {
    const dir = configFixture("symlink-escape");
    // Sibling of scratch, not a real config and not inside any allowed fixture root.
    const outside = join(scratch, "..", "..", `ctrl-outside-${process.pid}`);
    rmSync(outside, { recursive: true, force: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(dir, ".spider"), "dir");
    expect(paths.projectRoot(dir)).toBe(join(dir, ".spider"));
    expect(realpathSync(join(dir, ".spider"))).toBe(realpathSync(outside));
    expect(() => assertTestConfigPath(join(paths.projectRoot(dir), "config.json"))).toThrow(/config: refusing/);
    const mkdir = vi.mocked(mkdirSync);
    const write = vi.mocked(writeFileSync);
    try {
      for (const [name, action] of [
        ["get", () => controlConfig("get", dir, "ui.footer")],
        ["set", () => controlConfig("set", dir, "ui.footer", false)],
        ["unset", () => controlConfig("unset", dir, "ui.footer")],
        ["edit", () => applyConfigEdit(dir, "ui.footer", "false")],
      ] as const) {
        mkdir.mockClear(); write.mockClear();
        expect(action, name).toThrow(/config: refusing path outside a Vitest fixture/);
        expect(mkdir).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(existsSync(join(outside, "config.json"))).toBe(false);
      }
    } finally {
      mkdir.mockClear(); write.mockClear();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each(["routing.secret_scrub", "routing.injection_scan"])("does not let repository config disable %s", key => {
    const dir = configFixture("routing-safety-off");
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    const project = paths.projectRoot(dir);
    mkdirSync(project);
    writeFileSync(join(project, "config.json"), JSON.stringify({ [key]: false }));
    try {
      expect(controlConfig("get", dir, key)).toBe(true);
      controlConfig("set", dir, key, true, "global");
      expect(controlConfig("get", dir, key)).toBe(true);
    } finally { paths.globalRoot = previous; }
  });

  it.each(["routing.secret_scrub", "routing.injection_scan"])("lets repository config enable %s", key => {
    const dir = configFixture("routing-safety-on");
    const previous = paths.globalRoot;
    paths.globalRoot = join(dir, "global");
    try {
      controlConfig("set", dir, key, false, "global");
      expect(controlConfig("get", dir, key)).toBe(false);
      controlConfig("set", dir, key, true);
      expect(controlConfig("get", dir, key)).toBe(true);
    } finally { paths.globalRoot = previous; }
  });

  it("keeps legacy UI keys loadable without inventing a configurable grid shortcut", () => {
    const dir = configFixture("legacy-ui");
    expect(controlConfig("get", dir, "ui.grid_hotkey")).toBeUndefined();
    controlConfig("set", dir, "ui.gridHotkey", "ctrl+g");
    controlConfig("set", dir, "ui.theme", "dark");
    expect(controlConfig("get", dir, "ui.gridHotkey")).toBe("ctrl+g");
    expect(controlConfig("get", dir, "ui.theme")).toBe("dark");
  });

  it("get with no key returns the merged config object", () => {
    const dir = configFixture("cfg2");
    const all = controlConfig("get", dir) as Record<string, unknown>;
    expect(typeof all).toBe("object");
  });
});
