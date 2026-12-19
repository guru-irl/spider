// packages/host/src/control.ts
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { bundleDoctorLine, type LoadedBundle } from "./build-id";
import { openGlobalReadOnly, openProjectReadOnly, openRepoReadOnly, resolveProject, paths, assertTestConfigPath, isThinkingLevel, THINKING_LEVELS, type Db, type ProjectInfo, ensurePrivateWorktreeDirectory } from "@spider/db-core";
import { getVectorState, getVectorErrors, getEmbedDrainState, getEmbedderState, getEmbedLeaseState, safeReviewError } from "@spider/memory";
import { parseWorkerPolicy } from "@spider/subagents";
import { resolveSessionRunProject } from "./session-run-db";
import { getEmbeddingRuntimeErrors } from "./embedding-runtime";
import { bundledSkillCollections } from '../../superpowers/src/skills-dir.js';
import { diagnoseDurableChildren } from '../../subagents/src/durable-adoption.js';
import { upgradeDiagnostic } from "@spider/db-core/roam/upgrade-diagnostic";

import { DEFAULT_INTRO_STYLE, DEFAULT_UPDATE_NOTICE, isAbsolutePathList, isIconStyle, isIntroStyle, isToolSelectorList, isUpdateNoticeMode } from "@spider/ui";
import { isUsageConfigKey, readUsageConfig, USAGE_DEFAULTS, usageConfigError } from "./usage/config.js";
import { usageDoctorLines } from "./usage/doctor.js";
import { COMPACTION_DEFAULTS, compactionConfigError } from "./compaction/config.js";
import { legacyCompactionPath, legacyCompactionWarning } from "./compaction/legacy.js";
import { DECISION_SHORTCUT_DEFAULTS, DECISION_SHORTCUT_FORMAT, decisionShortcut } from "./decisions/config.js";
import { ACCENT_KEY, SPIDER_BLUE, storedAccent } from "./accent/palette.js";

export { controlMigrate } from "./control/migrate-cmd";

const ROUTING_SAFETY_DEFAULTS = {
  "routing.secret_scrub": true,
  "routing.injection_scan": true,
};

// ── config (plain JSON; precedence defaults < global < project) ──
export const DEFAULTS: Readonly<Record<string, unknown>> = {
  "herdr.enabled": "auto",
  "herdr.config": "",
  "ui.footer": true,
  ...DECISION_SHORTCUT_DEFAULTS,
  "ui.icons": "text",
  "ui.intro": DEFAULT_INTRO_STYLE,
  "ui.updateNotice": DEFAULT_UPDATE_NOTICE,
  "ui.accent": SPIDER_BLUE.id,
  "ui.inputBand": true,
  "ui.spiderGlyphs": false,
  "copyButtons.enabled": true,
  "reload.auto": true,
  "tools.structured": false,
  ...USAGE_DEFAULTS,
  ...COMPACTION_DEFAULTS,
  ...ROUTING_SAFETY_DEFAULTS,
  "embeddings.drain": true,
  "conversations.enabled": true,
  "models.workerRouting": true,
  "models.workerPremiumLimit": 8,
  "subagents.childMode": "rpc",
  "subagents.keepCacheWarm": true,
  "subagents.keepCacheWarmMaxIdleMinutes": 60,
  "subagents.extensions": Object.freeze([]),
  "subagents.profiles.reviewer.excludeTools": Object.freeze(["edit", "write"]),
  "memory.reviewer.enabled": true,
  "memory.reviewer.model": "github-copilot/gpt-6-luna",
  "memory.reviewer.timeoutMs": 45000,
  "memory.reviewer.thinking": "medium",
  "skills.reviewer.enabled": true,
  "skills.reviewer.model": "github-copilot/gpt-6-luna",
  "skills.reviewer.timeoutMs": 180000,
  "skills.reviewer.thinking": "xhigh",
};

const INPUT_APPEARANCE_BOOLEAN_KEYS: readonly string[] = ["ui.inputBand", "ui.spiderGlyphs"];

export const REVIEWER_CONFIG_KEYS: readonly string[] = Object.freeze([
  "memory.reviewer.enabled", "memory.reviewer.model", "memory.reviewer.timeoutMs", "memory.reviewer.thinking",
  "skills.reviewer.enabled", "skills.reviewer.model", "skills.reviewer.timeoutMs", "skills.reviewer.thinking",
]);

export const GLOBAL_ONLY_CONFIG_KEYS: readonly string[] = Object.freeze([
  "subagents.extensions", "subagents.profiles.reviewer.excludeTools", "herdr.config", "herdr.enabled", ACCENT_KEY, "conversations.enabled",
  "models.workerRouting", "models.workerPremiumLimit",
  ...REVIEWER_CONFIG_KEYS,
]);

export function routingSafetyConfigError(key: string, value: unknown, scope: "local" | "global"): string | undefined {
  if (!Object.hasOwn(ROUTING_SAFETY_DEFAULTS, key)) return undefined;
  if (typeof value !== "boolean") return `${key} must be a boolean`;
  if (scope === "local" && !value) return `Use scope:"global" to disable ${key}`;
  return undefined;
}

function configFile(scopeRoot: string): string {
  return join(scopeRoot, "config.json");
}
class ConfigParseError extends Error {}

function readJson(file: string): Record<string, unknown> {
  assertTestConfigPath(file);
  let text: string;
  try {
    // Only a missing file permits defaults. Inaccessible paths and broken links may hide an opt-out.
    if (!lstatSync(file, { throwIfNoEntry: false })) return {};
    text = readFileSync(file, "utf-8");
  } catch (error) {
    throw new ConfigParseError(`unreadable config file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new ConfigParseError(`cannot parse config file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
export function readLayer(file: string): { config: Record<string, unknown>; error?: string } {
  try { return { config: readJson(file) }; }
  catch (error) {
    if (!(error instanceof ConfigParseError)) throw error;
    return { config: {}, error: error.message };
  }
}

/** The runtime already resolved its DB path; do not spawn git on each config read. */
export function embeddingDrainEnabled(projectRoot: string): boolean {
  const global = readLayer(configFile(paths.globalRoot));
  const local = readLayer(configFile(projectRoot));
  return { ...DEFAULTS, ...global.config, ...local.config }["embeddings.drain"] !== false;
}

export type ConfigProject = string | ProjectInfo;
export const configStateRoot = (project: ConfigProject): string => typeof project === "string" ? paths.projectRoot(project) : project.stateRoot;

function checkMissingConfigCwd(cwd: string): void {
  const target = resolve(cwd);
  let ancestor = dirname(target);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error(`Cannot resolve config cwd: ${cwd}`);
    ancestor = parent;
  }
  // An alias of a linked folder may have a missing final component, so the
  // catalog cannot realpath the whole cwd. Prove its canonical spelling too.
  const canonical = resolve(realpathSync(ancestor), relative(ancestor, target));
  if (canonical !== target) paths.projectRoot(canonical);
}

function configLayers(cwd: ConfigProject, localRoot = configStateRoot(cwd), globalRoot = paths.globalRoot) {
  const globalFile = configFile(globalRoot);
  const localFile = configFile(localRoot);
  const global = readLayer(globalFile);
  assertTestConfigPath(localFile);
  const local = existsSync(localFile) ? readLayer(localFile) : { config: {}, error: undefined };
  const errors = [global.error, local.error].filter((s): s is string => s !== undefined);
  for (const [layer, file] of [[global, globalFile], [local, localFile]] as const) {
    for (const key of Object.keys(COMPACTION_DEFAULTS)) {
      if (!Object.hasOwn(layer.config, key)) continue;
      const error = compactionConfigError(key, layer.config[key]);
      if (error) errors.push(`invalid ${key} in ${file}: ${error}`);
    }
    const value = layer.config["models.defaults"];
    if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
      errors.push(`invalid models.defaults in ${file}: expected an object`);
    } else if (value) {
      for (const [role, ref] of Object.entries(value)) {
        if (typeof ref !== "string" || !ref.trim()) errors.push(`invalid models.defaults.${role} in ${file}: expected a model reference`);
      }
    }
    if (Object.hasOwn(layer.config, "subagents.extensions")) {
      const extensions = layer.config["subagents.extensions"];
      if (!isAbsolutePathList(extensions)) {
        errors.push(`invalid subagents.extensions in ${file}: expected a JSON array of absolute file paths`);
      }
    }
    if (Object.hasOwn(layer.config, "subagents.profiles.reviewer.excludeTools")) {
      if (!isToolSelectorList(layer.config["subagents.profiles.reviewer.excludeTools"])) {
        errors.push(`invalid subagents.profiles.reviewer.excludeTools in ${file}: expected a JSON array of nonempty tool selectors without whitespace or commas`);
      }
    }
    for (const key of Object.keys(DECISION_SHORTCUT_DEFAULTS)) {
      if (Object.hasOwn(layer.config, key) && !decisionShortcut(layer.config[key])) {
        errors.push(`invalid ${key} in ${file}: expected ${DECISION_SHORTCUT_FORMAT}`);
      }
    }
    if (Object.hasOwn(layer.config, "ui.icons") && !isIconStyle(layer.config["ui.icons"])) {
      errors.push(`invalid ui.icons in ${file}: expected text or nerd`);
    }
    if (Object.hasOwn(layer.config, "ui.updateNotice") && !isUpdateNoticeMode(layer.config["ui.updateNotice"])) {
      errors.push(`invalid ui.updateNotice in ${file}: expected intro or off`);
    }
    for (const key of INPUT_APPEARANCE_BOOLEAN_KEYS) {
      if (Object.hasOwn(layer.config, key) && typeof layer.config[key] !== "boolean") {
        errors.push(`invalid ${key} in ${file}: expected a boolean`);
      }
    }
    if (Object.hasOwn(layer.config, "exec.enforce") && typeof layer.config["exec.enforce"] !== "boolean") {
      errors.push(`invalid value for exec.enforce in ${file}: expected a boolean`);
    }
  }
  const policy = parseWorkerPolicy(global.config["models.workerRouting"], global.config["models.workerPremiumLimit"]);
  if (policy.kind === "invalid") errors.push(`invalid worker routing in ${globalFile}: ${policy.reason}`);
  if (Object.hasOwn(global.config, ACCENT_KEY) && !storedAccent(global.config[ACCENT_KEY])) {
    errors.push(`invalid ${ACCENT_KEY} in ${globalFile}: expected a /color palette name`);
  }
  errors.push(...readUsageConfig(global.config, local.config).errors);
  const warnings = [...readUsageConfig({}, local.config).errors];
  for (const key of GLOBAL_ONLY_CONFIG_KEYS) if (Object.hasOwn(local.config, key)) {
    const warning = `${key} in ${localFile} is ignored: global scope only`;
    errors.push(warning); warnings.push(warning);
  }
  return { global, local, globalFile, localFile, errors, warnings };
}

/** Read a user-controlled global value without honoring repository overrides. */
export function globalConfigValue(_cwd: string, key: string): { value: unknown; file: string } {
  const file = configFile(paths.globalRoot);
  const global = readLayer(file);
  return { value: Object.hasOwn(global.config, key) ? global.config[key] : DEFAULTS[key], file };
}

/** One read of each layer supplies the effective enforcement value, parse errors, and diagnostics. */
export function execEnforcement(cwd: ConfigProject): { current: unknown; errors: string[]; diagnostics: string[] } {
  const { global, local, globalFile, localFile, errors: diagnostics } = configLayers(cwd);
  const localWins = Object.hasOwn(local.config, "exec.enforce");
  const current = localWins ? local.config["exec.enforce"] : global.config["exec.enforce"];
  const effectiveFile = localWins ? localFile : globalFile;
  const errors = [global.error, local.error].filter((s): s is string => s !== undefined);
  if (current !== undefined && typeof current !== "boolean") {
    errors.push(`invalid value for exec.enforce in ${effectiveFile}: expected a boolean`);
  }
  return { current, errors, diagnostics };
}

/** Malformed read layers are skipped, but their paths remain visible to callers. */
export function configReadErrors(cwd: string): string[] { return configLayers(cwd).errors; }

function roleMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0));
}

/** Per-role precedence: explicit local roles shadow global roles, not the entire map. */
export function modelDefaultLayers(cwd: ConfigProject): {
  global: Record<string, string>; local: Record<string, string>;
  defaults: Record<string, string>; sources: Record<string, "global" | "local">; errors: string[];
} {
  const layers = configLayers(cwd);
  const global = roleMap(layers.global.config["models.defaults"]);
  const local = roleMap(layers.local.config["models.defaults"]);
  return {
    global, local, errors: layers.errors, defaults: { ...global, ...local },
    sources: Object.fromEntries(Object.keys({ ...global, ...local }).map(role => [role, role in local ? "local" : "global"])),
  };
}

/** Scoped model edits use the unfiltered map and the strict write-side parser. */
export function modelDefaultLayerForEdit(cwd: ConfigProject, scope: "local" | "global"): Record<string, unknown> {
  const file = configFile(scope === "global" ? paths.globalRoot : configStateRoot(cwd));
  const value = readJson(file)["models.defaults"];
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid models.defaults in ${file}: expected an object`);
  return value as Record<string, unknown>;
}

type ConfigSource = "default" | "global" | "local" | Record<string, "global" | "local">;

// Resolve renamed passes within each layer so a local disable still overrides a global setting.
function normalizeLearningPasses(layer: Record<string, unknown>): Record<string, unknown> {
  const org = layer.organism;
  const passes = org && typeof org === "object" && "passes" in org ? org.passes : undefined;
  const nested: Record<string, unknown> = passes && typeof passes === "object" ? passes as Record<string, unknown> : {};
  const result = { ...layer };
  for (const [name, previous] of [["runMemory", "runMemoryTodo"], ["completedWorkMemory", "todoMemory"]] as const) {
    const key = `organism.passes.${name}`;
    const oldKey = `organism.passes.${previous}`;
    const value = [layer[key], nested[name], layer[oldKey], nested[previous]].find(v => typeof v === "boolean");
    delete result[oldKey];
    if (value !== undefined) result[key] = value;
    else delete result[key];
  }
  return result;
}

/** Effective config and its provenance come from the same read of both layers. */
export function configValues(cwd: ConfigProject, localRoot?: string, globalRoot: string = paths.globalRoot): {
  config: Record<string, unknown>; sources: Record<string, ConfigSource>; errors: string[]; warnings: string[]; globalFile: string; globalReadFailed?: boolean;
} {
  const layers = configLayers(cwd, localRoot, globalRoot);
  const g = normalizeLearningPasses(layers.global.config);
  const p = normalizeLearningPasses(layers.local.config);
  const all = { ...DEFAULTS, ...g, ...p };
  const sources: Record<string, ConfigSource> = Object.fromEntries(Object.keys(all).map(key =>
    [key, Object.hasOwn(p, key) ? "local" : Object.hasOwn(g, key) ? "global" : "default"]));
  for (const [key, fallback] of Object.entries(COMPACTION_DEFAULTS)) {
    const localValid = Object.hasOwn(p, key) && !compactionConfigError(key, p[key]);
    const globalValid = Object.hasOwn(g, key) && !compactionConfigError(key, g[key]);
    all[key] = localValid ? p[key] : globalValid ? g[key] : fallback;
    sources[key] = localValid ? "local" : globalValid ? "global" : "default";
  }
  for (const key of GLOBAL_ONLY_CONFIG_KEYS) {
    all[key] = Object.hasOwn(g, key) ? g[key] : DEFAULTS[key];
    sources[key] = Object.hasOwn(g, key) ? "global" : "default";
  }
  for (const [key, fallback] of Object.entries(ROUTING_SAFETY_DEFAULTS)) {
    const localEnables = p[key] === true;
    const globalValue = g[key];
    all[key] = localEnables ? true : typeof globalValue === "boolean" ? globalValue : fallback;
    sources[key] = localEnables ? "local" : typeof globalValue === "boolean" ? "global" : "default";
  }
  const globalAccent = storedAccent(g[ACCENT_KEY]);
  all[ACCENT_KEY] = globalAccent ? globalAccent.id : DEFAULTS[ACCENT_KEY];
  sources[ACCENT_KEY] = globalAccent ? "global" : "default";
  for (const [key, fallback] of Object.entries(DECISION_SHORTCUT_DEFAULTS)) {
    const localKey = decisionShortcut(p[key]);
    const globalKey = decisionShortcut(g[key]);
    all[key] = localKey ?? globalKey ?? fallback;
    sources[key] = localKey ? "local" : globalKey ? "global" : "default";
  }
  const localIcons = isIconStyle(p["ui.icons"]);
  const globalIcons = isIconStyle(g["ui.icons"]);
  all["ui.icons"] = localIcons ? p["ui.icons"] : globalIcons ? g["ui.icons"] : DEFAULTS["ui.icons"];
  sources["ui.icons"] = localIcons ? "local" : globalIcons ? "global" : "default";
  const localNotice = isUpdateNoticeMode(p["ui.updateNotice"]), globalNotice = isUpdateNoticeMode(g["ui.updateNotice"]);
  all["ui.updateNotice"] = localNotice ? p["ui.updateNotice"] : globalNotice ? g["ui.updateNotice"] : DEFAULT_UPDATE_NOTICE;
  sources["ui.updateNotice"] = localNotice ? "local" : globalNotice ? "global" : "default";
  if (!isIntroStyle(all["ui.intro"])) {
    all["ui.intro"] = DEFAULT_INTRO_STYLE;
    sources["ui.intro"] = "default";
  }
  for (const key of INPUT_APPEARANCE_BOOLEAN_KEYS) {
    const localValid = typeof p[key] === "boolean", globalValid = typeof g[key] === "boolean";
    all[key] = localValid ? p[key] : globalValid ? g[key] : DEFAULTS[key];
    sources[key] = localValid ? "local" : globalValid ? "global" : "default";
  }
  const usage = readUsageConfig(g, p).value;
  for (const [key, value] of Object.entries({
    "usage.calibration": usage.calibration, "usage.footer": usage.footer, "usage.counter.poll": usage.counterPoll,
    "usage.alerts.sessionCredits": usage.alertsSessionCredits, "usage.alerts.runCredits": usage.alertsRunCredits,
    "usage.monthlyBudget": usage.monthlyBudget,
  })) {
    all[key] = value;
    sources[key] = Object.hasOwn(g, key) && !usageConfigError(key, g[key]) ? "global" : "default";
  }
  if ("models.defaults" in g || "models.defaults" in p) {
    const global = roleMap(g["models.defaults"]);
    const local = roleMap(p["models.defaults"]);
    all["models.defaults"] = { ...global, ...local };
    sources["models.defaults"] = Object.fromEntries(Object.keys({ ...global, ...local }).map(role =>
      [role, Object.hasOwn(local, role) ? "local" : "global"]));
  }
  return { config: all, sources, errors: layers.errors, warnings: layers.warnings, globalFile: layers.globalFile,
    ...(layers.global.error ? { globalReadFailed: true } : {}) };
}

export interface ConfigWriteResult {
  ok: true; op: "set" | "unset"; key: string; value: unknown;
  scope: "local" | "global"; file: string; shadowedBy?: "local"; notice?: string;
}

export function controlConfig(op: "set" | "unset", cwd: ConfigProject, key: string, value?: unknown, scope?: "local" | "global"): ConfigWriteResult;
export function controlConfig(op: "get" | "set" | "unset", cwd: ConfigProject, key?: string, value?: unknown, scope?: "local" | "global"): unknown;
export function controlConfig(op: "get" | "set" | "unset", cwd: ConfigProject, key?: string, value?: unknown, scope: "local" | "global" = "local"): unknown {
  if (op === "get") {
    const all = configValues(cwd).config;
    return key === undefined ? all : all[key];
  }
  if (scope !== "local" && scope !== "global") throw new Error("control config: scope must be global or local");
  if (key === undefined) throw new Error(`control config ${op}: key required`);
  if (op === "set" && GLOBAL_ONLY_CONFIG_KEYS.includes(key) && scope !== "global") {
    throw new Error(`${key} is global-only; use scope:"global"`);
  }
  if (op === "set" && (key === "models.workerRouting" || key === "models.workerPremiumLimit")) {
    // Validate each write independently, including a limit set while routing is off.
    const policy = key === "models.workerRouting" ? parseWorkerPolicy(value ?? null, undefined) : parseWorkerPolicy(true, value ?? null);
    if (policy.kind === "invalid") throw new Error(policy.reason);
  }
  if (op === "set" && key === ACCENT_KEY && !storedAccent(value)) {
    throw new Error(`${ACCENT_KEY} must be a /color palette name`);
  }
  if (isUsageConfigKey(key)) {
    if (op === "set" && scope !== "global") throw new Error(`${key} is global-only; use scope:"global"`);
    const error = op === "set" ? usageConfigError(key, value) : undefined;
    if (error) throw new Error(error);
  }
  if (op === "set" && Object.hasOwn(DECISION_SHORTCUT_DEFAULTS, key)) {
    value = decisionShortcut(value);
    if (!value) throw new Error(`${key} must be ${DECISION_SHORTCUT_FORMAT}`);
  }
  const valueError = op === "set" ? compactionConfigError(key, value) ?? routingSafetyConfigError(key, value, scope) : undefined;
  if (valueError) throw new Error(valueError);
  if (op === "set" && key === "ui.updateNotice" && !isUpdateNoticeMode(value)) {
    throw new Error("ui.updateNotice must be intro or off");
  }
  // Ordinary edits stay local unless the caller explicitly chooses global.
  // Native path resolution supports a not-yet-created cwd. Check both its
  // original and canonical spelling for linked ancestors before creating it.
  let localProject = cwd;
  if (scope === "local" && typeof cwd === "string") {
    if (existsSync(cwd)) localProject = resolveProject(cwd, { mode: "read-only" });
    else checkMissingConfigCwd(cwd);
  }
  const root = scope === "global" ? paths.globalRoot : configStateRoot(localProject);
  const file = configFile(root);
  assertTestConfigPath(file);
  if (scope === "local" && typeof localProject !== "string" && localProject.storage === "private") {
    ensurePrivateWorktreeDirectory(localProject);
  } else mkdirSync(root, { recursive: true });
  const cur = readJson(file);
  const existed = Object.hasOwn(cur, key);
  const timeoutMax = key === "skills.reviewer.timeoutMs" ? 600000 : 120000;
  if (op === "set" && ["memory.reviewer.timeoutMs", "skills.reviewer.timeoutMs"].includes(key) &&
    (typeof value !== "number" || !Number.isInteger(value) || value < 1000 || value > timeoutMax)) {
    throw new Error(`${key} must be an integer from 1000 to ${timeoutMax} ms`);
  }
  if (op === "set" && ["memory.reviewer.thinking", "skills.reviewer.thinking"].includes(key) &&
    !isThinkingLevel(value)) {
    throw new Error(`${key} thinking must be one of ${THINKING_LEVELS.join(", ")}`);
  }
  if (op === "set" && key === "subagents.extensions" &&
    !isAbsolutePathList(value)) {
    throw new Error("subagents.extensions must be a JSON array of absolute file paths");
  }
  if (op === "set" && key === "subagents.profiles.reviewer.excludeTools" && !isToolSelectorList(value)) {
    throw new Error(`${key} must be a JSON array of nonempty tool selectors without whitespace or commas`);
  }
  if (op === "set" && INPUT_APPEARANCE_BOOLEAN_KEYS.includes(key) && typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean`);
  }
  if (op === "set" && key === "ui.icons" && !isIconStyle(value)) {
    throw new Error("ui.icons must be text or nerd");
  }
  if (op === "set" && key === "subagents.childMode" && value !== "rpc" && value !== "print") {
    throw new Error("subagents.childMode must be rpc or print");
  }
  if (op === "unset") {
    // Only the snapshot cap accepts unlimited. Other keys inherit after deletion.
    const global = key === "memory.snapshotCharCap"
      ? (scope === "global" ? cur : readJson(configFile(paths.globalRoot))) : {};
    if (Object.hasOwn(global, key)) cur[key] = "unlimited";
    else delete cur[key];
  } else cur[key] = value;
  let shadowed = false;
  if (scope === "global" && !isUsageConfigKey(key) && !GLOBAL_ONLY_CONFIG_KEYS.includes(key)) {
    const local = readLayer(configFile(configStateRoot(cwd))).config;
    shadowed = Object.hasOwn(ROUTING_SAFETY_DEFAULTS, key) ? local[key] === true : Object.hasOwn(local, key);
  }
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  assertTestConfigPath(temp);
  try {
    writeFileSync(temp, JSON.stringify(cur, null, 2), { flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  const notice = op === "unset" && scope === "local" && isUsageConfigKey(key)
    ? existed
      ? `removed the ignored local value; the global value is unchanged: ${JSON.stringify(controlConfig("get", cwd, key))}`
      : "no local value to remove; usage keys are global-only, use --global to reset the global value"
    : undefined;
  return { ok: true, op, key, value: cur[key], scope, file, ...(shadowed ? { shadowedBy: "local" } : {}), ...(notice ? { notice } : {}) };
}

// ── doctor ──
export function controlDoctor(cwd: string, sessionId?: string, bundle?: LoadedBundle, usage?: ReturnType<typeof usageDoctorLines>, resolvedProject?: ProjectInfo): { ok: boolean; lines: string[] } {
  const lines: string[] = ["## spider doctor", ""];
  if (bundle) lines.push(bundleDoctorLine(bundle));
  let ok = true;
  try {
    for (const collection of bundledSkillCollections()) {
      lines.push(`- ${collection.source} skills: ${collection.directory} (${collection.skills.length} skills)`);
      if (collection.skills.length === 0) ok = false;
    }
  } catch (error) {
    ok = false;
    lines.push(`- bundled skills: FAILED (${safeReviewError(error)})`);
  }
  const project = () => resolvedProject ??= resolveSessionRunProject(cwd, sessionId ?? "", "read-only");
  let drainEnabled: boolean | undefined;
  let usageConfig = readUsageConfig({}, {}).value;
  try {
    const values = configValues(project());
    for (const error of values.errors) {
      if (values.warnings.includes(error)) lines.push(`- config: ${error}`);
      else { ok = false; lines.push(`- config: FAILED (${error})`); }
    }
    const legacyCompaction = legacyCompactionPath(values.config);
    if (legacyCompaction) { ok = false; lines.push(`- ${legacyCompactionWarning(legacyCompaction)}`); }
    drainEnabled = values.config["embeddings.drain"] !== false;
    usageConfig = readUsageConfig(values.config, {}).value;
  } catch (error) { ok = false; lines.push(`- config: FAILED (${String(error)})`); }
  if (drainEnabled === false) lines.push("- embeddings: drain disabled; queue age is informational");

  const checkRoaming = (db: Db, scope: string): void => {
    try {
      if (upgradeDiagnostic(db).length) {
        ok = false;
        lines.push(`- Ledger (${scope}) held; run spider roam doctor`);
      }
    } catch {
      ok = false;
      lines.push(`- Ledger (${scope}) unavailable; run spider roam doctor`);
    }
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'roam_meta'").get()) return;
      const meta = db.prepare("SELECT store_key, capture_enabled, roamable, problem FROM roam_meta WHERE id = 1").get() as
        { store_key: string | null; capture_enabled: number; roamable: number; problem: string | null } | undefined;
      if (!meta || meta.roamable !== 1 || meta.problem) {
        const disabled = meta && meta.store_key === null && meta.capture_enabled === 0;
        if (!disabled) ok = false;
        lines.push(`- roaming (${scope}): ${disabled ? "disabled; " : ""}${safeReviewError(meta?.problem ?? "store is not roamable")}`);
      }
    } catch (error) {
      ok = false;
      lines.push(`- roaming (${scope}): FAILED (${safeReviewError(error)})`);
    }
  };

  const checkVectors = (db: Db, scope: string): void => {
    try {
      const state = getVectorState(db);
      const drain = getEmbedDrainState(db);
      const at = (ts?: number) => ts === undefined ? "never" : new Date(ts).toISOString();
      lines.push(`- vector recall (${scope}): mapped=${state.mapped} indexed=${state.indexed} missing=${state.missing} pending=${state.pending} retried=${state.retried} dead=${state.dead} oldest_queued=${at(drain.oldestQueuedAt)} ${process.env.PI_SUBAGENT_CHILD === "1" ? "runtime history unavailable in child sessions" : `last_attempt=${at(drain.lastAttemptAt)} last_drain=${at(drain.lastDrainAt)}`} last_error=${drain.lastError ?? "none"} drain_errors=${drain.errors} (drain history: this runtime)`);
      if (state.dead > 0) lines.push(`- vector recall (${scope}): warning: ${state.dead} dead rows are skipped after five failures; re-index or replace the owner to retry`);
      const lease = getEmbedLeaseState(db.raw.name);
      if (lease) lines.push(`- embedding lease (${scope}): pid=${lease.pid ?? "unknown"} age_ms=${Math.round(lease.ageMs)} stale=${lease.stale}`);
      if (state.missing > 0 || state.retried > 0
        || ((state.pending + state.retried > 0 || state.dead === 0) && (drain.lastErrorAt ?? 0) > (drain.lastDrainAt ?? 0))
        || (drainEnabled !== false && drain.oldestQueuedAt !== undefined && Date.now() - drain.oldestQueuedAt > 10 * 60 * 1000)) ok = false;
    } catch (error) {
      ok = false;
      lines.push(`- vector recall (${scope}): FAILED (${safeReviewError(error)})`);
    }
  };

  // 1. native deps load
  let vecOk = false;
  try {
    const g = openGlobalReadOnly();
    if (!g) lines.push("- global DB absent");
    else try {
      lines.push(`- better-sqlite3: loaded (journal_mode=${String(g.pragma("journal_mode"))})`);
      lines.push(`- global DB migrations/schema: user_version=${String(g.pragma("user_version"))}`);
      checkRoaming(g, "global");
      try { g.loadVec(); vecOk = true; } catch (e) { ok = false; lines.push(`- sqlite-vec: FAILED (${(e as Error).message})`); }
      if (vecOk) {
        lines.push("- sqlite-vec: loaded (vec0 vectors table ready)");
        lines.push("- vector recall (global): lexical only; no background inference");
      }
    } finally { g.close(); }
  } catch (e) {
    ok = false;
    lines.push(`- better-sqlite3: FAILED (${(e as Error).message})`);
  }

  // 2. project registry integrity
  try {
    const info = project();
    lines.push(`- registry: project_key=${info.projectKey.slice(0, 24)}… db=${info.dbPath}`);
    const inspect = (db: Db | undefined, scope: string): void => {
      if (!db) { lines.push(`- vector recall (${scope}): DB absent (no queue/index yet)`); return; }
      try { checkRoaming(db, scope); checkVectors(db, scope); } finally { db.close(); }
    };
    inspect(openProjectReadOnly(info), "worktree");
    inspect(openRepoReadOnly(info), "repo");
    const runs = openProjectReadOnly(info);
    if (runs) {
      let global: Db | undefined;
      try {
        if (sessionId) global = openGlobalReadOnly();
        const children = diagnoseDurableChildren({ db: runs, globalDb: global, sessionId });
        if (!children.length) lines.push('- subagent supervisors: no active runs');
        for (const child of children) {
          const orphaned = child.supervisor !== 'alive';
          const leaked = !['queued', 'running', 'paused', 'waiting'].includes(child.status);
          if (orphaned || leaked) ok = false;
          lines.push(`- subagent ${child.runId}: ${orphaned ? 'ORPHANED' : leaked ? 'STOPPING' : child.owner === 'detached' ? 'running independently' : 'attached'} supervisor=${child.supervisor} child=${child.child} status=${child.status}${child.supervisorPid ? ` supervisor_pid=${child.supervisorPid}` : ''}${child.childPid ? ` child_pid=${child.childPid}` : ''}`);
        }
      } finally { runs.close(); global?.close(); }
    }
  } catch (e) {
    ok = false;
    lines.push(`- registry: FAILED (${(e as Error).message})`);
  }

  const errors = getVectorErrors();
  lines.push(`- vector errors (this process): insert=${errors.insert} knn=${errors.knn} repair=${errors.repair}${errors.lastError ? ` last=${errors.lastError}` : ""}`);
  // Historical counters are informational; persisted gaps and current drain health drive ok.
  const workerErrors = getEmbeddingRuntimeErrors();
  if (workerErrors.errors > 0) {
    if ((workerErrors.lastErrorAt ?? 0) > (workerErrors.lastDrainAt ?? 0)) ok = false;
    lines.push(`- embedding worker: errors=${workerErrors.errors} last_error=${workerErrors.lastError}`);
  }

  // 3. embedding provider reachability — lazy, not exercised in Phase 0
  const provider = getEmbedderState();
  lines.push(`- embeddings: fastembed worker state=${provider.state} drain=${drainEnabled === undefined ? "unavailable" : drainEnabled ? "enabled" : "disabled"}${provider.lastError ? ` last_error=${provider.lastError}` : ""}`);
  if (provider.state === "unavailable") ok = false;

  const usageReport = usage ?? usageDoctorLines({ health: null, counter: null, backfill: "pending", reconciliation: null, errorCode: null }, usageConfig);
  ok &&= usageReport.ok;
  lines.push(...usageReport.lines);
  return { ok, lines };
}
