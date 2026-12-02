import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@spider/db-core";
import { getField, renderConfig } from "@spider/ui";
import { UI_CONFIG_SCHEMA } from "../../ui-thinking.js";
import { configValues, controlConfig, DEFAULTS } from "../../control.js";
import { applyConfigEdit, applyConfigUnset } from "../../control/config-cmd.js";
import { makeConfigReloader } from "../../config-reload.js";
import { readUsageConfig, isUsageConfigKey } from "../config.js";

const defaults = { calibration: "auto" as "auto" | "off", footer: true, counterPoll: true, alertsSessionCredits: 0, alertsRunCredits: 0 };
const keys = ["usage.footer", "usage.counter.poll", "usage.alerts.sessionCredits", "usage.alerts.runCredits"];
let root: string, previous: string;
beforeEach(() => {
  root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-config-"));
  previous = paths.globalRoot; paths.globalRoot = join(root, "global");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", process.env.SPIDER_GLOBAL_ROOT);
  mkdirSync(paths.globalRoot); mkdirSync(join(root, ".spider"));
});
afterEach(() => { paths.globalRoot = previous; vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

describe("usage config", () => {
  it("registers four global-only fields with exact defaults", () => {
    expect(readUsageConfig({}, {}).value).toEqual(defaults);
    keys.forEach((key, index) => {
      const field = getField(key, UI_CONFIG_SCHEMA);
      expect(field).toMatchObject({ scope: "global", default: index < 2 ? true : 0 });
      expect(DEFAULTS[key]).toBe(index < 2 ? true : 0);
      expect(isUsageConfigKey(key)).toBe(true);
    });
    expect(isUsageConfigKey("usage.other")).toBe(false);
  });
  it.each(keys)("set rejects local scope for %s through direct and command paths", key => {
    expect(() => controlConfig("set", root, key, true)).toThrow(/global/);
    expect(applyConfigEdit(root, key, key.includes("alerts") ? "1" : "false")).toMatchObject({ ok: false, error: expect.stringMatching(/global/) });
  });
  it.each(keys)("local unset removes ignored %s without touching global config", key => {
    controlConfig("set", root, key, key.includes("alerts") ? 2 : false, "global");
    const globalBefore = readFileSync(join(paths.globalRoot, "config.json"), "utf8");
    for (const unset of [() => controlConfig("unset", root, key), () => applyConfigUnset(root, key)]) {
      writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ [key]: "hand-written", "ui.footer": false }));
      expect(unset()).toMatchObject({ ok: true, scope: "local", notice: expect.stringMatching(/removed the ignored local value; the global value is unchanged:/) });
      expect(JSON.parse(readFileSync(join(root, ".spider/config.json"), "utf8"))).toEqual({ "ui.footer": false });
      expect(readFileSync(join(paths.globalRoot, "config.json"), "utf8")).toBe(globalBefore);
      expect(controlConfig("get", root, key)).toBe(key.includes("alerts") ? 2 : false);
    }
  });
  it.each([["usage.counter.poll", false, true], ["usage.alerts.sessionCredits", 2.5, 0], ["usage.alerts.runCredits", 4, 0]] as const)("round trips global %s through config consumers", (key, value, fallback) => {
    expect(applyConfigEdit(root, key, String(value), "global").ok).toBe(true);
    expect(controlConfig("get", root, key)).toBe(value);
    expect(configValues(root).sources[key]).toBe("global");
    expect(applyConfigUnset(root, key, "global").ok).toBe(true);
    expect(controlConfig("get", root, key)).toBe(fallback);
  });
  it("manual local keys are ignored and diagnosed", () => {
    const local = Object.fromEntries(keys.map(key => [key, false]));
    expect(readUsageConfig({}, local)).toMatchObject({ value: defaults, errors: expect.arrayContaining([expect.stringMatching(/usage.footer.*ignored.*global/)]) });
    writeFileSync(join(root, ".spider/config.json"), JSON.stringify(local));
    const got = configValues(root);
    expect(got.config["usage.footer"]).toBe(true);
    expect(got.sources["usage.footer"]).toBe("default");
    expect(got.errors.join("\n")).toMatch(/usage.counter.poll.*ignored/);
  });
  it.each([["usage.footer", "false"], ["usage.counter.poll", 1], ["usage.alerts.sessionCredits", -1], ["usage.alerts.runCredits", Infinity], ["usage.alerts.runCredits", NaN]])("validates %s", (key, value) => {
    expect(readUsageConfig({ [key]: value }, {}).errors.length).toBe(1);
    expect(() => controlConfig("set", root, String(key), value, "global")).toThrow(/must|expected/);
  });
  it("global set is not reported shadowed by ignored local values", () => {
    writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "usage.footer": true }));
    expect(applyConfigEdit(root, "usage.footer", "false", "global")).not.toHaveProperty("shadowedBy");
    expect(configValues(root)).toMatchObject({ config: { "usage.footer": false }, sources: { "usage.footer": "global" } });
    expect(applyConfigUnset(root, "usage.footer", "global").ok).toBe(true);
    expect(controlConfig("get", root, "usage.footer")).toBe(true);
  });
  it("UI shows global-only scope before edit", () => {
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
    const lines = renderConfig({}, theme, 160, true, UI_CONFIG_SCHEMA).join("\n");
    expect(lines).toMatch(/Usage footer.*global/);
    expect(lines).toMatch(/Counter poll.*global/);
  });
  it("reload pins the project root and does not rediscover git paths on idle ticks", () => {
    const apply = vi.fn();
    const reloader = makeConfigReloader(root, apply);
    const projectRoot = vi.spyOn(paths, "projectRoot").mockReturnValue(join(root, "other"));
    writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "ui.footer": false }));
    reloader.reload();
    writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "ui.footer": true }));
    reloader.reload();
    expect(projectRoot).not.toHaveBeenCalled();
    expect(apply.mock.calls.map(([config]) => config["ui.footer"])).toEqual([false, true]);
  });
  it("reload follows the current state directory when given a project provider", () => {
    const other = join(root, "other");
    mkdirSync(join(other, ".spider"), { recursive: true });
    writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "ui.footer": false }));
    writeFileSync(join(other, ".spider/config.json"), JSON.stringify({ "ui.footer": true }));
    let project = root;
    const apply = vi.fn();
    const reloader = makeConfigReloader(() => project, apply);
    reloader.reload();
    project = other;
    reloader.reload();
    expect(apply.mock.calls.map(([config]) => config["ui.footer"])).toEqual([false, true]);
  });
  it("reload hands global-only footer and poll changes to the live consumer", () => {
    writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "usage.footer": true, "usage.counter.poll": true }));
    let value = defaults;
    const reload = makeConfigReloader(root, merged => { value = readUsageConfig(merged as Record<string, unknown>, {}).value; });
    applyConfigEdit(root, "usage.footer", "false", "global");
    applyConfigEdit(root, "usage.counter.poll", "false", "global");
    reload.reload();
    expect(value).toEqual({ ...defaults, footer: false, counterPoll: false });
    expect(JSON.parse(readFileSync(join(paths.globalRoot, "config.json"), "utf8"))).toMatchObject({ "usage.counter.poll": false });
  });
});

it.each(keys)("local unset of absent %s does not claim a removal", key => {
  const value = key.includes("alerts") ? 2 : false;
  controlConfig("set", root, key, value, "global");
  for (const unset of [() => controlConfig("unset", root, key), () => applyConfigUnset(root, key)]) {
    expect(unset()).toMatchObject({ ok: true, scope: "local", notice: "no local value to remove; usage keys are global-only, use --global to reset the global value" });
    expect(controlConfig("get", root, key)).toBe(value);
  }
});

it("calibration config is global only auto by default", () => {
  expect(readUsageConfig({}, {}).value).toMatchObject({ calibration: "auto" });
  expect(DEFAULTS["usage.calibration"]).toBe("auto");
  for (const mode of ["auto", "off"]) {
    expect(readUsageConfig({ "usage.calibration": mode }, { "usage.calibration": "invalid-local" })).toMatchObject({ value: { calibration: mode }, errors: [expect.stringMatching(/ignored.*global/)] });
    controlConfig("set", root, "usage.calibration", mode, "global");
    expect(controlConfig("get", root, "usage.calibration")).toBe(mode);
    expect(configValues(root).sources["usage.calibration"]).toBe("global");
  }
  for (const value of [true, 1, null, "other"]) {
    expect(readUsageConfig({ "usage.calibration": value }, {}).errors).toHaveLength(1);
    expect(() => controlConfig("set", root, "usage.calibration", value, "global")).toThrow(/auto.*off/);
  }
  expect(() => controlConfig("set", root, "usage.calibration", "off")).toThrow(/global-only/);
  writeFileSync(join(root, ".spider/config.json"), JSON.stringify({ "usage.calibration": "auto" }));
  expect(configValues(root)).toMatchObject({ config: { "usage.calibration": "off" }, sources: { "usage.calibration": "global" } });
  controlConfig("unset", root, "usage.calibration", undefined, "global");
  expect(controlConfig("get", root, "usage.calibration")).toBe("auto");
});


it("budget defaults unset and is global only with live provenance and blank unset", () => {
  expect(readUsageConfig({}, {}).value.monthlyBudget).toBeUndefined();
  expect(readUsageConfig({"usage.monthlyBudget":undefined},{}).errors).toEqual([]);
  expect(isUsageConfigKey("usage.monthlyBudget")).toBe(true);
  expect(() => controlConfig("set",root,"usage.monthlyBudget",200)).toThrow(/global/);
  expect(applyConfigEdit(root,"usage.monthlyBudget","0.5","global").ok).toBe(true);
  writeFileSync(join(root,".spider/config.json"),JSON.stringify({"usage.monthlyBudget":999}));
  expect(configValues(root)).toMatchObject({config:{"usage.monthlyBudget":0.5},sources:{"usage.monthlyBudget":"global"},errors:[expect.stringMatching(/ignored.*global/)]});
  let budget:number|undefined;
  const reload=makeConfigReloader(root,merged=>{budget=readUsageConfig(merged as Record<string,unknown>,{}).value.monthlyBudget;});
  controlConfig("set",root,"usage.monthlyBudget",200,"global");reload.reload();expect(budget).toBe(200);
  expect(applyConfigEdit(root,"usage.monthlyBudget","","global").ok).toBe(true);
  expect(controlConfig("get",root,"usage.monthlyBudget")).toBeUndefined();
  expect(JSON.parse(readFileSync(join(paths.globalRoot,"config.json"),"utf8"))).not.toHaveProperty("usage.monthlyBudget");
});
it.each([0,-1,NaN,Infinity,"200",null])("rejects nonpositive or nonnumeric budget %s", value => {
 expect(readUsageConfig({"usage.monthlyBudget":value},{}).errors).toHaveLength(1);
 expect(()=>controlConfig("set",root,"usage.monthlyBudget",value,"global")).toThrow(/positive/);
});
