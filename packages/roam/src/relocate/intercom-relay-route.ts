import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { decodeHubToBoxLinkOperation, identifier, type LinkResult } from "@spider/intercom/roam-link";
import type { LinkDispatchOperation } from "./intercom";
import { requestV0Read } from "./control-socket";
import { listV0RelayLinks, submitV0Relay } from "@spider/intercom/broker/roam-relay-client";
import { RELAY_RESULT_RESERVE_MS, type RelayLinkView, type RelaySubmit } from "@spider/intercom/relay-protocol";
import { V0_INTERCOM_BYTES, V0_INTERCOM_MS, type V0RouteResult } from "@spider/intercom/roam-v0";
import type { V0Routes } from "./intercom-routes";

export async function configuredRelayLinks(routes: V0Routes, signal?: AbortSignal): Promise<readonly RelayLinkView[]> {
  if (routes.version !== 2 || !routes.relays.length) return [];
  return (await listV0RelayLinks(routes.agentDir, signal)).filter(link => routes.relays.includes(link.relay.machineId));
}

export async function routeV0Relay(routes: V0Routes, localMachineId: string, targetLabel: string, submit: RelaySubmit,
  signal?: AbortSignal, deadline?: number): Promise<V0RouteResult> {
  const now = performance.now();
  const routeDeadline = Math.min(deadline ?? Infinity, now + V0_INTERCOM_MS);
  const budget = AbortSignal.timeout(Math.max(0, Math.floor(routeDeadline - now)));
  const routeSignal = signal ? AbortSignal.any([signal, budget]) : budget;
  const links = await configuredRelayLinks(routes, routeSignal);
  type Skip = NonNullable<V0RouteResult["relaySkips"]>[number];
  const relaySkips: Skip[] = [];
  const details = { targetMachine: targetLabel, relaySkips };
  for (const id of routes.relays) {
    if (id === localMachineId) continue;
    const link = links.find(view => view.relay.machineId === id);
    const alias = routes.sendTo.find(peer => peer.machineId === id)?.alias ??
      routes.acceptFrom.find(peer => peer.machineId === id)?.alias ?? link?.relay.alias ?? id;
    if (link?.state !== "up") {
      relaySkips.push({ relay: alias, reason: "down" });
      continue;
    }
    if (!link.reach.some(peer => peer.machineId === submit.target.machineId)) {
      relaySkips.push({ relay: alias, reason: "cannot reach the target" });
      continue;
    }
    const remainingMs = Math.floor(routeDeadline - performance.now());
    if (routeSignal.aborted || remainingMs <= RELAY_RESULT_RESERVE_MS) return { kind: "refused", code: "unreachable", ...details };
    const { attempted, outcome } = await submitV0Relay(routes.agentDir, id, submit, routeSignal, remainingMs);
    const routed = { ...details, path: `relay ${alias}` as const };
    // A reply lost after hand-off is unknown. Neither it nor a target refusal can be retried.
    if (attempted !== false) return { ...outcome, ...routed };
    let reason: Skip["reason"];
    switch (outcome.code) {
      case "relay-busy": reason = "busy"; break;
      case "handoff-expired":
      case "relay-stopping": reason = "down"; break;
      case "unreachable": reason = "cannot reach the target"; break;
      default: return { kind: "refused", code: outcome.code, ...routed };
    }
    relaySkips.push({ relay: alias, reason });
  }
  const code = relaySkips.some(skip => skip.reason === "busy") ? "relay-busy"
    : relaySkips.some(skip => skip.reason === "cannot reach the target") ? "relay-unreachable" : "no-relay";
  return { kind: "refused", code, ...details };
}


export async function currentHubLinkGeneration(root: string, machineId: string, signal?: AbortSignal): Promise<string | null> {
  const generation = await requestV0Read(root, "intercom-link-generation", { machineId }, signal);
  return identifier(generation) ? generation : null;
}

/** These are the only local submission paths for negotiated work. Neither retries. */
export async function submitHubLinkOperation(root: string, hubId: string, op: LinkDispatchOperation, signal?: AbortSignal): Promise<LinkResult> {
  let sent = false;
  try {
    const result = decodeHubToBoxLinkOperation(await requestV0Read(root, "intercom-link", op, signal,
      { timeoutMs: V0_INTERCOM_MS, replyBytes: V0_INTERCOM_BYTES + 128, onSend: () => { sent = true; } }));
    if (result?.kind === "result" && result.machineId === hubId && result.generation === op.generation &&
        result.operationId === op.operationId && result.for === op.kind &&
        (op.kind !== "deliver" || result.for === "deliver" && result.outcome.id === op.message.id)) return result;
  } catch { /* No retry after an uncertain submission. */ }
  if (!sent && op.kind === "deliver") return { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId,
    for: "deliver", outcome: { kind: "refused", code: "unreachable", id: op.message.id } };
  return lostLinkResult(hubId, op);
}

export async function submitBoxLinkOperation(agentDir: string, hubId: string, op: LinkDispatchOperation, signal?: AbortSignal): Promise<LinkResult> {
  const reply = await requestLinkBroker(agentDir, { kind: "submitLink", hubId, operation: op, remainingMs: V0_INTERCOM_MS }, signal);
  if (reply.kind === "submitted") return reply.result;
  const code = reply.kind === "refused" ? reply.code : "incomplete";
  const header = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId } as const;
  if (op.kind === "deliver") return { ...header, for: "deliver", outcome: { kind: "refused", code, id: op.message.id } };
  return { ...header, for: op.kind, outcome: { kind: "refused", code } };
}

function lostLinkResult(hubId: string, op: LinkDispatchOperation): LinkResult {
  const header = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId } as const;
  if (op.kind === "deliver") return { ...header, for: "deliver", outcome: { kind: "unknown", id: op.message.id } };
  return { ...header, for: op.kind, outcome: { kind: "refused", code: "unreachable" } };
}

export async function currentBoxLinkGeneration(agentDir: string, hubId: string, signal?: AbortSignal): Promise<string | null> {
  const reply = await requestLinkBroker(agentDir, { kind: "linkGeneration", hubId }, signal);
  return reply.kind === "linkGeneration" ? reply.generation : null;
}
