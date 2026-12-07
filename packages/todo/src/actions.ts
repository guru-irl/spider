import type { Db } from "@spider/db-core";
import { resolveSessionReplica } from "@spider/db-core/roam/catalog";
import type { Component } from "@spider/ui";
import {
  listTodos,
  toggleTodo,
  removeTodo,
  resolveSession,
  clearTodos,
  sessionSummaries,
  viewSession,
} from "./store";
import { reviewedAddTodo, type TodoReviewOptions } from "./reviewed-add";
import { renderTodos, renderSessions, renderView } from "./renderers";
import type { OpenGroup, OpenTodos, SessionGroup, Todo } from "./types";

export interface TodoDeps {
  projectDb: Db;
  getSessionId: () => string;
}

interface TodoActionContext {
  db?: Db;
  globalDb?: Db;
  sessionId?: string;
  signal?: AbortSignal;
  todoReview?: () => TodoReviewOptions;
}

export interface ActionResult {
  display?: Component | string;
  text?: string;
  details: unknown;
  isError?: boolean;
}

/**
 * `list` and `view` show open work. Completed todos are only counted, so a long
 * history of finished items does not flood the model's context or the transcript.
 */
function openOnly(todos: Todo[]): OpenTodos {
  const open = todos.filter(t => !t.done);
  return { todos: open, done: todos.length - open.length };
}

/** `view all` also drops the sessions with nothing open; a session asked for by name stays. */
function openGroups(groups: SessionGroup[], all: boolean): OpenGroup[] {
  const shown = groups.map(g => ({ ...g, ...openOnly(g.todos) }));
  return all ? shown.filter(g => g.todos.length > 0) : shown;
}

export function viewCatalogSession(globalDb: Db, selector: string, currentSessionId: string): ActionResult | null {
  if (!globalDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'roam_locations'").get()) return null;
  if (!globalDb.prepare("SELECT 1 FROM roam_locations WHERE session_id = ?").get(selector)) return null;
  const replica = resolveSessionReplica(globalDb, selector);
  if (!replica) {
    const error = `todo view: session "${selector}" replica is unavailable`;
    return { display: error, details: { error }, isError: true };
  }
  try {
    const groups = viewSession(replica.db, selector, currentSessionId);
    if (!groups.length || !groups[0].todos.length) {
      const error = `todo view: session "${selector}" has no todos`;
      return { display: error, details: { error }, isError: true };
    }
    const shown = openGroups(groups, false);
    return { display: renderView(shown), details: shown };
  } finally { replica.db.close(); }
}

/**
 * Build the `todo` action handler. Session + DB are resolved per-call: prefer
 * the runtime ctx (supplied by the host) and fall back to the closure deps
 * (used by the fakePi test, which passes an empty ctx).
 */
export function makeTodo(deps?: TodoDeps) {
  return async (args: any, ctx?: TodoActionContext): Promise<ActionResult> => {
    const db: Db | undefined = ctx?.db ?? deps?.projectDb;
    const sessionId: string = ctx?.sessionId ?? deps?.getSessionId?.() ?? "";
    if (!db) throw new Error("todo action: no db available (ctx.db or deps.projectDb required)");
    const op = args?.op ?? "list";
    const fail = (error: string): ActionResult => ({ display: error, details: { error }, isError: true });

    switch (op) {
      case "add": {
        if (typeof args.text !== "string" || !args.text.trim()) return fail("todo add: text must be a non-blank string");
        const options = ctx?.todoReview?.();
        const outcome = await reviewedAddTodo(db, { source: "tool", sessionId, text: args.text }, {
          ...options, signal: ctx?.signal ?? options?.signal,
        });
        if (outcome.status === "dropped" || outcome.status === "not_actionable") {
          throw new Error("Unexpected tool todo outcome");
        }
        const { todo, status, sessionId: session } = outcome;
        const current = session === sessionId;
        const elsewhere = current ? "" : " in another session";
        const labels = {
          added: `Added #${todo.seq}`,
          duplicate: `Rejected as a duplicate of #${todo.seq}${elsewhere}`,
          updated: `Merged into #${todo.seq}${elsewhere}`,
          review_skipped: status === "review_skipped" ? `Stored #${todo.seq} (review skipped: ${outcome.reviewSkipped})` : "",
        };
        const text = `${labels[status]}: ${todo.text}`;
        return {
          text, display: text,
          details: {
            ...todo, status, session, current,
            ...(status === "review_skipped" ? { reviewSkipped: outcome.reviewSkipped } : {}),
            ...("targetRejected" in outcome ? { targetRejected: outcome.targetRejected } : {}),
          },
        };
      }
      case "toggle":
      case "remove": {
        const selector = args.session == null ? sessionId : String(args.session).trim();
        if (!selector.trim()) return fail(`todo ${op}: session selector must not be blank (id ${String(args.id)})`);
        if (args.session != null && selector === "all") {
          return fail(`todo ${op}: session "all" is ambiguous because ids are per session; select one session (id ${String(args.id)})`);
        }
        const target = args.session == null ? sessionId : resolveSession(db, selector);
        if (!target) return fail(`todo ${op}: session "${selector}" is unresolved or ambiguous (id ${String(args.id)})`);
        const id = typeof args.id === "string" ? args.id.trim().replace(/^#/, "") : args.id;
        const seq = typeof id === "number" || (typeof id === "string" && /^\d+$/.test(id)) ? Number(id) : NaN;
        if (!Number.isSafeInteger(seq) || seq < 1) {
          return fail(`todo ${op}: invalid id "${String(args.id)}" in session "${target}"`);
        }
        const t = op === "toggle" ? toggleTodo(db, target, seq) : removeTodo(db, target, seq);
        if (!t) {
          if (!listTodos(db, target).length) return fail(`todo ${op}: session "${target}" has no todos (id ${String(args.id)})`);
          return fail(`todo ${op}: id "${String(args.id)}" not found in session "${target}"`);
        }
        const row = db.prepare("SELECT name FROM sessions WHERE id = ?").get(target) as { name: string | null } | undefined;
        const name = row?.name ?? undefined;
        const label = name ? `${target} (${name})` : target;
        const result = { ...t, session: target, ...(name !== undefined ? { name } : {}) };
        return {
          display: op === "remove" ? `Removed #${t.seq} ${t.text} from session ${label}` : `Toggled #${t.seq} ${t.text} to ${t.done ? "done" : "open"} in session ${label}`,
          text: JSON.stringify(result, null, 2),
          details: { ...result, current: target === sessionId },
        };
      }
      case "clear": {
        if (args.session !== undefined) return fail("todo clear: session selectors are not supported; clear applies only to the current session");
        const counts = clearTodos(db, sessionId, args.force === true);
        return { display: `Removed ${counts.removed} todos; kept ${counts.kept} open todos`, details: counts };
      }
      case "sessions": {
        const s = sessionSummaries(db, sessionId);
        return { display: renderSessions(s), details: s };
      }
      case "view": {
        const selector = String(args?.session ?? "all").trim();
        if (!selector.trim()) return fail("todo view: session selector must not be blank");
        if (selector !== "all" && ctx?.globalDb) {
          const remote = viewCatalogSession(ctx.globalDb, selector, sessionId);
          if (remote) return remote;
        }
        const g = viewSession(db, selector, sessionId);
        if (selector !== "all" && !g.length) return fail(`todo view: session "${selector}" is unresolved or ambiguous`);
        if (selector !== "all" && !g[0].todos.length) return fail(`todo view: session "${g[0].session}" has no todos`);
        const shown = openGroups(g, selector === "all");
        return { display: renderView(shown), details: shown };
      }
      case "list": {
        const open = openOnly(listTodos(db, sessionId));
        return { display: renderTodos(open.todos), details: open };
      }
      default:
        return fail(`todo: unknown op "${String(op)}"; valid ops: add, list, toggle, remove, clear, sessions, view`);
    }
  };
}
