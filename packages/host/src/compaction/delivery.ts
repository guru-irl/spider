import { AgentSession, type ExtensionAPI, type ExtensionContext, type SessionShutdownEvent } from '@earendil-works/pi-coding-agent';
import { DECISION_MESSAGE_TYPE } from '../decisions/delivery.js';
import { backgroundWarning } from '../warnings/index.js';
import { sessionIdOf } from '../session-context.js';

type Pending = { kind: 'custom'; args: Parameters<ExtensionAPI['sendMessage']>; waitForSettle?: boolean }
  | { kind: 'user'; args: Parameters<ExtensionAPI['sendUserMessage']> };
type Queue = { id: string; pending: Pending[]; stopped?: boolean };
type Activation = Queue & { ctx: ExtensionContext; phase?: symbol | 'native' | 'settling' | 'reload' | 'draining' | 'prompt'; cancel?: () => void };
// A reload replaces the extension API, but retains the manager. Never retain a
// callback into the retired runtime, or transfer work by session ID alone.
const key = Symbol.for('spider.compaction.delivery.v1');
const host = globalThis as typeof globalThis & { [key]?: WeakMap<ExtensionContext['sessionManager'], Queue> };

// Pi's clearQueue returns typed text, but also clears custom steering messages.
// Preserve only Spider notices; leave Pi's text queues and other extensions alone.
type Notice = Parameters<ExtensionAPI['sendMessage']>[0] & { role: 'custom' };
type NoticeReceiver = (messages: Notice[], streaming: boolean) => void;
const noticeTypes: ReadonlySet<string> = new Set(['spider.job_done', 'spider.subagent_done', 'spider.message_delivered', 'intercom_message']);
const clearKey = Symbol.for('spider.notice.clear-queue.v1');
type ClearPrototype = typeof AgentSession.prototype & { [clearKey]?: WeakMap<object, NoticeReceiver> };
function noticeReceivers(): WeakMap<object, NoticeReceiver> {
  const prototype = AgentSession.prototype as ClearPrototype;
  if (prototype[clearKey]) return prototype[clearKey];
  const receivers = new WeakMap<object, NoticeReceiver>();
  const clear = prototype.clearQueue;
  prototype.clearQueue = function () {
    const receiver = receivers.get(this.sessionManager);
    // These are Pi's actual queues, not its text-only getSteeringMessages().
    const agent = this.agent as unknown as { steeringQueue?: { messages?: unknown[] }; followUpQueue?: { messages?: unknown[] } };
    const steering = agent.steeringQueue?.messages, followUp = agent.followUpQueue?.messages;
    const notices = receiver && Array.isArray(steering) && Array.isArray(followUp)
      ? [...steering, ...followUp].filter((message): message is Notice => {
        const candidate = message as Partial<Notice> | null;
        return candidate?.role === 'custom' && typeof candidate.customType === 'string' && noticeTypes.has(candidate.customType);
      }) : [];
    const result = clear.call(this);
    if (notices.length) receiver?.(notices, this.isStreaming);
    return result;
  };
  return prototype[clearKey] = receivers;
}

export interface CompactionDelivery {
  pi: ExtensionAPI;
  ready(): void;
  retireSession(event: SessionShutdownEvent): void;
  beginManaged(): () => void;
  blocked(): boolean;
  expireIntercom(id: string): void;
}

export function installCompactionDelivery(pi: ExtensionAPI, admitted: () => boolean, decisionSteered?: () => void, intercomSent?: () => void): CompactionDelivery {
  const noop = () => {};
  const receivers = noticeReceivers();
  let active: Activation | undefined;
  let registered: { manager: ExtensionContext['sessionManager']; receive: NoticeReceiver } | undefined;
  function retireNotices(): void {
    if (registered && receivers.get(registered.manager) === registered.receive) receivers.delete(registered.manager);
    registered = undefined;
  }
  pi.on('session_start', (event, ctx) => {
    retireNotices();
    active?.cancel?.();
    const manager = ctx?.sessionManager, id = sessionIdOf(ctx);
    const prior = host[key]?.get(manager);
    host[key]?.delete(manager);
    active = { ctx, id, pending: [] };
    if (event.reason === 'reload' && id && prior?.id === id) {
      active.pending = prior.pending;
      active.stopped = prior.stopped;
      active.phase = 'reload';
    }
    if (!manager || !id) return;
    const receive: NoticeReceiver = (messages, streaming) => {
      const state = active;
      if (!state || registered?.manager !== manager || !current(state) || state.id !== id) return;
      for (const { role: _role, ...message } of messages) {
        const details = message.details as { message?: { expectsReply?: boolean } } | undefined;
        // Unlike a notification, an unanswered question can expire while Pi is
        // busy. Keep it removable until its physical entry can be observed.
        const waitForSettle = streaming && message.customType === 'intercom_message' && details?.message?.expectsReply === true;
        const item: Pending = { kind: 'custom', args: [message, { triggerTurn: false }], waitForSettle };
        if (waitForSettle || !admitted() || blocked() || state.pending.length) state.pending.push(item);
        else {
          try { pi.sendMessage(...item.args); }
          catch { state.pending.push(item); continue; }
          // Observation can fail after Pi has already saved the message. Do
          // not retry that send; the observer can reconcile the entry later.
          try { if (message.customType === 'intercom_message' && ctx.isIdle()) intercomSent?.(); }
          catch { /* The physical entry is still authoritative. */ }
        }
      }
    };
    registered = { manager, receive };
    receivers.set(manager, receive);
  });
  function quietNotices(state: Activation): void {
    state.stopped = true;
    for (const item of state.pending) {
      if (item.kind === 'custom' && noticeTypes.has(item.args[0].customType)) {
        item.args = [item.args[0], { ...item.args[1], triggerTurn: false }];
      }
    }
  }
  pi.on('agent_settled', event => {
    const state = active;
    if (!state || !current(state)) return;
    // Pi aborts the preceding run itself when managed compaction starts.
    // Its terminal compaction event, not this internal abort, reports Escape.
    if (event.aborted && typeof state.phase !== 'symbol') quietNotices(state);
    let waiting = false;
    for (const item of state.pending) if (item.kind === 'custom' && item.waitForSettle) { waiting = true; delete item.waitForSettle; }
    if (state.phase === 'prompt' || !state.phase && state.pending.length > 0 && (state.stopped || waiting || state.pending.every(item =>
      item.kind === 'custom' && item.args[1]?.triggerTurn === false))) drain(state);
  });
  pi.on('agent_start', () => {
    const state = active;
    if (!state || !current(state)) return;
    state.stopped = false;
    if (state.phase === 'settling' || state.phase === 'reload' || !state.phase && state.pending.length) drain(state);
  });
  const wrapped = new Proxy(pi, { get(target, prop) {
    const value = Reflect.get(target, prop, target);
    if (typeof value !== 'function') return value;
    if (prop === 'sendMessage') return (...args: Parameters<ExtensionAPI['sendMessage']>) => {
      if (active?.stopped && noticeTypes.has(args[0].customType)) args[1] = { ...args[1], triggerTurn: false };
      const options = args[1];
      const queued = options?.triggerTurn || options?.deliverAs === 'steer' || options?.deliverAs === 'followUp';
      const turn = queued && options?.triggerTurn !== false && options?.deliverAs !== 'nextTurn';
      if ((turn || active?.pending.length || active?.phase === 'prompt') && defer({ kind: 'custom', args })) return;
      return target.sendMessage(...args);
    };
    if (prop === 'sendUserMessage') return (...args: Parameters<ExtensionAPI['sendUserMessage']>) => {
      if (!defer({ kind: 'user', args })) return target.sendUserMessage(...args);
    };
    return value;
  } });
  if (process.env.PI_SUBAGENT_CHILD === '1') return { pi: wrapped, retireSession, ready, beginManaged: () => noop, blocked: () => false, expireIntercom };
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
        if (item.kind === 'custom' && item.waitForSettle) {
          try { if (!state.ctx.isIdle()) break; } catch { break; }
          delete item.waitForSettle;
        }
        // A decision is an explicit user answer, not an unattended wake-up.
        if (state.stopped && (item.kind === 'user' || item.args[0].customType !== DECISION_MESSAGE_TYPE && item.args[1]?.triggerTurn && item.args[1]?.deliverAs !== 'nextTurn')) break;
        if (item.kind === 'user') {
          const [prompt, options] = item.args;
          pi.sendUserMessage(prompt, { ...options, deliverAs: options?.deliverAs ?? 'followUp' });
          state.pending.shift();
          // Prompt preflight is async even when idle. Do not let a later
          // synchronous custom trigger take its place at the head of the run.
          state.phase = 'prompt';
          // As in the scheduler, a command or input hook can consume a prompt
          // without starting a run. Pi's void API has no failure callback.
          const timer = setTimeout(() => {
            if (state.phase === 'prompt' && current(state) && state.ctx.isIdle()) drain(state);
          }, 5000).unref();
          state.cancel = () => clearTimeout(timer);
          return;
        }
        const decision = item.args[0].customType === DECISION_MESSAGE_TYPE && !state.ctx.isIdle();
        pi.sendMessage(...item.args);
        state.pending.shift();
        if (decision) decisionSteered?.();
        // An idle steer appends without an extension message_end. Only the
        // current registration can check the physical entry after a reload.
        if (item.args[0].customType === 'intercom_message' && current(state)) intercomSent?.();
      }
    } finally {
      if (state.phase === 'draining') state.phase = undefined;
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
  // Called after reload startup or when ordinary admission reopens. Recheck
  // ownership inside drain, never deliver on the admission transition stack.
  function ready(): void {
    const state = active;
    if (!state || state.cancel || (state.phase !== 'reload' && (state.phase || !state.pending.length))) return;
    const immediate = setImmediate(() => { if (!state.phase || state.phase === 'reload') drain(state); });
    state.cancel = () => clearImmediate(immediate);
  }
  function retireSession(event: SessionShutdownEvent): void {
    retireNotices();
    const state = active;
    active = undefined;
    state?.cancel?.();
    if (!state || !state.pending.length && !(event.reason === 'reload' && state.stopped && state.id)) return;
    if (event.reason !== 'reload' || !state.id) {
      // Admission closes before shutdown. Never start work or append into a
      // session we no longer own. Do not include message contents in warnings.
      const count = state.pending.length;
      const text = `${count} queued ${count === 1 ? 'message was' : 'messages were'} not delivered before the session closed.`;
      if (state.ctx.hasUI) backgroundWarning(state.ctx, text, 'compaction');
      else process.stderr.write(`${text}\n`);
    } else {
      // Decisions restore from their durable answer store and reconcile receipts.
      const pending = state.pending.filter(item => item.kind !== 'custom' || item.args[0].customType !== DECISION_MESSAGE_TYPE);
      if (pending.length || state.stopped) (host[key] ??= new WeakMap()).set(state.ctx.sessionManager, { id: state.id, pending, stopped: state.stopped });
    }
  }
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
    if (event.aborted && active && current(active)) quietNotices(active);
    if (event.reason === 'manual' && active?.phase === 'native') drain(active);
  });
  pi.on('message_end', event => {
    if (active?.phase === 'prompt' && event.message.role === 'user') drain(active);
  });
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
  function expireIntercom(id: string): void {
    const state = active;
    if (!state?.pending.length) return;
    const count = state.pending.length;
    state.pending = state.pending.filter(item => {
      if (item.kind !== 'custom' || item.args[0].customType !== 'intercom_message') return true;
      const details = item.args[0].details as { message?: { id?: string } } | undefined;
      return details?.message?.id !== id;
    });
    if (state.pending.length && state.pending.length !== count && !blocked()) drain(state);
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
  return { pi: wrapped, retireSession, ready, blocked, beginManaged, expireIntercom };
}
