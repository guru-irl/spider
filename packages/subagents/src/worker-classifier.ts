import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelUsage } from "./usage";
import type { Slot } from "./worker-policy";

export type Shape = "single" | "tasks" | "chain" | "pipeline";
export type Brief = { shape: Shape; task: string };
export type Reason = "classified" | "insufficient" | "unavailable" | "timeout" | "error" | "malformed" | "uncertain";
export type Decision = { slot: Slot; reason: Reason };

export function metadata(_brief: Brief): ClassifierContext["state"] | undefined {
  return undefined;
}

export function decide(_result: ClassifierResult): Decision {
  return { slot: "routine", reason: "unavailable" };
}

export async function classifyBriefs(
  _registry: unknown, briefs: readonly Brief[], _signal?: AbortSignal, _onUsage?: (entry: ModelUsage) => void,
): Promise<Decision[]> {
  return briefs.map(() => ({ slot: "routine", reason: "unavailable" }));
}
