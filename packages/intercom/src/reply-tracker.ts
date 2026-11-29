import { qualifiedName } from "./protocol.js";
import { getAskTimeoutMs } from "./config.js";
import type { Message, SessionInfo } from "./types.js";

export interface IntercomContext {
  from: SessionInfo;
  message: Message;
  receivedAt: number;
}

function matchesPendingSender(context: IntercomContext, to: string): boolean {
  if (context.from.id === to || context.from.id.startsWith(to)) {
    return true;
  }

  return qualifiedName(context.from).toLowerCase() === to.toLowerCase() || context.from.name?.toLowerCase() === to.toLowerCase();
}

function resolvePendingSender(pending: IntercomContext[], to: string): IntercomContext {
  const exactIdMatches = pending.filter((context) => context.from.id === to);
  if (exactIdMatches.length === 1) {
    return exactIdMatches[0]!;
  }
  if (exactIdMatches.length > 1) {
    throw new Error(`Multiple pending asks from session ID "${to}" \u2014 specify \`replyTo\``);
  }

  const lowerTo = to.toLowerCase();
  const exactNameMatches = pending.filter((context) => context.from.name?.toLowerCase() === lowerTo || qualifiedName(context.from).toLowerCase() === lowerTo);
  if (exactNameMatches.length === 1) {
    return exactNameMatches[0]!;
  }
  if (exactNameMatches.length > 1) {
    throw new Error(`Multiple pending asks match sender name "${to}" \u2014 specify a full session ID or \`replyTo\``);
  }

  const idPrefixMatches = pending.filter((context) => context.from.id.startsWith(to));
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

  constructor(private readonly askTimeoutMs: number = getAskTimeoutMs()) {}

  recordIncomingMessage(from: SessionInfo, message: Message, receivedAt: number = Date.now()): IntercomContext {
    const context = { from, message, receivedAt };
    this.threads.set(message.id, context);
    if (message.expectsReply) {
      this.pendingAsks.set(message.id, context);
    }
    return context;
  }

  observePrompt(messageIds: ReadonlySet<string>, initiatingId?: string): void {
    // Do not fall back to another sender if an initiating message is no longer visible.
    const id = initiatingId !== undefined
      ? messageIds.has(initiatingId) ? initiatingId : undefined
      : messageIds.size === 1 ? messageIds.values().next().value : undefined;
    const target = id === undefined ? undefined : this.threads.get(id);
    this.promptTarget = target?.message.expectsReply && !this.pendingAsks.has(target.message.id) ? undefined : target;
  }

  clearPrompt(): void {
    this.promptTarget = undefined;
  }

  reset(): void {
    this.pendingAsks.clear();
    this.threads.clear();
    this.clearPrompt();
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

    const reason = pending.length > 1 ? "Multiple pending asks \u2014 specify `to` or" : "No active intercom context to reply to unambiguously;";
    throw new Error(`${reason} specify the message ID with \`replyTo\`.`);
  }

  findUniquePendingAskFrom(to: string, now: number = Date.now()): IntercomContext | null {
    const candidates = Array.from(this.pendingAsks.values()).filter((context) => {
      if (now - context.receivedAt > this.askTimeoutMs) {
        return false;
      }
      return context.from.id === to || qualifiedName(context.from).toLowerCase() === to.toLowerCase() || context.from.name?.toLowerCase() === to.toLowerCase();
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
      this.clearPrompt();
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
