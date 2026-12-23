import { correlatesSubmission, NEGOTIATED_RESULT_CALLS, submissionFailure, type LinkSubmission, type NegotiatedPoll } from "@spider/intercom/broker/relay-links";
import { decodeHubToBoxLinkOperation, decodeLinkFrame, decodeLinkProbe, decodeLinkProbeReady, INTERCOM_LINK_FEATURE,
  type LinkProbe, type LinkResponseHeader, type LinkGeneration, type LinkOperation, type LinkResult } from "@spider/intercom/roam-link";
import { randomUUID } from "node:crypto";
import { V0_INTERCOM_MS } from "@spider/intercom/roam-v0";
import { HerdrError } from "@spider/herdr/client/parse";
import { decodeNegotiatedPoll, decodeNegotiatedReply, encodeNegotiatedPoll, encodeNegotiatedReply, pollNegotiatedBroker, probePollBroker,
  type PollBrokerReadiness } from "@spider/intercom/broker/roam-relay-client";
import {
  V0_INTERCOM_BYTES, RELAY_HOLD_MS, RELAY_MAX_SLOTS, RELAY_POLL_CALL_MS, RELAY_POLL_MAX_BYTES, RELAY_POLL_REMOTE_MS, type RelayPoll,
} from "@spider/intercom/relay-protocol";
import { type Peer, type Transport } from "../contracts";
import { readLocalIdentity } from "../runtime";
import { readIntercomBoxAgentDir } from "./intercom-routes";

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
  function fail(code: string): void {
    if (signal.aborted) return;
    failure = code;
    controller.abort();
  }
  async function current(): Promise<boolean> {
    if (signal.aborted) return false;
    if (await options.checkCurrent() && !signal.aborted) return true;
    fail("changed");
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
    if (signal.aborted || (holdMs === 0 && !await current())) return;
    const poll: NegotiatedPoll = { machineId: context.machineId, hubId, generation: context.generation,
      brokerInstanceId, pollId: randomUUID(), holdMs, ...(result && { result }) };
    const bytes = await transport.exec(peer, ["roam", "agent", "--v0", "intercom-link", "poll"], {
      stdin: encodeNegotiatedPoll(poll), signal, timeoutMs: holdMs === 0 ? 9000 : RELAY_POLL_CALL_MS, postReserveMs: 2000,
      remoteTimeoutMs: holdMs === 0 ? 5000 : RELAY_POLL_REMOTE_MS, maxBytes: RELAY_POLL_MAX_BYTES,
    });
    if (signal.aborted || (holdMs !== 0 && !await current())) return;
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
          const sent = call(0, result).catch(error => fail(pollError(error)));
          calls.add(sent);
          void sent.then(() => { calls.delete(sent); wake?.(); });
        }
        if (signal.aborted) break;
        if (draining && !pending.size && !calls.size) { fail("changed"); break; }
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
    } finally { await Promise.allSettled(calls); }
  }
  const run = (fn: () => Promise<void>) => fn().catch(error => fail(pollError(error)));
  try { await Promise.all([run(held), run(results)]); }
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
