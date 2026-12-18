import type { ThinkingLevel } from "@spider/db-core";

export const ROUTE_REFS = Object.freeze({
  routine: "",
  intensive: "",
  integration: "",
  difficult: "",
  architecture: "",
});

export type Slot = keyof typeof ROUTE_REFS;
export type WorkerPolicy =
  | { kind: "off" }
  | { kind: "invalid"; reason: string }
  | { kind: "on"; routes: Readonly<Record<Slot, string>>; premiumLimit: number };
export type ExactPick = { model: string; thinking?: ThinkingLevel };

export function parseWorkerPolicy(_enabled: unknown, _premiumLimit: unknown): WorkerPolicy {
  return { kind: "off" };
}

export function eligibleCopilot(_registry: unknown, _parentModel?: string): boolean {
  return true;
}

export function assertExact(_registry: unknown, _pick: ExactPick): void {}
