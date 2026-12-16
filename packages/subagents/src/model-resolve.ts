import { stripThinkingSuffix, thinkingFromModel, resolveThinking, type ThinkingModel, type ThinkingResolution } from "@spider/db-core";

/**
 * Resolve a subagent model id to a provider-qualified ref.
 *
 * A bare model id (e.g. "gpt-6.1-sol") is passed verbatim to the child pi as
 * `--model gpt-6.1-sol`, which pi resolves to its DEFAULT provider for that
 * family (e.g. "openai"). If that provider isn't authenticated in the child's
 * environment the child dies at startup with "No API key found for <provider>" —
 * and because the spawner uses stdio:"ignore" the failure is silent (the run still
 * reports "done" with no output). Qualifying the id with the provider that pi
 * actually lists as AVAILABLE (e.g. "github-copilot/gpt-6.1-sol") routes the
 * child to an authenticated provider. Already-qualified refs pass through untouched.
 */
export interface ListedModel {
  provider?: string;
  providerId?: string;
  id: string;
  available?: boolean;
}

export function qualifyModelProvider(model: string | undefined, list: ListedModel[]): string | undefined {
  if (!model) return model; // undefined / "" pass through
  if (model.includes("/")) return model; // already provider-qualified
  try {
    const matches = (list ?? []).filter((m) => m.id === model || m.id.endsWith(`/${model}`));
    const pick = matches.find((m) => m.available !== false) ?? matches[0];
    if (!pick) return model;
    if (pick.id.includes("/")) return pick.id; // list already carries a qualified id
    const provider = pick.provider ?? pick.providerId;
    return provider ? `${provider}/${model}` : model;
  } catch {
    return model;
  }
}

/**
 * Resolve the model a spawned subagent should use, in precedence order:
 *   1. an explicit `model:` on the call
 *   2. the configured or host-resolved shipped default for the agent's role (`models.defaults[<role>]`,
 *      persisted via `control models set` and threaded in through ActionCtx — subagents
 *      cannot import @spider/host to read config directly)
 *   3. inherit the parent session's model (existing behaviour, kept as the last resort so
 *      nothing regresses when no default is configured)
 *
 * Before this, the spawn path did `m ?? parentModel` with no role lookup at all: `control
 * models set` wrote `models.defaults`, `control models` read it back for display, and
 * NOTHING else ever consumed it — a closed display loop that looked alive but did nothing.
 */
export function resolveRoleModel(
  explicit: string | undefined,
  role: string | undefined,
  defaults: Record<string, string> | undefined,
  parentModel: string | undefined,
): string | undefined {
  return explicit ?? (role ? defaults?.[role] : undefined) ?? parentModel;
}

/** Read pi's model list from the ModelRegistry on the ExtensionContext.
 *
 *  This used to read `pi.listModels()` / `pi.availableModels`. NEITHER EXISTS anywhere in
 *  pi — the real surface is `ExtensionContext.modelRegistry`, a ModelRegistry with
 *  `getAll()` / `getAvailable()` (dist/core/model-registry.d.ts). So this always returned
 *  [], `qualifyModelProvider` never found a match, and every bare model id was passed to
 *  the child unqualified — exactly the silent "No API key found" death this module exists
 *  to prevent. Passing provider-qualified refs by hand was a workaround for this bug.
 *
 *  Availability is membership in getAvailable(), not a field on the model. */
export function listPiModels(registry: unknown): ListedModel[] {
  try {
    const r = registry as { getAll?: () => unknown[]; getAvailable?: () => unknown[] } | undefined;
    if (!r) return [];
    const availableKeys = new Set<string>();
    const hasAvailability = typeof r.getAvailable === "function";
    const available = r.getAvailable?.() ?? [];
    if (hasAvailability) {
      for (const m of available as Array<Record<string, unknown>>) {
        availableKeys.add(`${String(m.provider ?? "")}/${String(m.id ?? "")}`);
      }
    }
    return ((r.getAll?.() ?? available) as Array<Record<string, unknown>>).map((m) => {
      const provider = String(m.provider ?? "");
      const id = String(m.id ?? "");
      return {
        provider,
        id,
        available: hasAvailability ? availableKeys.has(`${provider}/${id}`) : true,
      };
    });
  } catch {
    return [];
  }
}


/** Resolve capabilities from pi's public registry, never from family heuristics. */
export function resolveModelThinking(registry: unknown, ref?: string, requested?: string): ThinkingResolution {
  type List = () => Array<ThinkingModel & { provider: string; id: string }>;
  const r = registry as { find?: (provider: string, id: string) => ThinkingModel | undefined; getAll?: List; getAvailable?: List } | undefined;
  const slash = ref?.indexOf("/") ?? -1;
  let model: ThinkingModel | undefined;
  try {
    if (ref && slash > 0 && r?.find) model = r.find(ref.slice(0, slash), ref.slice(slash + 1));
    if (!model) model = (r?.getAll?.() ?? r?.getAvailable?.())?.find(m => `${m.provider}/${m.id}` === ref || m.id === ref);
  } catch { /* Missing capabilities must be reported as unknown, not claimed. */ }
  return resolveThinking(model, requested);
}

export const WORKER_PROFILES = ["regular", "complex"] as const;
export interface ModelRequest {
  agent?: string;
  profile?: typeof WORKER_PROFILES[number];
  model?: string;
  thinking?: string;
}

// A colon can belong to the ID itself. Check the full registry, not just the
// available models, before treating an unrecognized tail as a bad level.
function unknownThinkingSuffix(model: string | undefined, listed: ListedModel[]): boolean {
  if (!model || !model.includes(":")) return false;
  const known = (ref: string) => listed.some(m => m.id === ref || `${m.provider}/${m.id}` === ref);
  return !known(model) && known(model.slice(0, model.lastIndexOf(":")));
}

/** One resolution policy for the assignment card and all four launch shapes. */
export function assignmentResolver(registry: unknown, defaults: Record<string, string> = {}, parent?: string):
  (request: ModelRequest) => { key: string; model?: string; invalidSuffix: boolean; resolution: ThinkingResolution; markers: { fallback?: boolean; override?: boolean } } {
  const listed = listPiModels(registry);
  return ({ agent = "worker", profile, model: explicit, thinking }: ModelRequest) => {
    const complex = agent === "worker" && profile === "complex";
    const key = complex && defaults.worker_complex !== undefined ? "worker_complex" : agent;
    const full = resolveRoleModel(explicit, key, defaults, parent);
    const model = qualifyModelProvider(stripThinkingSuffix(full), listed);
    const resolution = resolveModelThinking(registry, model, thinking ?? thinkingFromModel(full));
    const markers = {
      ...(complex && key === "worker" && defaults.worker !== undefined && explicit === undefined ? { fallback: true } : {}),
      ...(explicit !== undefined || thinking !== undefined ? { override: true } : {}),
    };
    return { key, model, resolution, markers, invalidSuffix: unknownThinkingSuffix(model, listed) };
  };
}
