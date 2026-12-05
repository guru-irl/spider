import { correlatesSubmission, NEGOTIATED_RESULT_CALLS, submissionFailure, type LinkSubmission, type NegotiatedPoll } from "@spider/intercom/broker/relay-links";
import { decodeHubToBoxLinkOperation, decodeLinkFrame, decodeLinkProbe, decodeLinkProbeReady, INTERCOM_LINK_FEATURE,
  type LinkProbe, type LinkResponseHeader, type LinkGeneration, type LinkOperation, type LinkResult } from "@spider/intercom/roam-link";
import { randomUUID } from "node:crypto";
import { V0_INTERCOM_MS } from "@spider/intercom/roam-v0";
import { invokeCli, machineAliases } from "@spider/herdr/client/hc";
import { HerdrError, object, text } from "@spider/herdr/client/parse";
import { recordRelayMismatch, relayVersionMismatch } from "@spider/intercom/broker/relay-observations";
import { decodeNegotiatedPoll, decodeNegotiatedReply, encodeNegotiatedPoll, encodeNegotiatedReply, pollNegotiatedBroker, pollV0RelayBroker, probePollBroker,
  type PollBrokerReadiness } from "@spider/intercom/broker/roam-relay-client";
import {
  V0_INTERCOM_BYTES, RELAY_HOLD_MS, RELAY_MAX_SLOTS, RELAY_POLL_CALL_MS, RELAY_POLL_MAX_BYTES, RELAY_POLL_REMOTE_MS, RELAY_PROTOCOL_VERSION,
  correlatesRelayReady, decodeRelayPoll, decodeRelayPollReply, encodeRelayPoll, encodeRelayPollReply, isRelayResult,
  relayReady, relayRefused, relayUnknown, type RelayLinkView, type RelayPeer, type RelayPoll, type RelayReady, type RelayResult, type RelaySubmit,
} from "@spider/intercom/relay-protocol";
import { DEFAULT_LIMITS, type Clock, type Peer, type Transport } from "../contracts";
import { readLocalIdentity } from "../runtime";
import { readIntercomBoxAgentDir, readV0Routes } from "./intercom-routes";

export async function runV0LinkOnce(root: string, input: Buffer, holdMs: RelayPoll["holdMs"], signal?: AbortSignal, upgraded = false): Promise<Buffer> {
  const poll = decodeRelayPoll(input, holdMs);
  const { hello } = poll;
  const refuse = (code: Extract<RelayReady, { ok: false }>["code"]) =>
    encodeRelayPollReply({ ready: relayReady(hello, code), submissions: [] });
  let routes: ReturnType<typeof readV0Routes>;
  try {
    const config = readLocalIdentity(root);
    if (hello.toMachineId !== config.machineId) return refuse("unauthorized");
    if (upgraded) return refuse(readIntercomBoxAgentDir(root, config, hello.toMachineId, hello.relay.machineId)
      ? "version-mismatch" : "unauthorized");
    routes = readV0Routes(root, config);
  } catch { return refuse("invalid-config"); }
  if (!routes.relays.includes(hello.relay.machineId)) return refuse("unauthorized");
  const reply = await pollV0RelayBroker(routes.agentDir, poll, signal);
  if (hello.version === RELAY_PROTOCOL_VERSION) return encodeRelayPollReply(reply);
  if (!signal?.aborted && (reply.ready.ok || reply.ready.code !== "version-mismatch"))
    recordRelayMismatch(root, hello.relay, hello.version, Date.now(), undefined, true);
  return refuse("version-mismatch");
}

export interface RelayPollLoopOptions {
  relay: RelayPeer;
  peer: Peer;
  transport: Pick<Transport, "resolve" | "exec">;
  clock: Clock;
  signal: AbortSignal;
  reach(): readonly RelayPeer[];
  forward(submit: RelaySubmit, signal: AbortSignal): Promise<RelayResult>;
  observe(view: RelayLinkView): void;
}

class PollFailure extends Error {}

function pollError(error: unknown): string {
  if (error instanceof PollFailure) return error.message;
  if (error instanceof HerdrError) {
    if (error.code === "machine-not-found") return "route-missing";
    if (error.code === "cli-timeout") return "poll-timeout";
    if (error.code === "core-unavailable") return "core-unavailable";
  }
  return "unreachable";
}

/** A successful read of the selected core's route table, not a destination identity check. */
export async function observeV0HerdrRoutes(connection: { binary: string; env: NodeJS.ProcessEnv }, peers: readonly Peer[],
  signal?: AbortSignal): Promise<ReadonlyMap<string, "connected" | "disconnected" | "missing" | "unknown">> {
  const raw = object(await invokeCli(connection.binary, ["machine", "ls", "--json"], connection.env, DEFAULT_LIMITS.replyBytes,
    undefined, { timeoutMs: DEFAULT_LIMITS.controlMs, signal }));
  if (!Array.isArray(raw.machines)) throw new HerdrError("invalid-reply", "Expected a machine list");
  const rows = raw.machines.map(value => {
    const row = object(value);
    // Validate the route inventory before using the absence of an entry as evidence.
    return { name: text(row.name), state: text(row.state), aliases: machineAliases(row) };
  });
  return new Map(peers.map(peer => {
    const exact = rows.filter(row => row.name === peer.alias);
    const matches = exact.length ? exact : rows.filter(row => row.aliases.includes(peer.alias.toLowerCase().replace(/\.$/, "")));
    const state = matches.length === 1 ? matches[0].state : undefined;
    return [peer.machineId, !matches.length ? "missing" : state === "connected" || state === "disconnected" ? state : "unknown"] as const;
  }));
}

function wait(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => { cancel(); signal.removeEventListener("abort", finish); resolve(); };
    const cancel = clock.later(ms, finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** A generation owns both exec lanes and all the deliveries they take. */
export async function runRelayPollLoop(options: RelayPollLoopOptions): Promise<void> {
  const { relay, peer, transport, clock, signal, reach, forward, observe } = options;
  const linkedPeer: RelayPeer = { machineId: peer.machineId, alias: peer.alias };
  let view: RelayLinkView = { relay: linkedPeer, reach: [], linkId: "", state: "connecting", sinceMs: clock.now(),
    lastCallMs: null, lastError: null, messagesCarried: 0 };
  let backoffMs = 1000;
  const update = (patch: Partial<RelayLinkView>) => {
    view = { ...view, ...patch };
    observe(view);
  };

  while (!signal.aborted) {
    const linkId = randomUUID(), generation = new AbortController();
    const active = generation.signal;
    // null means delivery is running; a result waits here only until a
    // hold-0 call owns it. The call itself can carry at most 16 results.
    const slots = new Map<string, RelayResult | null>();
    const deliveries = new Set<Promise<void>>();
    let wakeResults: (() => void) | undefined;
    let workers: Promise<void>[] = [];
    update({ linkId, state: "connecting", sinceMs: clock.now() });

    function fail(code: string): void {
      if (active.aborted) return;
      generation.abort();
      wakeResults?.();
      update({ state: "down", sinceMs: clock.now(), lastError: code });
    }
    const stop = () => fail("relay-stopping");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    async function deliver(submission: RelaySubmit): Promise<void> {
      const { id } = submission.message;
      let result: RelayResult;
      if (submission.from.machineId !== peer.machineId) result = relayRefused(id, "unauthorized");
      else {
        try {
          const forwarded = await forward(submission, active);
          result = isRelayResult(forwarded) && forwarded.messageId === id ? forwarded : relayUnknown(id);
        } catch { result = relayUnknown(id); }
      }
      if (active.aborted) return;
      slots.set(id, result);
      wakeResults?.();
    }

    async function call(resolved: Peer, holdMs: RelayPoll["holdMs"], results: readonly RelayResult[]): Promise<void> {
      try {
        const poll: RelayPoll = { holdMs, hello: { type: "hello", version: RELAY_PROTOCOL_VERSION, relay,
          toMachineId: peer.machineId, linkId, pollId: randomUUID() }, reach: { type: "reach", peers: reach() }, results };
        const stdin = encodeRelayPoll(poll);
        const startedMs = clock.now();
        update({ reach: poll.reach.peers });
        if (active.aborted) return;
        const bytes = await transport.exec(resolved, ["roam", "agent", "--v0", "link", "--hold-ms", String(holdMs)], {
          stdin, signal: active, timeoutMs: RELAY_POLL_CALL_MS, postReserveMs: 2000,
          remoteTimeoutMs: RELAY_POLL_REMOTE_MS, maxBytes: RELAY_POLL_MAX_BYTES,
        });
        if (active.aborted) return;
        let reply: ReturnType<typeof decodeRelayPollReply>;
        try { reply = decodeRelayPollReply(bytes); } catch { throw new PollFailure("protocol-error"); }
        const { ready, submissions } = reply;
        if (!correlatesRelayReady(ready, poll.hello)) throw new PollFailure("protocol-error");
        if (ready.version !== RELAY_PROTOCOL_VERSION || !ready.ok && ready.code === "version-mismatch") {
          throw new PollFailure(relayVersionMismatch(ready.version));
        }
        if (!ready.ok) throw new PollFailure(ready.code);
        if (slots.size + submissions.length > RELAY_MAX_SLOTS || submissions.some(s => slots.has(s.message.id)))
          throw new PollFailure("protocol-error");
        backoffMs = 1000;
        update({ state: "up", sinceMs: view.state === "up" ? view.sinceMs : clock.now(), lastError: null,
          lastCallMs: Math.max(view.lastCallMs ?? 0, startedMs), messagesCarried: view.messagesCarried + results.filter(result => result.outcome.kind === "socket_delivered").length });
        for (const submission of submissions) {
          if (active.aborted) break;
          slots.set(submission.message.id, null);
          const delivery = deliver(submission);
          deliveries.add(delivery);
          void delivery.then(() => deliveries.delete(delivery));
        }
      } catch (error) {
        fail(pollError(error));
      }
    }

    async function heldCalls(resolved: Peer): Promise<void> {
      while (!active.aborted) await call(resolved, RELAY_HOLD_MS, []);
    }
    async function resultCalls(resolved: Peer): Promise<void> {
      while (!active.aborted) {
        const results: RelayResult[] = [];
        for (const [id, result] of slots) {
          if (!result) continue;
          results.push(result);
          // The broker can free these slots before this call's reply arrives.
          slots.delete(id);
        }
        if (results.length) await call(resolved, 0, results);
        else {
          await new Promise<void>(resolve => { wakeResults = resolve; });
          wakeResults = undefined;
        }
      }
    }

    try {
      if (!active.aborted) {
        const resolved = await transport.resolve(peer, { signal: active, timeoutMs: RELAY_POLL_CALL_MS });
        if (resolved.machineId !== peer.machineId) throw new PollFailure("unauthorized");
        if (!active.aborted) {
          workers = [heldCalls(resolved), resultCalls(resolved)];
          await Promise.all(workers);
        }
      }
    } catch (error) { fail(pollError(error)); }
    finally {
      generation.abort();
      wakeResults?.();
      await Promise.allSettled([...workers, ...deliveries]);
      signal.removeEventListener("abort", stop);
    }
    if (signal.aborted) break;
    await wait(clock, backoffMs, signal);
    backoffMs = Math.min(backoffMs * 2, 30_000);
  }
}


export interface PolledOrigin { machineId: string; generation: LinkGeneration }
export interface NegotiatedRelayPollOptions {
  context: PolledOrigin;
  hubId: string;
  brokerInstanceId: string;
  peer: Peer;
  transport: Pick<Transport, "exec">;
  signal: AbortSignal;
  checkCurrent(): Promise<boolean>;
  forward(context: PolledOrigin, operation: LinkOperation, signal: AbortSignal): Promise<LinkResult>;
  onReady?(): void;
  onFailure?(failure: NegotiatedPollFailure): void;
}

const negotiatedPollCodes = ["changed", "core-unavailable", "poll-timeout", "protocol-error", "relay-busy", "route-missing",
  "unauthorized", "unreachable", "upgrade-required"] as const;
export interface NegotiatedPollFailure {
  stage: "poll" | "result";
  failure: "poll-failure" | "route-disconnected";
  detail: typeof negotiatedPollCodes[number];
}
export function negotiatedPollFailure(stage: NegotiatedPollFailure["stage"], code: string, disconnected = false): NegotiatedPollFailure {
  return { stage, failure: disconnected ? "route-disconnected" : "poll-failure",
    detail: negotiatedPollCodes.find(candidate => candidate === code) ?? "unreachable" };
}

const MAX_SEEN_OPERATIONS = 4096;

/** One generation: losing either call retires both, with no retry or result replay. */
export async function runNegotiatedRelayPoll(options: NegotiatedRelayPollOptions): Promise<string> {
  const { context, hubId, brokerInstanceId, peer, transport } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  let failure: string | undefined;
  const pending = new Map<string, LinkResult | null>();
  const forwards = new Set<Promise<void>>();
  // Retire before discarding an ID that could still replay in this generation.
  const seen = new Set<string>();
  let draining = false;
  let wake: (() => void) | undefined;
  const abort = () => wake?.();
  signal.addEventListener("abort", abort, { once: true });
  function fail(cause: NegotiatedPollFailure): void {
    if (signal.aborted) return;
    failure = cause.detail;
    controller.abort();
    options.onFailure?.(cause);
  }
  function failedCall(stage: NegotiatedPollFailure["stage"], error: unknown): void {
    fail(negotiatedPollFailure(stage, pollError(error), error instanceof HerdrError && error.code === "machine-disconnected"));
  }
  async function current(stage: NegotiatedPollFailure["stage"]): Promise<boolean> {
    if (signal.aborted) return false;
    if (await options.checkCurrent() && !signal.aborted) return true;
    fail(negotiatedPollFailure(stage, "changed"));
    return false;
  }
  async function forward(operation: LinkSubmission): Promise<void> {
    const { operationId: id, kind } = operation;
    const messageId = operation.kind === "deliver" ? operation.message.id : null;
    const unknown = submissionFailure(hubId, context.generation, id, kind, messageId);
    let result: LinkResult = unknown;
    if (operation.from.machineId !== context.machineId) {
      result = submissionFailure(hubId, context.generation, id, kind, messageId, "unauthorized");
    } else {
      const deadline = new AbortController();
      const forwarding = AbortSignal.any([signal, deadline.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<undefined>(resolve => {
          timer = setTimeout(() => { resolve(undefined); deadline.abort(); }, V0_INTERCOM_MS);
          timer.unref();
        });
        const decoded = decodeHubToBoxLinkOperation(await Promise.race([timeout, options.forward(context, operation, forwarding)]));
        if (decoded?.kind === "result" && correlatesSubmission(decoded, { hubId, generation: context.generation }, id, kind, messageId)) result = decoded;
      } catch { /* The receiving broker might have accepted it. */ }
      finally { clearTimeout(timer); }
    }
    if (!signal.aborted) { pending.set(id, result); wake?.(); }
  }
  async function call(holdMs: RelayPoll["holdMs"], result?: LinkResult): Promise<void> {
    // Confirm before sending a result, or before using the work a hold returned.
    if (signal.aborted || (holdMs === 0 && !await current("result"))) return;
    const poll: NegotiatedPoll = { machineId: context.machineId, hubId, generation: context.generation,
      brokerInstanceId, pollId: randomUUID(), holdMs, ...(result && { result }) };
    const bytes = await transport.exec(peer, ["roam", "agent", "--v0", "intercom-link", "poll"], {
      stdin: encodeNegotiatedPoll(poll), signal, timeoutMs: holdMs === 0 ? 9000 : RELAY_POLL_CALL_MS, postReserveMs: 2000,
      remoteTimeoutMs: holdMs === 0 ? 5000 : RELAY_POLL_REMOTE_MS, maxBytes: RELAY_POLL_MAX_BYTES,
    });
    if (signal.aborted || (holdMs !== 0 && !await current("poll"))) return;
    let reply: ReturnType<typeof decodeNegotiatedReply>;
    try { reply = decodeNegotiatedReply(bytes, poll); } catch { throw new PollFailure("protocol-error"); }
    if (!reply.ok) throw new PollFailure(reply.code);
    if (pending.size + reply.submissions.length > RELAY_MAX_SLOTS || seen.size + reply.submissions.length > MAX_SEEN_OPERATIONS ||
        reply.submissions.some(operation => seen.has(operation.operationId))) throw new PollFailure("protocol-error");
    options.onReady?.();
    for (const operation of reply.submissions) {
      if (signal.aborted) break;
      seen.add(operation.operationId);
      pending.set(operation.operationId, null);
      const inFlight = forward(operation);
      forwards.add(inFlight);
      void inFlight.then(() => forwards.delete(inFlight));
    }
  }
  async function held(): Promise<void> {
    while (!signal.aborted && seen.size + RELAY_MAX_SLOTS <= MAX_SEEN_OPERATIONS) await call(RELAY_HOLD_MS);
    if (!signal.aborted) {
      draining = true;
      wake?.();
    }
  }
  async function results(): Promise<void> {
    const calls = new Set<Promise<void>>();
    try {
      while (!signal.aborted) {
        for (const [id, result] of pending) {
          if (calls.size >= NEGOTIATED_RESULT_CALLS) break;
          if (!result) continue;
          // The box can free its slot before the result call's response arrives.
          pending.delete(id);
          const sent = call(0, result).catch(error => failedCall("result", error));
          calls.add(sent);
          void sent.then(() => { calls.delete(sent); wake?.(); });
        }
        if (signal.aborted) break;
        if (draining && !pending.size && !calls.size) { fail(negotiatedPollFailure("poll", "changed")); break; }
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
    } finally { await Promise.allSettled(calls); }
  }
  try { await Promise.all([held().catch(error => failedCall("poll", error)), results().catch(error => failedCall("result", error))]); }
  finally {
    controller.abort();
    // Let cooperative handlers finish cleanup, bounded by each forward deadline.
    await Promise.allSettled(forwards);
    signal.removeEventListener("abort", abort);
  }
  return failure ?? "relay-stopping";
}


function boxAgentDir(root: string, to: string, hubId: string): string | null {
  return readIntercomBoxAgentDir(root, readLocalIdentity(root), to, hubId);
}
const PROBE_CALL_MS = 10_000;
type ProbeRefusal = LinkResponseHeader & { kind: "probe-refused"; code: "upgrade-required" | "unreachable" | "unauthorized" };
export type ProbeOutcome = PollBrokerReadiness | { ok: false; code: "unauthorized" };

/** A probe only reads helper and broker capability. It cannot open the outbox. */
export async function runIntercomLinkProbe(root: string, hubId: string, input: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const probe = decodeLinkFrame(input, decodeLinkProbe);
  if (!probe) throw new PollFailure("protocol-error");
  const header = { machineId: probe.toMachineId, generation: probe.generation, operationId: probe.operationId };
  let agentDir: string | null = null;
  try { agentDir = boxAgentDir(root, probe.toMachineId, hubId); } catch { /* No route. */ }
  const status: ProbeOutcome = agentDir ? await probePollBroker(agentDir, signal) : { ok: false, code: "unauthorized" };
  const response = status.ok ? { ...header, kind: "probe-ready", helperFeature: INTERCOM_LINK_FEATURE,
    brokerFeature: INTERCOM_LINK_FEATURE, brokerInstanceId: status.brokerInstanceId }
    : { ...header, kind: "probe-refused", code: status.code } satisfies ProbeRefusal;
  return Buffer.from(`${JSON.stringify(response)}\n`);
}
function decodeProbeRefusal(value: unknown): ProbeRefusal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 5 && row.kind === "probe-refused" && typeof row.machineId === "string" &&
    typeof row.generation === "string" && typeof row.operationId === "string" &&
    (row.code === "unauthorized" || row.code === "upgrade-required" || row.code === "unreachable")
    ? { kind: row.kind, machineId: row.machineId, generation: row.generation, operationId: row.operationId, code: row.code } : null;
}
export async function probeLink(transport: Pick<Transport, "exec">, handle: Peer, hubId: string, generation: LinkGeneration,
  signal: AbortSignal): Promise<ProbeOutcome> {
  const probe: LinkProbe = { kind: "probe", toMachineId: handle.machineId, generation, operationId: randomUUID() };
  let bytes: Buffer;
  try {
    bytes = await transport.exec(handle, ["roam", "agent", "--v0", "intercom-link", "probe", hubId], {
      stdin: Buffer.from(`${JSON.stringify(probe)}\n`), timeoutMs: PROBE_CALL_MS, remoteTimeoutMs: 4000, postReserveMs: 2000,
      maxBytes: V0_INTERCOM_BYTES, signal,
    });
  } catch (error) {
    // An old CLI returns a nonzero exit for the new private entry point.
    return { ok: false, code: error instanceof HerdrError && error.code === "cli-exit" && (error.details as { exitCode?: number } | undefined)?.exitCode === 2 ? "upgrade-required" : "unreachable" };
  }
  const result = decodeLinkFrame(bytes, raw => decodeLinkProbeReady(raw) ?? decodeProbeRefusal(raw));
  if (signal.aborted) return { ok: false, code: "unreachable" };
  if (!result || result.machineId !== handle.machineId || result.generation !== generation || result.operationId !== probe.operationId)
    return { ok: false, code: "upgrade-required" };
  return result.kind === "probe-ready" ? { ok: true, brokerInstanceId: result.brokerInstanceId } : { ok: false, code: result.code };
}

export async function runIntercomLinkPoll(root: string, bytes: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const poll = decodeNegotiatedPoll(bytes);
  let agentDir: string | null = null;
  try { agentDir = boxAgentDir(root, poll.machineId, poll.hubId); } catch { /* No route. */ }
  const reply = agentDir ? await pollNegotiatedBroker(agentDir, poll, signal) : { ok: false, code: "unauthorized", submissions: [] } as const;
  return encodeNegotiatedReply(poll, reply);
}
