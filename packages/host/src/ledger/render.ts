import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { icon, cardDetailIndent, cardMarker, CARD_TEXT_COLUMN, cutWords, fitResultLines, terminalOutput, type Component, type IconStyle } from "@spider/ui";

interface Theme {
  fg(token: string, text: string): string;
  iconStyle?: IconStyle;
}
type Info = Readonly<Record<string, unknown>>;
type Row = { id: string; text: string; info?: Info };
type Reply = { rows: Row[]; work?: Info; cursor?: string; incomplete?: boolean };

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const clean = (value: string) => terminalOutput(value, false).replace(/[\t\u2028\u2029]/gu, " ").replace(/[\u202a-\u202e\u2066-\u2069]/gu, "");
const inline = (value: unknown) => typeof value === "string" ? clean(value).replace(/\s+/gu, " ").trim() : "";
const warningText = (value: string) => value.replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/giu, "work");
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const mutations = new Set(["add", "update", "record", "block", "pause", "resume", "reopen", "deliver", "abandon"]);

function page(value: unknown): Reply | undefined {
  const data = record(value);
  if (!data || !Array.isArray(data.rows)) return;
  const rows: Row[] = [];
  for (const raw of data.rows) {
    const row = record(raw);
    if (!row || typeof row.id !== "string" || typeof row.text !== "string") return;
    rows.push({ id: row.id, text: row.text, info: record(row.info) });
  }
  return { rows, work: record(data.work), cursor: typeof data.cursor === "string" && data.cursor ? data.cursor : undefined, incomplete: data.incomplete === true };
}

/** Returns undefined for old or malformed envelopes so the host can render saved text. */
export function renderLedgerResult(result: { details?: unknown; content?: unknown }, op: unknown, isError: boolean, expanded: boolean, theme: Theme, args?: Record<string, unknown>): Component | undefined {
  const reply = page(result.details);
  if (!reply) return;
  const operation = typeof op === "string" ? op : "";
  const indent = cardDetailIndent();
  const mark = (state: string, success = false) => {
    const [role, token] = success ? ["success", "success"] as const : state === "ongoing" ? ["running", "accent"] as const
      : state === "blocked" ? ["warning", "warning"] as const : state === "paused" ? ["paused", "muted"] as const
      : state === "delivered" ? ["success", "success"] as const : state === "abandoned" ? ["failure", "muted"] as const
      : ["open", "text"] as const;
    return cardMarker(theme.fg(token, icon(theme.iconStyle, role)));
  };
  const textBlocks = Array.isArray(result.content) ? result.content.flatMap(block => {
    const b = record(block);
    return b?.type === "text" && typeof b.text === "string" ? [clean(b.text)] : [];
  }) : [];
  const progress = (info: Info) => {
    const done = count(info.done), total = count(info.total);
    if (done === undefined || total === undefined || !total) return "";
    if (!done) return `${total} ${total === 1 ? "step" : "steps"}, none done`;
    if (done === total) return "All steps done";
    return `${done} of ${total} steps done`;
  };

  return {
    render(width) {
      const lines: string[] = [];
      const add = (prefix: string, value: unknown, token = "text") => {
        if (typeof value !== "string" || !value) return;
        const parts = clean(value).split("\n").filter(part => part.trim());
        if (expanded) {
          for (const [i, part] of parts.entries()) lines.push((i ? indent : prefix) + theme.fg(token, part));
        } else {
          const text = inline(value);
          lines.push(prefix + theme.fg(token, cutWords(text, Math.max(0, width - visibleWidth(prefix)))));
        }
      };
      const detail = (label: string, value: unknown, token = "text") => add(indent + theme.fg("muted", label ? `${label}  ` : ""), value, token);
      if (isError) {
        const message = textBlocks.join("\n").trim() || "Ledger request failed.";
        add(cardMarker(theme.fg("error", icon(theme.iconStyle, "failure"))), expanded ? message : message.split("\n")[0], "error");
        return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
      }
      if (reply.incomplete) add(cardMarker(theme.fg("warning", icon(theme.iconStyle, "warning"))), "Incomplete results.", "warning");
      if (mutations.has(operation) && reply.rows.length) {
        const row = reply.rows[0];
        const info = row.info ?? {};
        const match = /^(L[1-9]\d*, revision \d+)(?:\. ([\s\S]*))?$/u.exec(clean(row.text));
        // A notice can mean that the proposal was not applied, so its goal may not be the stored one.
        const sourceGoal = typeof info.goal === "string" && info.goal.trim() ? info.goal : match?.[2] ? undefined : args?.goal;
        const fallback = positive(info.displayNumber) ? `L${info.displayNumber}` : match?.[1]?.replace(/, revision \d+$/u, "") || inline(row.text);
        add(mark(inline(info.state), !inline(info.state)), sourceGoal || fallback);
        const warning = match?.[2] ? warningText(match[2]) : "";
        if (warning) add(cardMarker(theme.fg("warning", icon(theme.iconStyle, "warning"))), warning, "warning");
        if (operation === "update") {
          const changes = typeof info.changes === "string" ? info.changes.split("\n").filter(Boolean) : [];
          const nextChanged = changes.some(change => change.startsWith("New next step: "));
          if (expanded) {
            for (const change of changes) detail("", change);
            if (!nextChanged) detail("Next", info.next);
          } else {
            const other = changes.filter(change => !change.startsWith("New next step: "));
            if (other.length) detail("", other[0] + (other.length > 1 ? " · …" : ""));
            detail(nextChanged ? "New next step" : "Next", info.next);
          }
        }
        if (operation === "record" || operation === "resume" || operation === "reopen") detail("Now", info.now);
        if (operation === "block") detail("Waiting for", info.waitingFor);
        if (operation === "pause") detail("Resumes when", info.resumeWhen);
        if (operation === "abandon") detail("Reason", info.reason);
        if (operation === "deliver") { detail("Outcome", info.outcome); detail("Evidence", info.verification); }
        if (operation !== "update") detail("Next", info.next);
        detail("", progress(info), "muted");
      } else if (operation === "list") {
        for (const row of reply.rows) {
          const info = row.info ?? {};
          const display = positive(info.displayNumber);
          const prefix = mark(inline(info.state));
          const goal = expanded ? clean(row.text) : inline(row.text);
          const next = !expanded && width < 60 ? "" : expanded && typeof info.next === "string" ? clean(info.next) : inline(info.next);
          const number = display ? `L${display}  ` : "";
          const full = `${number}${goal}${next ? `  ·  Next: ${next}` : ""}`;
          if (expanded || !next || visibleWidth(prefix + full) <= width) add(prefix, full);
          else {
            const room = Math.max(0, width - visibleWidth(prefix + number) - visibleWidth("  ·  Next: "));
            const nextRoom = Math.min(visibleWidth(next), Math.floor(room / 2));
            const title = cutWords(goal, room - nextRoom);
            const action = cutWords(next, Math.max(0, room - visibleWidth(title)));
            add(prefix, `${number}${title}  ·  Next: ${action}`);
          }
        }
      } else {
        const work = reply.work ?? {};
        const goalField = operation === "field" && args?.field === "goal";
        const sourceGoal = operation === "view" || goalField ? reply.rows[0]?.text : work.goal;
        if (sourceGoal) add(mark(inline(work.state ?? (operation === "view" ? reply.rows[0]?.info?.state : undefined))), sourceGoal);
        if (operation === "view") {
          const info = reply.rows[0]?.info ?? {};
          const revision = positive(info.revision);
          detail("", [inline(work.state ?? info.state), revision ? `revision ${revision}` : "", progress(work)].filter(Boolean).join(" · "), "muted");
          detail("Next", info.next);
          if (expanded) detail("Done when", info.doneWhen);
          if ((work.state ?? info.state) === "delivered") detail("Outcome", info.outcome);
          else if (expanded) detail("Now", info.checkpoint);
          if (expanded) detail("Reason", info.reason);
          if (expanded || (work.state ?? info.state) === "blocked") detail("Waiting for", info.waitingFor);
          if (expanded && typeof info.warning === "string") detail("Warning", warningText(info.warning), "warning");
          if (Array.isArray(work.steps)) for (const item of work.steps) {
            const step = record(item);
            if (step) add(mark(step.disposition === "completed" ? "delivered" : step.disposition === "removed" ? "abandoned" : "next"), step.text);
          }
          if (work.moreSteps) detail("", "More steps available · use steps", "muted");
        } else {
          if (operation === "steps") detail("", [inline(work.state), progress(work)].filter(Boolean).join(" · "), "muted");
          for (const row of reply.rows) {
            if (goalField) continue;
            const info = row.info ?? {};
            if (operation === "steps") {
              add(mark(info.disposition === "completed" ? "delivered" : info.disposition === "removed" ? "abandoned" : "next"), row.text);
              if (expanded) { detail("Result", info.result); detail("Reason", info.reason); }
            } else {
              const kind = operation === "history" ? inline(info.phase) : operation === "evidence" ? inline(info.kind) : "";
              detail(kind, row.text);
              if (expanded) {
                detail("Result", info.result); detail("Reason", info.reason);
                detail("State", info.state);
                if (typeof info.destination === "string" && /^https?:\/\//u.test(info.destination)) detail("Destination", info.destination);
              }
            }
          }
        }
      }
      if (!reply.rows.length) detail("", reply.incomplete ? "No results in available coverage." : "No results.", "muted");
      if (reply.cursor) detail("", "More available · use cursor", "muted");
      if (!expanded && operation !== "list" && lines.length > 5) {
        lines.splice(5);
        lines[4] = truncateToWidth(lines[4], Math.max(0, width - 2), "", true) + theme.fg("muted", " …");
      }
      return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
    },
    invalidate() {},
  };
}
