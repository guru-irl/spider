import { icon, cardDetailIndent, cardMarker, CARD_TEXT_COLUMN, fitResultLines, terminalOutput, type Component, type IconStyle } from "@spider/ui";

interface Theme {
  fg(token: string, text: string): string;
  iconStyle?: IconStyle;
}
type Info = Readonly<Record<string, string | number | boolean | null>>;
type Row = { id: string; text: string; info?: Info };
type Reply = { rows: Row[]; cursor?: string; incomplete?: boolean };

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const clean = (value: string) => terminalOutput(value, false).replace(/[\t\u2028\u2029]/gu, " ").replace(/[\u202a-\u202e\u2066-\u2069]/gu, "");
const inline = (value: unknown) => typeof value === "string" ? clean(value).replace(/\s+/gu, " ").trim() : "";
const number = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** Only consume the structured reply when it is a Ledger page, including empty pages. */
function page(value: unknown): Reply | undefined {
  const data = record(value);
  if (!data || !Array.isArray(data.rows)) return;
  const rows: Row[] = [];
  for (const raw of data.rows) {
    const row = record(raw);
    if (!row || typeof row.id !== "string" || typeof row.text !== "string") return;
    const info = record(row.info) as Info | undefined;
    rows.push({ id: row.id, text: row.text, info });
  }
  return { rows, cursor: typeof data.cursor === "string" && data.cursor ? data.cursor : undefined, incomplete: data.incomplete === true };
}

const mutations = new Set(["add", "update", "record", "block", "pause", "resume", "reopen", "deliver", "abandon"]);

/** Returns undefined for old or malformed envelopes so the host can render saved text. */
export function renderLedgerResult(result: { details?: unknown; content?: unknown }, op: unknown, isError: boolean, expanded: boolean, theme: Theme): Component | undefined {
  const reply = page(result.details);
  if (!reply) return;
  const operation = typeof op === "string" ? op : "";
  const indent = cardDetailIndent();
  const color = (token: string, text: string) => theme.fg(token, text);
  const marker = (name: "success" | "warning" | "failure", token: string) => cardMarker(color(token, icon(theme.iconStyle, name)));
  const detail = (text: string, token = "toolOutput") => indent + color(token, text);
  const entry = (label: string, value: unknown, token = "toolOutput") => {
    const text = inline(value);
    return text ? [detail(`${label}: ${text}`, token)] : [];
  };
  const preview = (label: string, field: string, value: unknown, limit: number) => {
    const rows = entry(label, value);
    if (typeof value === "string" && Array.from(value).length >= limit) {
      rows.push(detail(`Preview · field ${field} for full text`, "muted"));
    }
    return rows;
  };
  const textBlocks = Array.isArray(result.content) ? result.content.flatMap(block => {
    const b = record(block);
    return b?.type === "text" && typeof b.text === "string" ? [clean(b.text)] : [];
  }) : [];

  function contentLines(value: string, prefix = ""): string[] {
    const paragraphs = clean(value).split("\n");
    const shown = expanded ? paragraphs : paragraphs.slice(0, 2);
    const lines = shown.map((part, index) => detail((index === 0 ? prefix : "") + part));
    if (!expanded && paragraphs.length > shown.length) lines.push(detail("… more in expanded view", "muted"));
    return lines;
  }
  function warningLines(value: string): string[] {
    const parts = expanded ? clean(value).split("\n") : [inline(value)];
    return [marker("warning", "warning") + color("warning", parts[0] ?? ""),
      ...parts.slice(1).map(part => detail(part, "warning"))];
  }

  return {
    render(width) {
      const lines: string[] = [];
      if (isError) {
        const message = textBlocks.join("\n").trim() || "Ledger request failed.";
        const parts = message.split("\n");
        lines.push(marker("failure", "error") + color("error", parts[0] ?? "Ledger request failed."));
        for (const part of (expanded ? parts.slice(1) : parts.slice(1, 2))) lines.push(detail(part, "error"));
        if (!expanded && parts.length > 2) lines.push(detail("… more in expanded view", "muted"));
        return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
      }
      if (reply.incomplete) lines.push(marker("warning", "warning") + color("warning", "Incomplete results."));
      if (!reply.rows.length) lines.push(detail(reply.incomplete ? "No results in available coverage."
        : "No results.", "muted"));
      for (const row of reply.rows) {
        const info = row.info ?? {};
        if (mutations.has(operation)) {
          // Receipt text is the only public source of a duplicate-review warning.
          const text = clean(row.text);
          const match = /^(L[1-9]\d*, revision \d+)(?:\. ([\s\S]*))?$/u.exec(text);
          lines.push(marker("success", "success") + (match ? match[1]! : text));
          if (match?.[2]) lines.push(...fitResultLines(warningLines(match[2]), width, true, CARD_TEXT_COLUMN));
        } else if (operation === "list" || operation === "view") {
          const display = number(info.displayNumber);
          const state = inline(info.state);
          const revision = number(info.revision);
          const goal = clean(row.text);
          const heading = `${display ? `L${display}` : "Work"}${operation === "view" && revision ? ` · revision ${revision}` : ""}${state ? ` · ${state}` : ""}`;
          const goalLines = goal.split("\n");
          lines.push(detail(`${heading} · ${goalLines[0] ?? ""}${!expanded && goalLines.length > 1 ? " …" : ""}`));
          if (expanded) for (const line of goalLines.slice(1)) lines.push(detail(line));
          lines.push(...preview("Next", "next", info.next, 96));
          if (operation === "view") {
            lines.push(...preview("Done when", "doneWhen", info.doneWhen, 128));
            lines.push(...preview("Latest", "checkpoint", info.checkpoint, 96));
            lines.push(...preview("Reason", "reason", info.reason, 96));
            lines.push(...preview("Waiting for", "waitingFor", info.waitingFor, 96));
            const warning = typeof info.warning === "string" ? info.warning : "";
            if (warning) {
              lines.push(...fitResultLines(warningLines(warning), width, true, CARD_TEXT_COLUMN));
              if (Array.from(warning).length >= 96) lines.push(detail("Preview · field warning for full text", "muted"));
            }
          }
        } else if (operation === "field") {
          lines.push(...contentLines(row.text));
        } else {
          const kind = operation === "steps" ? inline(info.disposition) : operation === "history" ? inline(info.phase)
            : operation === "evidence" ? inline(info.kind) : "";
          lines.push(...contentLines(row.text, kind ? `${kind} · ` : ""));
          if (expanded) {
            lines.push(...entry("ID", row.id));
            for (const [label, key] of [["Event ID", "eventId"], ["Time", "time"], ["Result", "result"], ["Reason", "reason"],
              ["Role", "role"], ["State", "state"], ["Destination", "destination"]] as const) lines.push(...entry(label, info[key]));
          }
        }
      }
      if (reply.cursor) lines.push(detail("More available · use cursor", "muted"));
      return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
    },
    invalidate() {},
  };
}
