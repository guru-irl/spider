import { join } from "node:path";
import { isThinkingLevel, resolveThinking, thinkingFromModel, stripThinkingSuffix, type ThinkingModel } from "@spider/db-core";
import { catalog, resolveRoleDefaults, type ModelEntry, type EnumeratedModel } from "@spider/models";
import { readOrganismConfig } from "@spider/organism";
import { assignmentResolver, assertExact, eligibleCopilot, parseWorkerPolicy } from "@spider/subagents";
import { backgroundModel, configuredAux, BACKGROUND_THINKING } from "./background-model";
import { MODEL_ROLES, CONFIGURABLE_MODEL_ROLES, type ModelAssignment } from "@spider/ui";
import { DEFAULTS, configValues, controlConfig, modelDefaultLayers, modelDefaultLayerForEdit, configStateRoot, type ConfigProject } from "../control.js";

function refOf(m: { provider: string; id: string }): string {
  return `${m.provider}/${m.id}`;
}

// Known-stale provider prefixes we've actually shipped by mistake -> their real pi
// provider id. `copilot` is not a provider id anywhere in spider or pi (the only
// `copilot` string in the tree is the unrelated embeddings backend in
// packages/ui/src/screens/config-schema.ts); the real id pi reports is `github-copilot`.
const STALE_PROVIDER_PREFIX: Record<string, string> = { copilot: "github-copilot" };

/** Normalise a known-stale provider prefix onto its corrected form, but ONLY when the
 *  corrected ref actually resolves in the live catalog -- otherwise leave it alone (so the
 *  caller's normal "unknown ref" rejection still applies to genuinely bad prefixes). A bare
 *  id (no `/`) or an already-correct ref passes through untouched. */
function normalizeStaleProvider(ref: string, models: ModelEntry[]): string {
  const slash = ref.indexOf("/");
  if (slash < 0) return ref;
  const corrected = STALE_PROVIDER_PREFIX[ref.slice(0, slash)];
  if (!corrected) return ref;
  const candidate = `${corrected}${ref.slice(slash)}`;
  return models.some((m) => refOf(m) === candidate) ? candidate : ref;
}

/** True when `ref` names a model the live catalog actually has: a fully-qualified
 *  `provider/id` match, or a bare id present under ANY provider. */
function isKnownRef(ref: string, models: ModelEntry[]): boolean {
  return models.some((m) => refOf(m) === ref || m.id === ref);
}

/** Persist a role→model default under `models.defaults`. Rejects an unknown role, and
 *  rejects a ref absent from the live catalog (listing the valid refs) -- models.defaults
 *  used to be write-only: `control models set` wrote it, `control models` displayed it back,
 *  and NOTHING ever validated or consumed it, so a bad ref just silently never resolved at
 *  spawn time. Known-stale provider prefixes (`copilot/` -> `github-copilot/`) are
 *  normalised first, before validation. */
export function setModelDefault(cwd: ConfigProject, role: string, ref: string, models: ModelEntry[]): { ok: boolean; error?: string; shadowedBy?: { ref: string; file: string }; errors?: string[] } {
  if (!CONFIGURABLE_MODEL_ROLES.includes(role)) {
    const reason = MODEL_ROLES.includes(role) ? `model default '${role}' is not used by Spider` : `unknown role '${role}'`;
    return { ok: false, error: `${reason} (valid: ${CONFIGURABLE_MODEL_ROLES.join(", ")})` };
  }
  const thinking = thinkingFromModel(ref);
  const base = normalizeStaleProvider(stripThinkingSuffix(ref)!, models);
  const normalized = thinking ? `${base}:${thinking}` : base;
  if (!isKnownRef(base, models)) {
    const valid = models.map(refOf).join(", ");
    return { ok: false, error: `unknown model '${ref}' (valid: ${valid || "no models available"})` };
  }
  const next = { ...modelDefaultLayerForEdit(cwd, "global"), [role]: normalized };
  controlConfig("set", cwd, "models.defaults", next, "global");
  const { local, errors } = modelDefaultLayers(cwd);
  return {
    ok: true,
    ...(local[role] === undefined ? {} : { shadowedBy: { ref: local[role], file: join(configStateRoot(cwd), "config.json") } }),
    ...(errors.length ? { errors } : {}),
  };
}

/** Remove only this role from the worktree-local override; other roles and settings survive. */
export function clearLocalModelDefault(cwd: ConfigProject, role: string): { ok: boolean; cleared?: boolean; error?: string } {
  if (!MODEL_ROLES.includes(role)) return { ok: false, error: `unknown role '${role}' (valid: ${MODEL_ROLES.join(", ")})` };
  const local = modelDefaultLayerForEdit(cwd, "local");
  if (!Object.hasOwn(local, role)) return { ok: true, cleared: false };
  const next = { ...local };
  delete next[role];
  controlConfig("set", cwd, "models.defaults", next);
  return { ok: true, cleared: true };
}

// Enumerate the models the user can ACTUALLY USE.
//
// pi exposes two methods and they are wildly different: getAll() is the entire models.json
// provider catalogue (~800 entries across bedrock/openrouter/vertex/... , nearly all
// unusable), while getAvailable() is filtered to providers with configured auth -- i.e.
// what the subscription actually grants. `spider control models` is a "what can I run?"
// question, so getAvailable() is the correct source. getAll() is kept only as a fallback
// for hosts that predate it.
//
// Field names are pi's, not ours: `reasoning` (not `thinking`), and vision is derived from
// `input` containing "image" (there is no `vision` flag).
function enumerate(registry: unknown): EnumeratedModel[] {
  const r = registry as {
    getAll?: () => unknown[];
    getAvailable?: () => unknown[];
  } | undefined;

  const source =
    typeof r?.getAvailable === "function" ? r.getAvailable()
    : typeof r?.getAll === "function" ? r.getAll()
    : undefined;
  if (!source) return [];

  return (source as Array<Record<string, unknown>>).map((m) => {
    const input = Array.isArray(m.input) ? (m.input as unknown[]).map(String) : [];
    return {
      provider: String(m.provider ?? ""),
      id: String(m.id ?? ""),
      available: true, // by construction: everything here is usable
      thinking: !!m.reasoning,
      thinkingLevelMap: m.thinkingLevelMap as ThinkingModel["thinkingLevelMap"],
      vision: input.includes("image"),
      ctx: Number(m.contextWindow ?? 0) || undefined,
    };
  });
}

/** Build the catalog of USABLE models from pi's live registry, degrading to [] on any error.
 *  Pass the ExtensionContext's `modelRegistry`, not the extension API. */
export function listCatalog(registry: unknown): ModelEntry[] {
  try {
    return catalog(() => enumerate(registry));
  } catch {
    return [];
  }
}

/** The picker still needs the catalog. The tool result carries only active assignments. */
export function assignedModels(project: ConfigProject, registry: unknown, parent?: string): {
  assignments: ModelAssignment[]; sources: Record<string, string>; errors: string[];
  routing?: { enabled: boolean; eligible: boolean; premiumLimit: number; planner: string;
    candidates: Array<{ slot: string; ref: string; ready: boolean }> };
} {
  const { config, sources, errors, globalReadFailed } = configValues(project);
  const available = listCatalog(registry);
  const defaults = resolveRoleDefaults(available, config["models.defaults"] as Record<string, string> | undefined);
  const origins = sources["models.defaults"] as Record<string, string> | undefined;
  const resolve = assignmentResolver(registry, defaults, parent);
  const assignments: ModelAssignment[] = [];
  const agentSources: Record<string, string> = {};
  const byRef = new Map(available.map(entry => [refOf(entry), entry]));
  for (const role of CONFIGURABLE_MODEL_ROLES) {
    const { key, model, resolution, markers, invalidSuffix } = resolve(role === "worker_complex"
      ? { agent: "worker", profile: "complex" } : { agent: role });
    const source = origins?.[key] ?? (defaults[key] !== undefined ? "default" : "parent");
    const unavailable = !model || !byRef.has(model);
    if (defaults[role] !== undefined) agentSources[role] = source;
    assignments.push({ role, model, source, ...markers, thinking: resolution.effective,
      requested: resolution.requested, supported: resolution.supported, unavailable,
      invalid: defaults[key] !== undefined && (!model || /\s/.test(model) || (unavailable && invalidSuffix)) });
  }

  const automation = (role: string, model: string, level: unknown, modelKey?: string, thinkingKey?: string) => {
    const entry = byRef.get(model);
    const invalid = !isThinkingLevel(level) || !/^[^/\s]+\/\S+$/.test(model);
    const resolution = resolveThinking(entry && { reasoning: entry.thinking, thinkingLevelMap: entry.thinkingLevelMap }, isThinkingLevel(level) ? level : undefined);
    const source = modelKey ? String(sources[modelKey] ?? "default") : "default";
    const thinkingSource = thinkingKey ? String(sources[thinkingKey] ?? "default") : "default";
    assignments.push({ role, model, source, thinkingSource, invalid, unavailable: !entry,
      requested: resolution.requested, thinking: resolution.effective, supported: resolution.supported });
  };
  if (readOrganismConfig(config).enabled) {
    const aux = configuredAux(config);
    try {
      automation("background_review", backgroundModel(aux, available), BACKGROUND_THINKING, aux.sourceKey);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      assignments.push({ role: "background_review", invalid: true, source: aux.sourceKey ? String(sources[aux.sourceKey] ?? "default") : "default" });
    }
  }
  for (const [role, prefix] of [["memory_review", "memory.reviewer"], ["skill_review", "skills.reviewer"]]) {
    if (config[`${prefix}.enabled`] === false) continue;
    const model = config[`${prefix}.model`];
    if (typeof model !== "string") errors.push(`invalid ${prefix}.model: using the default`);
    automation(role, typeof model === "string" ? model : String(DEFAULTS[`${prefix}.model`]), config[`${prefix}.thinking`], typeof model === "string" ? `${prefix}.model` : undefined, `${prefix}.thinking`);
  }
  const summary = config["compaction.summaryModel"];
  if (typeof summary === "string") automation("compaction", summary, config["compaction.summaryThinking"], "compaction.summaryModel", "compaction.summaryThinking");
  const manual = { assignments, sources: agentSources, errors };
  const policy = parseWorkerPolicy(config["models.workerRouting"], config["models.workerPremiumLimit"]);
  if (globalReadFailed || policy.kind !== "on" || !eligibleCopilot(registry, parent)) return manual;
  // Local availability only. Never discover or call a classifier to display assignments.
  const candidates = Object.entries(policy.routes).map(([slot, ref]) => {
    try {
      assertExact(registry, { model: stripThinkingSuffix(ref)!, thinking: thinkingFromModel(ref) });
      return { slot, ref, ready: true };
    } catch {
      return { slot, ref, ready: false };
    }
  });
  return { ...manual, routing: { enabled: true, eligible: true, premiumLimit: policy.premiumLimit,
    planner: policy.routes.architecture, candidates } };
}
