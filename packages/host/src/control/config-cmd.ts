import { UI_CONFIG_SCHEMA } from "../ui-thinking.js";
import { coerce, getField } from "@spider/ui";
import { controlConfig, GLOBAL_ONLY_CONFIG_KEYS, REVIEWER_CONFIG_KEYS, routingSafetyConfigError, type ConfigProject, type ConfigWriteResult } from "../control.js";
import { isUsageConfigKey } from "../usage/config.js";
import { ACCENT_KEY } from "../accent/palette.js";

type ConfigEditResult = (ConfigWriteResult & { error?: undefined }) | { ok: false; error: string };

function keyError(key: string, scope: "local" | "global", op: "set" | "unset"): string | undefined {
	// Security settings can only be changed by the user.
	if (key === "exec.enforce") {
		return "exec.enforce is protected and can only be changed by the user via the /exec-enforce slash command";
	}
	if (GLOBAL_ONLY_CONFIG_KEYS.includes(key) && key !== ACCENT_KEY && key !== "conversations.enabled" && !REVIEWER_CONFIG_KEYS.includes(key)) {
		return `${key} is protected and can only be changed by the user in ~/.pi/agent/spider/config.json, or config.json under SPIDER_GLOBAL_ROOT`;
	}
	if ((REVIEWER_CONFIG_KEYS.includes(key) || getField(key, UI_CONFIG_SCHEMA)?.scope === "global") && scope !== "global" && !(op === "unset" && (isUsageConfigKey(key) || REVIEWER_CONFIG_KEYS.includes(key)))) return `${key} is global-only; use scope:"global"`;
	if (!getField(key, UI_CONFIG_SCHEMA)) return `unknown key ${key}`;
	return undefined;
}

/** Resolve the field, coerce the raw string, and persist only valid edits in the chosen layer. */
export function applyConfigEdit(cwd: ConfigProject, key: string, raw: string, scope: "local" | "global" = "local"): ConfigEditResult {
	const error = keyError(key, scope, "set");
	if (error) return { ok: false, error };
	const c = coerce(getField(key, UI_CONFIG_SCHEMA)!, raw);
	if (!c.ok) return { ok: false, error: c.error ?? "invalid value" };
	const safetyError = routingSafetyConfigError(key, c.value, scope);
	if (safetyError) return { ok: false, error: safetyError };
	if ((key === "memory.snapshotCharCap" || getField(key, UI_CONFIG_SCHEMA)?.optional) && c.value === undefined) return controlConfig("unset", cwd, key, undefined, scope);
	return controlConfig("set", cwd, key, c.value, scope);
}

/** Unset preserves key protection, but may remove ignored local usage keys. */
export function applyConfigUnset(cwd: ConfigProject, key: string, scope: "local" | "global" = "local"): ConfigEditResult {
	const error = keyError(key, scope, "unset");
	if (error) return { ok: false, error };
	return controlConfig("unset", cwd, key, undefined, scope);
}
