import { randomUUID } from "node:crypto";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { V0_INTERCOM_MS } from "@spider/intercom/roam-v0";
import { readManagedLinkObservation } from "@spider/intercom/broker/relay-observations";
import { qualifiedLinkSessionId, type LinkSessionPort } from "@spider/intercom/host-api";
import { identifier, label, type LinkDelivery, type LinkOutcome, type LinkRefusal, type LinkSelector, type PinnedEndpoint, type RosterRow } from "@spider/intercom/roam-link";
import type { LocalSessionInfo } from "@spider/intercom/types";
import { delegatedLookupTarget, linkFailure, selectedTarget, submitLinkAsk, type LinkDispatchOperation } from "@spider/roam/relocate/intercom";
import { currentBoxLinkGeneration, currentHubLinkGeneration, submitBoxLinkOperation, submitHubLinkOperation } from "@spider/roam/relocate/intercom-relay-route";
import { intercomPeerLabel, readV0Routes, sameIntercomRoute } from "@spider/roam/relocate/intercom-routes";
import { readLocalIdentity } from "@spider/roam/runtime";
import { isMachineId } from "@spider/roam/machine-id";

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
    machineId, role, agentDir: routes.agentDir, peer, peers,
    resolvePeer(qualifier: string) {
      const lower = qualifier.toLowerCase();
      // Accept addresses copied from older transcripts.
      if (role === "box" && lower === "hub") return peer(hubMachineId);
      return peer(lower) ?? peers.find(candidate => candidate.alias?.toLowerCase() === lower);
    },
    async generation(toMachineId: string, signal?: AbortSignal): Promise<string | LinkRefusal> {
      if (role === "hub") {
        const generation = await currentHubLinkGeneration(root, toMachineId, signal);
        if (generation) return generation;
        const alias = peer(toMachineId)?.alias;
        const failure = alias ? readManagedLinkObservation(root, { machineId: toMachineId, alias }, Date.now())?.failure : null;
        return { kind: "refused", code: failure === "upgrade-required" ? "upgrade-required" : "unreachable" };
      }
      const generation = await currentBoxLinkGeneration(routes.agentDir, hubMachineId, signal);
      if (generation) return generation;
      const reply = await requestLinkBroker(routes.agentDir, { kind: "ready" }, signal);
      return { kind: "refused", code: reply.kind === "refused" && reply.code === "unsupported" ? "upgrade-required" : "unreachable" };
    },
    async submit(operation: LinkDispatchOperation, signal?: AbortSignal) {
      if (role !== "hub") return submitBoxLinkOperation(routes.agentDir, hubMachineId, operation, signal);
      if (!routes.sendTo.some(route => route.machineId === operation.toMachineId)) return linkFailure(hubMachineId, operation, "not-configured");
      return submitHubLinkOperation(root, hubMachineId, operation, signal);
    },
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
    async listMachine(machine, signal) {
      if (!label(machine)) return refuse("invalid");
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), V0_INTERCOM_MS);
      const bounded = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      let onAbort: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("Remote list timed out or was cancelled"));
        if (bounded.aborted) onAbort(); else bounded.addEventListener("abort", onAbort, { once: true });
      });
      const run = async () => {
        if (bounded.aborted) return refuse("unreachable");
        const routes = readRoutes(root);
        const peer = routes.resolvePeer(machine);
        if (!peer && routes.role !== "box") return refuse("not-configured");
        const from = sourcePin(source, routes.machineId);
        if (!from) return refuse("changed");
        const toMachineId = peer?.machineId ?? delegatedLookupTarget(machine);
        const generation = await routes.generation(toMachineId, bounded);
        if (bounded.aborted) return refuse("unreachable");
        if (typeof generation !== "string") return generation;
        const result = await routes.submit({ kind: "roster", from, toMachineId, generation, operationId: randomUUID() }, bounded);
        if (result.for !== "roster" || result.outcome.kind !== "page") return result.for === "roster" && result.outcome.kind === "refused"
          ? result.outcome : refuse("incomplete");
        if (result.outcome.machine !== true || !result.outcome.complete || result.outcome.nextCursor !== null || result.outcome.rows.some(row => !("cwd" in row) || !("model" in row)))
          return refuse("incomplete");
        return result.outcome;
      };
      try { return await Promise.race([run(), cancelled]); }
      catch { return refuse("unreachable"); }
      finally { clearTimeout(timer); if (onAbort) bounded.removeEventListener("abort", onAbort); }
    },
    async prepareLinkTarget(selector, signal) {
      // A double slash marks an exact address, not an alias/name lookup.
      const exact = selector.includes("//");
      const target = selectedTarget(exact ? selector.replace("//", "/") : selector);
      if (target?.kind !== "qualified" || !label(target.machine) || !identifier(target.value) ||
          (exact && !isMachineId(target.machine))) return refuse("invalid");
      let routes: ReturnType<typeof readRoutes>;
      try { routes = readRoutes(root); } catch { return refuse("invalid-config"); }
      const peer = exact ? routes.peer(target.machine) : routes.resolvePeer(target.machine);
      if (!peer && routes.role !== "box") return refuse("not-configured");
      const from = sourcePin(source, routes.machineId);
      if (!from) return refuse("changed");
      const requestedMachine = peer?.machineId ?? delegatedLookupTarget(target.machine);
      let generation: string | LinkRefusal;
      try { generation = await routes.generation(requestedMachine, signal); } catch { return refuse("unreachable"); }
      // Without a link, only the box's configured hub route is known.
      if (typeof generation !== "string") return peer ? generation : refuse("not-configured");
      const header = { from, generation };
      const lookup = async (by: LinkSelector["by"], toMachineId = requestedMachine) => {
        const result = await routes.submit({ ...header, toMachineId, kind: "lookup", operationId: randomUUID(),
          selector: { by, value: target.value } }, signal);
        return result.for === "lookup" ? result.outcome : refuse("incomplete");
      };
      let found = await lookup(peer || exact ? "id" : "name");
      if (!exact && peer && found.kind === "refused" && found.code === "no-match") found = await lookup("name");
      if (found.kind === "refused") {
        // Keep the one-box path and its original error when talking to an
        // older hub. Ask for a suggestion only after a confirmed name miss.
        if (!exact && peer && routes.role === "box" && found.code === "no-match" && !signal?.aborted) {
          const checked = await lookup("name", delegatedLookupTarget(peer.machineId)).catch(() => null);
          if (checked?.kind === "refused" && checked.code === "no-match" && checked.suggestion) return checked;
        }
        return found;
      }
      const [row]: [RosterRow, ...RosterRow[]] = found.rows;
      if (found.rows.length !== 1) return refuse("ambiguous");
      const resolved = peer ? { machineId: peer.machineId, label: intercomPeerLabel(peer.machineId, peer.alias), generation: undefined } : found.target;
      if (!resolved || !isMachineId(resolved.machineId) || resolved.machineId === routes.machineId ||
          (exact && (resolved.machineId !== target.machine || row.sessionId !== target.value))) return refuse("incomplete");
      const { machineId: toMachineId, label: machine, generation: targetGeneration } = resolved;
      const pin: PinnedEndpoint = { machineId: toMachineId, scopeId: from.scopeId,
        sessionId: row.sessionId, endpointEpoch: row.endpointEpoch, pin: row.pin };
      const delivery = { ...header, toMachineId, target: pin, kind: "deliver", ...(targetGeneration && { targetGeneration }) } as const;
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
      // On a box the grant pins the recipient and original remote asker.
      // The enrolled hub is the only authority that can route that reply.
      if (routes.role === "hub" ? !routes.peer(toMachineId) : !isMachineId(toMachineId)) return refused("not-configured");
      let current: string | LinkRefusal;
      try { current = await routes.generation(toMachineId, signal); } catch { return refused("unreachable"); }
      if (typeof current !== "string") return refused(current.code);
      // The live link carries the reply. The grant still pins both original endpoints.
      return deliver(routes.submit, { kind: "deliver", delivery: "reply", operationId: randomUUID(), toMachineId,
        generation: current, from: grant.recipient, target: grant.asker, replyTo: askId, message }, signal);
    },
  };
}
