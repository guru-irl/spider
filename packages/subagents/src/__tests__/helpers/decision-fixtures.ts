import type { ClassifierChoiceAnswer, ClassifierResult, ModelTypeMap } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export function result(answer: ClassifierChoiceAnswer): ClassifierResult {
  return {
    api: "typesafe-system-one", provider: "github-copilot", model: "microsoft-decision-1",
    answers: { effort: answer }, stopReason: "stop", timestamp: 1,
  };
}

export function registryWith(classify: ModelRegistry["classify"]): Pick<ModelRegistry, "getAvailableOfType" | "classify"> {
  const models: { [K in keyof ModelTypeMap]: ModelTypeMap[K][] } = {
    chat: [], image: [], classifier: [{
      type: "classifier", api: "typesafe-system-one", provider: "github-copilot", id: "microsoft-decision-1",
      name: "Decision 1", baseUrl: "https://example.invalid", input: ["text"], contextWindow: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  };
  return {
    classify,
    async getAvailableOfType(type, provider) {
      return provider === "github-copilot" ? models[type] : [];
    },
  };
}
