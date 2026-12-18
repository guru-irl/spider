import { isAbsolutePathList } from "./absolute-paths.js";
import { ICON_STYLES } from "../icons.js";
import { DEFAULT_INTRO_STYLE, DEFAULT_UPDATE_NOTICE, INTRO_STYLES, UPDATE_NOTICE_MODES } from "../intro-style.js";
import { ACCENTS, SPIDER_BLUE } from "../accent-palette.js";

export type ConfigFieldType = "boolean" | "number" | "string" | "enum" | "model-map" | "absolute-path-list" | "tool-selector-list" | "model-ref";
export interface ConfigField {
	key: string; label: string; type: ConfigFieldType; default: unknown;
	enum?: readonly string[]; min?: number; max?: number; optional?: boolean; exclusiveMin?: number; description: string; restart?: boolean; scope?: "global"; integer?: boolean;
}
export interface ConfigGroup { id: string; label: string; fields: ConfigField[]; }

export const CONFIG_SCHEMA: ConfigGroup[] = [
	{ id: "herdr", label: "Herdr", fields: [
		{ key: "herdr.enabled", label: "Enable Herdr", type: "enum", default: "auto", enum: ["auto", "true", "false"], description: "Auto activates inside Herdr only when the installed assets are present. Changes apply on the next session.", restart: true },
		{ key: "herdr.config", label: "Herdr user config", type: "string", default: "", description: "Absolute path to the user-owned Herdr configuration file. Changes apply on the next session.", restart: true },
	]},
	{ id: "compaction", label: "Compaction", fields: [
		{ key: "compaction.summaryModel", label: "Summary model", type: "model-ref", default: null, description: "Optional provider/model for parent summaries. Null leaves pi in charge. Changes apply on the next compaction." },
		{ key: "compaction.summaryThinking", label: "Summary thinking", type: "enum", default: "high", enum: [], description: "Reasoning level for managed parent summaries. Children retain their own thinking." },
		{ key: "compaction.fileListCap", label: "File paths per list", type: "number", integer: true, default: 500, min: 0, max: Number.MAX_SAFE_INTEGER, description: "Maximum read and modified paths independently, newest first. Zero disables the file-list cap." },
		{ key: "compaction.minSummaryOutputTokens", label: "Summary output floor", type: "number", integer: true, default: 64000, min: 0, max: Math.floor(Number.MAX_SAFE_INTEGER * 0.8), description: "Output request floor for managed parent summaries on pi 1.2, capped by the model maximum. Has no effect on pi 1.5 and later. Does not change pi's thresholds." },
	]},
	{ id: "auxiliary", label: "Auxiliary model", fields: [
		{ key: "auxiliary.background_review.provider", label: "Provider", type: "string", default: "", description: "Optional background review provider override; default github-copilot." },
		{ key: "auxiliary.background_review.model", label: "Model", type: "string", default: "", description: "Optional model override; default github-copilot/gpt-6-luna with low thinking, never the session model." },
	]},
	{ id: "organism", label: "Organism", fields: [
		{ key: "organism.enabled", label: "Master enable", type: "boolean", default: true, description: "Enable organism background work in parent sessions only; always disabled in subagents." },
		...(["runMemoryTodo", "todoMemory", "learning", "consolidation", "reflection", "insights"] as const).map(name => ({ key: `organism.passes.${name}`, label: name, type: "boolean" as const, default: true, description: `Enable ${name} pass.` })),
		{ key: "organism.selfNaming", label: "Self naming", type: "boolean", default: true, description: "Allow organism to name projects." },
		{ key: "organism.autoWriteBudget", label: "Auto-write budget", type: "number", default: 20, min: 0, max: 1000, description: "Maximum staged writes per drain." },
		{ key: "organism.maxSkillProposals", label: "Skill proposals per drain", type: "number", default: 1, min: 0, max: 1000, description: "Maximum deterministic-valid skill proposals before model review in a drain." },
		{ key: "organism.maxMemoryProposals", label: "Memory proposals per pass", type: "number", default: 3, min: 0, max: 1000, description: "Maximum supported memory candidates from each memory-producing pass." },
	]},
	{ id: "curator", label: "Skill curator", fields: [
		{ key: "curator.staleAfterDays", label: "Stale after (days)", type: "number", default: 30, min: 0, description: "Age at which skills become stale." },
		{ key: "curator.archiveAfterDays", label: "Archive after (days)", type: "number", default: 90, min: 0, description: "Age at which skills are archived." },
		{ key: "curator.minIntervalHours", label: "Min interval (h)", type: "number", default: 24, min: 1, max: 336, description: "Minimum hours between curator runs." },
		{ key: "curator.consolidate", label: "Consolidate", type: "boolean", default: false, description: "Consolidate skill candidates." },
	]},
	{ id: "memory", label: "Memory", fields: [
		{ key: "memory.snapshotCharCap", label: "Snapshot char cap", type: "number", default: "unlimited", min: 500, max: 40000, description: "Optional explicit snapshot body limit. By default inject all active memory; a lower cap may omit entries and reports their count." },
		{ key: "memory.reviewer.enabled", label: "Review remembers", type: "boolean", default: true, scope: "global", description: "Review foreground memory proposals before saving. Failures store as requested." },
		{ key: "memory.reviewer.model", label: "Reviewer model", type: "string", default: "github-copilot/gpt-6-luna", scope: "global", description: "Authenticated provider/model for the foreground memory reviewer." },
		{ key: "memory.reviewer.thinking", label: "Reviewer thinking", type: "enum", default: "medium", enum: [], scope: "global", description: "Reasoning level for this reviewer, independent of learner and session thinking." },
		{ key: "memory.reviewer.timeoutMs", label: "Reviewer timeout (ms)", type: "number", default: 45000, min: 1000, max: 120000, scope: "global", description: "Maximum wait before the proposed memory is stored as requested." },
	]},
	{ id: "conversations", label: "Conversations", fields: [
		{ key: "conversations.enabled", label: "Store conversations", type: "boolean", default: true, scope: "global",
		  description: "Store what was said in top-level sessions in the repository's database so spider search can find it. Stored rows stay when this is off." },
	] },
	{ id: "embeddings", label: "Embeddings", fields: [
		{ key: "embeddings.drain", label: "Background drain", type: "boolean", default: true, description: "Drain repo and content embeddings in parent sessions using an off-thread model worker." },
	] },
	{ id: "skills", label: "Skill reviewer", fields: [
		{ key: "skills.reviewer.enabled", label: "Review skill proposals", type: "boolean", default: true, scope: "global", description: "Gate skill proposals. When disabled, learner skill proposals are off; agent requests stage with review skipped." },
		{ key: "skills.reviewer.model", label: "Reviewer model", type: "string", default: "github-copilot/gpt-6-luna", scope: "global", description: "Authenticated provider/model for skill review." },
		{ key: "skills.reviewer.thinking", label: "Reviewer thinking", type: "enum", default: "xhigh", enum: [], scope: "global", description: "Reasoning level for this reviewer, independent of learner and session thinking." },
		{ key: "skills.reviewer.timeoutMs", label: "Reviewer timeout (ms)", type: "number", default: 180000, min: 1000, max: 600000, scope: "global", description: "Maximum skill review wait. Deterministic failures always reject." },
	]},
	{ id: "reload", label: "Reload", fields: [
		{ key: "reload.auto", label: "Automatic reload", type: "boolean", default: true, description: "Reload idle interactive sessions after an update. Changes apply live." },
	]},
	{ id: "tools", label: "Tools", fields: [
		{ key: "tools.structured", label: "Structured results", type: "boolean", default: false, restart: true, description: "Register optional typed search, recall and exec adapters after reload. Leaves the interactive spider tool unchanged." },
	]},
	{ id: "routing", label: "Routing / safety", fields: [
		{ key: "routing.tracking", label: "Universal tracking", type: "boolean", default: true, description: "Log all tool intents/results." },
		{ key: "routing.secret_scrub", label: "Secret scrub", type: "boolean", default: true, description: "Scrub secrets from tool results. Disable only in global config." },
		{ key: "routing.injection_scan", label: "Injection scan", type: "boolean", default: true, description: "Scan tool results for prompt injection. Disable only in global config." },
		{ key: "routing.auto_index_threshold", label: "Auto-index threshold (bytes)", type: "number", default: 10000, min: 0, max: 1000000, description: "Large-output auto-index cutoff." },
	]},
	{ id: "models", label: "Model routing", fields: [
		{ key: "models.workerRouting", label: "Automatic worker routing", type: "boolean", default: true, scope: "global", description: "Classify worker tasks in configured Copilot sessions. Only the user can change this in the global config file." },
		{ key: "models.workerPremiumLimit", label: "Nonroutine workers per dispatch", type: "number", integer: true, min: 0, max: Number.MAX_SAFE_INTEGER, default: 8, scope: "global", description: "Count automatic nonroutine copies. Zero still allows routine routing. Edit the global config file to change this limit." },
		{ key: "models.defaults", label: "Role defaults", type: "model-map", default: {}, description: "Explicit agent-role overrides; shipped defaults resolve from the catalog." },
	]},
	{ id: "subagents", label: "Subagents", fields: [
		{ key: "subagents.keepCacheWarm", label: "Keep parent cache warm", type: "boolean", default: true, description: "Override pi's cache-warming decision while this parent session has starting or running subagents. Applies at the next decision." },
		{ key: "subagents.keepCacheWarmMaxIdleMinutes", label: "Warm while idle (minutes)", type: "number", default: 60, min: 1, max: 1440, description: "Stop overriding pi's warming decision after the parent has been idle this long. Past about an hour, a cache rewrite usually costs less than more warming. Applies at the next decision." },
		{ key: "subagents.extensions", label: "Child extensions", type: "absolute-path-list", default: [], description: "Global-only JSON array of fully absolute extension file paths. Only the user can edit it in the global config file. Missing files are skipped with a run warning." },
		{ key: "subagents.profiles.reviewer.excludeTools", label: "Reviewer excluded tools", type: "tool-selector-list", default: ["edit", "write"], scope: "global", description: "User-only global JSON array of excluded tool names or patterns. Applies to new reviewer children. Not a sandbox: spider exec can still write files." },
		{ key: "subagents.childMode", label: "Child mode", type: "enum", enum: ["rpc", "print"], default: "rpc", description: "RPC permits steering. Print retains legacy one-shot behavior. Applies to new runs." },
	]},
	{ id: "exec", label: "Exec enforcement", fields: [
		{ key: "exec.enforce", label: "Enforce spider exec", type: "boolean", default: true, description: "Block bash tool; model must use spider exec." },
	]},
	{ id: "usage", label: "Usage", fields: [
		{ key: "usage.monthlyBudget", label: "Monthly budget (credits)", type: "number", default: undefined, optional: true, exclusiveMin: 0, scope: "global", description: "Optional positive credits per billing month. Unset by default; blank clears. Global-only, changes apply live. The dashboard is read-only." },
		{ key: "usage.calibration", label: "Credit correction", type: "enum", enum: ["auto", "off"], default: "auto", scope: "global", description: "Global-only trailing seven-day counter calibration. Auto uses sufficient evidence; off shows published estimates. Changes apply live." },
		{ key: "usage.footer", label: "Usage footer", type: "boolean", default: true, scope: "global", description: "Global-only corrected credits footer. Changes apply live, independently of the agents widget." },
		{ key: "usage.counter.poll", label: "Counter poll", type: "boolean", default: true, scope: "global", description: "Global-only read-only account polling every ten minutes, parents only. Changes apply live." },
		{ key: "usage.alerts.sessionCredits", label: "Session alert credits", type: "number", default: 0, min: 0, scope: "global", description: "Global-only threshold. Reserved, alerts are not implemented." },
		{ key: "usage.alerts.runCredits", label: "Run alert credits", type: "number", default: 0, min: 0, scope: "global", description: "Global-only threshold. Reserved, alerts are not implemented." },
	]},
	{ id: "decisions", label: "Decisions and status", fields: [
		{ key: "decisions.statusNudgeMinutes", label: "Status reminder (active minutes)", type: "number", default: 20, exclusiveMin: 0, description: "Remind the agent to update its status after this much active work. Idle time does not count." },
		{ key: "decisions.openKey", label: "Decisions shortcut", type: "string", default: "alt+shift+d", description: "Use alt+letter, alt+shift+letter, or off. Applies on reload; /decisions and the dock link still work.", restart: true },
		{ key: "decisions.statusKey", label: "Status shortcut", type: "string", default: "alt+shift+s", description: "Use alt+letter, alt+shift+letter, or off. Applies on reload; /status and the dock link still work.", restart: true },
	]},
	{ id: "ui", label: "UI", fields: [
		{ key: "ui.intro", label: "Startup animation", type: "enum", default: DEFAULT_INTRO_STYLE, enum: INTRO_STYLES, description: "Choose a spider spinning its web, the hanging Hinge, or a self-weaving web. Changes apply when the startup header is next shown.", restart: true },
		{ key: "ui.updateNotice", label: "Update notices", type: "enum", default: DEFAULT_UPDATE_NOTICE, enum: UPDATE_NOTICE_MODES, description: "Show pi and package update notices below Loaded resources, or hide them. Changes apply when the startup header is next shown.", restart: true },
		{ key: "ui.footer", label: "Agents footer", type: "boolean", default: true, description: "Show the agents footer from the next session.", restart: true },
		{ key: "ui.inputBand", label: "Input band", type: "boolean", default: true, description: "Draw the input band and sent-message caret. Changes apply on reload.", restart: true },
		{ key: "ui.spiderGlyphs", label: "Patched Spider glyphs", type: "boolean", default: false, description: "Enable robot eye animation with a patched Nerd Font. Changes apply next session.", restart: true },
		{ key: "ui.icons", label: "Icon style", type: "enum", default: "text", enum: ICON_STYLES, description: "Choose text or Nerd Font icons. New messages update immediately; footer and copy buttons update next session, command descriptions on reload.", restart: true },
		{ key: "ui.accent", label: "Accent", type: "enum", default: SPIDER_BLUE.id, enum: ACCENTS.map(accent => accent.id), scope: "global", description: "Global default for new and reset sessions. Use /color to set the current session's accent." },
	]},
	{ id: "copyButtons", label: "Copy buttons", fields: [
		{ key: "copyButtons.enabled", label: "Copy buttons", type: "boolean", default: true, description: "Show copy buttons on finished assistant replies in fullscreen mode. Changes apply on reload.", restart: true },
	]},
];

/** Fill the reviewer enums from the host's single shared policy. No runtime
 * database or model dependencies belong in this data-only UI schema. */
export function createConfigSchema(thinkingLevels: readonly string[]): ConfigGroup[] {
  return CONFIG_SCHEMA.map(group => ({ ...group, fields: group.fields.map(field =>
    (field.key.endsWith(".reviewer.thinking") || field.key === "compaction.summaryThinking") ? { ...field, enum: thinkingLevels } : field) }));
}

export function getField(key: string, schema: ConfigGroup[] = CONFIG_SCHEMA): ConfigField | undefined {
	for (const g of schema) for (const f of g.fields) if (f.key === key) return f;
	return undefined;
}

/** CLI exclusions are comma-delimited selectors; reject ambiguous or empty entries. */
export function isToolSelectorList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(tool => typeof tool === "string" && tool.length > 0 && !/[\s,]/.test(tool));
}

export function coerce(field: ConfigField, raw: string): { ok: boolean; value?: unknown; error?: string } {
	switch (field.type) {
		case "boolean": {
			if (raw === "true") return { ok: true, value: true };
			if (raw === "false") return { ok: true, value: false };
			return { ok: false, error: "expected true|false" };
		}
		case "number": {
			if (field.optional && raw.trim() === "") return { ok: true, value: undefined };
			if (field.key === "memory.snapshotCharCap" && (raw.trim() === "" || raw.trim().toLowerCase() === "unlimited"))
				return { ok: true, value: undefined };
			const n = Number(raw);
			if (!Number.isFinite(n)) return { ok: false, error: "expected a number" };
			if (field.integer && !Number.isSafeInteger(n)) return { ok: false, error: "expected a safe integer" };
			if (field.exclusiveMin !== undefined && n <= field.exclusiveMin) return { ok: false, error: `must be greater than ${field.exclusiveMin}` };
			if (field.min !== undefined && n < field.min) return { ok: false, error: `min ${field.min}` };
			if (field.max !== undefined && n > field.max) return { ok: false, error: `max ${field.max}` };
			return { ok: true, value: n };
		}
		case "model-ref": {
			if (raw === "null" || raw.trim() === "") return { ok: true, value: null };
			return /^[^/\s]+\/\S+$/.test(raw) ? { ok: true, value: raw } : { ok: false, error: "expected provider/model or null" };
		}
		case "absolute-path-list": {
			try {
				const value: unknown = JSON.parse(raw);
				if (isAbsolutePathList(value)) return { ok: true, value };
			} catch { /* invalid JSON */ }
			return { ok: false, error: "expected a JSON array of absolute file paths" };
		}
		case "tool-selector-list": {
			try {
				const value: unknown = JSON.parse(raw);
				if (isToolSelectorList(value)) return { ok: true, value };
			} catch { /* invalid JSON */ }
			return { ok: false, error: "expected a JSON array of nonempty tool selectors without whitespace or commas" };
		}
		case "model-map": {
			try {
				const value: unknown = JSON.parse(raw);
				if (value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(v => typeof v === "string")) return { ok: true, value };
			} catch { /* invalid JSON */ }
			return { ok: false, error: "expected a JSON object of role-to-model strings" };
		}
		case "enum": {
			if (field.key === "herdr.enabled" && (raw === "true" || raw === "false")) return { ok: true, value: raw === "true" };
			if (!field.enum?.length) return { ok: false, error: "host must inject supported enum levels before editing this field" };
			if (!field.enum.includes(raw)) return { ok: false, error: `one of ${field.enum?.join("|")}` };
			return { ok: true, value: raw };
		}
		default:
			return { ok: true, value: raw };
	}
}
