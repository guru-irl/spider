import { matchesKey } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { renderLedger } from "./ledger-view.js";
import type { StepProgress } from "./work-rows.js";

type Filter = "active" | "paused" | "ended";
type Section = "evidence" | "history";

type Summary = {
  readonly id: string;
  readonly displayNumber: number;
  readonly goal: string;
  readonly latest: string;
  readonly changedAt: number;
  readonly progress: StepProgress;
};
type Active = Summary & { readonly state: "Next" | "Ongoing" | "Blocked"; readonly next: string };
type Paused = Summary & { readonly state: "Paused"; readonly reason: string; readonly resume: string; readonly due: boolean };
type Ended = Summary & { readonly state: "Delivered" | "Abandoned"; readonly outcome: string };
export type LedgerWork = Active | Paused | Ended;

export interface LedgerDetail {
  readonly work: LedgerWork;
  readonly completion: string;
  readonly checkpoint?: string;
  readonly workers: readonly string[];
  /** Block reason followed by the party waited on. */
  readonly blockers: readonly string[];
  readonly linkCount: number;
  readonly steps: readonly { readonly text: string; readonly done: boolean }[];
}

interface Entry {
  readonly id: string;
  readonly label: string;
  readonly at?: number;
  readonly reference?: string;
  readonly targetId?: string;
}
type ListRows<T extends LedgerWork> = { readonly hiddenBefore: number; readonly hiddenAfter: number } & (
  | { readonly rows: readonly []; readonly selected?: never }
  | { readonly rows: readonly [T, ...T[]]; readonly selected: LedgerDetail }
);

/** Host-projected display text and permitted references only. Counts cover the owner's whole scope. */
export type LedgerPage = {
  readonly owner: string;
  readonly counts: Readonly<Record<Filter | "due", number>>;
  readonly staleReport: boolean;
  readonly now: number;
  readonly incomplete: boolean;
  readonly hasNext?: boolean;
  readonly hasPrevious?: boolean;
} & (
  | ({ readonly kind: "active" } & ListRows<Active>)
  | ({ readonly kind: "paused" } & ListRows<Paused>)
  | ({ readonly kind: "ended" } & ListRows<Ended>)
  | ({ readonly kind: "details" } & LedgerDetail)
  | { readonly kind: Section; readonly workId: string; readonly goal: string; readonly rows: readonly Entry[] }
);

export type LedgerAction =
  | { type: "close" | "back" }
  | { type: "focus"; id: string }
  | { type: "scroll"; delta: -1 | 1 }
  | { type: "page"; direction: "next" | "previous" }
  | { type: "open"; kind: Filter }
  | { type: "open"; kind: "details" | Section; id: string };

export interface LedgerView {
  readonly selectedId: string | undefined;
  key(data: string): LedgerAction | undefined;
  render(width: number, height: number, theme: ThemeAdapter, offset?: number, now?: number): { lines: string[]; maxOffset: number };
}

/** A list's selection and its detail arrive together from one authorized read. */
export function ledgerScreen(page: LedgerPage, selectedId?: string): LedgerView {
  const list = page.kind === "active" || page.kind === "paused" || page.kind === "ended";
  const rows = page.kind === "details" ? [page.work] : page.rows;
  const wanted = list ? page.selected?.work.id : selectedId;
  const index = Math.max(0, rows.findIndex(row => row.id === wanted));
  const id = rows[index]?.id;
  const target = list ? id : "workId" in page ? page.rows[index]?.targetId : undefined;
  const workId = list ? id : page.kind === "details" ? page.work.id : undefined;

  function key(data: string): LedgerAction | undefined {
    if (matchesKey(data, "escape")) return { type: list ? "close" : "back" };
    if (matchesKey(data, "a")) return { type: "open", kind: "active" };
    if (matchesKey(data, "p")) return { type: "open", kind: "paused" };
    if (matchesKey(data, "e")) return { type: "open", kind: "ended" };
    if (matchesKey(data, "right") && page.hasNext) return { type: "page", direction: "next" };
    if (matchesKey(data, "left") && page.hasPrevious) return { type: "page", direction: "previous" };
    if (matchesKey(data, "pageDown")) return { type: "scroll", delta: 1 };
    if (matchesKey(data, "pageUp")) return { type: "scroll", delta: -1 };
    if (matchesKey(data, "enter") && target) return { type: "open", kind: "details", id: target };
    if (workId && matchesKey(data, "v")) return { type: "open", kind: "evidence", id: workId };
    if (workId && matchesKey(data, "h")) return { type: "open", kind: "history", id: workId };
    const neighbor = matchesKey(data, "up") ? rows[index - 1] : matchesKey(data, "down") ? rows[index + 1] : undefined;
    if (neighbor) return { type: "focus", id: neighbor.id };
  }

  return { selectedId: id, key, render: (width, height, theme, offset = 0, now = page.now) =>
    renderLedger({ ...page, now }, index, width, height, theme, offset) };
}
