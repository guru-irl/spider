import { matchesKey } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { renderLedger } from "./ledger-view.js";

type Filter = "active" | "paused" | "ended";
type Section = "steps" | "evidence" | "history";

type Summary = {
  readonly id: string;
  readonly goal: string;
  readonly latest: string;
  readonly skippedReview?: boolean;
};
type Active = Summary & { readonly state: "Next" | "Ongoing" | "Blocked"; readonly next: string };
type Paused = Summary & { readonly state: "Paused"; readonly reason: string; readonly resume: string; readonly due: boolean };
type Ended = Summary & { readonly state: "Delivered" | "Abandoned"; readonly outcome: string };
export type LedgerWork = Active | Paused | Ended;

interface Entry {
  readonly id: string;
  readonly label: string;
  readonly reference?: string;
  readonly targetId?: string;
}

/** Host-projected display text and permitted references only. Counts cover the owner's whole scope. */
export type LedgerPage = {
  readonly owner: string;
  readonly counts: Readonly<Record<Filter | "due", number>>;
  readonly staleReport: boolean;
  readonly nextCursor?: string;
  readonly previousCursor?: string;
} & (
  | { readonly kind: "active"; readonly rows: readonly Active[] }
  | { readonly kind: "paused"; readonly rows: readonly Paused[] }
  | { readonly kind: "ended"; readonly rows: readonly Ended[] }
  | { readonly kind: "details"; readonly work: LedgerWork; readonly completion: string;
      readonly workers: readonly string[]; readonly blockers: readonly string[]; readonly links: readonly string[] }
  | { readonly kind: Section; readonly workId: string; readonly goal: string; readonly rows: readonly Entry[] }
);

export type LedgerAction =
  | { type: "close" | "back" }
  | { type: "focus"; id: string }
  | { type: "scroll"; delta: -1 | 1 }
  | { type: "page"; cursor: string }
  | { type: "open"; kind: Filter }
  | { type: "open"; kind: "details" | Section; id: string };

export interface LedgerView {
  readonly selectedId: string | undefined;
  key(data: string): LedgerAction | undefined;
  /** Offset is in wrapped lines within the focused item. Reset it when focus changes. */
  render(width: number, height: number, theme: ThemeAdapter, offset?: number): { lines: string[]; maxOffset: number };
}

/** Keep the host's selected ID across refreshes. The host owns cursor reads and the back stack. */
export function ledgerScreen(page: LedgerPage, selectedId?: string): LedgerView {
  const rows = page.kind === "details" ? [page.work] : page.rows;
  const index = Math.max(0, rows.findIndex(row => row.id === selectedId));
  const id = rows[index]?.id;
  const target = page.kind === "active" || page.kind === "paused" || page.kind === "ended" ? id
    : "workId" in page ? page.rows[index]?.targetId : undefined;

  function key(data: string): LedgerAction | undefined {
    if (matchesKey(data, "escape")) return { type: page.kind === "active" ? "close" : "back" };
    if (matchesKey(data, "a")) return { type: "open", kind: "active" };
    if (matchesKey(data, "p")) return { type: "open", kind: "paused" };
    if (matchesKey(data, "e")) return { type: "open", kind: "ended" };
    if (matchesKey(data, "right") && page.nextCursor) return { type: "page", cursor: page.nextCursor };
    if (matchesKey(data, "left") && page.previousCursor) return { type: "page", cursor: page.previousCursor };
    if (matchesKey(data, "pageDown")) return { type: "scroll", delta: 1 };
    if (matchesKey(data, "pageUp")) return { type: "scroll", delta: -1 };
    if (matchesKey(data, "enter") && target) return { type: "open", kind: "details", id: target };
    if (page.kind === "details") {
      if (matchesKey(data, "s")) return { type: "open", kind: "steps", id: page.work.id };
      if (matchesKey(data, "v")) return { type: "open", kind: "evidence", id: page.work.id };
      if (matchesKey(data, "h")) return { type: "open", kind: "history", id: page.work.id };
    }
    const neighbor = matchesKey(data, "up") ? rows[index - 1] : matchesKey(data, "down") ? rows[index + 1] : undefined;
    if (neighbor) return { type: "focus", id: neighbor.id };
  }

  return { selectedId: id, key, render: (width, height, theme, offset = 0) =>
    renderLedger(page, index, !!target, width, height, theme, offset) };
}
