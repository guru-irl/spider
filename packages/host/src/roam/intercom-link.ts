import { randomUUID } from "node:crypto";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { qualifiedLinkSessionId, type LinkSessionPort } from "@spider/intercom/host-api";
import { identifier, type LinkDelivery, type LinkOutcome, type LinkRefusal, type LinkSelector, type PinnedEndpoint, type RosterRow } from "@spider/intercom/roam-link";
import type { LocalSessionInfo } from "@spider/intercom/types";
import { selectedTarget, submitLinkAsk, type LinkDispatchOperation } from "@spider/roam/relocate/intercom";
import { currentBoxLinkGeneration, currentHubLinkGeneration, submitBoxLinkOperation, submitHubLinkOperation } from "@spider/roam/relocate/intercom-relay-route";
import { intercomPeerLabel, readV0Routes, sameIntercomRoute } from "@spider/roam/relocate/intercom-routes";
import { readLocalIdentity } from "@spider/roam/runtime";

function readRoutes(root: string) {
  const config = readLocalIdentity(root);
  const routes = readV0Routes(root, config);
  const { hubMachineId, machineId, role } = config;
  if ((role === "hub") !== (machineId === hubMachineId)) throw new Error("Invalid intercom role");
  const peers = role === "hub"
    ? routes.sendTo.filter(route => config.peers.some(peer => sameIntercomRoute(peer, route)))
    : [{ machineId: hubMachineId, alias: routes.acceptFrom.find(peer => peer.machineId === hubMachineId)?.alias }];
  const peer = (id: string) => peers.find(candidate => candidate.machineId === id);
  return {
    machineId, agentDir: routes.agentDir, peer, peers,
    resolvePeer(qualifier: string) {
      const lower = qualifier.toLowerCase();
      // Accept addresses copied from older transcripts.
      if (role === "box" && lower === "hub") return peer(hubMachineId);
      return peer(lower) ?? peers.find(candidate => candidate.alias?.toLowerCase() === lower);
    },
    generation: (toMachineId: string, signal?: AbortSignal) => role === "hub"
      ? currentHubLinkGeneration(root, toMachineId, signal) : currentBoxLinkGeneration(routes.agentDir, hubMachineId, signal),
    submit: (operation: LinkDispatchOperation, signal?: AbortSignal) => role === "hub"
      ? submitHubLinkOperation(root, hubMachineId, operation, signal) : submitBoxLinkOperation(routes.agentDir, hubMachineId, operation, signal),
  };
}

export function readHostIntercomLabels(root: string): ReadonlyMap<string, string> {
  return new Map(readRoutes(root).peers.map(peer => [peer.machineId, intercomPeerLabel(peer.machineId, peer.alias)]));
}

function sourcePin(source: LocalSessionInfo, machineId: string): PinnedEndpoint | null {
  if (!source.address || !source.endpointEpoch) return null;
  return { ...source.address, machineId, endpointEpoch: source.endpointEpoch,
    pin: source.v0HomeEpoch === undefined ? { kind: "resident" } : { kind: "homed", homeEpoch: source.v0HomeEpoch } };
}

async function deliver(submit: ReturnType<typeof readRoutes>["submit"], operation: LinkDelivery, signal?: AbortSignal): Promise<LinkOutcome> {
  const result = await submit(operation, signal);
  return result.for === "deliver" ? result.outcome : { kind: "unknown", id: operation.message.id };
}

export function createHostIntercomLink(root: string, source: LocalSessionInfo): LinkSessionPort {
  const refuse = (code: LinkRefusal["code"]): LinkRefusal => ({ kind: "refused", code });
  return {
    async prepareLinkTarget(selector, signal) {
      const target = selectedTarget(selector);
      if (target?.kind !== "qualified" || !identifier(target.value)) return refuse("invalid");
      let routes: ReturnType<typeof readRoutes>;
      try { routes = readRoutes(root); } catch { return refuse("invalid-config"); }
      const peer = routes.resolvePeer(target.machine);
      if (!peer) return refuse("not-configured");
      const from = sourcePin(source, routes.machineId);
      if (!from) return refuse("changed");
      const toMachineId = peer.machineId;
      let generation: string | null;
      try { generation = await routes.generation(toMachineId, signal); } catch { return refuse("unreachable"); }
      // A missing generation admits no lookup or work, even for a homed target.
      if (!generation) return refuse("upgrade-required");
      const header = { from, toMachineId, generation };
      const lookup = async (by: LinkSelector["by"]) => {
        const result = await routes.submit({ ...header, kind: "lookup", operationId: randomUUID(), selector: { by, value: target.value } }, signal);
        return result.for === "lookup" ? result.outcome : refuse("incomplete");
      };
      let found = await lookup("id");
      if (found.kind === "refused" && found.code === "no-match") found = await lookup("name");
      if (found.kind === "refused") return found;
      const [row]: [RosterRow, ...RosterRow[]] = found.rows;
      if (found.rows.length !== 1) return refuse("ambiguous");
      const pin: PinnedEndpoint = { machineId: toMachineId, scopeId: from.scopeId,
        sessionId: row.sessionId, endpointEpoch: row.endpointEpoch, pin: row.pin };
      const delivery = { ...header, target: pin, kind: "deliver" } as const;
      const machine = intercomPeerLabel(peer.machineId, peer.alias);
      return {
        kind: "remote",
        label: qualifiedLinkSessionId(machine, row.sessionId),
        target: { machine, machineId: toMachineId, name: row.name ?? null, id: row.sessionId },
        send: (message, signal) => deliver(routes.submit, { ...delivery, operationId: randomUUID(), delivery: "send", message }, signal),
        ask: (message, timeoutMs, signal) => submitLinkAsk(routes.agentDir,
          { ...delivery, operationId: randomUUID(), delivery: "ask", message, timeoutMs }, routes.submit, signal),
      };
    },
    async reply(askId, message, signal) {
      const refused = (code: LinkRefusal["code"]): LinkOutcome => ({ ...refuse(code), id: message.id });
      let routes: ReturnType<typeof readRoutes>;
      try { routes = readRoutes(root); } catch { return refused("invalid-config"); }
      const from = sourcePin(source, routes.machineId);
      if (!from) return refused("changed");
      const grant = await requestLinkBroker(routes.agentDir, { kind: "getReplyGrant", askId, recipient: from }, signal);
      if (grant.kind !== "replyGrant") return refused(grant.kind === "refused" ? grant.code : "changed");
      const toMachineId = grant.asker.machineId;
      if (!routes.peer(toMachineId)) return refused("not-configured");
      let current: string | null;
      try { current = await routes.generation(toMachineId, signal); } catch { return refused("unreachable"); }
      if (current !== grant.generation) return refused("changed");
      // Handoff consumes the grant. Use its generation and both original pins,
      // even if a newer generation is already available for unrelated work.
      return deliver(routes.submit, { kind: "deliver", delivery: "reply", operationId: randomUUID(), toMachineId,
        generation: grant.generation, from: grant.recipient, target: grant.asker, replyTo: askId, message }, signal);
    },
  };
}
