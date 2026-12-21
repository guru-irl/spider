import type { LinkOutcome, LinkRefusal, LinkRoster, LinkRosterOutcome } from "./roam-link.js";
import type { LinkAskOutcome } from "./broker/roam-link-client.js";
import type { IntercomTarget, LocalSessionInfo } from "./types.js";
import type { V0Text, V0ToolOptions } from "./roam-v0.js";
import type { MessageReceipt, SessionAddress, SessionEndpoint } from "./protocol.js";

export const INTERCOM_HOST_EVENT = "spider:intercom-host";
export const INTERCOM_RESOLVE_EVENT = "spider:intercom-resolve";
export interface IntercomHostRequest {
  sessionId: string;
  scopeId: string | null;
  activationEpoch: string;
  endpoint?: SessionEndpoint;
  refreshInitialHome?(): Promise<SessionEndpoint | undefined>;
  exclusion?(owner: SessionEndpoint): { excludedGeneration: string; complete: true } | undefined;
  reconcile?(messageId: string, owner: SessionEndpoint): Promise<MessageReceipt>;
  pendingOwn?(): Promise<readonly { messageId: string; owner: SessionEndpoint }[]>;
  home?(address: SessionAddress): { machineId: string; epoch: number } | null | "unknown";
}
export type IntercomRouteResolution =
  | { kind: "local" | "bridge"; to: string; address: SessionAddress }
  | { kind: "ambiguous" | "unknown"; reason?: string };
export interface IntercomResolveRequest {
  to: string;
  handled: boolean;
  respond(result: IntercomRouteResolution): void;
}


export type LinkTargetPlan = LinkRefusal | {
  kind: "remote";
  label: string;
  target: IntercomTarget & { machine: string; machineId: string };
  send(message: V0Text, signal?: AbortSignal): Promise<LinkOutcome>;
  ask(message: V0Text, timeoutMs: number, signal?: AbortSignal): Promise<LinkAskOutcome | Extract<LinkOutcome, { kind: "refused" }>>;
};

export interface LinkSessionPort {
  prepareLinkTarget(selector: string, signal?: AbortSignal): Promise<LinkTargetPlan>;
  listMachine?(machine: string, signal?: AbortSignal): Promise<LinkRosterOutcome>;
  reply(askId: string, message: V0Text, signal?: AbortSignal): Promise<LinkOutcome>;
}

export interface LinkToolOptions {
  homeEpoch(sessionId: string): number | undefined;
  registerLink(sessionId: string): boolean;
  forSession(source: LocalSessionInfo): LinkSessionPort;
  // Supply only when the hub advertises aggregation. Local list-cwd/status never call this.
  listLinkSessions?(signal?: AbortSignal): Promise<LinkRoster>;
  machineLabels?(): ReadonlyMap<string, string>;
}

export type RoamIntercomToolOptions = V0ToolOptions | LinkToolOptions;

export function qualifiedLinkSessionId(machine: string, sessionId: string): string {
  return `${encodeURIComponent(machine)}/${encodeURIComponent(sessionId)}`;
}
