import { truncateToWidth, visibleWidth, type Color, type Component, type TextStyle, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { BAND_GLYPHS, icon, REPLY_FRAME, type IconStyle } from "../icons.js";
import { DEFAULT_INTRO_STYLE, type IntroStyle } from "../intro-style.js";
import { COUNTERWEIGHT, hangingHinge, HINGE_RIG_HEIGHT, type ColorCells } from "./hinge.js";
import { SPIN, WEAVE, type IntroArt } from "./intro-web.js";
import { renderIntroUpdate, type StartupUpdateNotice } from "./intro-updates.js";

export interface IntroTheme extends ColorCells {
  fg(role: "accent" | "borderMuted" | "dim" | "muted" | "text" | "toolTitle" | "success" | "error", text: string): string;
  bold(text: string): string;
  style(text: string, options: TextStyle): string;
  colors: Readonly<{ customMessageBg: Color; warning?: Color }>;
}

export interface StartupSessionStats {
  historyUnavailable?: boolean;
  compactions: number;
  turns: number;
  ageMs: number | undefined;
  runs: { total: number; active: number } | undefined;
  ledger: { active: number; paused: number; ended: number; due: number; review: number; staleReport: boolean } | undefined;
}

export interface StartupResourceCounts {
  context: number | undefined;
  skills: number;
  extensions: number;
  prompts: number;
  promptTokens: number | undefined;
}

export interface StartupFacts {
  iconStyle?: IconStyle;
  version: string;
  cwd: string;
  branch?: string;
  model?: string;
  thinking?: string;
  session: StartupSessionStats;
  resources: StartupResourceCounts;
}

type StartupCountsFacts = Omit<StartupFacts, "resources">;
type HeaderMode = "full" | "counts";
type HeaderFacts<Mode extends HeaderMode> = Mode extends "counts" ? StartupCountsFacts : StartupFacts;
type HeaderOptions<Mode extends HeaderMode> = {
  requestRender(): void;
  intro?: IntroStyle;
  reducedMotion?: boolean;
} & (Mode extends "counts" ? { presentation: "counts" } : {
  presentation?: "full";
  openResources(): void;
  readResources?(): StartupResourceCounts;
});

const COMMANDS = [["/spider", "Tool menu"], ["/agents", "Subagent runs"], ["/ledger", "Open Ledger"]] as const;
const fit = (text: string, width: number) => truncateToWidth(text, width, "…", true);

export function introDuration(ms: number, age = false): string {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  if (minutes > 0) return age ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

export function compactCount(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)}b` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}m`
    : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

export const knownCount = (n: number | undefined): string => n === undefined ? "—" : String(n);

const ARTWORK: Record<IntroStyle, IntroArt> = {
  spin: SPIN,
  counterweight: { frames: COUNTERWEIGHT, draw: hangingHinge },
  weave: WEAVE,
};

function renderBody(width: number, theme: IntroTheme, facts: StartupCountsFacts, art: IntroArt, pose: number, countsOnly: boolean): string[] {
  const wide = width >= 108, beside = width >= 58;
  const web = art === SPIN || art === WEAVE;
  const rig = wide ? 40 : width >= 74 ? 30 : beside || (!web && width >= 27) ? 25 : 0;
  const textLeft = 1, gap = width >= 74 ? 3 : 2;
  const right = width - (wide ? 4 : width > 4 ? 2 : 0);
  const rigLeft = beside ? right - rig : textLeft;
  const textEnd = beside ? rigLeft - gap : right;
  const idTop = wide ? 3 : beside ? 1 : 0;
  const statsLeft = wide ? textLeft + 33 + gap : textLeft;
  const statsTop = wide ? idTop : idTop + 4;
  const commandsTop = wide ? 8 : statsTop + 7;
  // Keep the side artwork's viewport; below-text artwork follows the stats.
  const textHeight = countsOnly && !beside ? commandsTop : commandsTop + (wide ? COMMANDS.length + 1 : beside ? 1 : COMMANDS.length);
  const rigTop = beside ? 0 : textHeight;
  const height = rig && !web ? rigTop + HINGE_RIG_HEIGHT : textHeight;
  const rows = Array<string>(height).fill("");
  function put(y: number, x: number, text: string, end = textEnd): void {
    const row = rows[y]!;
    if (x >= end) return;
    rows[y] = row + " ".repeat(Math.max(0, x - visibleWidth(row))) + truncateToWidth(text, end - x);
  }
  const fg = theme.fg.bind(theme);
  const identity = theme.bold("spider") + fg("dim", `  pi v${facts.version}`);
  const identityEnd = wide ? statsLeft - gap : textEnd;
  put(idTop, textLeft, fg("toolTitle", icon(facts.iconStyle, "spider")) + " " + identity, identityEnd);
  put(idTop + 1, textLeft, fg("muted", [facts.cwd, facts.branch].filter(Boolean).join(" · ")), identityEnd);
  put(idTop + 2, textLeft, fg("dim", [facts.model, facts.thinking].filter(Boolean).join(" · ")), identityEnd);

  if (!countsOnly && wide) {
    put(commandsTop, textLeft, theme.bold(fg("muted", "Commands")), identityEnd);
    COMMANDS.forEach(([command, help], i) => put(commandsTop + i + 1, textLeft,
      fg("accent", command.padEnd(10)) + fg("dim", help), identityEnd));
  }
  const { ageMs, compactions, turns, runs, ledger, historyUnavailable } = facts.session;
  const statsWidth = Math.max(0, textEnd - statsLeft);
  put(statsTop, statsLeft, fg("borderMuted", REPLY_FRAME.top.repeat(statsWidth)));
  const choose = (label: string, variants: string[]) => variants.find(value => label.length + 1 + visibleWidth(value) <= statsWidth) ?? "…";
  const ledgerValue = ledger ? choose("Ledger", [
    `${ledger.active} active · ${ledger.paused} paused · ${ledger.ended} ended`,
    `${ledger.active} act · ${ledger.paused} pause · ${ledger.ended} end`,
    `${ledger.active}act·${ledger.paused}pause·${ledger.ended}end`,
  ]) : "—";
  const attentionValue = ledger ? choose("Attention", [
    `${ledger.due} due${ledger.staleReport ? " · report stale" : ""}`,
    `${ledger.due} due${ledger.staleReport ? " · report!" : ""}`,
    `${ledger.due} due${ledger.staleReport ? " · rpt!" : ""}`,
    `${ledger.due}due${ledger.staleReport ? "·rpt!" : ""}`,
  ]) : "—";
  const historyValue = theme.bold(historyUnavailable ? "history unavailable" : `${compactions} / ${turns}`);
  const runsValue = runs ? theme.bold(String(runs.total)) + fg("dim", ` · ${runs.active} active`) : "—";
  const label = (names: string[], value: string) => names.find(name => name.length + 1 + visibleWidth(value) <= statsWidth) ?? names.at(-1)!;
  const stats = [
    [label(["Compactions / turns", "Compacts / turns", "History"], historyValue), historyValue],
    ["Age", theme.bold(ageMs === undefined ? "—" : introDuration(ageMs, true))],
    [label(["Subagent runs", "Subagents"], runsValue), runsValue],
    ["Ledger", theme.bold(ledgerValue)],
    ["Attention", theme.bold(attentionValue)],
  ] as const;
  stats.forEach(([label, value], i) => {
    const tail = truncateToWidth(value, Math.max(1, statsWidth - 2));
    const valueWidth = visibleWidth(tail);
    const labelWidth = statsWidth - valueWidth - 1;
    put(statsTop + i + 1, statsLeft, fit(fg("muted", label), Math.max(0, labelWidth)) + " " + tail);
  });
  if (!countsOnly && !wide && beside) {
    put(commandsTop, textLeft, COMMANDS.map(([command]) => fg("accent", command)).join("  "));
  } else if (!countsOnly && !beside) {
    COMMANDS.forEach(([command, help], i) => put(commandsTop + i, textLeft,
      textEnd - textLeft < command.length + 3 ? fg("accent", command) : fg("accent", command.padEnd(10)) + fg("dim", help)));
  }
  if (rig) {
    const viewport = web ? { height: textHeight, lift: 2 } : undefined;
    art.draw(theme, rig, pose, viewport).forEach((line, y) => put(rigTop + y, rigLeft, line, rigLeft + rig));
  }
  return rows;
}

function renderResources(width: number, theme: IntroTheme, resources: StartupResourceCounts, iconStyle: IconStyle | undefined): string[] {
  const inner = width;
  const { context, skills, extensions, prompts, promptTokens } = resources;
  const counts = [knownCount(context), String(skills), `≥${extensions}`, String(prompts), promptTokens === undefined ? "—" : `~${compactCount(promptTokens)}`];
  const labels = ["Context", "Skills", "Extensions", "Prompts", "System prompt"];
  const abbreviated = ["Ctx", "Skills", "Ext", "Tmpl", "Sys"];
  const inventory = (long: boolean, limit = counts.length) => counts.slice(0, limit).map((n, i) =>
    `${(long ? labels : abbreviated)[i]} ${n}${long && i === 4 ? " tokens" : ""}`).join(" · ");
  const title = "Loaded resources", arrow = icon(iconStyle, "arrowRight"), hotkey = `Alt+O ${arrow}`;
  const choices = [
    { counts: inventory(true), action: hotkey, pad: 2, endPad: 2 },
    { counts: inventory(false), action: hotkey, pad: 2, endPad: 2 },
    { counts: inventory(false), action: hotkey, pad: 1, endPad: 1 },
    ...counts.map((_, i) => ({ counts: inventory(false, counts.length - i), action: arrow, pad: 1, endPad: 0 })),
  ];
  const choice = choices.find(({ counts, action, pad, endPad }) =>
    title.length + counts.length + visibleWidth(action) + 2 * pad + endPad + 1 <= inner);
  const fg = theme.fg.bind(theme);
  const { counts: visibleCounts, action, pad, endPad } = choice ?? { counts: "", action: width >= 28 ? hotkey : arrow, pad: 1, endPad: 1 };
  const actionWidth = visibleWidth(action);
  const summary = theme.bold(title) + (visibleCounts ? " ".repeat(pad) + fg("muted", visibleCounts) : "");
  const row = " ".repeat(pad) + fit(summary, Math.max(0, inner - pad - endPad - actionWidth - 1)) + " " + fg("accent", theme.bold(action)) + " ".repeat(endPad);
  const bg = theme.colors.customMessageBg;
  const edge = (glyph: string) => theme.style(glyph.repeat(width), { fg: bg });
  return [edge(BAND_GLYPHS.top), theme.style(truncateToWidth(row, inner, "", true), { bg }), edge(BAND_GLYPHS.bottom)];
}

export class StartupHeader<Mode extends HeaderMode = "full"> implements Component {
  private readonly art: IntroArt;
  private facts: StartupFacts | StartupCountsFacts;
  private readonly options: HeaderOptions<"full"> | HeaderOptions<"counts">;
  private pose: number;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private hit?: { top: number; width: number };
  private cache?: { width: number; resources: StartupResourceCounts | undefined; lines: string[] };
  private disposed = false;
  private releaseUpdate?: Extract<StartupUpdateNotice, { kind: "release" }>;
  private packageUpdate?: Extract<StartupUpdateNotice, { kind: "packages" }>;

  constructor(private readonly theme: IntroTheme, facts: HeaderFacts<Mode>, options: HeaderOptions<Mode>) {
    this.facts = facts;
    this.options = options;
    this.art = ARTWORK[options.intro ?? DEFAULT_INTRO_STYLE];
    this.pose = options.reducedMotion ? this.art.frames.length - 1 : 0;
    if (options.reducedMotion) return;
    this.art.frames.slice(1).forEach(({ at }, i) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.pose = i + 1;
        this.invalidate();
        options.requestRender();
      }, at);
      timer.unref?.();
      this.timers.add(timer);
    });
  }

  update(facts: HeaderFacts<Mode>): void { this.facts = facts; this.invalidate(); this.options.requestRender(); }
  showUpdateNotice(notice: StartupUpdateNotice): void {
    if (this.options.presentation === "counts") return;
    if (notice.kind === "release") this.releaseUpdate = notice;
    else this.packageUpdate = notice;
    this.invalidate();
    this.options.requestRender();
  }
  invalidate(): void { this.cache = undefined; }
  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.hit = undefined;
    if (this.cache?.resources) this.facts = { ...this.facts, resources: this.cache.resources };
    this.disposed = true;
  }

  render(width: number): string[] {
    const countsOnly = this.options.presentation === "counts";
    const resources = this.options.presentation === "counts" ? undefined
      : (!this.disposed && width >= 12 ? this.options.readResources?.() : undefined) ?? (this.facts as StartupFacts).resources;
    if (this.cache?.width === width && this.cache.resources === resources) return this.cache.lines;
    const lines = renderBody(width, this.theme, this.facts, this.art, this.pose, countsOnly);
    this.hit = undefined;
    if (width >= 12 && resources) {
      if (!this.disposed) this.hit = { top: lines.length, width };
      lines.push(...renderResources(width, this.theme, resources, this.facts.iconStyle));
      for (const notice of [this.releaseUpdate, this.packageUpdate]) {
        if (notice) lines.push(renderIntroUpdate(width, this.theme, this.facts.iconStyle, notice));
      }
    }
    this.cache = { width, resources, lines };
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const hit = this.hit;
    if (this.options.presentation !== "counts" && hit && event.type === "click" && event.button === "left" && event.x >= 0 && event.x < hit.width
      && event.y >= hit.top && event.y < hit.top + 3) {
      this.options.openResources();
      return { handled: true };
    }
    return undefined;
  }
}
