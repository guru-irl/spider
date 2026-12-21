// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { readPause } from '@spider/roam/maintenance';
import type { Disposable, Owner, ProcessPresence, SessionId, TerminalIdentity } from '../contracts.js';
import { processContainsCaller } from '../client/hc.js';
import type { PresenceMetadata, ProcessPresenceStore } from './presence.js';
import { canonicalSessionFile, type LaunchEnvironment, type TerminalRegistry } from './registry.js';
import type { ProcessIdentity, ProcessInventoryPorts, SessionLease, SessionLeases } from './lease.js';
import { herdrErrorNotice } from '../notices.js';
import { HerdrError } from '../client/parse.js';
import type { LaunchModel, RecordedLaunch } from './launch-environment.js';
const LAUNCH_MODELS = Symbol.for('spider.herdr.launch-models.v1');
const registrationGlobal = globalThis as typeof globalThis & { [LAUNCH_MODELS]?: Map<string, LaunchModel> };
const launchModels = registrationGlobal[LAUNCH_MODELS] ??= new Map<string, LaunchModel>();
const BASH_PROBE = Symbol.for('spider.herdr.bash-probe.v1');
const TURN_SEQUENCES = Symbol.for('spider.herdr.turn-sequences.v1');
const turnGlobal = globalThis as typeof globalThis & {
  [TURN_SEQUENCES]?: Map<string, number>;
  [BASH_PROBE]?: WeakMap<ExtensionContext['sessionManager'], (ctx: ExtensionContext) => boolean>;
};
const turnSequences = turnGlobal[TURN_SEQUENCES] ??= new Map<string, number>();
export interface SessionRegistrationPorts extends ProcessInventoryPorts {
  currentSession(ctx: ExtensionContext): ProcessPresence; owner(): Owner | null;
  registry: TerminalRegistry; presence: ProcessPresenceStore; leases: SessionLeases;
  processIdentity: ProcessIdentity; launchEnvironment: LaunchEnvironment; captureLaunch?(): RecordedLaunch;
  active?(): boolean; admitted?(): boolean; warn?(message: string): void; metadata?(): PresenceMetadata;
  coreStartedAt(): number; env?: Readonly<NodeJS.ProcessEnv>;
}
export async function hasLiveMappedAncestor(terminal: TerminalIdentity, ports: Pick<SessionRegistrationPorts, 'registry' | 'presence' | 'probe' | 'processIdentity' | 'env'>): Promise<boolean> {
  const mapping = await ports.registry.get(terminal);
  if (!mapping) return false;
  for (const record of await ports.presence.list()) {
    if (record.pid === ports.processIdentity.pid || record.kind !== 'top-level' || record.sessionId !== mapping.owner.sessionId || record.hcAddress !== terminal.address) continue;
    const current = await ports.probe(record.pid);
    if (current.kind === 'live' && current.startIdentity === record.startIdentity && await processContainsCaller(record.pid, ports.env ?? process.env, ports.processIdentity.pid)) return true;
  }
  return false;
}
export function registerHerdrSessions(pi: ExtensionAPI, ports: SessionRegistrationPorts): Disposable {
  const held = new Map<string, SessionLease>(); let disposed = false, stopping = false;
  const pendingActivations = new Set<Promise<void>>();
  let activationTail: Promise<void> = Promise.resolve();
  let recorded: { terminal: TerminalIdentity; activityId: string } | undefined;
  let turn: PresenceMetadata['turn'];
  let context: ExtensionContext | undefined;
  let renewing = false, agentActive = false, bashPending = false;
  const settled = (ctx: ExtensionContext) => !agentActive && ctx.isIdle?.() === true && ctx.hasPendingMessages?.() === false;
  function bashRunning(ctx: ExtensionContext): boolean {
    const probe = turnGlobal[BASH_PROBE]?.get(ctx.sessionManager);
    return probe ? probe(ctx) : bashPending;
  }
  const turnKey = JSON.stringify([ports.processIdentity.pid, ports.processIdentity.startIdentity]);
  function updateTurn(active: boolean): void {
    const seq = (turnSequences.get(turnKey) ?? 0) + 1;
    if (!Number.isSafeInteger(seq)) throw new Error('turn-sequence-exhausted');
    turnSequences.set(turnKey, seq);
    turn = { active, since: turn?.active === active ? turn.since : Date.now(), seq, renewedAt: 0 };
  }
  const isSelf = (p: { pid: number; startIdentity: string | null }) => p.pid === ports.processIdentity.pid && p.startIdentity === ports.processIdentity.startIdentity;
  const ownInventory: ProcessInventoryPorts = {
    ...ports,
    processes: async () => (await ports.processes()).filter(p => !isSelf(p)),
    presence: { ...ports.presence, list: async () => (await ports.presence.list()).filter(p => !isSelf(p)) },
    leases: { ...ports.leases, get: async file => { const lease = await ports.leases.get(file); return lease && isSelf(lease) ? null : lease; } },
  };
  const active = () => ports.active?.() ?? ports.owner() !== null;
  const warn = (message: string) => ports.warn ? ports.warn(message) : process.stderr.write(message + '\n');
  async function reserve(file: string, sessionId?: SessionId): Promise<SessionLease | undefined> {
    const canonical = await canonicalSessionFile(file); const existing = held.get(canonical); if (existing) return existing;
    const token = ports.env?.SPIDER_HERDR_LEASE_TOKEN;
    try {
      const claim = () => ports.leases.claim(canonical, ports.processIdentity, ownInventory, active() ? { mode: 'switch', sessionId } : { mode: 'bookkeeping' });
      const lease = token && ports.env?.SPIDER_HERDR_LEASE_FILE === canonical ? await adoptOrClaim(canonical, token, claim) : await claim();
      held.set(canonical, lease); return lease;
    } catch (error) { if (active()) throw error; return undefined; }
  }
  // The launch token only lets this process take over the lease its launcher wrote. That lease is gone when an earlier
  // build released it at reload, and it carries a new token once this process has claimed it afresh. In both cases, claim
  // it the way sessions without a launch token do. With Herdr active, the liveness check refuses a session that another
  // live process holds. With Herdr inactive, the claim only records ownership, as it does for every session.
  async function adoptOrClaim(canonical: string, token: string, claim: () => Promise<SessionLease>): Promise<SessionLease> {
    try { return await ports.leases.adopt(canonical, token, ports.processIdentity); }
    catch (error) { if (error instanceof HerdrError && error.code === 'lease-token-invalid') return claim(); throw error; }
  }

  function capture(ctx: ExtensionContext, startup: boolean): RecordedLaunch {
    const launch = ports.captureLaunch!();
    const key = JSON.stringify([ports.processIdentity.pid, ports.processIdentity.startIdentity]);
    const original = launchModels.get(key) ?? launch.model ?? (startup && ctx.model ? { provider: ctx.model.provider, modelId: ctx.model.id } : undefined);
    if (original) launchModels.set(key, original);
    return { ...launch, ...(original ? { model: original } : {}) };
  }
  async function activation(ctx: ExtensionContext, started: boolean, startup: boolean, current: ProcessPresence, metadata: PresenceMetadata, sessionId: SessionId, presenceOnly: boolean, canPublish?: () => boolean): Promise<void> {
    await ports.presence.record({ ...current, ...metadata, sessionId, mode: ctx.mode, extensionArguments: ports.launchEnvironment.extensionArguments }, canPublish); // Presence does not depend on HC, enablement, or child status.
    if (presenceOnly || ports.admitted?.() === false) return;
    if (current.sessionFile !== null && current.kind === 'top-level') await reserve(current.sessionFile, sessionId);
    const owner = ports.owner(); if (!owner || ctx.mode !== 'tui' || current.kind !== 'top-level') return;
    if (await hasLiveMappedAncestor(owner.terminal, ports)) return;
    const newActivity = started || !recorded;
    const activityId = newActivity ? randomBytes(16).toString('hex') : recorded!.activityId;
    await ports.registry.record({ owner: { ...owner, sessionFile: current.sessionFile, name: current.sessionName }, recordedAt: Date.now(), coreStartedAt: ports.coreStartedAt(), environment: ports.launchEnvironment, activityId, ...(current.sessionFile !== null && ports.captureLaunch ? { launch: capture(ctx, startup) } : {}) }, newActivity ? ports.processIdentity : undefined);
    recorded = { terminal: owner.terminal, activityId };
  }
  function startActivation(ctx: ExtensionContext, started: boolean, startup = false, presenceOnly = false, renewal?: { turn: NonNullable<PresenceMetadata['turn']>; canPublish: () => boolean }): Promise<void> {
    if (disposed || stopping) return Promise.resolve();
    context = ctx;
    const current = ports.currentSession(ctx);
    const { selection: _selection, turn: _turn, ...metadata } = ports.metadata?.() ?? {};
    const selection = ctx.model && typeof pi.getThinkingLevel === 'function' ? { provider: ctx.model.provider, model: ctx.model.id, thinking: pi.getThinkingLevel() } : undefined;
    const sessionId = ctx.sessionManager.getSessionId() as SessionId;
    const currentTurn = renewal?.turn ?? turn;
    const pending = activationTail.then(() => activation(ctx, started, startup, current, { ...metadata, ...(selection ? { selection } : {}), ...(currentTurn ? { turn: currentTurn } : {}) }, sessionId, presenceOnly, renewal?.canPublish));
    activationTail = pending.catch(() => {}); pendingActivations.add(pending);
    void pending.then(() => pendingActivations.delete(pending), () => pendingActivations.delete(pending));
    return pending;
  }
  async function cleanup(targetSessionFile?: string): Promise<void> {
    const handoff = targetSessionFile ? await canonicalSessionFile(targetSessionFile) : null;
    for (const [file, lease] of held) if (file !== handoff) { try { await ports.leases.release(file, lease.token, active() ? { mode: 'switch' } : { mode: 'bookkeeping' }); } catch (error) { if (active()) throw error; } }
    // The disk lease survives teardown; the same process claims it in the destination runtime.
    held.clear(); await ports.presence.remove(ports.processIdentity);
  }
  let renewalTimer: ReturnType<typeof setInterval> | undefined;
  function renew(): void {
    try {
      const ctx = context, current = turn;
      if (disposed || stopping || !ctx || !current) return;
      // Pi appends bash results without emitting agent_settled. Never infer completion from isIdle alone.
      if (bashPending && settled(ctx) && !bashRunning(ctx)) {
        bashPending = false;
        updateTurn(false);
        void startActivation(ctx, false, false, true).catch(() => {});
        return;
      }
      if (renewing || current.active) return;
      const pause = readPause(dirname(ports.leases.root));
      if (!pause || 'closed' in pause || !settled(ctx)) return;
      const canPublish = () => {
        const now = readPause(dirname(ports.leases.root));
        return !disposed && !stopping && context === ctx && turn?.seq === current.seq && !turn.active &&
          !!now && !('closed' in now) && now.run === pause.run && settled(ctx);
      };
      renewing = true;
      void startActivation(ctx, false, false, true, { turn: { ...current, renewedAt: Date.now() }, canPublish })
        .catch(() => {})
        .finally(() => { renewing = false; });
    } catch { renewing = false; /* Do not publish idle if its state cannot be checked. */ }
  }
  const unsubscribe = [
    pi.on('session_start', async (event, ctx) => {
      renewalTimer ??= setInterval(renew, 2000);
      renewalTimer.unref?.();
      agentActive = false;
      bashPending = event.reason === 'reload' && bashRunning(ctx);
      updateTurn(bashPending);
      await startActivation(ctx, true, event.reason === 'startup');
    }),
    pi.on('user_bash', async (_event, ctx) => {
      bashPending = true;
      updateTurn(true);
      await startActivation(ctx, false, false, true);
    }),
    // Input can be handled by a later extension. The first accepted-input signal is before_agent_start.
    pi.on('before_agent_start', async (_event, ctx) => { agentActive = true; updateTurn(true); await startActivation(ctx, false, false, true); }),
    pi.on('agent_start', async (_event, ctx) => { agentActive = true; updateTurn(true); await startActivation(ctx, false, false, true); }),
    pi.on('agent_settled', async (_event, ctx) => {
      agentActive = false;
      if (bashPending && settled(ctx)) bashPending = bashRunning(ctx);
      updateTurn(bashPending || !settled(ctx));
      await startActivation(ctx, false, false, true);
    }),
    pi.on('session_info_changed', async (_event, ctx) => startActivation(ctx, false)),
    pi.on('model_select', async (_event, ctx) => startActivation(ctx, false, false, true)),
    pi.on('thinking_level_select', async (_event, ctx) => startActivation(ctx, false, false, true)),
    pi.on('session_tree', async (_event, ctx) => startActivation(ctx, false)),
    pi.on('session_before_switch', async event => { if (ports.admitted?.() === false || !event.targetSessionFile) return; try { await reserve(event.targetSessionFile); } catch (error) { if (!active()) return; warn(herdrErrorNotice(error)); return { cancel: true }; } }),
    pi.on('session_shutdown', async (event, ctx) => {
      stopping = true; context = undefined;
      clearInterval(renewalTimer); renewalTimer = undefined;
      await Promise.allSettled([...pendingActivations]);
      try { await cleanup(event.reason === 'reload' ? ctx.sessionManager?.getSessionFile?.() : event.reason === 'resume' || event.reason === 'new' ? event.targetSessionFile : undefined); }
      finally { stopping = false; }
    }),
  ];
  return { async dispose() { if (disposed) return; disposed = true; clearInterval(renewalTimer); for (const off of unsubscribe) off(); await Promise.allSettled([...pendingActivations]); await cleanup(); } };
}
