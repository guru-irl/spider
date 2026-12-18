import { stripThinkingSuffix, thinkingFromModel } from "@spider/db-core";
import type { ModelRequest } from "./model-resolve";
import type { ModelUsage } from "./usage";
import { classifyBriefs, type Brief, type Decision, type Shape } from "./worker-classifier";
import { assertExact, eligibleCopilot, ROUTE_REFS, type WorkerPolicy } from "./worker-policy";

export type RouteItem = ModelRequest & { task?: string; count?: number; context?: "fresh" | "fork" };
export type RouteChoice =
  | { kind: "legacy" }
  | { kind: "manual" }
  | { kind: "planner"; ref: string }
  | { kind: "worker"; ref: string; decision: Decision };

export function routeRun(input: {
  shape: Shape;
  items: readonly RouteItem[];
  baseTask?: string;
  planning: readonly boolean[];
  policy: WorkerPolicy;
  configuredModels?: Readonly<Record<string, string>>;
  parentModel?: string;
  registry: unknown;
  signal?: AbortSignal;
  onUsage?: (entry: ModelUsage) => void;
}): RouteChoice[] | Promise<RouteChoice[]> {
  const { shape, items, planning, configuredModels, policy, registry, parentModel, signal } = input;
  signal?.throwIfAborted();
  const workers: { index: number; copies: number; brief: Brief }[] = [];
  const planners: number[] = [];
  const choices = items.map((item, index): RouteChoice => {
    const agent = item.agent ?? "worker";
    const planner = agent === "planner" && planning[index];
    if (agent !== "worker" && !planner) return { kind: "legacy" };
    const pin = configuredModels?.[agent];
    const baseline = planner ? ROUTE_REFS.architecture : ROUTE_REFS.routine;
    if (item.model !== undefined || item.thinking !== undefined || item.profile !== undefined ||
        (pin !== undefined && pin !== baseline)) return { kind: "manual" };
    if (planner) planners.push(index);
    else {
      const task = item.task ?? (shape === "chain" && index === 0 ? input.baseTask : undefined) ?? "";
      workers.push({ index, copies: shape === "tasks" ? item.count ?? 1 : 1, brief: { shape, task } });
    }
    return { kind: "legacy" };
  });
  // Invalid policy is relevant only to automatic picks. Count validity also
  // matters for pinned copies: expansion and the card list must agree.
  const automatic = workers.length > 0 || planners.length > 0;
  const invalidCount = policy.kind === "on" && shape === "tasks" && items.some(({ count }) =>
    count !== undefined && (!Number.isSafeInteger(count) || count <= 0));
  if (policy.kind === "off" || (!automatic && !invalidCount) || !eligibleCopilot(registry, parentModel)) return choices;
  if (invalidCount) return Promise.reject(Error("Each parallel count must be a positive safe integer."));
  if (policy.kind === "invalid") return Promise.reject(Error(policy.reason));
  const { routes, premiumLimit } = policy;
  for (const index of planners) {
    if (shape !== "single" || items[index].context === "fork") return Promise.reject(Error("Use a fresh standalone planner for writing-plans."));
    choices[index] = { kind: "planner", ref: routes.architecture };
  }
  if (!workers.length) return checkedChoices();
  return classifyBriefs(registry, workers.map(worker => worker.brief), signal, input.onUsage).then(decisions => {
    signal?.throwIfAborted();
    if (!eligibleCopilot(registry, parentModel)) throw Error("Copilot is no longer configured for this dispatch.");
    let remaining = premiumLimit;
    for (const [i, decision] of decisions.entries()) {
      const { index, copies } = workers[i];
      if (decision.slot !== "routine") {
        if (copies > remaining) throw Error(`Worker routing premium limit ${premiumLimit} exceeded by ${decision.slot} (${copies} copies).`);
        remaining -= copies;
      }
      choices[index] = { kind: "worker", ref: routes[decision.slot], decision };
    }
    return checkedChoices();
  });

  function checkedChoices(): RouteChoice[] {
    for (const choice of choices) {
      if (choice.kind === "worker" || choice.kind === "planner") {
        assertExact(registry, { model: stripThinkingSuffix(choice.ref)!, thinking: thinkingFromModel(choice.ref) });
      }
    }
    signal?.throwIfAborted();
    return choices;
  }
}
