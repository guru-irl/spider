import { qualifiedName } from "./protocol.js";
import { qualifiedLinkSessionId } from "./host-api.js";
import { getAskTimeoutMs } from "./config.js";
import type { Message, SessionInfo } from "./types.js";

export interface IntercomContext {
  from: SessionInfo;
  message: Message;
  receivedAt: number;
}

function matchesPendingSender(context: IntercomContext, to: string): boolean {
  if (context.from.remote) {
    return qualifiedLinkSessionId(context.from.machineId, context.from.address.sessionId) === to ||
      qualifiedName(context.from).toLowerCase() === to.toLowerCase();
  }
  return context.from.id === to || context.from.id.startsWith(to) || context.from.name?.toLowerCase() === to.toLowerCase();
}

function resolvePendingSender(pending: IntercomContext[], to: string): IntercomContext {
  const exactIdMatches = pending.filter((context) => !context.from.remote && context.from.id === to);
  if (exactIdMatches.length === 1) {
    return exactIdMatches[0]!;
  }
  if (exactIdMatches.length > 1) {
    throw new Error(`Multiple pending asks from session ID "${to}" \u2014 specify \`replyTo\``);
  }

  const lowerTo = to.toLowerCase();
  const exactNameMatches = pending.filter((context) => context.from.remote
    ? qualifiedLinkSessionId(context.from.machineId, context.from.address.sessionId) === to || qualifiedName(context.from).toLowerCase() === lowerTo
    : context.from.name?.toLowerCase() === lowerTo);
  if (exactNameMatches.length === 1) {
    return exactNameMatches[0]!;
  }
  if (exactNameMatches.length > 1) {
    throw new Error(`Multiple pending asks match sender name "${to}" \u2014 specify a full session ID or \`replyTo\``);
  }

  const idPrefixMatches = pending.filter((context) => !context.from.remote && context.from.id.startsWith(to));
  if (idPrefixMatches.length === 1) {
    return idPrefixMatches[0]!;
  }
  if (idPrefixMatches.length > 1) {
    throw new Error(`Multiple pending asks match ID prefix "${to}" \u2014 use a longer session ID prefix or specify \`replyTo\``);
  }

  throw new Error(`No pending ask from "${to}"`);
}

export class ReplyTracker {
  private readonly pendingAsks = new Map<string, IntercomContext>();
  private readonly threads = new Map<string, IntercomContext>();
  private promptTarget: IntercomContext | undefined;
  private promptHasMessages = false;
  // An incoming message can be queued without appearing in the prompt yet.
  private turnHasIncoming = false;

  constructor(private readonly askTimeoutMs: number = getAskTimeoutMs()) {}

  recordIncomingMessage(from: SessionInfo, message: Message, receivedAt: number = Date.now(), options?: { historical?: boolean }): IntercomContext {
    const context = { from, message, receivedAt };
    if (!options?.historical) this.turnHasIncoming = true;
    this.threads.set(message.id, context);
    if (message.expectsReply) {
      this.pendingAsks.set(message.id, context);
    }
    return context;
  }

  observePrompt(messageIds: ReadonlySet<string>, initiatingId?: string): void {
    this.promptHasMessages = messageIds.size > 0 || initiatingId !== undefined;
    const unanswered = Array.from(messageIds).filter((id) => {
      const message = this.threads.get(id)?.message;
      return !message?.expectsReply || this.pendingAsks.has(id);
    });
    // Do not select another sender if the initiating message has left the prompt.
    const missingInitiator = initiatingId !== undefined && !messageIds.has(initiatingId);
    const id = missingInitiator ? undefined
      : initiatingId !== undefined && unanswered.includes(initiatingId) ? initiatingId
      : unanswered.length === 1 ? unanswered[0] : undefined;
    this.promptTarget = id === undefined ? undefined : this.threads.get(id);
  }

  clearPrompt(): void {
    this.promptTarget = undefined;
    this.promptHasMessages = false;
  }

  endTurn(): void {
    this.clearPrompt();
    this.turnHasIncoming = false;
  }

  reset(): void {
    this.pendingAsks.clear();
    this.threads.clear();
    this.endTurn();
  }

  resolveReplyTarget(options: { to?: string; replyTo?: string }, now: number = Date.now()): IntercomContext {
    this.pruneExpired(now);

    if (options.replyTo) {
      const target = this.pendingAsks.get(options.replyTo) ?? this.threads.get(options.replyTo);
      if (!target) {
        throw new Error(`No pending ask with message ID "${options.replyTo}"`);
      }
      if (options.to && !matchesPendingSender(target, options.to)) {
        throw new Error(`Pending ask "${options.replyTo}" is not from "${options.to}"`);
      }
      return target;
    }

    const pending = Array.from(this.pendingAsks.values());
    if (options.to) {
      return resolvePendingSender(pending, options.to);
    }

    if (this.promptTarget) {
      return this.promptTarget;
    }
    const solePending = pending.length === 1 ? pending[0] : undefined;
    if (!this.promptHasMessages && !this.turnHasIncoming && solePending && !solePending.from.remote) {
      return solePending;
    }

    const reason = pending.length > 1 ? "Multiple pending asks \u2014 specify `to` or" : "No active intercom context to reply to unambiguously;";
    throw new Error(`${reason} specify the message ID with \`replyTo\`.`);
  }

  findUniquePendingAskFrom(to: string, now: number = Date.now()): IntercomContext | null {
    const candidates = Array.from(this.pendingAsks.values()).filter((context) => {
      if (now - context.receivedAt > this.askTimeoutMs) {
        return false;
      }
      return qualifiedName(context.from).toLowerCase() === to.toLowerCase()
        || (!context.from.remote && (context.from.id === to || context.from.name?.toLowerCase() === to.toLowerCase()));
    });
    return candidates.length === 1 ? candidates[0]! : null;
  }

  findActiveReplyTargetMismatch(to: string, now: number = Date.now()): IntercomContext | null {
    this.pruneExpired(now);
    if (!this.promptTarget?.message.expectsReply) {
      return null;
    }
    return this.promptTarget.from.id === to ? null : this.promptTarget;
  }

  markReplied(replyTo: string): void {
    this.dismissPendingAsk(replyTo);
  }

  dismissPendingAsk(replyTo: string): void {
    this.pendingAsks.delete(replyTo);
    if (this.promptTarget?.message.id === replyTo) {
      this.promptTarget = undefined;
    }
  }

  listPending(now: number = Date.now()): IntercomContext[] {
    this.pruneExpired(now);
    return Array.from(this.pendingAsks.values()).sort((a, b) => a.receivedAt - b.receivedAt);
  }

  private pruneExpired(now: number): void {
    for (const [messageId, context] of this.pendingAsks) {
      if (now - context.receivedAt > this.askTimeoutMs) {
        this.dismissPendingAsk(messageId);
      }
    }
  }
}
