import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { complete, pick, type UsageSinkFactory } from "@spider/models";
import statusReport from "../../../pstack/skills/status-report/SKILL.md?raw";
import showMeYourWork from "../../../pstack/skills/show-me-your-work/SKILL.md?raw";
import unslop from "../../../pstack/skills/unslop/SKILL.md?raw";
import bro from "../../../pstack/skills/bro/SKILL.md?raw";
import { backgroundModel, configuredAux, BACKGROUND_THINKING } from "../control/background-model";
import { listCatalog } from "../control/models-cmd";
import type { ReporterModel, ReporterRun } from "./reporter";

// Static package imports keep user skill paths and loaded session skills out of the reporter.
const skills: ReporterRun["skills"] = Object.freeze({
  "status-report": statusReport,
  "show-me-your-work": showMeYourWork,
  unslop,
  bro,
});

export interface ReportModelProviderOptions {
  /** Current authenticated session registry, not the parent session model. */
  registry(): unknown;
  /** Current host-controlled configuration, read on each resolution. */
  config(): unknown;
  /** Host-owned session accounting, bound anew for each completion. */
  usage?: UsageSinkFactory;
}

/** Values for createReportFlow. Resolve after the request commits and before leasing. */
export function createReportModelProvider(options: ReportModelProviderOptions): {
  readonly skills: ReporterRun["skills"];
  resolveModel(): ReporterModel | undefined;
} {
  return {
    skills,
    resolveModel() {
      try {
        const registry = options.registry() as Partial<ModelRegistry> | undefined;
        // listCatalog also supports getAll for older hosts, but that list is not authenticated.
        if (typeof registry?.getAvailable !== "function" || typeof registry.find !== "function" ||
            typeof registry.streamSimple !== "function") return undefined;
        const available = listCatalog(registry);
        const ref = backgroundModel(configuredAux(options.config()), available);
        const entry = available.find(m => m.available && `${m.provider}/${m.id}` === ref);
        if (!entry) return undefined;
        const handle = registry.find(entry.provider, entry.id);
        if (!handle || handle.provider !== entry.provider || handle.id !== entry.id) return undefined;
        const selected = pick(available, { model: ref }, {});
        if (selected.entry.provider !== entry.provider || selected.entry.id !== entry.id) return undefined;
        const authenticated = registry as ModelRegistry;
        const scopedRegistry: Pick<ModelRegistry, "find" | "streamSimple"> = {
          find(provider, id) {
            if (provider !== entry.provider || id !== entry.id ||
                !listCatalog(authenticated).some(m => m.available && m.provider === provider && m.id === id)) return undefined;
            const current = authenticated.find(provider, id);
            return current?.provider === provider && current.id === id ? current : undefined;
          },
          streamSimple: authenticated.streamSimple.bind(authenticated),
        };
        return (system, prompt, signal) => complete(selected, prompt, {
          registry: scopedRegistry, system, signal, thinkingLevel: BACKGROUND_THINKING, maxTokens: 4096,
          onUsage: options.usage?.("ledger-report"),
        });
      } catch {
        // Leave the request pending; the caller can still render the factual view.
        return undefined;
      }
    },
  };
}
