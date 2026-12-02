import { describe, it, expect } from "vitest";
import { CONFIG_SCHEMA, createConfigSchema, getField, coerce } from "../config-schema.js";

describe("config schema", () => {
	it("declares groups with working or explicitly reserved settings", () => {
		const ids = CONFIG_SCHEMA.map((g) => g.id).sort();
		expect(ids).toEqual(["auxiliary", "compaction", "conversations", "copyButtons", "curator", "decisions", "embeddings", "exec", "herdr", "memory", "models", "organism", "reload", "routing", "skills", "subagents", "tools", "ui", "usage"]);
	});
	it("accepts positive active minutes for status reminders", () => {
		const field = getField("decisions.statusNudgeMinutes")!;
		expect(field).toMatchObject({ type: "number", default: 20, exclusiveMin: 0 });
		expect(coerce(field, "5.5")).toEqual({ ok: true, value: 5.5 });
		for (const raw of ["0", "-1", "Infinity", "NaN"]) expect(coerce(field, raw).ok).toBe(false);
	});
	it("coerces Herdr activation to booleans or auto and exposes its config path", () => {
		const enabled = getField("herdr.enabled")!;
		expect(enabled.default).toBe("auto");
		expect(enabled.restart).toBe(true);
		for (const [raw, value] of [["false", false], ["true", true], ["auto", "auto"]] as const)
			expect(coerce(enabled, raw)).toEqual({ ok: true, value });
		expect(coerce(enabled, "invalid").ok).toBe(false);
		const config = getField("herdr.config")!;
		expect(config).toMatchObject({ type: "string", default: "", restart: true });
		expect(coerce(config, "/path/to/herdr.json")).toEqual({ ok: true, value: "/path/to/herdr.json" });
	});
	it("offers Luna xhigh as the skill-reviewer UI defaults", () => {
		expect(getField("skills.reviewer.model")?.default).toBe("github-copilot/gpt-6-luna");
		expect(getField("skills.reviewer.thinking")?.default).toBe("xhigh");
	});
	it("curator consolidation defaults to the runtime's disabled value", () => {
		expect(getField("curator.consolidate")?.default).toBe(false);
	});
	it.each([["decisions.openKey", "alt+shift+d"], ["decisions.statusKey", "alt+shift+s"]])("lets the user turn off %s on reload", (key, shortcut) => {
		const field = getField(key)!;
		expect(field).toMatchObject({ type: "string", default: shortcut, restart: true });
		expect(coerce(field, "off")).toEqual({ ok: true, value: "off" });
	});
	it("marks the agents footer as applying from the next session", () => {
		expect(getField("ui.footer")?.restart).toBe(true);
	});
	it("snapshot cap is optional and warns that an explicit limit may omit entries", () => {
		const field = getField("memory.snapshotCharCap")!;
		expect(field.default).toBe("unlimited");
		expect(field.description).toMatch(/optional|explicit/i);
		expect(field.description).toMatch(/omit/i);
	});
	it("accepts unlimited or blank to clear only the optional snapshot cap", () => {
		const cap = getField("memory.snapshotCharCap")!;
		expect(coerce(cap, "unlimited")).toEqual({ ok: true, value: undefined });
		expect(coerce(cap, "")).toEqual({ ok: true, value: undefined });
		expect(coerce({ key: "example.dim", label: "Dim", description: "Dim", type: "number", default: 384 }, "unlimited").ok).toBe(false);
	});
	it("every field key is dotted-prefixed by its group id", () => {
		for (const g of CONFIG_SCHEMA) for (const f of g.fields) expect(f.key.startsWith(g.id + ".")).toBe(true);
	});
	it("offers an empty child extension list and coerces JSON absolute paths", () => {
		const field = getField("subagents.extensions");
		expect(field).toBeDefined();
		expect(field!.default).toEqual([]);
		expect(coerce(field!, '["/path/to/compaction.ts", "/path/to/other.js"]')).toEqual({ ok: true, value: ["/path/to/compaction.ts", "/path/to/other.js"] });
		expect(coerce(field!, "[]")).toEqual({ ok: true, value: [] });
	});
	it.each(['["relative.ts"]', '["/path/to/valid.ts", "../relative.ts"]', '[false]', '{}', 'null', 'bad json'])("rejects invalid child extension list %s", raw => {
		const field = getField("subagents.extensions");
		expect(field).toBeDefined();
		expect(coerce(field!, raw)).toMatchObject({ ok: false, error: expect.stringMatching(/absolute.*paths/i) });
	});
	it("allows disabling automatic reload with a live boolean setting", () => {
		const field = getField("reload.auto");
		expect(field).toMatchObject({ type: "boolean", default: true });
		expect(field!.restart).not.toBe(true);
		expect(coerce(field!, "false")).toEqual({ ok: true, value: false });
		expect(coerce(field!, "true")).toEqual({ ok: true, value: true });
	});
	it("allows disabling subagent cache warming with a live boolean setting", () => {
		const field = getField("subagents.keepCacheWarm");
		expect(field).toBeDefined();
		expect(field!.default).toBe(true);
		expect(field!.restart).not.toBe(true);
		expect(coerce(field!, "false")).toEqual({ ok: true, value: false });
		expect(coerce(field!, "true")).toEqual({ ok: true, value: true });
		expect(coerce(field!, "bogus").ok).toBe(false);
	});
	it("coerce validates booleans, enums and numeric ranges", () => {
		const boolF = getField("ui.footer")!;
		expect(coerce(boolF, "true")).toEqual({ ok: true, value: true });
		const numF = getField("memory.snapshotCharCap")!;
		expect(coerce(numF, "abc").ok).toBe(false);
		expect(coerce(numF, String((numF.max ?? 100000) + 1)).ok).toBe(false);
		const enumF = { key: "example.choice", label: "Choice", description: "Choice", type: "enum" as const, default: "a", enum: ["a", "b"] };
		expect(coerce(enumF, "___not_in_enum___").ok).toBe(false);
		expect(coerce(enumF, enumF.enum![0])).toEqual({ ok: true, value: enumF.enum![0] });
	});
});

it("reviewers expose independent thinking and timeout settings", () => {
  for (const [kind, thinking, timeout, max] of [["memory", "medium", 45000, 120000], ["skills", "xhigh", 180000, 600000]] as const) {
    const schema = createConfigSchema(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    const field = getField(`${kind}.reviewer.thinking`, schema)!;
    expect(field?.default).toBe(thinking);
    expect(field.enum).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(coerce(field, "max")).toEqual({ ok: true, value: "max" });
    expect(coerce(field, "off").ok).toBe(true);
    const time = getField(`${kind}.reviewer.timeoutMs`)!;
    expect(time.default).toBe(timeout); expect(time.max).toBe(max);
  }
  expect(getField("skills.reviewer.enabled")?.description).toContain("learner skill proposals are off");
});


it("explains that enum policy must be injected instead of reporting an empty option list", () => {
  expect(coerce(getField("memory.reviewer.thinking")!, "max")).toMatchObject({ ok: false, error: expect.stringMatching(/host must inject.*levels/i) });
});

it("calibration setting offers live global auto and off", () => {
  const field = getField("usage.calibration");
  expect(field).toBeDefined();
  expect(field).toMatchObject({ scope: "global", default: "auto", type: "enum" });
  expect(coerce(field!, "auto")).toEqual({ ok: true, value: "auto" });
  expect(coerce(field!, "off")).toEqual({ ok: true, value: "off" });
  expect(coerce(field!, "false").ok).toBe(false);
  expect(field!.restart).not.toBe(true);
});


it("optional positive budget accepts fractions and blank clears without changing other numeric fields",()=>{
 const field=getField("usage.monthlyBudget")!;expect(field).toBeDefined();
 expect(field).toMatchObject({scope:"global",optional:true,exclusiveMin:0});expect(field.default).toBeUndefined();
 expect(coerce(field," ")).toEqual({ok:true,value:undefined});expect(coerce(field,"0.5")).toEqual({ok:true,value:0.5});
 for(const raw of ["0","-1","NaN","Infinity","nonnumeric"])expect(coerce(field,raw).ok).toBe(false);
 expect(coerce(getField("usage.alerts.sessionCredits")!,"0")).toEqual({ok:true,value:0});
});
