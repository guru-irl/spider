import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openProject, openRoamingCatalogReadOnly, resolveProject, type ProjectInfo } from "@spider/db-core";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";
import { cwdOf, sessionIdOf } from "../session-context";
import type { DecisionChange } from "./actions";
import { createPullRequestFetcher, PullRequestRefresh, type PullRequestFetcher } from "./pull-request-fetch";
import { openDecisionStore, type DecisionReceiptHistory, type DecisionStore } from "./store";
import type { AnswerDraft, AnsweredDecision } from "./types";

type OwnedStore = { store: DecisionStore; close(): void };
export type DecisionSessionPorts = {
  openStore?(cwd: string, sessionId: string, history: DecisionReceiptHistory): OwnedStore;
  canPost?(): boolean;
  fetchPullRequest?: PullRequestFetcher;
};

export function nativeDecisionCwd(ctx: unknown): string | undefined {
  const cwd = (ctx as Partial<ExtensionContext> | undefined)?.sessionManager?.getCwd?.();
  return cwd || cwdOf(ctx);
}

export function hasDecisionUi(ctx: unknown): boolean {
  const context = ctx as Partial<ExtensionContext> | undefined;
  return context?.mode === "tui" && context.hasUI === true && typeof context.ui?.custom === "function";
}

export class DecisionSession {
  private readonly listeners = new Set<(change: DecisionChange) => void>();
  private closed = false;
  private readonly pullRequests: PullRequestRefresh;

  constructor(
    readonly sessionId: string,
    readonly ctx: ExtensionContext,
    private readonly ownedStore: OwnedStore,
    private readonly ordinaryWorkAllowed: () => boolean,
    private readonly onAnswerSaved: () => void,
    fetchPullRequest: PullRequestFetcher = createPullRequestFetcher(),
  ) {
    this.pullRequests = new PullRequestRefresh(this.store, fetchPullRequest, {
      now: () => Date.now(), admitted: () => this.admitted(), changed: () => this.notify({ kind: "pull-requests" }),
    });
  }

  refreshPullRequests(includeStale = true): void { void this.pullRequests.refresh(includeStale); }

  get store(): DecisionStore { return this.ownedStore.store; }
  admitted(): boolean {
    return !this.closed && process.env.PI_SUBAGENT_CHILD !== "1" && this.ordinaryWorkAllowed() && sessionIdOf(this.ctx) === this.sessionId;
  }
  subscribe(listener: (change: DecisionChange) => void): () => void {
    if (this.admitted()) this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  notify(change: DecisionChange): void {
    for (const listener of this.listeners) {
      if (!this.admitted()) break;
      // A broken view must not turn a committed write into a failed tool call.
      try { listener(change); } catch { /* views can reread the committed state */ }
    }
  }
  submit(draft: AnswerDraft): AnsweredDecision {
    if (!this.admitted()) throw new Error("This session no longer owns the decision. Reopen it in the active session.");
    const decision = this.store.answer(draft);
    this.notify({ kind: "answered", decision });
    this.onAnswerSaved();
    return decision;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pullRequests.close();
    this.listeners.clear();
    this.ownedStore.close();
  }
}

/** A local placement owns managed decisions. Ordinary decisions still use
 * the native session directory rather than the memory binding. */
export function resolveDecisionProject(cwd: string, sessionId: string, mode: "register" | "read-only" = "register"): ProjectInfo {
  const catalog = openRoamingCatalogReadOnly();
  let placed: boolean;
  try { placed = !!catalog && readLocalStorePlacement(catalog, sessionId)?.kind === "linked"; }
  finally { catalog?.close(); }
  return resolveProject(cwd, { sessionId, explicitCwd: !placed, mode });
}

function openSessionStore(cwd: string, sessionId: string, history: DecisionReceiptHistory): OwnedStore {
  const project = resolveDecisionProject(cwd, sessionId);
  const db = openProject(project.projectKey);
  try { return { store: openDecisionStore(db, sessionId, history), close: () => db.close() }; }
  catch (error) {
    try { db.close(); } catch { /* Preserve the store-open error. */ }
    throw error;
  }
}

export function registerDecisionSessions(
  pi: Pick<ExtensionAPI, "on" | "sendMessage">,
  ordinaryWorkAllowed: () => boolean,
  ports: DecisionSessionPorts = {},
  onAnswerSaved: () => void = () => {},
): { active(): DecisionSession | undefined; canPost(ctx: unknown, sessionId: string): boolean } {
  let current: DecisionSession | undefined;
  const close = () => {
    const previous = current;
    current = undefined;
    previous?.close();
  };
  pi.on("session_start", (_event, ctx) => {
    close();
    if (!ordinaryWorkAllowed() || process.env.PI_SUBAGENT_CHILD === "1") return;
    const sessionId = sessionIdOf(ctx);
    const cwd = nativeDecisionCwd(ctx);
    if (!sessionId || !cwd) return;
    try {
      const ownedStore = (ports.openStore ?? openSessionStore)(cwd, sessionId, ctx.sessionManager);
      current = new DecisionSession(sessionId, ctx, ownedStore, ordinaryWorkAllowed, onAnswerSaved, ports.fetchPullRequest);
    } catch { /* Tool calls map database errors to the /doctor refusal. */ }
  });
  pi.on("session_shutdown", close);
  return {
    active: () => current?.admitted() ? current : undefined,
    canPost: (ctx: unknown, sessionId: string) => current?.admitted() === true && current.sessionId === sessionId &&
      hasDecisionUi(ctx) && typeof pi.sendMessage === "function" && ports.canPost?.() === true,
  };
}
