import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { decodeHubToBoxLinkOperation, identifier, type LinkResult } from "@spider/intercom/roam-link";
import type { LinkDispatchOperation } from "./intercom";
import { MAX_READ_FRAME, requestV0Read } from "./control-socket";
import { V0_INTERCOM_BYTES, V0_INTERCOM_MS } from "@spider/intercom/roam-v0";

export async function currentHubLinkGeneration(root: string, machineId: string, signal?: AbortSignal): Promise<string | null> {
  const generation = await requestV0Read(root, "intercom-link-generation", { machineId }, signal,
    { timeoutMs: V0_INTERCOM_MS, replyBytes: MAX_READ_FRAME });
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
