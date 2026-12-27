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
  removed?: number;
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
  /** Selects the labelled lines below each row. Without it a row is its text only. */
  op?: string;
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

const labels: Readonly<Record<string, readonly (readonly [field: string, label: string])[]>> = {
  view: [["state", "State"], ["doneWhen", "Done when"], ["next", "Next"], ["checkpoint", "Checkpoint"], ["reason", "Reason"],
    ["waitingFor", "Waiting for"], ["resumeWhen", "Resume when"], ["outcome", "Outcome"], ["warning", "Warning"]],
  list: [["state", "State"], ["next", "Next"]],
  steps: [["disposition", "Disposition"], ["result", "Result"], ["reason", "Reason"]],
  evidence: [["role", "Role"], ["kind", "Kind"], ["state", "State"], ["destination", "Destination"]],
  history: [["time", "Time"], ["phase", "Phase"], ["result", "Result"], ["reason", "Reason"]],
};

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Stored values may contain line breaks that look like labels in the reply.
const oneLine = (value: unknown) => String(value).replace(/[\s\p{Cc}]+/gu, " ");

function rowLines(op: string | undefined, { id, text, info = {}, offset }: PageRow): string[] {
  const { displayNumber, revision } = info;
  const work = typeof displayNumber === "number" && typeof revision === "number"
    ? `L${displayNumber}, revision ${revision}: ` : "";
  const fields = op ? labels[op] : undefined;
  if (!fields) return [`${id}: ${work}${text}`];
  const lines = [`${oneLine(id)}: ${work}${oneLine(text)}`];
  // A resumed row already showed its labels on the page before.
  if (offset) return lines;
  for (const [field, label] of fields) {
    const value = field === "disposition" && info[field] === "pending" ? "open"
      : field === "destination" && info.destinationCut ? `[cut; use op field referenceId ${oneLine(id)} field destination]`
      : info[field] || (field === "next" || field === "checkpoint" ? "(none)" : "");
    if (value) lines.push(`${label}: ${oneLine(value)}`);
  }
  return lines;
}

function render(rows: readonly PageRow[], { op, incomplete, unverified, work }: CoverageNotice & { op?: string }, cursor?: string,
  body = rows.flatMap(row => rowLines(op, row))): ToolReply {
  const lines = [...body];
  const details: ToolReply["details"] = {
    rows: rows.map(({ id, text, info }) => {
      if (!info || (!Object.hasOwn(info, "cutValues") && !Object.hasOwn(info, "destinationCut"))) return { id, text, info };
      const { cutValues: _cutValues, destinationCut: _destinationCut, ...card } = info;
      return { id, text, info: card };
    }), ...(work ? { work } : {}),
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
  if ((op === "steps" || op === "history") && rows.some(row => !row.offset && row.info?.cutValues)) {
    lines.push(`Cut values: use op field ${op === "steps" ? "stepId" : "eventId"} <id> field result or reason.`);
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

/** Keep short values whole and let the longest share the bytes that are left. */
function share(info: NonNullable<Summary["info"]>, room: number, note: (field: string) => string): NonNullable<Summary["info"]> {
  const result = { ...info };
  const values = Object.entries(info).filter(([field, value]) => field !== "state" && typeof value === "string")
    .sort((a, b) => size(a[1]) - size(b[1])) as [string, string][];
  for (const [i, [field, value]] of values.entries()) {
    const limit = Math.floor(room / (values.length - i));
    if (size(value) > limit) {
      let left = limit - size(note(field));
      const kept = prefix(value, 8192).filter(scalar => (left -= size(scalar) - 2) >= 0);
      result[field] = kept.join("") + note(field);
    }
    room -= size(result[field]);
  }
  return result;
}

/** The longest run of leading items that fits, with one separator each. */
function leading<T>(items: readonly T[], room: number): T[] {
  const end = items.findIndex(item => (room -= size(item) + 1) < 0);
  return items.slice(0, end < 0 ? items.length : end);
}

/** The agent's text comes first: its fields, then open steps. The card gets the room that is left. */
function fitView(page: Exclude<Page, { error: string }>, row: PageRow, cap: number): ToolReply {
  const { info = {}, text, offset = 0, moreText } = row;
  const { steps = [], ...work } = page.work ?? { displayNumber: 0, goal: "", state: "", done: 0, total: 0 };
  const scalars = Array.from(text);
  const cursor = moreText ? page.cursors.seal({ id: row.id, sortKey: row.sortKey, offset: offset + scalars.length }) : undefined;
  const build = (lines: string[], card: PageRow["info"], cardSteps: PageWork["steps"] = []) => render([{ ...row, info: card }],
    // The card takes the goal from its row.
    { ...page, work: { ...work, goal: "", steps: cardSteps, ...(cardSteps.length < steps.length ? { moreSteps: true } : {}) } }, cursor, lines);
  const bare = share(info, 0, () => "…");
  const shown = share(info, (cap - size(build([oneLine(text)], bare))) * 0.6, field => `… [cut; use op field field ${field}]`);
  const lines = rowLines("view", { ...row, info: shown });
  let complete = Object.keys(info).every(field => shown[field] === info[field]);
  if (!offset) {
    if (moreText) lines.splice(1, 0, "Goal continued; use op field field goal or the cursor.");
    lines.push(`Steps: ${work.done}/${work.total} completed${work.removed ? `, ${work.removed} removed` : ""}`);
    const omitted = (count: number) => `${count} open steps omitted; use op steps.`;
    const open = leading(steps.filter(step => step.disposition === "pending").map(step => `Open step ${oneLine(step.id)}: ${oneLine(step.text)}`),
      cap - size(build([...lines, omitted(work.total)], bare)));
    const missing = work.total - work.done - open.length;
    lines.push(...open, ...(missing ? [omitted(missing)] : []));
    complete &&= !missing;
  }
  const room = cap - size(build(lines, bare));
  // Give a long goal less of the page before cutting anything else.
  if (scalars.length > 512 && (offset ? room < 0 : !complete)) {
    return fitView(page, { ...row, text: scalars.slice(0, 512).join(""), moreText: true }, cap);
  }
  const cardSteps = steps.map(({ text, disposition }) => ({ text, disposition }));
  // Match the original card's one-third context limit before spending the
  // remaining room on it. IDs and removed count were not in that context.
  const { removed: _removed, ...originalWork } = work;
  const original = { ...originalWork, goal: page.work?.goal ?? "", steps: cardSteps };
  const cardLimit = Math.floor(cap / 3);
  const limited = size(original) <= cardLimit ? cardSteps
    : leading(cardSteps, cardLimit - size({ ...original, steps: [], moreSteps: true }) + 1);
  const fullCard = build(lines, info, limited);
  if (size(fullCard) <= cap) return fullCard;
  const card = share(info, room / 2, () => "…");
  return build(lines, card, leading(limited, cap - size(build(lines, card))));
}

export function fitReply(page: Page, budget = 8192): ToolReply {
  if (!Number.isInteger(budget) || budget < 128) throw new RangeError("Expected at least 128 bytes");
  const cap = Math.min(8192, budget);
  const fits = (reply: ToolReply) => size(reply) <= cap;
  const tooLarge = failure("Result too large. Narrow the request.");
  if (!("error" in page) && page.op === "view" && page.rows.length) {
    const view = fitView(page, page.rows[0], cap);
    return fits(view) ? view : tooLarge;
  }
  // Leave room for the actual row and its continuation. Context is only an
  // aid to the card; the field and steps operations retain their full pages.
  let clippedWork = false;
  if (!("error" in page) && page.work) {
    const work: PageWork = { ...page.work };
    const budget = Math.floor(cap / 3);
    while (work.goal && size(work) > budget) {
      const scalars = Array.from(work.goal);
      if (scalars.length <= 2) { work.goal = ""; break; }
      work.goal = `${scalars.slice(0, Math.floor(scalars.length / 2)).join("")}…`;
    }
    clippedWork = work.goal !== page.work.goal;
    page = { ...page, work: size(work) <= budget ? work : undefined };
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
    const row = selectedPage.rows[i];
    const { id, sortKey, text, offset = 0, moreText } = row;
    const candidate = (part: string, next: number, context = selectedPage) => {
      const cursor = next || i + 1 < selectedPage.rows.length ? selectedPage.cursors.seal({ id, sortKey, offset: next }) : undefined;
      return render([...selectedPage.rows.slice(0, i), { ...row, text: part }], context, cursor);
    };
    if (moreText && !text) return i ? best : tooLarge;
    if (text.length <= cap) {
      const next = moreText ? offset + Array.from(text).length : 0;
      let whole = candidate(text, next);
      if (!fits(whole) && (!i || clippedWork) && selectedPage.work) {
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
