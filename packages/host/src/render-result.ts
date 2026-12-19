// packages/host/src/render-result.ts
// pi `ToolDefinition.renderResult` for the spider tool. With renderShell:"default"
// pi paints the standard tool shell and renderCall supplies its title, so
// renderResult renders only the BODY. `options.expanded` reflects the in-chat Ctrl+O toggle;
// `context.args` are the call params; `result.details` is the structured payload.
import { basename, isAbsolute, posix } from "node:path";
import { mixColors, truncateToWidth, visibleWidth, stripTerminalSequences, wrapTextWithAnsi, type Component as PiComponent } from "@earendil-works/pi-tui";
import { parseFrontmatter, type Theme } from "@earendil-works/pi-coding-agent";
import { icon, reopenBackground, sectionRule, terminalOutput, type Component, type IconStyle } from "@spider/ui";
import { isAgentModelRole, cachedLines, shortModel, renderRoleAccent, formatRunUsage, renderErrorResult, renderExecCall, renderExecResult, renderIndexResult, renderMessageResult, renderKillResult, renderStats, renderInsights, renderModels, renderAssignments, renderConfig, renderBindResult, renderMigrateResult, renderEscalation, statusIcon, fitResultLines, cardDetailIndent, cardMarker, CARD_TEXT_COLUMN, flushLeft, type ExecDetails, type ExecTransferDetails, type ExecKind, type IndexDetails, type MessageDetails, type KillDetails, type BindDetails, type MigrateDetails, type StatsSummary, type InsightGraphView, type EscalationDetails, type ThemeAdapter, type PillVariant, type RunUsageCosts, type RunCostFormatter } from "@spider/ui";
import {
  renderRememberResult,
  renderRecallResult,
  renderPending,
  renderMemoryCategoryPill,
  type StageResult,
  type MemoryRecord,
} from "@spider/memory";
import { renderImportResult, isKnownFailureOutcome, foregroundTimedOut, isExecError, parseCopyProgressUpdate } from "@spider/context";
import type { UpstreamWatchReport } from "@spider/superpowers";
import type { ModelEntry } from "@spider/models";
import { renderSkillList, renderSkillView, renderDistill, renderCurateResult, type DrainReport, type SkillRow } from "@spider/organism";
import { UI_CONFIG_SCHEMA, modelThinkingDisplay } from "./ui-thinking";
import { createHalfBox } from "./input-band/box.js";
import { cardTitleSeparator, renderCardTitle, renderHighlightPill } from "./input-band/card-title.js";
import { cleanTargetLabel, type SessionTargetName } from "./intercom-session-names.js";
import { toToolResult } from "./result";
import { makeRunCostFormatter } from "./run-credits";
import { restoreExecDetails } from "./exec-session-storage";
import { piTheme } from "./agents/theme-adapter";
import { cleanStatusText, renderDecisionResult } from "./decisions/card-body.js";
import { renderContextCard } from "./context-card.js";
import { renderLedgerResult } from "./ledger/render.js";

interface T { fg(tok: string, s: string): string; bold(s: string): string; italic(s: string): string; bg(tok: string, s: string): string; strong(s: string, color?: string): string; iconStyle?: IconStyle; modelName?: (model: string) => string | undefined; roleTint?: ThemeAdapter["roleTint"]; pill?: ThemeAdapter["pill"]; }

export { renderHighlightPill } from "./input-band/card-title.js";

function mkTheme(theme: any, iconStyle?: IconStyle, background = "toolSuccessBg"): T {
  // Theme.fg/bg THROW on a token the active theme lacks; swallow it so one unknown token never
  // aborts a whole render (pi's CustomMessageComponent would silently fall back to raw content).
  const guard = (fn: any, tok: string, s: string): string => {
    if (typeof fn !== "function") return s;
    try { return fn(tok, s); } catch { return s; }
  };
  const roleTint = typeof theme?.fg === "function" ? piTheme(theme, iconStyle).roleTint : undefined;
  return {
    iconStyle,
    strong: (s, color) => {
      try {
        if (typeof theme?.style === "function") return theme.style(s, { ...(color ? { fg: color } : {}), bold: true });
        const bold = typeof theme?.bold === "function" ? theme.bold(s) : s;
        return color ? guard(theme?.fg?.bind(theme), color, bold) : bold;
      } catch { return s; }
    },
    pill: (color, text, variant) => renderHighlightPill(theme, color, text, variant, background),
    roleTint: roleTint ? (hex, s, strength) => { try { return roleTint(hex, s, strength); } catch { return guard(theme?.fg?.bind(theme), "accent", s); } } : undefined,
    fg: (tok, s) => guard(theme?.fg?.bind(theme), tok, s),
    bold: (s) => { try { return typeof theme?.bold === "function" ? theme.bold(s) : s; } catch { return s; } },
    italic: (s) => { try { return typeof theme?.italic === "function" ? theme.italic(s) : s; } catch { return s; } },
    bg: (tok, s) => guard(theme?.bg?.bind(theme), tok, s),
  };
}
function cardBackground(context: any): string {
  return context?.cardBackground ?? (context?.isPartial ? "toolPendingBg" : context?.isError ? "toolErrorBg" : "toolSuccessBg");
}

/** A Box wraps its children, so an SGR reset inside a child must reopen its background. */
function restoreCardBackground(lines: string[], theme: any, background: string): string[] {
  const marker = "\0";
  const sample = mkTheme(theme).bg(background, marker);
  const open = sample.slice(0, sample.indexOf(marker));
  return open ? lines.map(line => reopenBackground(line, open)) : lines;
}

function clip(s: string, w: number): string { return visibleWidth(s) > w ? truncateToWidth(s, w, "…") : s; }
function nonblankLines(text: string): string[] { return text.split(/\r?\n/u).filter(line => stripTerminalSequences(line).trim()); }
function textComponent(result: any, expanded = false, cleanOutput = false): Component {
  const blocks: any[] = Array.isArray(result?.content) ? result.content : [];
  const text = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
  const raw = terminalOutput(text);
  const lines = nonblankLines((expanded || cleanOutput ? raw : raw.replace(/\x1b\[[0-9;]*m/g, "")).trim());
  const indent = cardDetailIndent();
  const body = lines.map((line, i) => indent + (cleanOutput && i > 0 ? line
    : line.replace(/^(?:[ \t]*\x1b\[[0-9;]*m)*[ \t]*/u, prefix => prefix.replace(/[ \t]/gu, ""))));
  return {
    render: (w: number) => fitResultLines(body, w, expanded, CARD_TEXT_COLUMN),
    invalidate() {},
  };
}

function plainBody(text: string, expanded = false): Component {
  // The tool title already identifies the surface; drop only its duplicate heading.
  return textComponent({ content: [{ type: "text", text: text.replace(/^## [^\n]*\n?/, "") }] }, expanded);
}

function skillViewBody(details: any, expanded: boolean, content: any): Component {
  const saved = details == null && Array.isArray(content)
    ? content.filter((block: any) => block?.type === "text" && typeof block.text === "string").map((block: any) => block.text).join("\n") : "";
  let value = details?.row ?? details;
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed === null) return plainBody("Skill not found.", expanded);
      value = parsed?.row ?? parsed;
    } catch { /* Older text panels are not JSON. */ }
  }
  const rows = (Array.isArray(value) ? value : value ? [value] : [])
    .filter((row): row is SkillRow => row && typeof row.name === "string");
  const savedPanel = !rows.length && saved.trim() && saved.trim() !== "Skill not found." ? saved : "";
  if (!rows.length && !savedPanel) return plainBody("Skill not found.", expanded);

  let description = "";
  try {
    const body = rows[0]?.candidateBody ?? savedPanel.match(/(?:^|\n)(---\r?\n[\s\S]*)/u)?.[1];
    if (typeof body === "string") {
      const value = parseFrontmatter<Record<string, unknown>>(body).frontmatter.description;
      if (typeof value === "string") description = terminalOutput(value, false).replace(/\s+/gu, " ").trim();
    }
  } catch { /* Older or malformed skill files may not have valid frontmatter. */ }
  description ||= "No description available.";

  return {
    render(width) {
      const indent = " ".repeat(Math.min(CARD_TEXT_COLUMN, Math.max(0, width - 1)));
      if (!expanded) {
        const available = Math.max(1, width - indent.length);
        const wrapped = wrapTextWithAnsi(description, available);
        const shown = wrapped.slice(0, 3);
        if (wrapped.length > shown.length) shown[shown.length - 1] = truncateToWidth(shown[shown.length - 1], Math.max(0, available - 1), "") + "…";
        return ["", ...shown.map(line => indent + line)];
      }
      const lines: string[] = [""];
      const available = Math.max(1, width - indent.length);
      const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      const appendText = (text: string) => {
        for (const line of terminalOutput(text, false).split("\n")) {
          if (!line) { lines.push(""); continue; }
          let part = "";
          for (const token of line.match(/\s+|\S+/gu) ?? []) {
            // Prefer a word boundary, but keep every space on one of the rows.
            if (/\S/u.test(token) && part && visibleWidth(part + token) > available && visibleWidth(token) <= available) {
              lines.push(indent + part); part = "";
            }
            for (const { segment } of segments.segment(token)) {
              if (part && visibleWidth(part + segment) > available) { lines.push(indent + part); part = ""; }
              // A grapheme wider than the pane cannot be displayed intact.
              part += visibleWidth(segment) > available ? "…" : segment;
            }
          }
          if (part) lines.push(indent + part);
        }
      };
      if (savedPanel) {
        const start = savedPanel.search(/(?:^|\n)---\r?\n/u);
        const header = start < 0 ? savedPanel : savedPanel.slice(0, start);
        const body = start < 0 ? "" : savedPanel.slice(start);
        const text = header.replace(/\b(active|stale|archived), \1\b/gu, "$1") + body;
        appendText(text);
      }
      for (const [index, row] of rows.entries()) {
        if (index) lines.push("");
        const metadata = renderSkillView({ ...row, candidateBody: undefined }).split("\n").slice(1)
          .map(line => terminalOutput(line.replace(/\b(active|stale|archived), \1\b/u, "$1"), false));
        for (const line of metadata) appendText(line);
        if (typeof row.candidateBody === "string" && row.candidateBody.length) {
          lines.push("");
          appendText(row.candidateBody);
        }
      }
      return lines;
    },
    invalidate() {},
  };
}

interface RunLike { override?: boolean; fallback?: boolean; token_count?: number; cost?: number; usageCosts?: RunUsageCosts; costText?: string; compactionCount?: number; id?: string; name?: string; agent?: string; model?: string | null; thinking?: string | null; status?: string; task?: string; result?: string | null }

/** Wrap card text on the same column as the title label. */
function cardRow(prefix: string, text: string, width: number, expanded: boolean, hangingIndent = CARD_TEXT_COLUMN): string[] {
  return fitResultLines([prefix + text], width, expanded, hangingIndent);
}

interface ChainStep { step: number; total: number; color?: "error"; compactOutput?: boolean }

function chainBadge(t: T, step: number, total: number, color: string): string {
  return t.pill!(color, String(step).padStart(String(total).length), "solid");
}

function chainMarker(t: T, step: number, total: number, color: string): string {
  return ` ${chainBadge(t, step, total, color)} `;
}

function chainNameIndent(t: T, total: number): string {
  return " ".repeat(visibleWidth(chainMarker(t, total, total, "dim")));
}

function runBlock(t: T, r: RunLike, width: number, expanded: boolean, formatRunCost: RunCostFormatter, includeSubject: boolean, chain?: ChainStep): string[] {
  const status = r.status ?? (chain ? "unknown" : "running");
  const glyph = t.fg(status === "failed" ? "error" : status === "cancelled" || status === "waiting" ? "warning" : status === "done" ? "success" : "toolTitle",
    status === "failed" ? icon(t.iconStyle, "failure")
      : status === "cancelled" ? icon(t.iconStyle, "warning")
      : icon(t.iconStyle, status === "done" ? "success" : status === "running" ? "running" : status === "waiting" ? "question" : "open"));
  const agent = r.agent ?? "worker";
  const sep = ` ${t.fg("dim", "·")} `;
  const subjects: string[] = [];
  if (includeSubject) {
    if (r.name && r.name !== agent) subjects.push(t.bold(r.name));
    subjects.push(t.italic(renderRoleAccent(adaptTheme(t), agent, agent)));
  }
  if (status === "waiting" || (chain && ["queued", "paused", "cancelled"].includes(status))) subjects.push(t.fg("muted", status));
  const color = chain?.color ?? (status === "done" ? "success" : status === "failed" || status === "error" ? "error"
    : ["cancelled", "waiting", "paused"].includes(status) ? "warning" : status === "running" || status === "queued" ? "toolTitle" : "dim");
  const marker = chain ? chainMarker(t, chain.step, chain.total, color) : cardMarker(glyph);
  const subjectIndent = chain ? " ".repeat(visibleWidth(marker)) : "";
  const indent = chain ? subjectIndent + "   " : cardDetailIndent();
  const detailMarker = (glyph: string) => chain ? subjectIndent + glyph + " ".repeat(Math.max(0, 3 - visibleWidth(glyph))) : cardMarker(glyph);
  const base = subjects.length ? marker + subjects.join(sep) : marker.trimEnd();
  const costText = r.costText ?? (r.usageCosts ? formatRunCost(r.usageCosts)
    : r.model?.startsWith("github-copilot/") ? "" : undefined);
  const usage = ["done", "failed", "cancelled"].includes(status) && ((r.token_count ?? 0) > 0 || (r.compactionCount ?? 0) > 0)
    ? (subjects.length ? sep : " ") + t.fg("dim", formatRunUsage(r.token_count ?? 0, r.cost, r.compactionCount, costText))
    : "";
  const model = t.fg("muted", shortModel(r.model, t.modelName));
  let left = base + usage;
  let right = model + (r.thinking ? sep + t.fg("muted", r.thinking) : "");
  if (r.override) right += sep + t.fg("muted", "override");
  if (r.fallback) right += sep + t.fg("muted", "worker fallback");
  const fits = () => visibleWidth(left) + 1 + visibleWidth(right) <= width;
  if (!fits()) left = base;
  if (!fits()) right = model;
  if (!fits()) right = truncateToWidth(model, Math.max(0, width - visibleWidth(base) - 1), "…");
  const header = right ? left + " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right))) + right : left;
  const lines = cardRow("", header, width, expanded, chain ? visibleWidth(subjectIndent) : CARD_TEXT_COLUMN);
  const taskLines = nonblankLines((r.task ?? "").trim());
  if (taskLines.length) {
    const textWidth = Math.max(1, width - visibleWidth(indent));
    const wrapped = taskLines.flatMap(line => wrapTextWithAnsi(line, textWidth));
    const shown = expanded ? wrapped : wrapped.slice(0, 2);
    if (!expanded && wrapped.length > shown.length) {
      shown[shown.length - 1] = truncateToWidth(shown[shown.length - 1], Math.max(0, textWidth - 1), "") + "…";
    }
    for (const [i, line] of shown.entries()) {
      lines.push((i === 0 ? detailMarker(t.fg("muted", icon(t.iconStyle, "runTask"))) : indent) + t.fg("muted", line));
    }
  }
  const out = (r.result ?? "").trim();
  if (out) {
    const outLines = nonblankLines(out);
    const shown = expanded ? outLines : outLines.slice(0, chain?.compactOutput ? 1 : 2);
    for (const [i, line] of shown.entries()) {
      const prefix = i === 0 ? detailMarker(t.fg("dim", icon(t.iconStyle, "result"))) : indent;
      lines.push(...cardRow(prefix, t.fg("dim", line), width, expanded, visibleWidth(indent)));
    }
    const remaining = outLines.length - shown.length;
    if (remaining > 0) lines.push(clip(`${indent}${t.fg("dim", `… ${remaining} more line${remaining === 1 ? "" : "s"}`)}`, width));
  }
  return lines;
}

/** Caps and unverified/off levels are visible, not hidden in serialized details. */
function thinkingNoticeLines(t: T, details: any, width: number, expanded: boolean, indent = cardDetailIndent()): string[] {
  const diagnostics: any[] = Array.isArray(details?.thinkingDiagnostics) ? details.thinkingDiagnostics : [];
  return [...new Set(diagnostics.filter(info => info?.effective === "off" || info?.requested !== info?.effective)
    .map(info => info?.notice).filter((notice): notice is string => typeof notice === "string"))]
    .flatMap(notice => cardRow(indent, t.fg("muted", notice), width, expanded, visibleWidth(indent)));
}

function routeNoticeLines(t: T, details: any, indent: string): string[] {
  if (!Array.isArray(details?.routeDiagnostics)) return [];
  const fallbacks = new Set<string>();
  const choices: string[] = [];
  for (const route of details.routeDiagnostics) {
    if (!route) continue;
    const { item, slot, reason, copies } = route;
    const count = copies > 1 ? ` · ${copies} copies` : "";
    if (reason === "planner") choices.push(`Planner: ${slot}`);
    else if (reason === "classified") choices.push(`Automatic: #${item} ${slot}${count}`);
    else fallbacks.add(`Routing fallback: #${item} ${slot} (${reason})${count}`);
  }
  return [...Array.from(fallbacks, line => indent + t.fg("warning", line)), ...choices.map(line => indent + t.fg("muted", line))];
}

function renderRun(t: T, details: any, expanded: boolean, formatRunCost: RunCostFormatter = makeRunCostFormatter(() => undefined), includeSubject = true, chain?: Omit<ChainStep, "step"> & { step?: number }): Component {
  const runs: RunLike[] = Array.isArray(details?.runs) ? details.runs : details?.run ? [details.run] : [];
  return {
    render(width: number): string[] {
      const indent = chain ? chainNameIndent(t, chain.total) : cardDetailIndent();
      const lines = routeNoticeLines(t, details, indent);
      if (!runs.length) lines.push(indent + t.fg("muted", "(no runs)"));
      for (const [i, run] of runs.entries()) {
        if (i > 0) lines.push("");
        const step = chain ? { ...chain, step: chain.step ?? i + 1 } : undefined;
        lines.push(...runBlock(t, run, width, expanded, formatRunCost, includeSubject, step));
      }
      lines.push(...thinkingNoticeLines(t, details, width, expanded, indent));
      return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
    },
    invalidate() {},
  };
}

/** @spider/ui Components return { render } only; add invalidate for pi. */
function wrapBespoke(c: Component): Component {
  return { render: (w: number) => c.render(w), invalidate: () => c.invalidate?.() };
}

/** Build a ThemeAdapter (fg/bg/bold/glyph) for the pure @spider/ui renderers from the host `T`. */
function adaptTheme(t: T): ThemeAdapter {
  return { fg: (tok, s) => t.fg(tok, s), bg: (tok, s) => t.bg(tok, s), bold: (s) => t.bold(s), italic: (s) => t.italic(s), glyph: icon(t.iconStyle, "agent"), iconStyle: t.iconStyle, modelName: t.modelName, roleTint: t.roleTint, pill: t.pill };
}

const searchWords = new Intl.Segmenter(undefined, { granularity: "word" });

/** Style whole query words without interpreting the query as a regular expression. */
function highlightSearch(t: T, text: string, terms: Set<string>, title: boolean): string {
  return [...searchWords.segment(text)].map(part => part.isWordLike && terms.has(part.segment.toLowerCase())
    ? t.strong(part.segment, "accent")
    : title ? t.strong(part.segment) : t.fg("toolOutput", part.segment)).join("");
}

/** Memory search titles contain the category; the actual text is in the snippet. */
function memorySearchText(text: string): { title: string; rest: string } {
  const value = text.trim();
  const newline = value.search(/\r?\n/u);
  const sentence = /[.!?](?=\s|$)/u.exec(value);
  const end = Math.min(newline < 0 ? value.length : newline, sentence ? sentence.index + 1 : value.length);
  return { title: value.slice(0, end).trim(), rest: value.slice(end).trim() };
}

/** Render search hits with a pill and a snippet under each title. */
function renderSearch(t: T, rows: any, expanded: boolean, query: unknown, result: any, isError: boolean): Component {
  const page = !Array.isArray(rows) && Array.isArray(rows?.rows) ? rows : undefined;
  const list: any[] = page ? page.rows : Array.isArray(rows) ? rows : [];
  if (page && isError) {
    const message = (Array.isArray(result?.content) ? result.content : [])
      .filter((block: any) => block?.type === "text" && typeof block.text === "string")
      .map((block: any) => block.text).join("\n").trim() || "Search failed.";
    return { render: width => renderErrorResult(terminalOutput(message, false), { theme: adaptTheme(t), width, expanded }), invalidate() {} };
  }
  if (!page && !Array.isArray(rows) && Array.isArray(result?.content) && result.content.some((block: any) => block?.type === "text" && typeof block.text === "string" && block.text.trim())) {
    return textComponent(result, expanded, true);
  }
  const terms = new Set([...searchWords.segment(typeof query === "string" ? query : "")]
    .filter(part => part.isWordLike).map(part => part.segment.toLowerCase()));
  const cleanScoped = (value: unknown) => terminalOutput(String(value ?? ""), false).replace(/[\u202a-\u202e\u2066-\u2069]/gu, "");
  const inlineScoped = (value: unknown) => cleanScoped(value).replace(/\s+/gu, " ").trim();
  return {
    render(width: number): string[] {
      const indent = cardDetailIndent();
      const notice = (text: string, token: string, warning = false) => fitResultLines([
        (warning ? cardMarker(t.fg("warning", icon(t.iconStyle, "warning"))) : indent) + t.fg(token, text),
      ], width, true, CARD_TEXT_COLUMN);
      if (!page && !list.length) return fitResultLines([indent + t.fg("muted", "(no results)")], width, expanded, CARD_TEXT_COLUMN);
      const lines: string[] = [];
      if (page?.incomplete === true) lines.push(...notice("Incomplete results.", "warning", true));
      if (!list.length) {
        lines.push(...notice(page?.incomplete === true ? "No results in available coverage." : "(no results)", "muted"));
      } else {
        lines.push(indent + t.fg("dim", `${list.length} result${list.length === 1 ? "" : "s"}`));
      }
      for (const [i, hit] of list.entries()) {
        if (i > 0) lines.push("");
        const scoped = !!page && (hit?.kind === "ledger" || hit?.kind === "status");
        const clean = scoped ? cleanScoped : (value: unknown) => terminalOutput(String(value ?? ""));
        const kind = clean(hit?.kind);
        const memory = kind === "memory";
        const label = memory ? renderMemoryCategoryPill(adaptTheme(t), clean(hit?.category ?? hit?.title ?? "memory"))
          : t.pill?.("muted", kind) ?? ` ${kind} `;
        const prefix = `${cardMarker(t.fg("dim", `${i + 1}.`), 1)}${label} `;
        const column = visibleWidth(prefix);
        const source = hit?.source ? t.fg("dim", ` · ${scoped ? inlineScoped(hit.source) : clean(hit.source)}`) : "";
        const info = scoped && hit?.info && typeof hit.info === "object" ? hit.info : {};
        let title = scoped ? [inlineScoped(info.source || kind), typeof info.version === "number" ? `version ${info.version}` : ""].filter(Boolean).join(" · ")
          : clean(hit?.title || "untitled");
        let snippet = clean(hit?.snippet);
        if (memory) ({ title, rest: snippet } = memorySearchText(snippet));
        let styledTitle = highlightSearch(t, title, terms, true);
        const available = Math.max(0, width - column);
        if (memory && visibleWidth(title) > available) {
          let head = stripTerminalSequences(truncateToWidth(title, Math.max(0, available - 1), ""));
          const splitWord = [...searchWords.segment(title)].find(part => part.isWordLike && part.index < head.length && part.index + part.segment.length > head.length);
          if (splitWord) head = title.slice(0, splitWord.index).trimEnd();
          snippet = [title.slice(head.length).trimStart(), snippet].filter(Boolean).join(" ");
          styledTitle = highlightSearch(t, head, terms, true) + (available ? "…" : "");
        }
        lines.push(prefix + styledTitle + source);
        snippet = nonblankLines(snippet).join("\n");
        if (snippet) {
          const text = highlightSearch(t, expanded ? snippet : snippet.replace(/\s+/gu, " ").trim(), terms, false);
          lines.push(indent + text);
        }
        if (scoped && expanded) {
          if (info.source === "reference" && typeof hit.id === "string") {
            lines.push(indent + t.fg("dim", `Reference: ${inlineScoped(hit.id)}`));
          }
          for (const [label, key] of [["Work", "workId"], ["Event", "eventId"], ["Report", "reportId"], ["Section", "sectionId"],
            ["Version", "version"], ["Revision", "coveredRevision"], ["Session", "sessionId"], ["Time", "time"]] as const) {
            const value = info[key];
            if ((typeof value === "string" && value) || typeof value === "number") {
              lines.push(indent + t.fg("dim", `${label}: ${inlineScoped(value)}`));
            }
          }
        }
      }
      if (typeof page?.cursor === "string" && page.cursor) lines.push(...notice("More available · use cursor", "muted"));
      return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
    },
    invalidate() {},
  };
}

/** Health-check output for `control doctor`. The call line supplies the title; this
 *  renders the status and checks under the title, without markdown headings or bullets. */
function renderDoctor(t: T, details: any, expanded: boolean): Component {
  // C-LOW: absence of evidence is neither a passing check nor a failure. Preserve an
  // explicit boolean and render a third, neutral state when malformed/empty input has
  // no `ok` field instead of claiming every check passed.
  const ok: boolean | undefined = details?.ok === true ? true : details?.ok === false ? false : undefined;
  const raw: string[] = Array.isArray(details?.lines) ? details.lines : [];
  const checks = raw
    .map((l) => String(l))
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim());
  return {
    render(width: number): string[] {
      const clipDoctor = (line: string, w: number) => expanded ? line : clip(line, w);
      const glyph = statusIcon(adaptTheme(t), ok === true ? "ok" : ok === false ? "fail" : "off");
      const summary = ok === true ? "all checks passed" : ok === false ? "issues found" : "check status unknown";
      const out = [clipDoctor(`${cardMarker(glyph)}${t.fg("muted", summary)}`, width)];
      for (const c of checks) {
        const idx = c.indexOf(":");
        if (idx > 0) {
          const label = t.bold(c.slice(0, idx));
          const rest = t.fg("muted", c.slice(idx + 1).trim());
          out.push(clipDoctor(`${cardDetailIndent()}${label}${t.fg("dim", ":")} ${rest}`, width));
        } else {
          out.push(clipDoctor(`${cardDetailIndent()}${t.fg("muted", c)}`, width));
        }
      }
      return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
    },
    invalidate() {},
  };
}

/** `control insights` — render the organism learning graph as a result body.
 *  Never throws on a missing or partial graph. */
function renderControlInsights(t: T, details: any, expanded: boolean): Component {
  const th = adaptTheme(t);
  const g: InsightGraphView = details && Array.isArray(details.nodes)
    ? details
    : { nodes: [], edges: [], stats: { nodes: 0, edges: 0, linkedPct: 0 } };
  return { render: (w: number) => renderInsights(g, th, w, expanded, true), invalidate() {} };
}

/** Render the stats summary below the tool title. */
function renderControlStats(t: T, details: any, expanded: boolean): Component {
  const th = adaptTheme(t);
  const summary: StatsSummary = details ?? { tokenSavings: { indexedChunks: 0, estTokensSaved: 0 }, rowCounts: {}, models: [] };
  return { render: (w: number) => renderStats(summary, th, w, expanded, true), invalidate() {} };
}

interface ModelRouting {
  enabled: boolean;
  eligible: boolean;
  premiumLimit: number;
  candidates: Array<{ slot: string; ref: string; ready: boolean }>;
  planner: string;
}

function renderModelRouting(t: T, routing: ModelRouting | undefined, width: number): string[] {
  if (!routing) return [];
  const { enabled, eligible, premiumLimit, candidates, planner } = routing;
  const status = !enabled ? "off" : eligible ? "on · eligible" : "on · not eligible";
  const mode = `Automatic routing: ${status}`;
  const limit = `nonroutine limit: ${premiumLimit} per dispatch`;
  const summary = detailRow(t, `${mode} · ${limit}`);
  const lines = visibleWidth(summary) <= width ? [summary] : [detailRow(t, mode), detailRow(t, limit)];
  if (!enabled || !eligible) return lines;
  lines.push(detailRow(t, "Worker and planner: manual defaults.", "muted"),
    detailRow(t, "Custom pins override routing.", "muted"));
  const indent = cardDetailIndent();
  lines.push(indent + sectionRule(adaptTheme(t), "LOCAL READINESS", Math.max(1, width - indent.length)));
  for (const { slot, ref, ready } of candidates) {
    const label = ready ? "ready" : "not ready";
    lines.push(indent + slot.padEnd(14) + t.fg(ready ? "muted" : "warning", label.padEnd(11)) + ref);
  }
  lines.push(detailRow(t, `Planner (writing-plans): ${planner}`));
  return lines;
}

/** Current assignments, edit confirmations, and saved results from the catalog view. */
function renderControlModels(t: T, details: any, expanded: boolean): Component {
  const th = adaptTheme(t);
  if (details && details.catalog === undefined && (details.ok !== undefined || details.error !== undefined)) {
    const role = String(details.role ?? "");
    const roleLabel = isAgentModelRole(role) ? t.italic(role) : role;
    const line = details.ok
      ? cardMarker(statusIcon(th, "ok")) + th.fg("text", details.cleared === false
        ? `no local override for ${roleLabel}`
        : details.cleared ? `clear ${roleLabel} (local)`
        : `set ${roleLabel} ${icon(th.iconStyle, "arrowRight")} ${String(details.ref ?? "")} (global)`)
      : cardMarker(statusIcon(th, "fail")) + th.fg("text", String(details.error ?? "failed"));
    const shadow = details.ok && details.shadowedBy
      ? `This worktree overrides it with ${String(details.shadowedBy.ref)} in ${String(details.shadowedBy.file)}` : "";
    return { render: (w: number) => fitResultLines([line, ...(shadow ? [detailRow(t, shadow)] : []), ...renderConfigErrors(t, details)], w, expanded, CARD_TEXT_COLUMN), invalidate() {} };
  }
  if (Array.isArray(details?.assignments)) {
    return { render: (width: number) => [
      ...renderAssignments(details.assignments, th, width, expanded),
      ...renderModelRouting(t, details.routing, width),
      ...fitResultLines(renderConfigErrors(t, details), width, expanded, CARD_TEXT_COLUMN),
    ], invalidate() {} };
  }
  const catalog: ModelEntry[] = Array.isArray(details?.catalog) ? details.catalog : [];
  const defaults: Record<string, string> = (details?.defaults as Record<string, string>) ?? {};
  const origins = details?.sources && details?.global ? { sources: details.sources, global: details.global } : undefined;
  return { render: (w: number) => [...renderModels(catalog, defaults, th, w, origins, expanded, modelThinkingDisplay(catalog, defaults), true), ...renderConfigErrors(t, details)], invalidate() {} };
}

function detailRow(t: T, text: string, color = "toolOutput"): string {
  return `${cardDetailIndent()}${t.fg(color, text)}`;
}

function renderConfigErrors(t: T, details: any): string[] {
  return Array.isArray(details?.errors) ? details.errors.map((error: unknown) => detailRow(t, String(error), "error")) : [];
}

/** Render current config values or a scoped set/unset confirmation. Never throws. */
function renderControlConfig(t: T, details: any, expanded: boolean): Component {
  const th = adaptTheme(t);
  if (details && details.config && typeof details.config === "object") {
    return { render: (w: number) => [...renderConfig(details.config, th, w, expanded, UI_CONFIG_SCHEMA, true), ...renderConfigErrors(t, details)], invalidate() {} };
  }
  if (details && (details.ok !== undefined || details.error !== undefined)) {
    const line = details.error
      ? cardMarker(statusIcon(th, "fail")) + th.fg("text", String(details.error))
      : cardMarker(statusIcon(th, "ok")) + th.fg("text", `${details.op === "unset" ? "unset" : "set"} ${String(details.key ?? "")}${details.op === "unset" ? "" : ` ${icon(th.iconStyle, "arrowRight")} ${typeof details.value === "object" && details.value !== null ? JSON.stringify(details.value) : String(details.value ?? "")}`}${details.scope ? ` (${String(details.scope)})` : ""}${details.key === "ui.footer" ? " (applies from next session)" : ""}`);
    const destination = details.ok && details.file ? `Config file: ${String(details.file)}` : "";
    const shadow = details.ok && details.shadowedBy ? `Shadowed by ${String(details.shadowedBy)} config` : "";
    return { render: (w: number) => fitResultLines([line, ...[destination, shadow].filter(Boolean).map(text => detailRow(t, text))], w, expanded, CARD_TEXT_COLUMN), invalidate() {} };
  }
  if (details?.key !== undefined) {
    const source = details.source === undefined || (details.value === undefined && details.source === "unset")
      ? "" : ` (${typeof details.source === "string" ? details.source : JSON.stringify(details.source)})`;
    return { render: () => [`${cardDetailIndent()}${String(details.key)}: ${details.value === undefined ? "(unset)" : typeof details.value === "object" && details.value !== null ? JSON.stringify(details.value) : String(details.value)}${source}`, ...renderConfigErrors(t, details)], invalidate() {} };
  }
  return plainBody("(no configuration)", expanded);
}

/** Active entries are named by category and content, not their storage IDs. */
function renderControlMemory(t: T, details: any, expanded: boolean): Component {
  const entries: any[] = Array.isArray(details?.entries) ? details.entries : [];
  return {
    render(w: number): string[] {
      const out = [detailRow(t, `${entries.length} active · ${Number(details?.usage ?? 0)} chars`, "muted")];
      if (!entries.length) out.push(detailRow(t, "(no active memories)", "dim"));
      for (const [i, entry] of entries.entries()) {
        if (i > 0) out.push("");
        out.push(`${cardMarker(t.fg("dim", icon(t.iconStyle, "active")))}${t.fg("accent", `[${String(entry?.category ?? "?")}]`)}`);
        const content = nonblankLines(String(entry?.content ?? "")).join("\n");
        if (content) out.push(detailRow(t, expanded ? content : content.replace(/\s+/gu, " ").trim()));
      }
      return fitResultLines(out, w, expanded, CARD_TEXT_COLUMN);
    },
    invalidate() {},
  };
}

export function upstreamSummary(packages: UpstreamWatchReport["packages"], separator: string): string {
  const count = packages.reduce((total, pkg) => total + (Array.isArray(pkg.candidates) ? pkg.candidates.length : 0), 0);
  return `${packages.length} package${packages.length === 1 ? "" : "s"} checked${separator}${count} candidate${count === 1 ? "" : "s"}`;
}

function renderUpstreamWatch(t: T, details: any, expanded: boolean): Component {
  if (details?.marked) {
    const { package: name, ref, sha } = details.marked;
    return { render: w => fitResultLines([`${cardMarker(statusIcon(adaptTheme(t), "ok"))}Marked ${name} reviewed at ${sha ?? ref}`], w, expanded, CARD_TEXT_COLUMN), invalidate() {} };
  }
  const packages: any[] = Array.isArray(details?.packages) ? details.packages : [];
  const rows = [`${cardDetailIndent()}${upstreamSummary(packages, " · ")}`];
  for (const [i, pkg] of packages.entries()) {
    if (i > 0) rows.push("");
    const candidates: any[] = Array.isArray(pkg.candidates) ? pkg.candidates : [];
    const state = pkg.state === "up-to-date" ? "up to date" : pkg.state === "candidates" ? `${candidates.length} candidate${candidates.length === 1 ? "" : "s"}` : String(pkg.state).replaceAll("-", " ");
    const glyph = statusIcon(adaptTheme(t), pkg.state === "up-to-date" ? "ok" : pkg.state === "candidates" ? "off" : "warn");
    rows.push(`${cardMarker(glyph)}${pkg.package} · ${state}`);
    if (pkg.reason) rows.push(detailRow(t, String(pkg.reason).split("\n")[0]));
    for (const candidate of candidates) rows.push(detailRow(t, `${String(candidate.commit).slice(0, 7)} ${candidate.subject}`));
  }
  return { render: (w: number) => fitResultLines(rows, w, expanded, CARD_TEXT_COLUMN), invalidate() {} };
}

/** Match pi's truncateTail defaults and reverse byte accounting (core/tools/truncate.js).
 *  The stderr label is presentation only, so it does not consume the output cap. */
function expandedExecTail(action: string, details: any): NonNullable<ExecDetails["expandedOutput"]> {
  const entries = action === "batch" ? (Array.isArray(details) ? details : []) : [details];
  const rows: { text: string; stream: "stdout" | "stderr" }[] = [];
  for (const entry of entries) {
    for (const stream of ["stdout", "stderr"] as const) {
      const text = String(entry?.[stream] ?? "");
      const lines = text === "" ? [] : text.split("\n");
      if (text.endsWith("\n")) lines.pop();
      for (const line of lines) rows.push({ text: line, stream });
    }
  }
  // pi's DEFAULT_MAX_LINES=2000, DEFAULT_MAX_BYTES=50*1024. Its tail includes
  // a partial last line when that line alone exceeds the byte cap.
  const maxLines = 2000;
  const maxBytes = 50 * 1024;
  let used = 0;
  let start = rows.length;
  while (start > 0 && rows.length - start < maxLines) {
    const bytes = Buffer.byteLength(rows[start - 1].text, "utf-8") + (start < rows.length ? 1 : 0);
    if (used + bytes > maxBytes) break;
    used += bytes;
    start--;
  }
  if (start === rows.length && rows.length) {
    const row = rows[start - 1];
    const buf = Buffer.from(row.text, "utf-8");
    let offset = buf.length - maxBytes;
    while (offset < buf.length && (buf[offset] & 0xc0) === 0x80) offset++;
    return { rows: [{ ...row, text: buf.subarray(offset).toString("utf-8") }], hidden: start - 1,
      partial: { line: rows.length, shownBytes: buf.length - offset, totalBytes: buf.length } };
  }
  return { rows: rows.slice(start), hidden: start };
}

function execCopyTransfer(args: any): ExecTransferDetails | undefined {
  if (args?.action !== undefined && args.action !== "exec") return undefined;
  const copy = args?.copy;
  if (!copy || typeof copy !== "object" || Array.isArray(copy)
    || typeof args?.on !== "string" || !args.on
    || (copy.direction !== "to" && copy.direction !== "from")
    || typeof copy.local !== "string" || typeof copy.remote !== "string"
    || !isAbsolute(copy.local) || !posix.isAbsolute(copy.remote)
    || copy.local.includes("\0") || copy.remote.includes("\0")
    || args.code !== undefined || args.language !== undefined
    || args.background !== undefined || args.timeout !== undefined) return undefined;
  const source = copy.direction === "to" ? copy.local : copy.remote;
  const sourceName = copy.direction === "to" ? basename(copy.local) : posix.basename(copy.remote);
  return {
    direction: copy.direction, machine: args.on, source, destination: copy.direction === "to" ? copy.remote : copy.local,
    sourceName: sourceName || source,
  };
}

function verifiedCopyTransfer(base: ExecTransferDetails, result: any): ExecTransferDetails | undefined {
  if (!result || typeof result !== "object"
    || result.direction !== base.direction || typeof result.machine !== "string"
    || typeof result.source !== "string" || typeof result.destination !== "string"
    || !Number.isSafeInteger(result.bytes) || result.bytes < 0
    || !Number.isInteger(result.mode)
    || typeof result.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(result.sha256)) return undefined;
  return {
    ...base, machine: result.machine, source: result.source, destination: result.destination,
    progress: { transferredBytes: result.bytes, totalBytes: result.bytes }, verified: true,
    bytes: result.bytes, mode: result.mode, sha256: result.sha256,
    ...(typeof result.note === "string" ? { note: result.note } : {}),
  };
}

/** Map the raw executor result(s) → ExecDetails for renderExecResult.
 *  `partialText` is set only while streaming: pi's partial updates carry the output in
 *  `content`, not `details`, so without it a running command renders as "exit 0 · 0 lines". */
function toExecDetails(action: string, args: any, details: any, partialText?: string): ExecDetails {
  const kind = action as ExecKind;
  const transfer = action === "exec" ? execCopyTransfer(args) : undefined;
  if (transfer) {
    if (partialText !== undefined) {
      const progress = parseCopyProgressUpdate(partialText);
      return { kind, commands: [], ok: true, exitCode: 0, outLines: 0, preview: [], running: true,
        transfer: { ...transfer, ...(progress ? { progress } : {}) } };
    }
    const verified = verifiedCopyTransfer(transfer, details);
    if (verified) {
      return { kind, commands: [], ok: true, exitCode: 0, outLines: 0, preview: [], transfer: verified };
    }
    return { kind, commands: [], ok: true, exitCode: 0, outLines: 0, preview: [], running: true, transfer };
  }
  if (partialText !== undefined) {
    const lines = partialText.split("\n").filter(Boolean);
    const cmd = action === "exec_file" ? String(args?.path ?? "file") : String(args?.code ?? "");
    return { kind, commands: [cmd], ok: true, exitCode: 0, outLines: lines.length, preview: lines.slice(-12), running: true };
  }
  if (action === "batch") {
    const arr: any[] = Array.isArray(details) ? details : [];
    // A-H1 (branch-review A-architecture.md): a batch entry whose `outcome` is a KNOWN
    // FAILURE (signal | spawn-error | aborted — I-1 gave signal/spawn-error `exitCode:
    // null`, never a fabricated number) must be counted as a failure here, exactly like a
    // real nonzero exitCode, never laundered into "unknown" just because it lacks a
    // numeric code. `isKnownFailureOutcome` is IMPORTED from `@spider/context` — this used
    // to be a local copy that silently omitted `"aborted"`, diverging from runExec's own
    // set (actions/exec.ts's `isExecError`); single-sourced so the two can never drift
    // again. Only an entry with NO recognized-failure outcome and a null exitCode (i.e.
    // `outcome === "unknown"`/`"timeout"`, or no `outcome` field at all — a conservative
    // default for any hypothetical shape that predates it) is genuinely unknown.
    const isNumericFail = (r: any) => typeof r?.exitCode === "number" && r.exitCode !== 0;
    const isKnownFailOutcome = (r: any) => isKnownFailureOutcome(r?.outcome);
    const isTimeoutFailure = (r: any) => foregroundTimedOut(r) && r?.outcome !== "unknown";
    const isUnknownEntry = (r: any) => r?.exitCode === null && !isKnownFailOutcome(r);
    // C-H2: a human-readable label for ONE entry's real failure — never a code that
    // entry did not itself produce. `aborted` always carries the real `137` sentinel
    // (executor.ts), so it is named explicitly rather than falling through to a bare
    // "exit 137" that reads like an ordinary numeric failure.
    const failLabel = (r: any): string => {
      const label = r?.outcome === "signal" ? `signal ${typeof r?.signal === "string" ? r.signal : "?"}`
        : r?.outcome === "spawn-error" ? "spawn error"
        : r?.outcome === "aborted" ? `aborted${typeof r?.exitCode === "number" ? ` · exit ${r.exitCode}` : ""}`
        : `exit ${r?.exitCode ?? "unknown"}`;
      return foregroundTimedOut(r) ? `timed out · ${label}` : label;
    };
    const anyNumericFail = arr.some(isNumericFail);
    const anyKnownFailOutcome = arr.some(isKnownFailOutcome);
    const anyFail = anyNumericFail || anyKnownFailOutcome || arr.some(isTimeoutFailure);
    const anyUnknown = arr.some(isUnknownEntry);
    const unknownCount = arr.filter(isUnknownEntry).length;
    // M-b: an EMPTY batch (no commands at all) is neutral/no-results, never the
    // self-contradictory "✗ exit 0" the old `ok=false, exitCode=0` combination
    // rendered. Routing it through `exitCode: null` reuses the same neutral
    // "unknown" rendering as any other indeterminate outcome.
    const empty = arr.length === 0;
    const ok = empty ? true : (!anyFail && !anyUnknown);
    const failEntries = arr.filter((r) => isNumericFail(r) || isKnownFailOutcome(r) || isTimeoutFailure(r));
    // C-H2: EVERY distinct failure kind present, in first-seen order, deduplicated —
    // never just the first. A numeric fail + a signal death used to collapse into one
    // fabricated "exit 1" that named neither honestly; a second/third distinct signal
    // used to vanish entirely once the first was found.
    const distinctFailures = Array.from(new Set(failEntries.map(failLabel)));
    // C-H2: NEVER fabricate a number the batch did not produce (the old
    // `anyNumericFail ? 1 : …` did exactly that, even for a single-command batch with
    // no aggregation to do at all — a lone entry exiting 127 rendered "exit 1").
    //  - Empty batch: nothing to report.
    //  - Exactly one command: no aggregation needed at all — forward its own real
    //    exitCode verbatim, whatever it genuinely is.
    //  - Multiple commands, nothing failing: 0 if every outcome is settled, else the
    //    existing neutral "unknown" (null).
    //  - Multiple commands WITH a failure: a single number is only honest when EVERY
    //    failing entry is a real numeric exit AND they all agree on the same value;
    //    otherwise there is no one "the batch's exit code" and this stays null —
    //    `failures` below carries the truth instead of a fabricated stand-in.
    const allNumericFailuresAgree = failEntries.length > 0 && !anyKnownFailOutcome && failEntries.every((r) => typeof r.exitCode === "number") && new Set(failEntries.map((r) => r.exitCode)).size === 1;
    const exitCode: number | null = empty
      ? null
      : arr.length === 1
        ? (arr[0]?.exitCode ?? null)
        : !anyFail
          ? (anyUnknown ? null : 0)
          : allNumericFailuresAgree
            ? failEntries[0].exitCode
            : null;
    const outLines = arr.reduce((n, r) => n + String(r?.stdout ?? "").split("\n").filter(Boolean).length, 0);
    const preview = arr.flatMap((r) => String(r?.stdout ?? "").split("\n").filter(Boolean)).slice(-8);
    const commands = (args?.commands ?? []).map((c: any) => String(c?.label ?? c?.code ?? c?.language ?? "cmd"));
    // The singular outcome/signal fields stay populated from the first failing entry —
    // still correct, informational data — but the renderer only NEEDS them (and only
    // trusts them alone) when there is exactly one distinct failure kind; `failures`
    // (every distinct kind) is what it falls back to the instant there is more than one.
    const firstFail = failEntries[0];
    return {
      kind, commands, ok, exitCode, outLines, preview,
      ...(distinctFailures.length === 1 && firstFail && foregroundTimedOut(firstFail) || arr.length === 1 && foregroundTimedOut(arr[0]) ? { timedOut: true } : {}),
      ...(arr.length > 1 && arr.some(r => isUnknownEntry(r) && foregroundTimedOut(r)) ? { timedOutUnknown: true } : {}),
      ...(firstFail?.outcome ? { outcome: firstFail.outcome as any } : {}),
      ...(typeof firstFail?.signal === "string" ? { signal: firstFail.signal } : {}),
      ...(distinctFailures.length > 0 ? { failures: distinctFailures } : {}),
      ...(unknownCount > 0 ? { unknownCount } : {}),
    };
  }
  const r = details ?? {};
  const outArr = String(r.stdout ?? "").split("\n").filter(Boolean);
  const cmd = action === "exec_file" ? String(args?.path ?? "file") : String(args?.code ?? "");

  // C-1/I-3: the structured discriminator (see executor.ts's ExecOutcome) is the
  // SINGLE thing this mapping branches on to decide "known vs unknown" — never
  // `exitCode === null` alone, which is null for several different situations
  // (signal death, spawn error, a deliberate timeout handoff, and a genuinely
  // indeterminate supervisor loss) that must never render identically. Falls
  // back to a conservative derivation for any hypothetical result predating
  // this field.
  const outcome: string =
    r.outcome ??
    (r.exitCode === null
      ? (r.retained === true ? "exited" : r.backgroundJob ? "timeout" : "unknown")
      : "exited");

  // R5/R3 (background-brief) + M-c: a DELIBERATELY detached timeout handoff
  // ("timeout") or a genuinely indeterminate outcome ("unknown", e.g. the
  // supervisor died before writing a receipt) both render neutrally — never a
  // fabricated ✓/exit 0 AND never a fabricated ✗ failure. The two are still
  // distinguished so the UI never claims a receipt "appears when it exits" for
  // a case where that might already be false. M-a: a `detached` handle is only
  // attached when there is an actual pid/job to disclose — never blank
  // placeholder path lines when no handle exists.
  if (r.exitCode === null && (outcome === "timeout" || outcome === "unknown")) {
    const job = r.backgroundJob;
    const hasHandle = !!job || typeof r.pid === "number";
    return {
      kind, commands: [cmd], ok: false, exitCode: null, outcome: outcome as any,
      outLines: outArr.length, preview: outArr.slice(-8), timedOut: foregroundTimedOut(r),
      ...(hasHandle ? {
        detached: {
          ...(typeof r.pid === "number" ? { pid: r.pid } : {}),
          jobId: String(job?.id ?? ""), jobDir: String(job?.dir ?? ""), receipt: String(job?.receipt ?? ""),
        },
      } : {}),
    };
  }
  // I-3: the command's outcome IS VERIFIABLY KNOWN (exited/signal/spawn-error/
  // aborted) but its directory was retained because its process group could
  // not be proven empty. Distinct from the branch above: `exitCode` may
  // legitimately still be `null` here (signal death, spawn error) — that must
  // never be coerced through `Number(null ?? 0)` into a fabricated `0`.
  if (r.retained === true) {
    const job = r.backgroundJob ?? {};
    const rawExit = r.exitCode;
    // m-3: an ABSENT exitCode field (distinct from an explicit `null`) is an
    // executor-unreachable shape today, but must still never be coerced into a
    // fabricated `0` — the same self-contradiction M-b already removed from
    // the empty-batch case. `null` here (not `0`) keeps this branch's own
    // "never fabricate 0" contract even for a shape no current caller emits.
    return {
      kind, commands: [cmd], ok: rawExit === 0 && !isExecError(r), exitCode: rawExit === undefined ? null : rawExit,
      outLines: outArr.length, preview: outArr.slice(-8), timedOut: foregroundTimedOut(r),
      outcome: outcome as any,
      ...(typeof r.signal === "string" ? { signal: r.signal } : {}),
      retained: {
        jobDir: String(job.dir ?? ""),
        reason: typeof r.retainedReason === "string" ? r.retainedReason : undefined,
        receipt: typeof job.receipt === "string" ? job.receipt : undefined,
      },
    };
  }
  // C-1: a KNOWN outcome that legitimately carries a `null` exitCode (a signal
  // death or spawn error whose process group WAS provably empty, so nothing
  // was retained and no handle survives) must still render as a visible, real
  // failure — never coerced to a fabricated `0`, and never the neutral
  // "unknown"/"timeout" wording used above (the outcome here IS known).
  if (r.exitCode === null) {
    return {
      kind, commands: [cmd], ok: false, exitCode: null, outcome: outcome as any,
      outLines: outArr.length, preview: outArr.slice(-8), timedOut: foregroundTimedOut(r),
      ...(typeof r.signal === "string" ? { signal: r.signal } : {}),
    };
  }
  // M1 (background-fix-review): `r.exitCode` is `number | null` repo-wide now —
  // the `null` case is fully handled above, so anything reaching here is either a
  // real number or a genuinely ABSENT field (a shape that never carries exitCode
  // at all), which defaults to 0.
  const rawExit = r.exitCode;
  const exitCode = Number(rawExit ?? 0);
  return { kind, commands: [cmd], ok: exitCode === 0 && !isExecError({ ...r, exitCode }), exitCode, outLines: outArr.length, preview: outArr.slice(-8), timedOut: foregroundTimedOut(r) };
}

/** Map the indexContent result → IndexDetails for renderIndexResult (index action only). */
function toIndexDetails(args: any, details: any): IndexDetails {
  const r = details ?? {};
  const target = args?.path ? String(args.path) : "content";
  const chunks = Number(r.chunkCount ?? 0);
  return { kind: "index", source: String(r.source ?? args?.source ?? "untitled"), targets: [target], chunks, embedded: chunks };
}

/** Map the runFetch result → IndexDetails (kind:"fetch") for renderIndexResult. */
function toFetchDetails(_args: any, details: any): IndexDetails {
  const sources: string[] = Array.isArray(details?.sources) ? details.sources.map(String) : [];
  const urls: string[] = Array.isArray(details?.urls) ? details.urls.map(String) : [];
  const source = sources.length === 1 ? sources[0] : `${details?.count ?? sources.length} source(s)`;
  const chunks = Number(details?.chunks ?? 0);
  return { kind: "fetch", source, targets: sources, chunks, embedded: Number(details?.embedded ?? chunks), urls };
}

/** Map the intercom message args+result → MessageDetails for renderMessageResult. */
function toMessageDetails(args: any, details: any, sessionTargetName?: SessionTargetName, diagnostic = details?.error): MessageDetails {
  const kind = String(args?.kind ?? "");
  const verb: MessageDetails["verb"] = kind === "ask" ? "ask" : kind === "reply" ? "reply" : kind === "broadcast" ? "broadcast" : "send";
  const delivery = ["child-accepted", "broker-accepted", "queued", "unavailable", "delivered", "accepted but not confirmed", "no reply yet, delivery unknown", "refused"].includes(details?.delivery)
    ? details.delivery : typeof details?.error === "string" && !details?.queued ? "unavailable" : undefined;
  const to = typeof args?.to === "string" ? args.to.trim() || undefined : undefined;
  const runId = details?.runId;
  const targetName = cleanTargetLabel(details?.runName) ?? (runId ? undefined
    : cleanTargetLabel(details?.sessionName) ?? (to ? sessionTargetName?.(to) : undefined));
  let error = typeof diagnostic === "string" ? diagnostic : undefined;
  if (error && typeof runId === "string" && runId && typeof targetName === "string") {
    error = error.replaceAll(`Subagent ${runId}`, () => targetName)
      .replaceAll(`child ${runId}`, () => targetName)
      .replaceAll(runId, () => targetName)
      .replace(/^This run is owned by session [^;]+;/u, "This run is owned by another session;");
  }
  return {
    verb, to: cleanTargetLabel(to), from: details?.from, targetName, kind: kind || undefined,
    body: nonblankLines(String(args?.message ?? "")).join("\n"), delivered: details?.delivered === true,
    delivery, transformed: details?.transformed === true, recipientAcknowledged: details?.recipientAcknowledged, error,
  };
}

function renderSpiderResultBody(
  result: any,
  options: any,
  theme: any,
  context: any,
): Component {
  const t = { ...mkTheme(theme, context?.iconStyle, cardBackground(context)), modelName: context?.modelName };
  const expanded = options?.expanded === true;
  const isPartial = (options as { isPartial?: boolean } | undefined)?.isPartial === true;
  const action = String(context?.args?.action ?? "");
  const sub = String(context?.args?.sub ?? context?.args?.command ?? "");
  const details = result?.details;
  if (action === "ledger") {
    const ledger = renderLedgerResult(result ?? {}, context?.args?.op, context?.isError === true || result?.isError === true, expanded, t);
    if (ledger) return ledger;
  }
  const copyTransfer = action === "exec" ? execCopyTransfer(context?.args) : undefined;
  const copyState = copyTransfer
    ? isPartial ? "partial" : context?.isError === true ? "failed" : "settled"
    : undefined;
  // Pi passes {content, details} here, with isError on context, not result.
  // Thrown errors have bare details. Rich results may also set context.isError
  // (exec exit != 0, doctor issues, etc.) and must retain their action cards.
  const bareDetails = details == null || (typeof details === "object"
    && [Object.prototype, null].includes(Object.getPrototypeOf(details))
    && Reflect.ownKeys(details).length === 0);
  const rememberReceipt = action === "remember" || (action === "control" && context?.args?.command === "memory" && sub === "approve");
  const messageNote = action === "message" && details?.delivery !== "unavailable"
    && (details?.queued === true || ["child-accepted", "queued", "broker-accepted", "delivered", "accepted but not confirmed", "no reply yet, delivery unknown"].includes(details?.delivery));
  if ((action === "status" && (context?.isError === true || result?.isError === true))
    || (context?.isError === true && (bareDetails || copyState === "failed"))
    || (details?.error != null && !messageNote) || (rememberReceipt && !details?.status)) {
    const content = Array.isArray(result?.content)
      ? result.content.filter((block: any) => block?.type === "text" && typeof block.text === "string")
        .map((block: any) => block.text).join("\n").trim()
      : "";
    const error = details?.error;
    const message = (error instanceof Error ? error.message : error != null ? String(error) : "").trim()
      || content || (typeof details?.message === "string" ? details.message : "")
      || "Call failed (no error message)";
    const th = adaptTheme(t);
    if (action === "message" && ["queued", "broker-accepted", "unavailable", "refused"].includes(details?.delivery)) {
      const d = toMessageDetails(context?.args, details, context?.sessionTargetName, terminalOutput(message));
      return { render: (width: number) => renderMessageResult(d, { theme: th, width, expanded }), invalidate() {} };
    }
    const displayMessage = action === "status" ? cleanStatusText(message) : terminalOutput(action === "todo"
      ? message.replace(/\bsession "[0-9a-f]{8}(?:(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?"/giu, "the selected session")
      : message);
    return { render: (width: number) => renderErrorResult(displayMessage, { theme: th, width, expanded }), invalidate() {} };
  }

  switch (action) {
    case "context":
      return renderContextCard(details, expanded, {
        fg: t.fg,
        orange: text => {
          try { return theme.style(text, { fg: mixColors(theme.colors.warning, theme.colors.error, 0.5, "srgb") }); }
          catch { return t.fg("warning", text); }
        },
      });
    case "ask":
    case "status":
      return renderDecisionResult(action, context?.args?.op, details, result?.content, expanded, t);
    case "run": {
      const args = context?.args;
      const chain = !Array.isArray(args?.pipeline) && Array.isArray(args?.chain) && args.chain.length > 0
        && (!Array.isArray(details?.runs) || details.runs.length <= args.chain.length) ? { total: args.chain.length } : undefined;
      return renderRun(t, details, expanded, context?.formatRunCost, true, chain);
    }
    case "exec":
    case "exec_file":
    case "batch": {
      // A partial update carries text in `content` and no `details`. Detect that and render
      // the running state; otherwise render the finished result.
      const partialText = isPartial
        ? (Array.isArray((result as any)?.content)
            ? (result as any).content.map((c: any) => String(c?.text ?? "")).join("")
            : "")
        : undefined;
      const restored = isPartial ? { details, valid: true } : restoreExecDetails(details, result?.content);
      if (!restored.valid) return textComponent(result, expanded, true);
      // A control string can span lines, so filter each complete stream before splitting.
      const cleanEntry = (entry: any) => entry && typeof entry === "object" ? {
        ...entry,
        ...(typeof entry.stdout === "string" ? { stdout: terminalOutput(entry.stdout) } : {}),
        ...(typeof entry.stderr === "string" ? { stderr: terminalOutput(entry.stderr) } : {}),
      } : entry;
      const cleanDetails = Array.isArray(restored.details) ? restored.details.map(cleanEntry) : cleanEntry(restored.details);
      if (copyState === "settled" && copyTransfer && !verifiedCopyTransfer(copyTransfer, cleanDetails)) {
        return textComponent(result, expanded, true);
      }
      const d = toExecDetails(action, context?.args, cleanDetails, partialText === undefined ? undefined : terminalOutput(partialText));
      // Pi times the whole tool call, including remote transfer and collection.
      // A job notice instead times the payload using its remote receipt.
      // A handoff or uncertain outcome isn't a completed command duration.
      if (!isPartial && action !== "batch" && !d.detached
        && (!context?.args?.copy || d.transfer?.verified === true)
        && !["timeout", "unknown", "aborted"].includes(cleanDetails?.outcome)
        && (d.transfer?.verified === true || typeof cleanDetails?.exitCode === "number" || isKnownFailureOutcome(cleanDetails?.outcome))) {
        d.ms = context?.durationMs;
      }
      if (expanded && !isPartial && !d.transfer) d.expandedOutput = expandedExecTail(action, cleanDetails);
      const th = adaptTheme(t);
      return { render: (w: number) => renderExecResult(d, { theme: th, width: w, expanded }), invalidate() {} };
    }
    case "index": {
      const d = toIndexDetails(context?.args, details);
      const th = adaptTheme(t);
      return { render: (w: number) => renderIndexResult(d, { theme: th, width: w, expanded }), invalidate() {} };
    }
    case "fetch": {
      const d = toFetchDetails(context?.args, details);
      const th = adaptTheme(t);
      return { render: (w: number) => renderIndexResult(d, { theme: th, width: w, expanded }), invalidate() {} };
    }
    case "message": {
      const d = toMessageDetails(context?.args, details, context?.sessionTargetName);
      const th = adaptTheme(t);
      return { render: (w: number) => renderMessageResult(d, { theme: th, width: w, expanded }), invalidate() {} };
    }
    case "kill": {
      const th = adaptTheme(t);
      return { render: (w: number) => renderKillResult(details as KillDetails, { theme: th, width: w, expanded }), invalidate() {} };
    }
    case "remember": {
      const body = wrapBespoke(renderRememberResult(details as StageResult, expanded, adaptTheme(t)));
      return { render: (width: number) => fitResultLines([...body.render(width).filter(line => stripTerminalSequences(line).trim()), ...thinkingNoticeLines(t, details, width, expanded)], width, expanded, CARD_TEXT_COLUMN), invalidate: () => body.invalidate?.() };
    }
    case "recall": return wrapBespoke(renderRecallResult((details as MemoryRecord[]).map(record => ({ ...record, content: nonblankLines(record.content).join(expanded ? "\n" : " ") })), expanded, adaptTheme(t)));
    case "search": return renderSearch(t, details, expanded, context?.args?.query, result, context?.isError === true || result?.isError === true);
    case "skill": {
      const op = String(context?.args?.op ?? "list");
      if (op === "list") return plainBody(renderSkillList(Array.isArray(details) ? details : []), expanded);
      if (op === "distill") return plainBody(renderDistill(String(details?.prompt ?? "")), expanded);
      if (op === "view") return skillViewBody(details, expanded, result?.content);
      const text = renderSkillView((details?.row ?? details ?? undefined) as SkillRow | undefined);
      return plainBody(text.split("\n").filter(line => line.trim()).join("\n"), expanded);
    }
    case "notify": {
      if (details?.ok !== true) return textComponent(result, expanded);
      const publication = details.presentation === "panel-feed" ? " · panel feed" : "";
      return { render: w => fitResultLines([`${cardMarker(statusIcon(adaptTheme(t), "ok"))}Notification stored${publication}`], w, expanded, CARD_TEXT_COLUMN), invalidate() {} };
    }
    case "import": return wrapBespoke(renderImportResult(details as any, expanded));
    case "control":
      if (sub === "pending") return wrapBespoke(renderPending((details as MemoryRecord[]).map(record => ({ ...record, content: nonblankLines(record.content).join(expanded ? "\n" : " ") })), expanded, adaptTheme(t)));
      if (sub === "doctor") return renderDoctor(t, details, expanded);
      if (sub === "stats") return renderControlStats(t, details, expanded);
      if (sub === "models") return renderControlModels(t, details, expanded);
      if (sub === "config") return renderControlConfig(t, details, expanded);
      if (sub === "insights") return renderControlInsights(t, details, expanded);
      if (sub === "migrate") {
        const th = adaptTheme(t);
        return { render: (w: number) => renderMigrateResult(details as MigrateDetails, { theme: th, width: w, expanded }), invalidate() {} };
      }
      if (sub === "bind" || sub === "unbind") {
        const th = adaptTheme(t);
        return { render: (w: number) => renderBindResult(details as BindDetails, { theme: th, width: w, expanded }), invalidate() {} };
      }
      if (context?.args?.command === "memory" && sub === "status") return renderControlMemory(t, details, expanded);
      if (context?.args?.command === "memory" && sub === "forget") {
        const archived = details?.ok === true && details?.removed?.status === "archived";
        const status = archived ? `archived memory${details.scope ? ` · ${details.scope}` : ""}` : "memory was not archived";
        const glyph = statusIcon(adaptTheme(t), archived ? "ok" : "fail");
        return { render: w => fitResultLines([`${cardMarker(glyph)}${status}`], w, expanded, CARD_TEXT_COLUMN), invalidate() {} };
      }
      if (context?.args?.command === "memory" && sub === "approve") {
        const receipt = details as StageResult & { scope?: string };
        return wrapBespoke(renderRememberResult({ ...receipt, scope: receipt.scope ?? (context.args.scope === "global" ? "global" : "repo") }, expanded, adaptTheme(t)));
      }
      if (context?.args?.command === "memory" && sub === "reject") return {
        render: w => fitResultLines([`${cardMarker(statusIcon(adaptTheme(t), "ok"))}Rejected pending memory`], w, expanded, CARD_TEXT_COLUMN), invalidate() {},
      };
      if (sub === "upstream-watch") return renderUpstreamWatch(t, details, expanded);
      if (context?.args?.command === "skill" && sub === "curate") return plainBody(renderCurateResult(details), expanded);
      return textComponent(result, expanded);
    default:
      return textComponent(result, expanded);
  }
}

function isExecAction(action: string): action is ExecKind {
  return action === "exec" || action === "exec_file" || action === "batch";
}

function execCallCommands(action: ExecKind, args: any): string[] {
  if (action === "exec" && execCopyTransfer(args)) return [];
  if (action === "exec_file") return [String(args?.path ?? "file")];
  if (action === "batch") return Array.isArray(args?.commands)
    ? args.commands.map((command: any) => String(command?.label ?? command?.code ?? command?.language ?? "cmd")) : [];
  return [String(args?.code ?? "")];
}

function separateExecResult(commands: readonly string[], rows: string[], transfer = false): string[] {
  return transfer || commands.some(command => command.trim()) ? ["", ...rows] : rows;
}

export function toolCardBarColor(name: unknown, args: unknown, result: unknown, partial: unknown): "dim" | "success" | "error" | "warning" {
  const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  const action = field(args, "action");
  if (name !== "bash" && (name !== "spider" || !["exec", "exec_file", "batch", "run"].includes(String(action)))) return "dim";
  const details = field(result, "details");
  if (partial === true) return "dim";
  const transfer = name === "spider" && action === "exec" ? execCopyTransfer(args) : undefined;
  if (transfer) {
    if (field(result, "isError") === true || field(details, "error") != null) return "error";
    return verifiedCopyTransfer(transfer, details) ? "success" : "dim";
  }
  if (name === "spider" && action === "run") {
    const listed = field(details, "runs");
    const single = field(details, "run");
    const runs = Array.isArray(listed) ? listed : single ? [single] : [];
    const statuses = runs.map(run => field(run, "status"));
    if (statuses.some(status => status === "failed" || status === "error")) return "error";
    const chain = field(args, "chain");
    if (!Array.isArray(field(args, "pipeline")) && Array.isArray(chain) && chain.length > 0
      && runs.length <= chain.length && statuses.some(status => status === "cancelled")) return "warning";
    if (statuses.some(status => status === "cancelled" || status === "killed")) return "dim";
    if (field(result, "isError") === true) return "error";
    const tasks = field(args, "tasks");
    const requested = [tasks, field(args, "chain"), field(args, "pipeline")].find(Array.isArray) as unknown[] | undefined;
    const count = requested === tasks ? requested?.reduce<number>((total, task) => {
      const n = field(task, "count");
      return total + (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 1);
    }, 0) : requested?.length;
    return runs.length > 0 && (count === undefined || runs.length >= count) && statuses.every(status => status === "done") ? "success" : "dim";
  }
  if (field(result, "isError") === true) return "error";
  if (name === "bash") return result ? "success" : "dim";
  const entries = action === "batch" ? (Array.isArray(details) ? details : []) : [details];
  const failed = entries.some(entry => {
    const exit = field(entry, "exitCode");
    const outcome = field(entry, "outcome");
    return (typeof exit === "number" && exit !== 0) || isKnownFailureOutcome(typeof outcome === "string" ? outcome : undefined)
      || foregroundTimedOut({ timedOut: field(entry, "timedOut") === true, backgrounded: field(entry, "backgrounded") === true, outcome: typeof outcome === "string" ? outcome : undefined });
  });
  if (failed) return "error";
  const commands = field(args, "commands");
  const complete = action !== "batch" || !Array.isArray(commands) || entries.length >= commands.length;
  return complete && entries.length > 0 && entries.every(entry => field(entry, "exitCode") === 0) ? "success" : "dim";
}

const TITLE_BAR_COLOR = Symbol("spider-title-bar-color");

/** The tool and command messages share the same render-time width boundary. */
export function renderSpiderResult(result: any, options: any, theme: any, context: any): Component {
  if (context?.state && typeof context.state === "object") {
    const resultForColor = context?.isError === true ? { ...(result ?? {}), isError: true } : result;
    context.state[TITLE_BAR_COLOR] = toolCardBarColor("spider", context.args, resultForColor, options?.isPartial);
  }
  const runs: RunLike[] = context?.args?.action === "run"
    ? Array.isArray(result?.details?.runs) ? result.details.runs : result?.details?.run ? [result.details.run] : []
    : [];
  const liveCosts = runs.flatMap(r => ["done", "failed", "cancelled"].includes(r.status ?? "running")
    && ((r.token_count ?? 0) > 0 || (r.compactionCount ?? 0) > 0) && r.costText == null && r.usageCosts ? [r.usageCosts] : []);
  // Completed run costs use the footer's live calibration, not just stored result details.
  const contentKey = (liveCosts.length && typeof context?.formatRunCost === "function") || (runs.length && typeof context?.modelName === "function")
    ? () => JSON.stringify([liveCosts.map(costs => context.formatRunCost?.(costs)), runs.map(run => run.model ? context.modelName?.(run.model) : undefined)]) : undefined;
  let body: Component | undefined;
  return cachedLines(width => {
    body ??= renderSpiderResultBody(result, options, theme, context);
    const action = String(context?.args?.action ?? "");
    const rows = body.render(width);
    const lines = isExecAction(action)
      ? separateExecResult(execCallCommands(action, context.args), rows, execCopyTransfer(context?.args) !== undefined)
      : fitResultLines(rows, width, options?.expanded === true, CARD_TEXT_COLUMN);
    return restoreCardBackground(lines, theme, cardBackground(context));
  }, () => {
    body?.invalidate?.();
    // Some bodies prepare styled strings when created. Rebuild them for the active theme.
    body = undefined;
  }, contentKey);
}

/** Render the action title. Agent roles are italic; names and subcommands are plain. */
export function renderSpiderCall(args: any, theme: any, context: any, barColor?: "dim" | "success" | "error" | "warning"): Component {
  // Pi builds the call component before passing the result to renderSpiderResult.
  const titleColor = () => theme?.colors && typeof theme.style === "function"
    ? barColor ?? (context?.state ? context.state[TITLE_BAR_COLOR] ?? "dim" : undefined)
    : undefined;
  return cachedLines((w: number) => {
    const t = mkTheme(theme, context?.iconStyle);
    const action = String(args?.action ?? "");
    const transfer = action === "exec" ? execCopyTransfer(args) : undefined;
    const transferLabel = transfer?.direction === "to" ? "upload" : "download";
    const color = titleColor();
    const label = transfer ? transferLabel : context?.titleLabel ?? (action || "run");
    const { title: verb, pill } = renderCardTitle(theme, "spider", label, t.iconStyle, {
      action: transfer ? transferLabel : context?.titleTool ?? (action || "run"), color, background: cardBackground(context),
    });
    const subjectLine = (subject: string) => " " + t.fg("toolTitle", pill ? subject : `· ${subject}`);
    let suffix = verb;
    if (transfer) {
      suffix += subjectLine(`${transfer.direction === "to" ? "to" : "from"} ${terminalOutput(transfer.machine, false).replace(/[\t\r\n]+/g, " ")}`);
    } else if (action === "run") {
      const mode = Array.isArray(args?.pipeline) ? "pipeline"
        : Array.isArray(args?.chain) ? "chain"
        : Array.isArray(args?.tasks) ? "parallel" : "single";
      const n = mode === "pipeline" ? args.pipeline.length : mode === "chain" ? args.chain.length
        : mode === "parallel" ? args.tasks.length : 1;
      if (mode !== "single") suffix += subjectLine(mode === "chain" ? `chain · ${n} step${n === 1 ? "" : "s"}` : `${mode} · ${n} started`);
    } else if (isExecAction(action) && typeof args?.on === "string") {
      // The command goes below the title; remote calls also name their destination.
      suffix += subjectLine(`on ${args.on}`);
    } else if (action === "ledger") {
      const ops = ["list", "view", "history", "steps", "evidence", "field",
        "add", "update", "record", "block", "pause", "resume", "reopen", "deliver", "abandon"];
      if (ops.includes(args?.op)) {
        const parts = [args.op];
        if (args.op !== "add" && typeof args.id === "string" &&
            /^(?:L[1-9]\d{0,19}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/iu.test(args.id)) parts.push(args.id);
        if (args.op === "field" && ["goal", "doneWhen", "next", "checkpoint", "reason", "waitingFor", "resumeWhen", "outcome", "warning",
          "decision", "evidence", "result", "stepFacts", "requiredResult", "label", "destination", "kind", "state", "dependencyOwner", "requiredOutcome"].includes(args.field)) parts.push(args.field);
        if (args.op === "list" && ["active", "all", "next", "ongoing", "blocked", "paused", "delivered", "abandoned"].includes(args.state)) parts.push(args.state);
        suffix += subjectLine(parts.join(" · "));
      }
    } else if (action === "skill" && args?.op === "view" && typeof args?.name === "string" && args.name) {
      suffix += subjectLine(terminalOutput(args.name, false).replace(/\s+/gu, " ").trim());
    } else if (action === "status") {
      if (["set", "view", "history", "refresh", "pr", "preferences"].includes(args?.op)) {
        const version = args.op === "view" && Number.isSafeInteger(args.version) && args.version > 0 ? ` · v${args.version}` : "";
        suffix += subjectLine(args.op + version);
      }
    } else if (action === "ask" && ["post", "update", "withdraw", "list", "set", "view", "pr"].includes(args?.op)) {
      suffix += subjectLine(args.op);
    } else if (args?.sub || args?.command) {
      const subject = action === "control" && args.command === "memory" && args.sub ? `memory · ${args.sub}` : args.sub ?? args.command;
      suffix += subjectLine(subject);
    }
    if (action !== "ledger" && action !== "status" && context?.titleDetails?.length) {
      for (const detail of context.titleDetails as { text: string; agent: boolean }[]) {
        suffix += t.fg("toolTitle", cardTitleSeparator(pill && suffix === verb)) + (detail.agent ? t.italic(renderRoleAccent(adaptTheme(t), detail.text, detail.text)) : t.fg("toolTitle", detail.text));
      }
    }
    const line = ` ${suffix}`;

    // The call is visible before a result exists. Keep the commands here in both modes.
    const lines = isExecAction(action)
      ? renderExecCall({ kind: action, commands: execCallCommands(action, args), ...(transfer ? { transfer } : {}) },
        { theme: adaptTheme(t), width: w, expanded: context?.expanded === true }, line)
      : [clip(line, w)];
    return restoreCardBackground(lines, theme, cardBackground(context));
  }, undefined, titleColor);
}

interface NotificationOptions { expanded?: boolean; outputPad?: number }

/** Adapt the notice to the exec card. Neither capture nor log I/O belongs in a renderer. */
export function renderJobDone(message: { details?: unknown; content?: unknown }, options: NotificationOptions, theme: Theme, iconStyle?: IconStyle): PiComponent {
  const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
  const text = (value: unknown) => typeof value === "string" ? terminalOutput(value, false) : "";
  const inline = (value: unknown) => text(value).replace(/[\t\n]/g, " ");
  const number = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const d = record(message.details);
  const card = record(d.card);
  const machine = inline(d.machine), command = inline(d.commandPreview).slice(0, 180);
  const jobId = inline(d.jobId), address = inline(d.address), local = inline(d.localDirectory), remote = inline(d.remoteDirectory);
  const exitCode = number(d.exitCode) ?? null;
  const signal = number(d.signal);
  const outcome = d.reason === "cancelled" ? "cancelled" : d.reason === "signal" || signal !== undefined ? "signal"
    : d.reason === "release-timeout" ? "release-timeout" : d.reason === "spawn-error" ? "spawn-error" : undefined;
  const isError = outcome !== undefined || (exitCode !== null && exitCode !== 0);
  const ok = exitCode === 0 && !isError;
  const args = { action: "exec", code: command, on: machine || undefined };
  const barColor = toolCardBarColor("spider", args, { details: { exitCode }, isError }, false);
  const expanded = options.expanded === true;
  const background = cardBackground({ isError, isPartial: !ok && !isError });
  const context = { cardBackground: background, expanded, iconStyle, titleLabel: "job" };
  const t = mkTheme(theme, iconStyle);
  const box = createHalfBox(options.outputPad ?? 1, line => t.bg(background, line), glyph => t.fg(barColor, glyph), true);
  box.addChild(flushLeft(renderSpiderCall(args, theme, context, barColor)));

  const hasStreams = typeof card.stdout === "string" && typeof card.stderr === "string";
  const content = Array.isArray(message.content)
    ? message.content.map(block => record(block)).filter(block => block.type === "text").map(block => text(block.text)).join("\n")
    : text(message.content);
  const fallback = content.split("\n");
  // Old notices carry the summary between a known envelope and footer. Only
  // strip rows we can reconstruct from details; otherwise show the old text.
  if (jobId && fallback[0]?.startsWith(`Job ${jobId} `)) fallback.shift();
  if (local && remote && fallback.at(-1) === `Logs: ${local}; remote receipt: ${remote}/receipt.json`) fallback.pop();
  const stdout = hasStreams ? text(card.stdout) : fallback.join("\n");
  const stderr = hasStreams ? text(card.stderr) : "";
  const preview = nonblankLines(stdout);
  // These are monitor/collector notes before the stream labels, not output lines.
  const notes: string[] = [];
  if (hasStreams) for (const line of fallback) {
    if (line === "Cancelled because caller crashed." || /^Exit \d+ \(SIG[A-Z0-9]+ convention\)\.$/u.test(line)) notes.push(line);
    else break;
  }
  const details: ExecDetails = {
    kind: "exec", commands: execCallCommands("exec", args), ok, exitCode, outcome,
    signal: signal === undefined ? undefined : String(signal),
    outLines: hasStreams && d.complete === true ? count(card.lineCount) : undefined, ms: count(card.elapsedMs), preview,
    ...(expanded ? { expandedOutput: expandedExecTail("exec", { stdout, stderr }) } : {}),
  };
  box.addChild(flushLeft({
    render: width => {
      const rows = renderExecResult(details, { theme: adaptTheme(t), width, expanded });
      rows.push(...fitResultLines(notes.map(note => cardDetailIndent() + t.fg("muted", note)), width, expanded, CARD_TEXT_COLUMN));
      if (expanded) {
        const disclosure = hasStreams ? "Output excerpt; see logs for more" : fallback.some(Boolean) ? "Output may be incomplete; see logs" : "";
        if (disclosure) rows.push(...fitResultLines([cardDetailIndent() + t.fg("muted", disclosure)], width, true, CARD_TEXT_COLUMN));
        const metadata = [jobId && `job: ${jobId}`, address && `address: ${address}`, local && `logs: ${local}`,
          remote && `remote receipt: ${remote}/receipt.json`].filter(Boolean);
        rows.push(...fitResultLines(metadata.map(line => cardDetailIndent() + t.fg("muted", line)), width, true, CARD_TEXT_COLUMN));
      }
      return restoreCardBackground(separateExecResult(details.commands, rows), theme, background);
    },
    invalidate() {},
  }));
  return cachedLines(width => box.render(width).slice(), () => box.invalidate());
}

function runTitleDetails(name: unknown, agent: unknown): { text: string; agent: boolean }[] {
  const role = typeof agent === "string" && agent ? agent : undefined;
  const label = typeof name === "string" && name ? name : undefined;
  const details = [
    ...(label && label !== role ? [{ text: label, agent: false }] : []),
    ...(role ? [{ text: role, agent: true }] : []),
  ];
  return details.length ? details : [{ text: "subagent", agent: false }];
}

export function renderSubagentDone(message: any, options: NotificationOptions, theme: any, iconStyle?: IconStyle, modelName?: T["modelName"]): PiComponent {
  const d = message?.details ?? {};
  // C-LOW: a malformed completion event without status is not proof of `done`.
  const status = String(d.status ?? "unknown");
  const info = d.chain;
  const knownChain = info && ["running", "complete", "stopped"].includes(info.outcome)
    && Number.isSafeInteger(info.step) && Number.isSafeInteger(info.total)
    && info.step > 0 && info.step <= info.total
    && (info.outcome !== "running" || info.step < info.total)
    && (info.outcome !== "complete" || info.step === info.total);
  const stopped = info?.outcome === "stopped";
  const cancelledChain = knownChain && status === "cancelled";
  const background = cancelledChain ? "toolPendingBg" : status === "failed" || stopped ? "toolErrorBg" : status === "done" ? "toolSuccessBg" : "toolPendingBg";
  const expanded = options?.expanded === true;
  const t = { ...mkTheme(theme, iconStyle, background), modelName };
  const run: RunLike = { name: d.name, agent: d.agent, model: d.model, thinking: d.thinking, status, result: d.output, token_count: d.tokenCount, cost: d.cost, costText: d.costText, compactionCount: d.compactionCount };
  const detail = renderRun(t, { run }, expanded, undefined, true,
    knownChain ? { step: info.step, total: info.total, compactOutput: true, ...(stopped && !cancelledChain ? { color: "error" as const } : {}) } : undefined);
  const barColor = cancelledChain ? "warning" : status === "failed" || status === "error" || stopped ? "error"
    : status === "done" && (!info || info.outcome === "complete" || (knownChain && info.outcome === "running")) ? "success" : "dim";
  const next = knownChain && info.outcome === "running" && status === "done" && info.step < info.total
    && Array.isArray(info.notStarted) && typeof info.notStarted[0] === "string"
    ? terminalOutput(info.notStarted[0], false).replace(/[\t\r\n]+/g, " ").trim() : "";
  const box = createHalfBox(options.outputPad ?? 1, text => t.bg(background, text), glyph => t.fg(barColor, glyph), true);
  box.addChild(flushLeft(renderSpiderCall({ action: "run" }, theme, {
    cardBackground: background, iconStyle,
    ...(knownChain ? { titleDetails: [{ text: `step ${info.step} of ${info.total}`, agent: false }] } : {}),
  }, barColor)));
  box.addChild(flushLeft({
    render: (width: number) => {
      const lines = detail.render(width);
      if (next) {
        lines.push("");
        const marker = chainMarker(t, info.step + 1, info.total, "dim");
        lines.push(...cardRow(marker, `${t.fg("muted", "Next:")} ${t.bold(next)}`, width, expanded, visibleWidth(marker)));
      }
      if (d.chain?.outcome === "complete" || d.chain?.outcome === "stopped") {
        const headline = d.chain.outcome === "complete" ? "chain complete"
          : `chain stopped at step ${d.chain.step} of ${d.chain.total}: ${d.chain.cause}`;
        const indent = knownChain ? chainNameIndent(t, info.total) : cardDetailIndent();
        lines.push(...cardRow(indent, t.fg("toolTitle", headline), width, expanded, visibleWidth(indent)));
      }
      return restoreCardBackground(lines, theme, background);
    },
    invalidate: () => detail.invalidate?.(),
  }, true));
  return cachedLines(width => box.render(width).slice(), () => box.invalidate(),
    modelName && run.model ? () => modelName(run.model!) : undefined);
}

/** Transcript renderer for the `spider.command` message a slash command emits. Renders the
 *  Same title and body as a tool call, with the slash prefix. Normalize the dispatch
 *  result via toToolResult so both control result shapes populate result.details.
 *  Ctrl+O (options.expanded) expands. */
export function renderCommandOutput(message: any, options: NotificationOptions, theme: any, iconStyle?: IconStyle, modelName?: T["modelName"], sessionTargetName?: SessionTargetName): PiComponent {
  const d = message?.details;
  const args = d?.args ?? { action: "command" };
  const result = d?.result ?? {};
  const expanded = options?.expanded === true;
  const normalized = toToolResult(result);
  const details = normalized.details as { warning?: string; delivery?: string; recipientAcknowledged?: boolean } | undefined;
  const pendingMessage = args.action === "message" && (
    ["queued", "child-accepted", "accepted but not confirmed", "no reply yet, delivery unknown"].includes(details?.delivery ?? "")
    || details?.delivery === "broker-accepted" && details.recipientAcknowledged !== true
  );
  const context = { args, expanded, isError: normalized.isError, isPartial: !normalized.isError && (Boolean(details?.warning) || pendingMessage), iconStyle, modelName, sessionTargetName, titleTool: "command" };
  const background = cardBackground(context);
  const box = createHalfBox(options.outputPad ?? 1, text => mkTheme(theme).bg(background, text), glyph => mkTheme(theme).fg("dim", glyph), true);
  const titleArgs = args.action ? args : { action: args.command ?? "command" };
  box.addChild(flushLeft(renderSpiderCall(titleArgs, theme, context, "dim")));
  if (d == null || (!args.action && typeof result.text === "string")) {
    const content = d == null ? message?.content : result.text;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n") : "";
    const lines = nonblankLines(text).map(line => cardDetailIndent() + line.trim());
    box.addChild(flushLeft({
      render: (width: number) => {
        const shown = expanded ? lines : lines.slice(0, 5);
        const remaining = lines.length - shown.length;
        return restoreCardBackground(fitResultLines([...shown, ...(remaining ? [`${cardDetailIndent()}… ${remaining} more line${remaining === 1 ? "" : "s"}`] : [])], width, expanded, CARD_TEXT_COLUMN), theme, background);
      },
      invalidate() {},
    }));
  } else {
    box.addChild(flushLeft(renderSpiderResult(normalized, { expanded }, theme, context), args.action === "run"));
  }
  const runDetails = normalized.details as { runs?: RunLike[]; run?: RunLike } | undefined;
  const runs: RunLike[] = args.action === "run" ? Array.isArray(runDetails?.runs) ? runDetails.runs
    : runDetails?.run ? [runDetails.run] : [] : [];
  return cachedLines(width => box.render(width).slice(), () => box.invalidate(),
    modelName && runs.length ? () => JSON.stringify(runs.map(run => run.model ? modelName(run.model) : undefined)) : undefined);
}

/** TUI-only receipt: proposed knowledge stays pending and never masquerades as completed user work. */
export function renderOrganismEntry(entry: unknown, options: NotificationOptions, theme: unknown, iconStyle?: IconStyle): Component {
  const report = (entry as { data?: DrainReport } | undefined)?.data;
  const state = report?.status ?? "unknown";
  const failed = state === "failed";
  const completed = state === "completed";
  const background = failed ? "toolErrorBg" : completed ? "toolSuccessBg" : "toolPendingBg";
  const box = createHalfBox(options.outputPad ?? 1, text => mkTheme(theme).bg(background, text), glyph => mkTheme(theme).fg("dim", glyph), true);
  box.addChild(flushLeft(renderSpiderCall({ action: "organism" }, theme, { cardBackground: background, iconStyle }, "dim")));
  box.addChild(flushLeft({
    render: (width: number) => {
      const t = mkTheme(theme);
      const marker = icon(iconStyle, failed ? "failure" : state === "partial" ? "warning" : completed ? "success" : "open");
      const color = failed ? "error" : state === "partial" ? "warning" : completed ? "success" : "muted";
      const lines = [`${cardMarker(t.fg(color, marker))}${state}`];
      const detail = (text: string) => `${cardDetailIndent()}${t.fg("toolOutput", text)}`;
      if (report) {
        lines[0] += t.fg("toolOutput", ` · ${report.memoryStaged} memories · ${report.skillsQueued === undefined && report.skillsStaged > 0 ? `${report.skillsStaged} skills staged` : `${report.skillsQueued ?? 0} skills queued`}`);
        if (report.skipReason) lines.push(detail(report.skipReason));
        const errors = options?.expanded ? report.errors : report.errors.slice(0, 1);
        for (const error of errors) lines.push(detail(`${error.phase}: ${error.message}`));
        if (options?.expanded) lines.push(detail(`${report.modelCalls} model calls · ${report.reason} · ${report.finishedAt - report.startedAt} ms`));
        if (report.memoryStaged + report.skillsStaged > 0) {
          lines.push(detail("Review: spider control memory sub=pending · spider skill op=list"));
        }
      }
      return restoreCardBackground(fitResultLines(lines, width, options?.expanded === true, CARD_TEXT_COLUMN), theme, background);
    },
    invalidate() {},
  }));
  return cachedLines(width => box.render(width).slice(), () => box.invalidate());
}

/** Transcript renderer for `spider.escalation`. The full summary is always visible. */
export function renderEscalationMessage(message: any, options: NotificationOptions, theme: any, iconStyle?: IconStyle): PiComponent {
  const d = message?.details ?? {};
  const severity = d.severity === "blocked" || d.severity === "question" ? d.severity : "warning";
  const escalationDetails: EscalationDetails = {
    severity, summary: typeof d.summary === "string" ? d.summary : "Escalation",
    waiting: d.waiting === true, runId: typeof d.runId === "string" ? d.runId : undefined,
  };
  const background = severity === "blocked" ? "toolErrorBg" : "toolPendingBg";
  const th = adaptTheme(mkTheme(theme, iconStyle));
  const barColor = severity === "blocked" ? "error" : "warning";
  const box = createHalfBox(options.outputPad ?? 1, text => th.bg(background, text), glyph => th.fg(barColor, glyph), true);
  box.addChild(flushLeft(renderSpiderCall({ action: "escalation" }, theme, {
    iconStyle, cardBackground: background, titleDetails: runTitleDetails(d.name, d.agent),
  }, barColor)));
  box.addChild(flushLeft({
    render: (w: number) => restoreCardBackground(renderEscalation(escalationDetails, { theme: th, width: w }), theme, background),
    invalidate() {},
  }));
  return cachedLines(width => box.render(width).slice(), () => box.invalidate());
}
