import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolveThinking, type ThinkingLevel } from "@spider/db-core";
import { complete, pick, type ModelEntry, type UsageSinkFactory } from "@spider/models";
import statusReport from "../../../pstack/skills/status-report/SKILL.md?raw";
import showMeYourWork from "../../../pstack/skills/show-me-your-work/SKILL.md?raw";
import unslop from "../../../pstack/skills/unslop/SKILL.md?raw";
import bro from "../../../pstack/skills/bro/SKILL.md?raw";
import { backgroundModel, configuredAux, BACKGROUND_THINKING } from "../control/background-model";
import { listCatalog } from "../control/models-cmd";
import type { ReporterModel, ReporterModels, ReporterRun } from "./reporter";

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

const SECTION_THINKING = "high";
const OVERVIEW_THINKING = "low";

type Registry = Pick<ModelRegistry, "getAvailable" | "find" | "streamSimple">;
type Stream = ReturnType<Registry["streamSimple"]>;
type AssistantMessage = Awaited<ReturnType<Stream["result"]>>;

function authenticated(value: unknown): Registry {
  const registry = value as Registry | undefined;
  // listCatalog's legacy getAll path is not an authentication source.
  if (typeof registry?.getAvailable !== "function" || typeof registry.find !== "function" ||
      typeof registry.streamSimple !== "function") throw Error("Missing report registry");
  return registry;
}

function accepts(message: AssistantMessage, { provider, id }: ModelEntry): boolean {
  if (message.stopReason !== "stop" || message.provider !== provider || message.model !== id) return false;
  // Copilot can report a dated deployment of the requested model. Never normalize the requested handle.
  const reported = message.responseModel ?? message.model;
  if (reported !== id && !(provider === "github-copilot" && typeof reported === "string" &&
      reported.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "") === id)) return false;
  return Array.isArray(message.content) && message.content.every(block => block?.type === "thinking" ||
    (block?.type === "text" && typeof block.text === "string"));
}

function resolveModels(options: ReportModelProviderOptions): ReporterModels {
  const registry = authenticated(options.registry());
  const available = listCatalog(registry);
  const aux = configuredAux(options.config());
  const override = aux.provider || aux.model ? backgroundModel(aux, available) : undefined;

  function role(ref: string, thinkingLevel: ThinkingLevel): ReporterModel {
    const selected = pick(available, { model: ref, thinkingLevel });
    const { provider, id } = selected.entry;
    if (`${provider}/${id}` !== ref) throw Error("Unavailable report model");
    function handle(current: Registry) {
      const model = current.find(provider, id);
      if (model?.provider !== provider || model.id !== id ||
          (!override && resolveThinking(model, thinkingLevel).effective !== thinkingLevel)) {
        throw Error("Unavailable report handle");
      }
      return model;
    }
    handle(registry);
    return async (system, prompt, signal) => {
      signal.throwIfAborted();
      const current = authenticated(options.registry());
      let valid = false;
      const text = await complete(selected, prompt, {
        system, signal, maxTokens: 4096, onUsage: options.usage?.("ledger-report"),
        registry: {
          find() {
            if (!current.getAvailable().some(m => m.provider === provider && m.id === id)) return undefined;
            return handle(current);
          },
          streamSimple(model, context, request) {
            signal.throwIfAborted();
            const stream = current.streamSimple(model, context, request);
            // complete() reads result() once. Preserve its usage accounting even on invalid responses.
            async function result() {
              const message = await stream.result();
              valid = accepts(message, selected.entry);
              return message;
            }
            return Object.create(stream, { result: { value: result } });
          },
        },
      });
      signal.throwIfAborted();
      if (!valid) throw Error("Invalid report response");
      return text;
    };
  }
  if (override) {
    const configured = role(override, BACKGROUND_THINKING);
    return { section: configured, overview: configured };
  }
  return {
    section: role("github-copilot/gpt-6-luna", SECTION_THINKING),
    overview: role("github-copilot/gpt-6.1-terra", OVERVIEW_THINKING),
  };
}

/** Values for createReportFlow. Resolve after the request commits and before leasing. */
export function createReportModelProvider(options: ReportModelProviderOptions): {
  readonly skills: ReporterRun["skills"];
  resolveModel(): ReporterModels | undefined;
} {
  return {
    skills,
    resolveModel() {
      try {
        return resolveModels(options);
      } catch {
        // Leave the request pending; the caller can still render the factual view.
        return undefined;
      }
    },
  };
}
