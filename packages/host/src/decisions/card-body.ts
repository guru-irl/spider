import { cardDetailIndent, fitResultLines, renderStatusPullRequest, statusAge, terminalOutput, type Component, type ThemeAdapter } from "@spider/ui";
import { renderReportTable, reportTableRow, type ReportTableRow } from "../../../ui/src/screens/report-table.js";
import { parsePullRequest, pullRequestLabel } from "./pull-requests.js";
import type { StatusReport } from "./types.js";

const SECTIONS = [["done", "Done"], ["now", "Now"], ["next", "Next"], ["risks", "Risks"]] as const;
const record = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const cleanLine = (text: string) => terminalOutput(text, false).replace(/[\t\n\u2028\u2029]+/gu, " ").trim();
const line = (value: unknown) => typeof value === "string" ? cleanLine(value) : "";
const decisionId = (value: unknown): string | undefined => typeof value === "string" && /^D[1-9]\d*$/u.test(value) ? value : undefined;
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

type Report = { report: StatusReport; version?: number; createdAt?: number };
function reportDetails(value: unknown): Report | undefined {
  const saved = record(value);
  const fields = record(saved?.report);
  const headline = line(fields?.headline);
  if (!headline || !saved || !positiveInteger(saved.version)) return;
  const report: StatusReport = { headline, done: [], now: [], next: [] };
  for (const [key] of SECTIONS) {
    const items = fields?.[key];
    if (items === undefined && key === "risks") continue;
    if (!Array.isArray(items) || !items.every(item => typeof item === "string" && line(item))) return;
    report[key] = items.map(line);
  }
  const createdAt = saved.createdAt;
  return { report, version: saved.version, createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : undefined };
}

// A historical status view had no version or timestamp in its text. Do not infer either.
function reportText(text: string, setting: boolean): Report | undefined {
  const lines = text.split("\n");
  const version = setting ? Number(/^Saved status report ([1-9]\d*)\.$/u.exec(lines.shift() ?? "")?.[1]) : undefined;
  if (setting && !positiveInteger(version)) return;
  const headline = line(lines.shift());
  if (!headline) return;
  const report: StatusReport = { headline, done: [], now: [], next: [] };
  let previous = -1;
  let items: string[] | undefined;
  for (const row of lines) {
    const bullet = /^- (\S.*)$/u.exec(row);
    if (bullet && items) { items.push(bullet[1]!); continue; }
    const index = SECTIONS.findIndex(([, name]) => row === `${name}:`);
    if (index <= previous || (items && items.length === 0)) return;
    items = [];
    report[SECTIONS[index]![0]] = items;
    previous = index;
  }
  if (!report.now.length || !report.next.length || items?.length === 0) return;
  return { version, report };
}

type Listed = { id: string; title: string; state: "open" | "answered" | "withdrawn"; waiting: boolean };
function listed(value: unknown): Listed | undefined {
  const row = record(value);
  const id = decisionId(row?.id), title = line(row?.title), state = row?.state;
  if (row && id && title && (state === "open" || state === "answered" || state === "withdrawn")) {
    return { id, title, state, waiting: state === "open" && row.waiting === true };
  }
}

function listDetails(details: Record<string, unknown> | undefined): Listed[] | undefined {
  if (!Array.isArray(details?.open) || !Array.isArray(details.closed)) return;
  const open = details.open.map(listed), closed = details.closed.map(listed);
  if (open.every(row => row?.state === "open") && closed.every(row => row && row.state !== "open")) {
    return [...open, ...closed].filter((row): row is Listed => row !== undefined);
  }
}

function listText(text: string): Listed[] | undefined {
  const [header, ...blocks] = text.split("\n\n");
  const count = header === "No open decisions." ? 0 : Number(/^Open decisions \(([1-9]\d*)\)$/u.exec(header ?? "")?.[1]);
  if (!Number.isSafeInteger(count) || count > blocks.length) return;
  const rows: Listed[] = [];
  for (const block of blocks.slice(0, count)) {
    const [title, why, ...rest] = block.split("\n");
    const row = /^(D[1-9]\d*): (\S.*)$/u.exec(title ?? "");
    const fields = /^Multi-select: (?:yes|no)\. Waiting: (yes|no)\.$/u.exec(rest.pop() ?? "");
    if (!row || !why?.startsWith("Why: ") || !fields || !rest.some(line => line.startsWith("Question: "))) return;
    rows.push({ id: row[1]!, title: row[2]!, state: "open", waiting: fields[1] === "yes" });
  }
  if (blocks.length > count) {
    if (blocks[count] !== "Closed decisions" || blocks.length === count + 1) return;
    for (const block of blocks.slice(count + 1)) {
      const row = /^(D[1-9]\d*): ([^\n]+) \((answered|withdrawn)\)\n(Answer|Reason): [\s\S]+$/u.exec(block);
      if (!row || (row[3] === "answered") !== (row[4] === "Answer")) return;
      rows.push({ id: row[1]!, title: row[2]!, state: row[3] === "answered" ? "answered" : "withdrawn", waiting: false });
    }
  }
  if (new Set(rows.map(row => row.id)).size === rows.length) return rows;
}

export function cleanStatusText(text: string): string {
  return terminalOutput(text, false).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").replace(/[\t\u2028\u2029]/gu, " ");
}
const statusLine = (value: unknown) => typeof value === "string" ? cleanStatusText(value).replace(/\n+/gu, " ").trim() : "";
const continuation = (op: "view" | "history") => `More available · repeat status ${op} with the cursor`;

function sectionLines(raw: string, expanded: boolean): string[] {
  // The page fitter can split a section anywhere, including inside a link.
  // Never guess missing bytes, fetch another page, or discard the final tail.
  let part: Record<string, unknown> | undefined;
  try { part = record(JSON.parse(raw)); } catch { /* Partial section. */ }
  if (part?.kind === "overview" && typeof part.text === "string") return [statusLine(part.text)];
  if (!part || (part.kind !== "section" && part.kind !== "paused")) {
    return [`Section fragment: ${statusLine(raw)}`];
  }
  const title = [statusLine(part.state), statusLine(part.goal)].filter(Boolean).join(" · ");
  const summary = statusLine(part.text);
  const lines = [title, summary].filter(Boolean);
  if (!expanded) return [lines.join(" · ")];
  const blocker = statusLine(part.blocker);
  const reason = statusLine(part.reason);
  if (blocker) lines.push(`Blocked: ${blocker}`);
  if (reason && reason !== blocker) lines.push(`Reason: ${reason}`);
  for (const [key, label] of [["waitingFor", "Waiting for"], ["resumeWhen", "Resume when"], ["outcome", "Outcome"], ["nextAction", "Next"]] as const) {
    const value = statusLine(part[key]);
    if (value) lines.push(`${label}: ${value}`);
  }
  if (Array.isArray(part.references)) for (const item of part.references) {
    const ref = record(item);
    if (!ref) continue;
    const link = [ref.kind, ref.state, ref.label, ref.destination].map(statusLine).filter(Boolean);
    if (link.length) lines.push(`· ${link.join(" · ")}`);
    const dependency = [ref.dependencyOwner, ref.requiredOutcome].map(statusLine).filter(Boolean);
    if (dependency.length) lines.push(`  Needs: ${dependency.join(" · ")}`);
  }
  return lines;
}

function publicationLines(op: "view" | "history", data: Record<string, unknown>, expanded: boolean,
  muted: (text: string) => string, width: number): string[] | undefined {
  if (!Array.isArray(data.rows)) return;
  const lines: string[] = [];
  if (data.incomplete === true) lines.push("Incomplete results.");
  const table: ReportTableRow[] = [];
  let detailsAt: number | undefined;
  let previousVersion: number | undefined;
  if (!data.rows.length) lines.push("No matching published report.");
  for (const item of data.rows) {
    const row = record(item), info = record(row?.info);
    const date = statusLine(info?.publishedAt);
    if (!info || !positiveInteger(info.version) || !date || typeof info.newerFacts !== "boolean") {
      lines.push("Publication details unavailable.");
    } else if (info.version !== previousVersion) {
      previousVersion = info.version;
      lines.push(muted(`v${info.version} published ${date}, newer facts: ${info.newerFacts ? "yes" : "no"}`));
      const notes: string[] = [];
      const count = info.unresolvedReviewCount;
      if (positiveInteger(count)) notes.push(`${count} unresolved review${count === 1 ? "" : "s"}`);
      if (positiveInteger(info.pausedCount)) notes.push(`${info.pausedCount} paused`);
      const corrects = statusLine(info.corrects);
      if (corrects) notes.push(`Corrects ${corrects}`);
      if (notes.length) lines.push(notes.join(" · "));
    }
    if (typeof row?.text !== "string") continue;
    if (op === "history") lines.push(statusLine(row.text));
    else {
      if (expanded && row.id !== "overview") {
        detailsAt ??= lines.length;
        const cells = reportTableRow(info);
        if (cells) table.push(cells);
      }
      lines.push(...sectionLines(row.text, expanded));
    }
  }
  if (detailsAt !== undefined && table.length) {
    lines.splice(detailsAt, 0, "", ...renderReportTable(table, width, muted), "");
  }
  if (typeof data.cursor === "string" && data.cursor) lines.push(muted(continuation(op)));
  return lines;
}

function resultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return terminalOutput(content.flatMap(block => {
    const data = record(block);
    return data?.type === "text" && typeof data.text === "string" ? [data.text] : [];
  }).join("\n"), false).replace(/[\t\u2028\u2029]/gu, " ").trim();
}

export function renderDecisionResult(
  action: "ask" | "status", op: unknown, details: unknown, content: unknown, expanded: boolean,
  theme: Pick<ThemeAdapter, "fg">,
): Component {
  const indent = cardDetailIndent();
  const muted = (text: string) => theme.fg("muted", text);
  const bullet = (text: string) => `${muted("·")} ${text}`;
  const text = resultText(content);
  const data = record(details);
  const rows = (width: number): string[] | undefined => {
    if (action === "status" && data) {
      if ((op === "set" || op === "refresh") && typeof data.requested === "boolean") {
        return [data.requested ? "Report requested. Use status view to check the result." : text || "No new report requested."];
      }
      if (op === "view" || op === "history") {
        const publication = publicationLines(op, data, expanded, muted, Math.max(1, width - indent.length));
        if (publication) return publication;
      }
    }
    if (action === "status" && (op === "set" || op === "view")) {
      const saved = reportDetails(details) ?? reportText(text, op === "set");
      const pullRequests = expanded && Array.isArray(data?.pullRequests) ? data.pullRequests.flatMap(raw => {
        const row = record(raw), ref = parsePullRequest(row?.url);
        if (!row || !ref || (row.title !== null && !line(row.title))) return [];
        const title = row.title === null ? null : line(row.title);
        return [bullet(renderStatusPullRequest({ label: pullRequestLabel(ref), title, url: ref.url, draft: row.draft === true,
          fallback: ref.provider === "github" ? `${ref.owner}/${ref.repo}` : ref.repo, pending: row.pending === true }, width - indent.length - 2, theme))];
      }) : [];
      const prSection = pullRequests.length ? [muted("Pull requests"), ...pullRequests] : [];
      if (!saved) return prSection.length ? ["No status report yet.", ...prSection] : undefined;
      const { version, report, createdAt } = saved;
      const age = op === "view" && createdAt !== undefined ? muted(` · ${statusAge(createdAt, Date.now()).label}`) : "";
      const summary = [`report${version === undefined ? "" : ` ${version}`} · ${report.headline}${age}`,
        muted(`${report.done.length} done · ${report.now.length} now · ${report.next.length} next`), ...prSection];
      if (expanded) for (const [key, name] of SECTIONS) {
        const items = report[key];
        if (items?.length) summary.push(muted(name), ...items.map(bullet));
      }
      return summary;
    }
    if (action === "ask" && (op === "post" || op === "update")) {
      let row = listed(details);
      if (row?.state !== "open") {
        const match = /^(Posted|Updated) (D[1-9]\d*): ([^\n]+)$/u.exec(text);
        if (!match || match[1] !== (op === "post" ? "Posted" : "Updated") || (data?.id !== undefined && data.id !== match[2])) return;
        row = { id: match[2]!, title: match[3]!, state: "open", waiting: false };
      }
      const summary = [`${row.id} ${op === "post" ? "posted" : "updated"} · ${row.title}${row.waiting ? muted(" · waiting") : ""}`];
      if (expanded && Array.isArray(data?.options)) {
        const recommended = line(record(data.recommended)?.label);
        for (const raw of data.options) {
          const option = record(raw);
          const label = line(option?.label), effect = line(option?.effect);
          if (label && effect) summary.push(bullet(`${label}${label === recommended ? muted(" (recommended)") : ""}: ${effect}`));
        }
      }
      return summary;
    }
    if (action === "ask" && op === "withdraw") {
      const id = (data?.state === "withdrawn" ? decisionId(data.id) : undefined)
        ?? /^Withdrew (D[1-9]\d*): [^\n]+\nReason: [\s\S]+$/u.exec(text)?.[1];
      if (id) return [`${id} withdrawn`];
    }
    if (action === "ask" && op === "list") {
      const decisions = listDetails(data) ?? listText(text);
      if (decisions) return decisions.length ? decisions.map(row =>
        `${row.id} ${row.state} · ${row.title}${row.waiting ? muted(" · waiting") : ""}`) : [muted("No open decisions.")];
    }
  };
  return { render(width) {
    const formatted = rows(width);
    // Text-only replays have no structured cursor to omit. Keep the notice, not the token.
    const fallback = !formatted && action === "status" && (op === "view" || op === "history")
      ? cleanStatusText(text).replace(/\nCursor: [\w-]+$/u, `\n${continuation(op)}`) : text;
    const body = (formatted ?? fallback.split("\n").filter(row => row.trim())).map(row => indent + row);
    const wrap = expanded && !(formatted && action === "ask" && op === "list");
    return fitResultLines(body, width, wrap);
  }, invalidate() {} };
}
