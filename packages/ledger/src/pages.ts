import type { Cursors } from "./cursor.js";

interface Summary {
  id: string;
  text: string;
  /** Small, public structured fields only. Project long values as text instead. */
  info?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface PageRow extends Summary {
  sortKey: string;
  /** Scalar offset of the start of this storage projection. */
  offset?: number;
  moreText?: boolean;
}

export interface PageWork {
  displayNumber: number;
  goal: string;
  state: string;
  done: number;
  total: number;
  steps?: { id?: string; text: string; disposition: string }[];
  moreSteps?: boolean;
}

interface CoverageNotice {
  work?: PageWork;
  incomplete?: boolean;
  /** The local audit hit its bound. This does not establish a history gap. */
  unverified?: true;
}

export type Page = { error: string } | (CoverageNotice & {
  cursors: Cursors;
  /** Already authorized and ordered by sort key and stable ID, with one lookahead. */
  rows: readonly PageRow[];
  limit?: number;
});

export interface ToolReply {
  content: [{ type: "text"; text: string }];
  details: CoverageNotice & { rows: Summary[]; cursor?: string };
  isError?: boolean;
}

export function pageLimit(limit = 5): number {
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 20) : 5;
}

function failure(text: string): ToolReply {
  return { content: [{ type: "text", text }], details: { rows: [] }, isError: true };
}

const viewFields = [
  ["doneWhen", "Done when"], ["next", "Next"], ["checkpoint", "Checkpoint"],
  ["reason", "Reason"], ["waitingFor", "Waiting for"], ["resumeWhen", "Resume when"],
  ["outcome", "Outcome"], ["warning", "Warning"],
] as const;

function rowKind(row: PageRow): "view" | "list" | "steps" | "evidence" | "history" | undefined {
  const info = row.info ?? {};
  if ("doneWhen" in info && "displayNumber" in info) return "view";
  if ("displayNumber" in info && "revision" in info && "state" in info && "next" in info) return "list";
  if ("disposition" in info) return "steps";
  if ("eventId" in info && "role" in info && "kind" in info) return "evidence";
  if ("phase" in info && "time" in info) return "history";
}

// Stored values may contain line breaks that look like labels in the reply.
function oneLine(value: unknown): string {
  return String(value ?? "").replace(/[\s\u0085]+/gu, " ").trim();
}

function render(rows: readonly PageRow[], { incomplete, unverified, work }: CoverageNotice, cursor?: string,
  cap = 8192, cutText = false): ToolReply {
  const cuts = new Set<string>();
  const open = work?.steps?.filter(step => step.disposition === "pending") ?? [];
  let stepLimit = open.length;
  const view = rows.length === 1 && rowKind(rows[0]) === "view" && !rows[0].offset;
  const build = (): ToolReply => {
    const lines: string[] = [];
    for (const row of rows) {
      const info = row.info ?? {};
      const kind = rowKind(row);
      const { displayNumber, revision } = info;
      const heading = typeof displayNumber === "number" && typeof revision === "number"
        ? `L${displayNumber}, revision ${revision}: ` : "";
      lines.push(`${kind ? oneLine(row.id) : row.id}: ${heading}${kind ? oneLine(row.text) : row.text}`);
      if (row.offset || !kind) continue;
      const line = (label: string, value: unknown) => lines.push(`${label}: ${oneLine(value)}`);
      if (kind === "view" || kind === "list") {
        line("State", info.state);
        if (kind === "list") {
          if (info.next != null) line("Next", info.next);
        } else {
          if (row.moreText) lines.push("Goal continued; use op field field goal or the cursor.");
          for (const [field, label] of viewFields) {
            const value = info[field];
            if (value == null && field !== "next" && field !== "checkpoint") continue;
            line(label, cuts.has(field) ? `[cut; use op field field ${field}]` : value ?? "(none)");
          }
          if (work) {
            line("Steps", `${work.done}/${work.total} completed`);
            for (const step of open.slice(0, stepLimit)) line(`Open step ${oneLine(step.id)}`, step.text);
            const omitted = Math.max(0, work.total - work.done - stepLimit);
            if (omitted) lines.push(`${omitted} open steps omitted; use op steps.`);
          }
        }
      } else if (kind === "steps") {
        line("Disposition", info.disposition === "pending" ? "open" : info.disposition);
        if (info.result) line("Result", info.result);
        if (info.reason) line("Reason", info.reason);
      } else if (kind === "evidence") {
        if (info.kind) line("Kind", info.kind);
        if (info.state) line("State", info.state);
        if (info.destination) line("Destination", info.destination);
      } else {
        line("Time", info.time);
        line("Phase", info.phase);
        if (info.result) line("Result", info.result);
        if (info.reason) line("Reason", info.reason);
      }
    }
    const details: ToolReply["details"] = {
      rows: rows.map(({ id, text, info }) => ({ id, text, info: info && { ...info } })),
      ...(work ? { work: { ...work, steps: work.steps?.map(step => ({ ...step })) } } : {}),
    };
    if (incomplete) {
      lines.unshift("Incomplete results.");
      details.incomplete = true;
    }
    if (unverified) {
      lines.unshift("Ledger history unverified: check limit reached.");
      details.incomplete = !!incomplete;
      details.unverified = true;
    }
    if (cursor) {
      lines.push(`Cursor: ${cursor}`);
      details.cursor = cursor;
    }
    if (!lines.length) lines.push("No results for this selection.");
    const reply: ToolReply = { content: [{ type: "text", text: lines.join("\n") }], details };
    // The card is secondary to the model's text. Only compact details when
    // both representations together would exceed the response budget.
    if (rows.some(row => rowKind(row))) {
      const fits = () => Buffer.byteLength(JSON.stringify(reply)) <= cap;
      while (!fits() && details.work?.steps?.length) {
        details.work.steps.pop();
        details.work.moreSteps = true;
      }
      while (!fits() && details.work && details.work.goal.length > 32) {
        const scalars = Array.from(details.work.goal);
        details.work.goal = `${scalars.slice(0, Math.floor(scalars.length / 2)).join("")}…`;
      }
      for (const row of details.rows) {
        const info = row.info as Record<string, string | number | boolean | null> | undefined;
        if (!info) continue;
        while (!fits()) {
          const longest = Object.entries(info).filter(([key, value]) => key !== "state" && typeof value === "string" && value.length > 32)
            .sort((a, b) => Buffer.byteLength(JSON.stringify(b[1])) - Buffer.byteLength(JSON.stringify(a[1])))[0];
          if (!longest) break;
          const scalars = Array.from(longest[1] as string);
          info[longest[0]] = `${scalars.slice(0, Math.floor(scalars.length / 2)).join("")}…`;
        }
      }
      if (!fits() && details.work) delete details.work;
    }
    return reply;
  };
  let reply = build();
  while (cutText && view && Buffer.byteLength(JSON.stringify(reply)) > cap) {
    const info = rows[0].info ?? {};
    const fields = viewFields.filter(([field]) => !cuts.has(field) && typeof info[field] === "string" && !!info[field]);
    const largest = fields.sort((a, b) => Buffer.byteLength(JSON.stringify(info[b[0]])) - Buffer.byteLength(JSON.stringify(info[a[0]])))[0];
    const fieldSize = largest ? Buffer.byteLength(JSON.stringify(info[largest[0]])) : 0;
    const stepSize = stepLimit ? Buffer.byteLength(JSON.stringify(open[stepLimit - 1])) : 0;
    if (!fieldSize && !stepSize) break;
    if (stepSize > fieldSize) stepLimit--;
    else cuts.add(largest![0]);
    reply = build();
  }
  return reply;
}

/** A new session may have no store from which to read a page. */
export function emptyLedgerReply(): ToolReply {
  return render([], {});
}

// Every scalar costs at least one encoded byte. Never copy an unbounded field.
function prefix(text: string, cap: number): string[] {
  const scalars: string[] = [];
  for (const scalar of text) {
    scalars.push(scalar);
    if (scalars.length === cap) break;
  }
  return scalars;
}

export function fitReply(page: Page, budget = 8192): ToolReply {
  if (!Number.isInteger(budget) || budget < 128) throw new RangeError("Expected at least 128 bytes");
  const cap = Math.min(8192, budget);
  const fits = (reply: ToolReply) => Buffer.byteLength(JSON.stringify(reply)) <= cap;
  const tooLarge = failure("Result too large. Narrow the request.");
  // Leave room for the actual row and its continuation. Context is only an
  // aid to the card; the field and steps operations retain their full pages.
  // View needs the original context to render its open steps first.
  if (!("error" in page) && page.work && rowKind(page.rows[0] ?? { id: "", sortKey: "", text: "" }) !== "view") {
    const work: PageWork = { ...page.work, steps: page.work.steps?.map(step => ({ ...step })) };
    const budget = Math.floor(cap / 3);
    while (work.steps?.length && Buffer.byteLength(JSON.stringify(work)) > budget) {
      work.steps.pop();
      work.moreSteps = true;
    }
    while (work.goal && Buffer.byteLength(JSON.stringify(work)) > budget) {
      const scalars = Array.from(work.goal);
      if (scalars.length <= 2) { work.goal = ""; break; }
      work.goal = `${scalars.slice(0, Math.floor(scalars.length / 2)).join("")}…`;
    }
    page = { ...page, work: Buffer.byteLength(JSON.stringify(work)) <= budget ? work : undefined };
  }
  // The encoded length grows monotonically for partial replies: cursor size
  // depends on the number of offset digits, not the random ciphertext.
  function fragment(scalars: string[], build: (part: string, length: number) => ToolReply): ToolReply {
    let low = 1;
    let high = scalars.length;
    let result = tooLarge;
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      const reply = build(scalars.slice(0, length).join(""), length);
      if (fits(reply)) {
        result = reply;
        low = length + 1;
      } else {
        high = length - 1;
      }
    }
    return result;
  }

  if ("error" in page) {
    const reply = failure(page.error);
    if (page.error.length <= cap && fits(reply)) return reply;
    return fragment(prefix(page.error, cap), part => failure(`${part}…`));
  }

  let selectedPage: Exclude<Page, { error: string }> = page;
  const count = Math.min(selectedPage.rows.length, pageLimit(selectedPage.limit));
  const selected: PageRow[] = [];
  let best = render([], rowKind(selectedPage.rows[0] ?? { id: "", sortKey: "", text: "" }) === "view"
    ? { ...selectedPage, work: undefined } : selectedPage, undefined, cap);
  if (!fits(best)) return tooLarge;
  for (let i = 0; i < count; i++) {
    const row = selectedPage.rows[i];
    const { id, sortKey, text, offset = 0, moreText } = row;
    const candidate = (part: string, next: number, context = selectedPage, cutText = false) => {
      const cursor = next || i + 1 < selectedPage.rows.length ? selectedPage.cursors.seal({ id, sortKey, offset: next }) : undefined;
      return render([...selected, { ...row, text: part, moreText: !!next }], context, cursor, cap, cutText);
    };
    if (moreText && !text) return i ? best : tooLarge;
    if (text.length <= cap) {
      const next = moreText ? offset + Array.from(text).length : 0;
      let whole = candidate(text, next);
      if (!fits(whole) && selectedPage.work && rowKind(row) !== "view") {
        const lean = { ...selectedPage, work: undefined };
        const withoutWork = candidate(text, next, lean);
        if (fits(withoutWork)) { selectedPage = lean; whole = withoutWork; }
      }
      if (!fits(whole) && !i && rowKind(row) === "view" && !offset) {
        const scalars = Array.from(text);
        // A cursor can carry the rest of a long goal; reserve room for the
        // current state and steps instead of omitting more of that context.
        if (scalars.length > 512) {
          const length = Math.floor(scalars.length / 2);
          const partial = candidate(scalars.slice(0, length).join(""), length, selectedPage, true);
          if (fits(partial)) return partial;
        }
      }
      if (!fits(whole) && !i) whole = candidate(text, next, selectedPage, true);
      if (fits(whole)) {
        if (moreText) return whole;
        selected.push(row);
        best = whole;
        continue;
      }
    }
    // Defer later rows intact. The first row must advance even on its own.
    if (i) return best;
    return fragment(prefix(text, cap), (part, length) => candidate(part, offset + length, selectedPage, true));
  }
  return best;
}
