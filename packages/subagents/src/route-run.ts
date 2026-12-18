import type { ModelRequest } from "./model-resolve";
import type { ModelUsage } from "./usage";
import type { Decision, Shape } from "./worker-classifier";
import type { WorkerPolicy } from "./worker-policy";

export type RouteItem = ModelRequest & { task?: string; count?: number; context?: "fresh" | "fork" };
export type RouteChoice =
  | { kind: "legacy" }
  | { kind: "manual" }
  | { kind: "planner"; ref: string }
  | { kind: "worker"; ref: string; decision: Decision };

export async function routeRun(input: {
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
}): Promise<RouteChoice[]> {
  return input.items.map(() => ({ kind: "legacy" }));
}
