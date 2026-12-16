import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { renderProgressBar } from "../components/progress-bar.js";
import { cardTitleIcon, icon as uiIcon } from "../icons.js";
import { terminalOutput } from "./terminal-output.js";
import { CARD_TEXT_COLUMN, cardDetailIndent, cardMarker, fitResultLines, resultTrimmer, statusIcon } from "./types.js";
import type { ExecDetails, ExecTransferDetails, RenderCtx } from "./types.js";

const CALL_CAP = 2;

function lineCount(count: number): string {
  return `${count} line${count === 1 ? "" : "s"}`;
}

function formatElapsed(ms: number): string {
  const rounded = Math.round(ms);
  if (rounded < 1000) return `${rounded}ms`;
  if (Math.round(ms / 100) < 600) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes}B` : bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatTransferSize(bytes: number, fractionDigits?: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  const digits = fractionDigits ?? (value >= 100 ? 0 : 1);
  const shown = unit === 0 ? String(value) : String(Number(value.toFixed(digits)));
  return `${shown} ${units[unit]}`;
}

function formatTransferCounts(transferred: number, total: number): string {
  let current = formatTransferSize(transferred);
  let complete = formatTransferSize(total);
  if (transferred !== total && current === complete) {
    for (let digits = 1; digits <= 8 && current === complete; digits++) {
      current = formatTransferSize(transferred, digits);
      complete = formatTransferSize(total, digits);
    }
  }
  return `${current} / ${complete}`;
}

const inline = (value: string): string => terminalOutput(value, false).replace(/[\t\r\n]+/g, " ");

function transferCallRows(transfer: ExecTransferDetails, { theme, width, expanded = false }: RenderCtx): string[] {
  const indent = cardDetailIndent();
  const rows = ["", `${indent}${theme.fg("toolOutput", inline(transfer.sourceName))}`];
  if (expanded) {
    rows.push(`${indent}${theme.fg("muted", "from:")} ${theme.fg("toolOutput", inline(transfer.source))}`);
    rows.push(`${indent}${theme.fg("muted", "to:")} ${theme.fg("toolOutput", inline(transfer.destination))}`);
  }
  return fitResultLines(rows, width, expanded, CARD_TEXT_COLUMN);
}

function outputRows(details: ExecDetails, ctx: RenderCtx, collapsed: string[]): string[] {
  const { theme, width } = ctx;
  const indent = cardDetailIndent();
  const full = ctx.expanded ? details.expandedOutput : undefined;
  if (!full) return collapsed.map((p) => truncateToWidth(`${indent}${theme.fg("toolOutput", terminalOutput(p))}`, width, ""));
  const rows: string[] = [];
  if (full.hidden) rows.push(`${indent}${theme.fg("muted", `… ${full.hidden} earlier output line${full.hidden === 1 ? "" : "s"} hidden`)}`);
  let stream: "stdout" | "stderr" | undefined;
  for (const entry of full.rows) {
    if (entry.stream === "stderr" && stream !== "stderr") rows.push(indent + theme.fg("muted", "stderr:"));
    rows.push(indent + theme.fg("toolOutput", terminalOutput(entry.text)));
    stream = entry.stream;
  }
  if (full.partial) {
    const { line, shownBytes, totalBytes } = full.partial;
    rows.push(`${indent}${theme.fg("muted", `[Showing last ${formatSize(shownBytes)} of line ${line} (line is ${formatSize(totalBytes)})]`)}`);
  }
  return rows;
}

/** Render the command preview below the call title. The host can supply a styled title with a destination. */
export function renderExecCall(
  details: Pick<ExecDetails, "kind" | "commands" | "transfer">,
  { theme, width, expanded = false }: RenderCtx,
  title?: string,
): string[] {
  const verb = theme.fg("toolTitle", theme.bold(details.kind));
  const head = title ?? ` ${theme.fg("toolTitle", cardTitleIcon(theme.iconStyle, details.kind))} ${verb}`;
  if (details.transfer) return [
    truncateToWidth(head, width, "…"),
    ...transferCallRows(details.transfer, { theme, width, expanded }),
  ];
  const indent = cardDetailIndent();
  const prompt = details.kind === "exec_file" ? indent : cardMarker(theme.fg("dim", uiIcon(theme.iconStyle, "execPrompt")));
  const all = (details.commands ?? []).flatMap(command => {
    const lines = terminalOutput(command).split("\n");
    const first = lines.findIndex(line => line.trim());
    return lines.map((line, i) => line.trim() ? (i === first ? prompt : indent) + theme.fg("toolOutput", line) : "");
  });
  const preview = all.filter(Boolean);
  const body = expanded && preview.length ? all : preview.slice(0, CALL_CAP);
  const extra = preview.length - body.length;
  if (extra > 0) body.push(indent + theme.fg("dim", `… +${extra} more line${extra === 1 ? "" : "s"}`));
  return [truncateToWidth(head, width, "…"), ...fitResultLines(body, width, expanded, CARD_TEXT_COLUMN)];
}

function transferProgressRows(details: ExecDetails, ctx: RenderCtx): string[] {
  const { theme, width } = ctx;
  const expanded = ctx.expanded === true;
  const trim = resultTrimmer(expanded);
  const transfer = details.transfer!;
  const progress = transfer.progress;
  const prefix = cardMarker(statusIcon(theme, transfer.verified ? "ok" : "pending"));
  const rows: string[] = [];
  const addLine = (compact: string, meta: string, value?: number, max?: number, reserveEmpty = false) => {
    const available = Math.max(0, width - visibleWidth(prefix));
    const full = meta ? `${compact}  ${meta}` : compact;
    const canDrawBar = value !== undefined && max !== undefined;
    const barWidth = canDrawBar ? Math.min(28, available - 2 - visibleWidth(full)) : 0;
    if (canDrawBar && barWidth >= 6) {
      const bar = renderProgressBar(theme, { value, max, width: barWidth,
        filledToken: transfer.verified ? "success" : "toolOutput", reserveEmpty });
      rows.push(trim(prefix + bar + "  " + theme.fg("toolOutput", full), width, "…"));
      return;
    }
    rows.push(trim(prefix + theme.fg("toolOutput", compact), width, "…"));
    if (meta) rows.push(trim(`${cardDetailIndent()}${theme.fg("muted", meta)}`, width, "…"));
  };

  if (transfer.verified) {
    const bytes = transfer.bytes ?? 0;
    const timing = details.ms !== undefined && Number.isFinite(details.ms) && details.ms >= 0
      ? ` · ${formatElapsed(details.ms)}` : "";
    addLine("100%  Verified", `${formatTransferSize(bytes)}${timing}`, 1, 1);
  } else if (!progress) {
    rows.push(trim(`${prefix}${theme.fg("muted", "Preparing…")}`, width, "…"));
  } else {
    const complete = progress.transferredBytes === progress.totalBytes;
    const percent = complete ? 100 : Math.min(99, Math.floor(progress.totalBytes === 0
      ? 0 : progress.transferredBytes * 100 / progress.totalBytes));
    const compact = complete ? `${percent}%  Verifying…` : `${percent}%`;
    const counts = formatTransferCounts(progress.transferredBytes, progress.totalBytes);
    addLine(compact, counts, complete ? 1 : progress.transferredBytes,
      complete ? 1 : progress.totalBytes || 1, !complete);
  }

  if (transfer.note) rows.push(`${cardDetailIndent()}${theme.fg("muted", inline(transfer.note))}`);
  if (transfer.verified && expanded) {
    if (typeof transfer.mode === "number") rows.push(`${cardDetailIndent()}${theme.fg("muted", "mode:")} ${theme.fg("toolOutput", (transfer.mode & 0o7777).toString(8).padStart(4, "0"))}`);
    if (transfer.sha256) rows.push(`${cardDetailIndent()}${theme.fg("muted", "sha256:")} ${theme.fg("toolOutput", inline(transfer.sha256))}`);
  }
  return fitResultLines(rows, width, expanded, CARD_TEXT_COLUMN);
}

/** Render the exit status and output. The call owns the command in both modes. */
export function renderExecResult(details: ExecDetails, ctx: RenderCtx): string[] {
  const { theme, width } = ctx;
  const expanded = ctx.expanded === true;
  const trim = resultTrimmer(expanded);
  const out: string[] = [];
  if (details.transfer) return transferProgressRows(details, ctx);
  const timeoutLabel = (label: string) => details.timedOut ? `timed out · ${label}` : label;
  const lines = details.outLines === undefined ? undefined : lineCount(details.outLines);
  const statusParts = (label: string, elapsed = true) => [label,
    ...(lines === undefined ? [] : [lines]),
    ...(elapsed && details.ms !== undefined && Number.isFinite(details.ms) && details.ms >= 0 ? [formatElapsed(details.ms)] : []),
  ];

  // While running we do not know the exit code, so claiming "✓ exit 0" would be a lie that
  // looks like success. Show a running marker and every line streamed so far — the whole
  // point of streaming is watching it arrive, so the collapsed 1-line preview is wrong here.
  if (details.running) {
    out.push(trim(`${cardMarker(statusIcon(theme, "pending"))}${theme.fg("muted", "running…")}`, width, ""));
    for (const p of details.preview ?? []) {
      out.push(trim(`${cardDetailIndent()}${theme.fg("toolOutput", terminalOutput(p))}`, width, ""));
    }
    return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
  }

  // C-H2: a batch with MORE THAN ONE distinct failure kind has no single exitCode/
  // outcome/signal that can honestly represent it (unlike exec/exec_file, which only ever
  // have one result to report on). `failures` is only set by the host when the batch has
  // at least one failing entry; this branch only takes over rendering when there is more
  // than one DISTINCT kind — a single-kind batch keeps using the existing outcome/exitCode
  // paths below unchanged, so this never fabricates a code none of them produced and never
  // collapses multiple distinct failures down to just the first.
  if (details.failures && details.failures.length > 1) {
    const icon = statusIcon(theme, "fail");
    const metaParts = statusParts(details.failures.join(", "));
    if (details.unknownCount) metaParts.push(`${details.unknownCount} unknown`);
    if (details.timedOutUnknown) metaParts.push("timed out · outcome unknown");
    out.push(trim(`${cardMarker(icon)}${theme.fg("muted", metaParts.join(" · "))}`, width, ""));
    const preview = details.preview ?? [];
    const shown = expanded ? preview : preview.slice(0, 1);
    out.push(...outputRows(details, ctx, shown));
    const rest = preview.length - shown.length;
    if (rest > 0) out.push(trim(`${cardDetailIndent()}${theme.fg("muted", `… ${rest} more`)}`, width, ""));
    return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
  }

  // The command was detached at a timeout handoff and is still running somewhere: the
  // exit code is genuinely UNKNOWN, not 0 — a launch is not a success. Neutral marker
  // (no ✓/✗), the log/receipt paths so a caller knows where to look, and whatever
  // output streamed in before the handoff. C-1: also covers the genuinely
  // INDETERMINATE case (`outcome === "unknown"`, e.g. the supervisor died before
  // writing a receipt) — distinguished so this never claims a receipt "appears
  // when it exits" for an outcome that may already be settled.
  if (details.detached) {
    const d = details.detached;
    const indeterminate = details.outcome === "unknown";
    out.push(trim(
      indeterminate
        ? `${cardMarker(statusIcon(theme, "pending"))}${theme.fg("muted", statusParts(timeoutLabel("outcome unknown"), false).join(" · "))}`
        : `${cardMarker(statusIcon(theme, "pending"))}${theme.fg("muted", `detached · pid ${d.pid ?? "?"} · exit unknown${lines ? ` · ${lines} so far` : ""}`)}`,
      width, ""));
    if (d.jobDir) out.push(trim(`${cardDetailIndent()}${theme.fg("muted", `logs: ${terminalOutput(d.jobDir)}`)}`, width, ""));
    // m-1: both sinks now word this row's receipt disclosure identically —
    // the model-facing text (actions/exec.ts's `shape()`) already says
    // "receipt: <path>  (recorded outcome when available)" for BOTH the
    // `timeout` and `unknown` cases; the UI card previously said something
    // different ("status: <path> (appears when it exits)") for `timeout`
    // only, even though the underlying uncertainty is the same shape.
    if (d.receipt) out.push(trim(
      `${cardDetailIndent()}${theme.fg("muted", `receipt: ${terminalOutput(d.receipt)}  (recorded outcome when available)`)}`,
      width, ""));
    const preview = details.preview ?? [];
    const shown = expanded ? preview : preview.slice(-1);
    out.push(...outputRows(details, ctx, shown));
    return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
  }

  // C-1/I-3: a KNOWN terminal outcome (exited/signal/spawn-error/aborted) whose
  // job directory was retained because its process group could not be proven
  // empty. Checked BEFORE the generic `exitCode === null` branch below so a
  // signal death/spawn error/abort with retained descendants is never shadowed
  // into the neutral "detached"/"exit unknown" wording — the outcome here IS
  // known, even when `exitCode` itself is legitimately `null`.
  if (details.retained) {
    const icon = statusIcon(theme, details.ok ? "ok" : "fail");
    const label =
      details.outcome === "signal" ? `signal ${details.signal ?? "?"}` :
      details.outcome === "spawn-error" ? "spawn error" :
      details.outcome === "aborted" ? `aborted · exit ${details.exitCode}` :
      `exit ${details.exitCode}`;
    const meta = statusParts(timeoutLabel(label));
    meta.push("logs retained");
    out.push(trim(`${cardMarker(icon)}${theme.fg("muted", meta.join(" · "))}`, width, ""));
    out.push(trim(
      `${cardDetailIndent()}${theme.fg("muted", `job dir: ${terminalOutput(details.retained.jobDir)}${details.retained.reason ? ` — ${terminalOutput(details.retained.reason)}` : ""}`)}`,
      width, ""));
    if (details.retained.receipt) {
      out.push(trim(
        `${cardDetailIndent()}${theme.fg("muted", `receipt: ${terminalOutput(details.retained.receipt)}  (recorded outcome when available)`)}`,
        width, ""));
    }
    const preview = details.preview ?? [];
    const shown = expanded ? preview : preview.slice(0, 1);
    out.push(...outputRows(details, ctx, shown));
    const rest = preview.length - shown.length;
    if (rest > 0) out.push(trim(`${cardDetailIndent()}${theme.fg("muted", `… ${rest} more`)}`, width, ""));
    return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
  }

  // M-c: a genuinely unknown exit code that ISN'T the detached-at-handoff shape
  // above (e.g. a batch entry whose outcome is unknown) must still render as
  // neutral UNKNOWN, never laundered into a ✗ failure just because it isn't a
  // clean 0. C-1: EXCEPT a KNOWN signal death or spawn error with NOTHING
  // retained (its process group WAS provably empty) — that outcome is known
  // and must render as a real, visible failure, never neutral.
  if (details.exitCode === null || details.outcome === "cancelled") {
    const known = details.outcome === "signal" || details.outcome === "spawn-error" || details.outcome === "release-timeout" || details.outcome === "cancelled";
    const icon = known ? statusIcon(theme, "fail") : statusIcon(theme, "pending");
    // M-b/m-4: an empty batch (no commands at all) is neutral "no commands",
    // not the generic "exit unknown" wording reserved for a genuinely
    // indeterminate single result — the two are different situations that
    // happen to share the same `exitCode: null` shape.
    const isEmptyBatch = details.kind === "batch" && (details.commands ?? []).length === 0;
    const label =
      details.outcome === "signal" ? `signal ${details.signal ?? "?"}` :
      details.outcome === "spawn-error" ? "spawn error" :
      details.outcome === "release-timeout" ? "release timed out" :
      details.outcome === "cancelled" ? details.exitCode === null ? "cancelled" : `cancelled · exit ${details.exitCode}` :
      isEmptyBatch ? "no commands" :
      "exit unknown";
    // F-1: a KNOWN signal/spawn-error batch failure that ALSO has at least one
    // genuinely unknown entry alongside it must disclose both facts — never
    // collapse the mix down to just the named failure.
    const metaParts = statusParts(timeoutLabel(label), known);
    if (known && details.unknownCount) metaParts.push(`${details.unknownCount} unknown`);
    if (details.timedOutUnknown) metaParts.push("timed out · outcome unknown");
    out.push(trim(
      `${cardMarker(icon)}${theme.fg("muted", metaParts.join(" · "))}`,
      width, ""));
    const preview = details.preview ?? [];
    const shown = expanded ? preview : preview.slice(0, 1);
    out.push(...outputRows(details, ctx, shown));
    return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
  }

  const icon = statusIcon(theme, details.ok ? "ok" : "fail");
  const meta = statusParts(timeoutLabel(`exit ${details.exitCode}`));
  // M-c: mixed batch failure+unknown discloses BOTH facts, not just the
  // aggregate numeric failure.
  if (details.unknownCount) meta.push(`${details.unknownCount} unknown`);
  if (details.timedOutUnknown) meta.push("timed out · outcome unknown");
  out.push(trim(`${cardMarker(icon)}${theme.fg("muted", meta.join(" · "))}`, width, ""));
  const preview = details.preview ?? [];
  const shown = expanded ? preview : preview.slice(0, 1);
  out.push(...outputRows(details, ctx, shown));
  const rest = preview.length - shown.length;
  if (rest > 0) out.push(trim(`${cardDetailIndent()}${theme.fg("muted", `… ${rest} more`)}`, width, ""));
  if (details.indexed) {
    out.push(trim(
      `${cardDetailIndent()}${theme.fg("muted", `indexed ${uiIcon(theme.iconStyle, "arrowRight")} ${details.indexed.source} (${details.indexed.chunks} chunks)`)}`,
      width, ""));
  }
  return fitResultLines(out, width, expanded, CARD_TEXT_COLUMN);
}
