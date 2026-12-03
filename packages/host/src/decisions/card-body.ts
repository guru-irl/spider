import { cardDetailIndent, fitResultLines, renderStatusPullRequest, statusAge, terminalOutput, type Component, type ThemeAdapter } from "@spider/ui";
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
    const body = (formatted ?? text.split("\n").filter(row => row.trim())).map(row => indent + row);
    const wrap = expanded && !(formatted && action === "ask" && op === "list");
    return fitResultLines(body, width, wrap);
  }, invalidate() {} };
}
