import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DECISION_MESSAGE_TYPE } from '../decisions/delivery.js';
import { sessionIdOf } from '../session-context.js';

type Pending = { kind: 'custom'; args: Parameters<ExtensionAPI['sendMessage']> }
  | { kind: 'user'; args: Parameters<ExtensionAPI['sendUserMessage']> };
type Queue = { id: string; pending: Pending[] };
type Activation = Queue & { ctx: ExtensionContext; phase?: symbol | 'native' | 'settling' | 'reload' | 'draining'; cancel?: () => void };
// A reload replaces the extension API, but retains the manager. Never retain a
// callback into the retired runtime, or transfer work by session ID alone.
const key = Symbol.for('spider.compaction.delivery.v1');
const host = globalThis as typeof globalThis & { [key]?: WeakMap<ExtensionContext['sessionManager'], Queue> };

export interface CompactionDelivery {
  pi: ExtensionAPI;
  ready(): void;
  beginManaged(): () => void;
  blocked(): boolean;
  expireIntercom(id: string): void;
}

export function installCompactionDelivery(pi: ExtensionAPI, admitted: () => boolean): CompactionDelivery {
  const noop = () => {};
  if (process.env.PI_SUBAGENT_CHILD === '1') return { pi, ready: noop, beginManaged: () => noop, blocked: () => false, expireIntercom: noop };
  let active: Activation | undefined;
  function current(state: Activation): boolean {
    return active === state && state.id === sessionIdOf(state.ctx);
  }
  function drain(state: Activation): void {
    if (!current(state)) return;
    state.cancel?.();
    state.cancel = undefined;
    state.phase = 'draining';
    try {
      while (state.pending.length && current(state) && admitted()) {
        const item = state.pending[0]!;
        if (item.kind === 'custom') pi.sendMessage(...item.args);
        else pi.sendUserMessage(...item.args);
        state.pending.shift();
      }
    } finally {
      state.phase = undefined;
    }
  }
  // Pi awaits later session_compact handlers before releasing manual compaction.
  // Only native success lacks a post-release callback. A new run also proves
  // release: hand the remaining messages to Pi's ordinary steering queue.
  function settle(state: Activation): void {
    if (state.cancel || !state.pending.length) return;
    const check = () => {
      state.cancel = undefined;
      if (!current(state) || state.phase !== 'settling' || !state.pending.length) return;
      if (state.ctx.isIdle()) return drain(state);
      const timer = setTimeout(check, 50).unref();
      state.cancel = () => clearTimeout(timer);
    };
    const immediate = setImmediate(check);
    state.cancel = () => clearImmediate(immediate);
  }
  pi.on('session_start', (event, ctx) => {
    active?.cancel?.();
    const id = sessionIdOf(ctx);
    const prior = host[key]?.get(ctx?.sessionManager);
    host[key]?.delete(ctx?.sessionManager);
    active = { ctx, id, pending: [] };
    if (event.reason === 'reload' && id && prior?.id === id) {
      active.pending = prior.pending;
      active.phase = 'reload';
    }
  });
  // Called by the last host startup hook, after producers and receipt observers
  // have rebound. An immediate from the first hook could race async startup.
  function ready(): void {
    const state = active;
    if (state?.phase !== 'reload' || state.cancel) return;
    const immediate = setImmediate(() => { if (state.phase === 'reload') drain(state); });
    state.cancel = () => clearImmediate(immediate);
  }
  pi.on('session_shutdown', event => {
    const state = active;
    active = undefined;
    state?.cancel?.();
    if (event.reason === 'reload' && state?.id && state.pending.length) {
      // Decisions restore from their durable answer store and reconcile receipts.
      const pending = state.pending.filter(item => item.kind !== 'custom' || item.args[0].customType !== DECISION_MESSAGE_TYPE);
      if (pending.length) (host[key] ??= new WeakMap()).set(state.ctx.sessionManager, { id: state.id, pending });
    }
  });
  pi.on('session_before_compact', event => {
    if (event.reason !== 'manual' || !active || typeof active.phase === 'symbol') return;
    active.cancel?.();
    active.cancel = undefined;
    active.phase = 'native';
  });
  pi.on('session_compact', event => {
    if (event.reason !== 'manual' || active?.phase !== 'native') return;
    active.phase = 'settling';
    settle(active);
  });
  pi.on('session_compact_failed', event => {
    // Pi clears manual compaction before this event. Managed attempts still
    // belong to their onError callback, including failures before preparation.
    if (event.reason === 'manual' && active?.phase === 'native') drain(active);
  });
  pi.on('agent_start', () => { if (active?.phase === 'settling') drain(active); });
  function blocked(): boolean {
    if (active?.phase === 'settling' && !active.pending.length && active.ctx.isIdle()) active.phase = undefined;
    return !!active?.phase;
  }
  function defer(item: Pending): boolean {
    if (!active) return false;
    if (!blocked()) {
      if (!active.pending.length) return false;
      active.pending.push(item);
      drain(active);
      return true;
    }
    active.pending.push(item);
    if (active.phase === 'settling') settle(active);
    return true;
  }
  const wrapped = new Proxy(pi, { get(target, prop) {
    const value = Reflect.get(target, prop, target);
    if (typeof value !== 'function') return value;
    if (prop === 'sendMessage') return (...args: Parameters<ExtensionAPI['sendMessage']>) => {
      const options = args[1];
      const queued = options?.triggerTurn || options?.deliverAs === 'steer' || options?.deliverAs === 'followUp';
      if (queued && options?.triggerTurn !== false && options?.deliverAs !== 'nextTurn' && defer({ kind: 'custom', args })) return;
      return target.sendMessage(...args);
    };
    if (prop === 'sendUserMessage') return (...args: Parameters<ExtensionAPI['sendUserMessage']>) => {
      if (!defer({ kind: 'user', args })) return target.sendUserMessage(...args);
    };
    return value;
  } });
  function expireIntercom(id: string): void {
    if (!active?.pending.length) return;
    active.pending = active.pending.filter(item => {
      if (item.kind !== 'custom' || item.args[0].customType !== 'intercom_message') return true;
      const details = item.args[0].details as { message?: { id?: string } } | undefined;
      return details?.message?.id !== id;
    });
  }
  function beginManaged(): () => void {
    const state = active;
    if (!state) return noop;
    state.cancel?.();
    state.cancel = undefined;
    const attempt = Symbol('managed');
    state.phase = attempt;
    return () => { if (state.phase === attempt) drain(state); };
  }
  return { pi: wrapped, ready, blocked, beginManaged, expireIntercom };
}
