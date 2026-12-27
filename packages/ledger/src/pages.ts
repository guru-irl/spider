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
  steps?: { text: string; disposition: string }[];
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

function render(rows: Summary[], { incomplete, unverified, work }: CoverageNotice, cursor?: string): ToolReply {
  const lines = rows.map(row => {
    const { displayNumber, revision } = row.info ?? {};
    const work = typeof displayNumber === "number" && typeof revision === "number"
      ? `L${displayNumber}, revision ${revision}: ` : "";
    return `${row.id}: ${work}${row.text}`;
  });
  const details: ToolReply["details"] = { rows, ...(work ? { work } : {}) };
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
  return { content: [{ type: "text", text: lines.join("\n") }], details };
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
  if (!("error" in page) && page.work) {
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
  let best = render([], selectedPage);
  if (!fits(best)) return tooLarge;
  for (let i = 0; i < count; i++) {
    const { id, sortKey, info, text, offset = 0, moreText } = selectedPage.rows[i];
    const candidate = (part: string, next: number, context = selectedPage) => {
      const cursor = next || i + 1 < selectedPage.rows.length ? selectedPage.cursors.seal({ id, sortKey, offset: next }) : undefined;
      return render([...best.details.rows, { id, text: part, info }], context, cursor);
    };
    if (moreText && !text) return i ? best : tooLarge;
    if (text.length <= cap) {
      const next = moreText ? offset + Array.from(text).length : 0;
      let whole = candidate(text, next);
      if (!fits(whole) && selectedPage.work) {
        const lean = { ...selectedPage, work: undefined };
        const withoutWork = candidate(text, next, lean);
        if (fits(withoutWork)) { selectedPage = lean; whole = withoutWork; }
      }
      if (fits(whole)) {
        if (moreText) return whole;
        best = whole;
        continue;
      }
    }
    // Defer later rows intact. The first row must advance even on its own.
    if (i) return best;
    return fragment(prefix(text, cap), (part, length) => candidate(part, offset + length));
  }
  return best;
}
