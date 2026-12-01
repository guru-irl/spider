import type { ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { ACTIVITY_FRAMES, MOON_CYCLE_MS, icon, moonFrame, type IconStyle } from "@spider/ui";
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { FooterTotals } from "./footer-state.js";
import type { CalibrationResult } from "./dashboard-contract.js";
import { calibrationFallback } from "./calibration.js";
import { formatAic, toAicDisplay } from "./aic-display.js";
import { FOOTER_SNAPSHOT, type FooterSnapshot } from "./footer-snapshot.js";

export type CounterSnapshotView = { creditsUsed: number; entitlement?: number; ts: number };
export type CounterStateView = {
  availability: "disabled" | "unavailable" | "available";
  snapshot: CounterSnapshotView | null;
};
export type FooterInput = {
  cwd: string;
  branch: string | null;
  sessionName: string | null;
  modelId: string | null;
  modelName?: string | null;
  /** Caller supplies off for non-reasoning models; the footer always shows it. */
  thinking: string;
  context: { percent: number | null; contextWindow: number } | null;
  autoCompaction?: boolean;
  subscription: boolean;
  totals: FooterTotals;
  monthlyBudget?: number;
  /** Shared billing semantics already validated by the mount/worker; null omits month. */
  monthUsed?: number | null;
  /** UTC start of the billing period used to calculate monthUsed. */
  monthPeriodStart?: number;
  calibration?: CalibrationResult;
  counter: CounterStateView;
  statuses: ReadonlyMap<string, string>;
  warnings?: number;
  iconStyle?: IconStyle;
  /**
   * Inside a Herdr pane, whose header shows the folder and session name and whose sidebar shows
   * the branch. The footer then leaves them out and puts the model on the stats line.
   */
  inPane?: boolean;
  /** Viewer-only fallbacks when the model window or some run prices are unavailable. */
  subagent?: { contextTokens: number | null; creditsKnown: boolean };
};

/** Whether the footer runs inside a Herdr pane: a Herdr terminal, with spider's Herdr support not disabled. */
export function inHerdrPane(env: Readonly<Record<string, string | undefined>>, herdrEnabled: unknown): boolean {
  return Boolean(env.HC_TERMINAL_ID) && herdrEnabled !== false;
}

function singleLine(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function label(text: string): string {
  return singleLine(stripTerminalSequences(text));
}

/** Matches pi's compact token/window notation, without importing its internals. */
function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function leftTruncate(text: string, width: number): string {
  if (width <= 0) return "";
  const length = visibleWidth(text);
  if (length <= width) return text;
  const ellipsis = "...";
  const tail = sliceByColumn(text, length - width + ellipsis.length, Math.max(0, width - ellipsis.length), true);
  if (width <= ellipsis.length || !tail) return "";
  return ellipsis + tail;
}

function modelSide(input: FooterInput, width: number, theme?: Theme): string {
  const dim = (text: string) => theme ? theme.fg("dim", text) : text;
  const shorten = (text: string, budget: number) => truncateToWidth(dim(text), budget, dim("..."));
  const thinking = label(input.thinking) || "off";
  const suffix = ` · ${thinking}`;
  const model = label(input.modelName || input.modelId || "no-model");
  // Even an unexpectedly long model must leave its thinking level visible.
  return visibleWidth(suffix) < width
    ? shorten(model, width - visibleWidth(suffix)) + dim(suffix)
    : shorten(thinking, width);
}

function rightCluster(input: FooterInput, width: number, theme?: Theme) {
  const count = input.warnings ?? 0;
  const dot = icon("text", "running");
  const short = ` ${count}`;
  const compactWidth = visibleWidth(dot + short);
  if (count <= 0 || compactWidth > width) return { text: modelSide(input, width, theme), warningWidth: 0 };
  const dim = (text: string) => theme ? theme.fg("dim", text) : text;
  const full = `${short} ${count === 1 ? "warning" : "warnings"}`;
  const separator = " · ";
  const modelMin = visibleWidth(label(input.thinking) || "off");
  const labelText = visibleWidth(dot + full + separator) + modelMin <= width ? full : short;
  const warningWidth = visibleWidth(dot + labelText);
  const warning = (theme ? theme.fg("warning", dot) : dot) + dim(labelText);
  const modelBudget = width - warningWidth - visibleWidth(separator);
  const model = modelBudget > 0 ? modelSide(input, modelBudget, theme) : "";
  return { text: warning + (model ? dim(separator) + model : ""), warningWidth };
}

type FooterHeading = { line: string; hit?: { start: number; end: number } };
function align(left: string, right: ReturnType<typeof rightCluster>, gap: number): FooterHeading {
  const start = visibleWidth(left) + gap;
  return { line: left + " ".repeat(gap) + right.text,
    hit: right.warningWidth ? { start, end: start + right.warningWidth } : undefined };
}

function heading(input: FooterInput, width: number, theme?: Theme): FooterHeading {
  const dim = (text: string) => theme ? theme.fg("dim", text) : text;
  const shorten = (text: string, budget: number) => truncateToWidth(dim(text), budget, dim("..."));
  const leftReserve = input.sessionName || input.cwd ? Math.min(12, Math.floor(width / 3)) : 0;
  const fullRight = rightCluster(input, width, theme);
  const fitted = visibleWidth(fullRight.text) + leftReserve + 1 > width
    ? rightCluster(input, Math.max(0, width - leftReserve - 1), theme) : fullRight;
  const right = fitted.warningWidth || !fullRight.warningWidth ? fitted : fullRight;
  const budget = width - visibleWidth(right.text) - 1;
  if (budget <= 0) return align("", right, 0);

  const cwd = label(input.cwd);
  let branch = input.branch ? ` (${label(input.branch)})` : "";
  const name = input.sessionName ? label(input.sessionName) : "";
  const namePart = () => name ? ` ${icon("text", "bullet")} ${name}` : "";
  let cwdBudget = budget - visibleWidth(branch + namePart());
  // A fitting short cwd is useful; an ellipsis without a real character is not.
  const cwdWidth = visibleWidth(cwd);
  const cwdStub = (cells: number) => cells < Math.min(cwdWidth, 4)
    || (cells < cwdWidth && !leftTruncate(cwd, cells));
  // Shorten cwd first, then remove the branch, then give a remaining stub's
  // space and separator back to the name (or leave the left side empty).
  if (cwdStub(cwdBudget)) {
    branch = "";
    cwdBudget = budget - visibleWidth(namePart());
  }
  const left = cwdStub(cwdBudget) && name
    ? shorten(name, budget)
    : dim(leftTruncate(cwd, Math.max(0, cwdBudget)) + branch + namePart());
  return align(left, right, width - visibleWidth(left) - visibleWidth(right.text));
}

function stats(input: FooterInput, width: number, theme?: Theme): string {
  const { totals, context } = input;
  const percent = context ? context.percent : 0;
  const percentText = typeof percent === "number" && Number.isFinite(percent) ? `${percent.toFixed(1)}%` : "?";
  const window = tokens(context?.contextWindow ?? 0);
  const contextText = input.subagent && !context?.contextWindow
    ? input.subagent.contextTokens === null ? "context unknown" : `${tokens(input.subagent.contextTokens)} context`
    : `${percentText}/${window}${input.autoCompaction === true ? " (auto)" : ""}`;
  const calibration = input.calibration ?? calibrationFallback();
  const display = toAicDisplay(totals.aic, totals.unpricedEntries, calibration);
  const partial = totals.unpricedEntries > 0 || input.subagent?.creditsKnown === false;
  const amount = display.primaryAic ?? 0;
  const items = [contextText];
  if (!partial || amount > 0) {
    items.push(`${formatAic(amount)} AIC`);
  }
  let cacheIndex: number | undefined;
  if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && totals.latestCacheHitRate !== null) {
    cacheIndex = items.length;
    items.push(`CH${totals.latestCacheHitRate.toFixed(1)}%`);
  }
  const snapshot = input.counter.availability === "available" ? input.counter.snapshot : null;
  const positive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  const denominator = positive(input.monthlyBudget) ? input.monthlyBudget : positive(input.counter.snapshot?.entitlement) ? input.counter.snapshot!.entitlement : undefined;
  const used = input.monthUsed !== undefined ? input.monthUsed : snapshot?.creditsUsed;
  let monthIndex: number | undefined;
  if (!input.subagent && typeof used === "number" && Number.isFinite(used) && used >= 0 && denominator !== undefined) {
    const percent = 100 * (used / denominator);
    if (Number.isFinite(percent)) {
      const period = input.monthPeriodStart === undefined ? null : new Date(input.monthPeriodStart);
      const month = period && Number.isFinite(period.getTime()) ? period.getUTCMonth() : new Date().getMonth();
      const name = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][month];
      monthIndex = items.length;
      items.push(`${name} ${Math.round(percent)}%`);
    }
  }
  if (!input.subagent && (totals.input || totals.output)) items.push(`${icon("text", "arrowUp")}${tokens(totals.input)} ${icon("text", "arrowDown")}${tokens(totals.output)}`);
  if (totals.cacheRead || totals.cacheWrite) items.push(`R${tokens(totals.cacheRead)} W${tokens(totals.cacheWrite)}`);
  // Drop the entire lowest-priority item. Context alone can also be omitted.
  while (items.length && visibleWidth(items.join(" · ")) > width) items.pop();
  // Fit in priority order, then put the month before cache hits for display.
  if (cacheIndex !== undefined && monthIndex !== undefined && monthIndex < items.length) {
    items.splice(cacheIndex, 0, items.splice(monthIndex, 1)[0]!);
  }
  return items.map((item, index) => {
    if (!theme) return item;
    if (index === 0 && typeof percent === "number" && percent > 70) {
      return theme.fg(percent > 90 ? "error" : "warning", item);
    }
    return theme.fg("dim", item);
  }).join(theme ? theme.fg("dim", " · ") : " · ");
}

function statsWithMoon(input: FooterInput, width: number, moon: string, theme?: Theme): string {
  const moonWidth = visibleWidth(moon);
  if (width < moonWidth) return "";
  const rest = stats(input, width - moonWidth - 2, theme);
  return rest ? `${moon}  ${rest}` : moon;
}

/** Retain the activity icon and model; drop lower-priority stats first. */
function paneLine(input: FooterInput, width: number, moon: string, theme?: Theme): FooterHeading {
  const moonWidth = visibleWidth(moon);
  const fullRight = rightCluster(input, width - moonWidth - 1, theme);
  const reserve = input.modelName ? Math.min(16, Math.floor(width * 0.4)) : moonWidth;
  const fitted = visibleWidth(fullRight.text) + reserve + 1 > width
    ? rightCluster(input, Math.max(0, width - reserve - 1), theme) : fullRight;
  const right = fitted.warningWidth || !fullRight.warningWidth ? fitted : fullRight;
  if (!right.warningWidth) {
    const warningsOnly = rightCluster(input, width, theme);
    if (warningsOnly.warningWidth) return align("", warningsOnly, width - visibleWidth(warningsOnly.text));
    if (width <= moonWidth) return { line: truncateToWidth(moon, width, "") };
  }
  const left = statsWithMoon(input, width - visibleWidth(right.text) - 1, moon, theme);
  return align(left, right, width - visibleWidth(left) - visibleWidth(right.text));
}

function render(input: FooterInput, width: number, theme?: Theme, elapsed?: number) {
  const columns = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const glyph = moonFrame(input.iconStyle ?? "text", elapsed);
  const moon = theme ? theme.fg(elapsed === undefined ? "dim" : "accent", glyph) : glyph;
  const first = input.inPane ? paneLine(input, columns, moon, theme) : heading(input, columns, theme);
  const lines = [first.line];
  if (!input.inPane) lines.push(statsWithMoon(input, columns, moon, theme));
  if (input.statuses.size > 0) {
    const status = Array.from(input.statuses.entries()).sort(([a], [b]) => a.localeCompare(b))
      .map(([, text]) => singleLine(text)).join(" ");
    lines.push(truncateToWidth(status, columns, "..."));
  }
  return { lines, hit: first.hit };
}

/** Pure layout: no session traversal, pricing, filesystem, database or network. */
export function renderUsageFooter(input: FooterInput, width: number): string[] {
  return render(input, width).lines;
}

export function createUsageFooter(
  getInput: () => FooterInput,
  theme: Theme,
  footerData: ReadonlyFooterDataProvider,
  requestRender: () => void,
  onDispose?: () => void,
  onOpenWarnings?: () => void,
): Component & FooterSnapshot & { refresh(): void; setWorking(since?: number): void; dispose(): void } {
  let disposed = false, pending = false;
  let lastWidth: number | undefined;
  let lastLines: string[] | undefined;
  let hit: FooterHeading["hit"];
  let snapshot: string[] | undefined;
  let workingSince: number | undefined;
  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = () => workingSince === undefined ? undefined : Math.max(0, Date.now() - workingSince);
  const linesAt = (width: number) => render({ ...getInput(), branch: footerData.getGitBranch(),
    statuses: footerData.getExtensionStatuses() }, width, theme, elapsed()).lines;
  function refresh(): void {
    if (disposed) return;
    if (lastWidth === undefined) {
      if (!pending) { requestRender(); pending = true; }
      return;
    }
    const lines = linesAt(lastWidth);
    if (!lastLines || lines.length !== lastLines.length || lines.some((line, index) => line !== lastLines![index])) {
      requestRender();
      lastLines = lines;
    }
  }
  function scheduleFrame(): void {
    const time = elapsed();
    if (disposed || time === undefined) return;
    const frames = ACTIVITY_FRAMES[getInput().iconStyle ?? "text"].working.length;
    const next = Math.floor(time * frames / MOON_CYCLE_MS) + 1;
    const delay = Math.max(1, Math.ceil(next * MOON_CYCLE_MS / frames) - time);
    frameTimer = setTimeout(() => { refresh(); scheduleFrame(); }, delay);
    frameTimer.unref?.();
  }
  function clearFrame(): void {
    clearTimeout(frameTimer);
    frameTimer = undefined;
  }
  const unsubscribe = footerData.onBranchChange(refresh);
  return {
    refresh,
    setWorking(since) {
      if (disposed || since === workingSince) return;
      clearFrame();
      workingSince = since;
      refresh();
      scheduleFrame();
    },
    render(width) {
      lastWidth = width; pending = false;
      const time = elapsed();
      const data = { ...getInput(), branch: footerData.getGitBranch(), statuses: footerData.getExtensionStatuses() };
      ({ lines: lastLines, hit } = render(data, width, theme, time));
      snapshot = [...lastLines];
      const moonRow = data.inPane ? 0 : 1;
      const glyph = moonFrame(data.iconStyle ?? "text", time);
      if (snapshot[moonRow] !== undefined) snapshot[moonRow] = snapshot[moonRow].replace(
        theme.fg(time === undefined ? "dim" : "accent", glyph), theme.fg("dim", glyph));
      return lastLines;
    },
    handleMouse(event) {
      if (disposed || !hit || !onOpenWarnings || event.width !== lastWidth || event.y !== 0 ||
          event.x < hit.start || event.x >= hit.end || event.type !== "click" ||
          event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
      hit = undefined;
      onOpenWarnings();
      return { handled: true };
    },
    [FOOTER_SNAPSHOT]: () => snapshot && [...snapshot],
    // Saved lines only gate refresh requests; every render uses live inputs, without history work.
    invalidate() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      clearFrame();
      unsubscribe();
      onDispose?.();
    },
  };
}
