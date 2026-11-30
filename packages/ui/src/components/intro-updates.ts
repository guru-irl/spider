import { getCapabilities, hyperlink, parseColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { renderOpaquePill } from "../highlight.js";
import { icon, type IconStyle } from "../icons.js";
import type { IntroTheme } from "./intro-header.js";

export type StartupUpdateNotice =
  | { kind: "release"; version: string; changelog?: string }
  | { kind: "packages"; names: readonly string[] };

const pillInk = parseColor("#101012");

function releaseText(width: number, theme: IntroTheme, version: string, url?: string): string {
  const short = ` pi ${version}`;
  const full = `${short} available`;
  const command = theme.fg("accent", "pi update");
  const sep = theme.fg("muted", " · ");
  const linked = Boolean(url && getCapabilities().hyperlinks);
  const link = (label: string) => linked && url
    ? hyperlink(theme.fg("accent", label), url) : theme.fg("accent", label);
  const changelog = url && (linked ? "changelog" : `changelog: ${url}`);
  const withCommand = (title: string, label?: string) => theme.fg("muted", title) + sep + command + (label ? sep + link(label) : "");
  for (const candidate of [withCommand(full, changelog), withCommand(full, !linked ? url : undefined),
    withCommand(short, changelog), withCommand(full), withCommand(short, linked ? "log" : undefined), withCommand(short)]) {
    if (visibleWidth(candidate) <= width) return candidate;
  }
  return truncateToWidth(theme.fg("muted", full), width, "…");
}

function packageNames(names: readonly string[], budget: number): string | undefined {
  const all = names.join(", ");
  if (visibleWidth(all) <= budget) return all;
  let summary = `+${names.length} more`;
  if (summary.length > budget) return;
  let prefix = "";
  for (const [i, name] of names.entries()) {
    const next = `${prefix}${name}, `;
    const partial = `${next}+${names.length - i - 1} more`;
    if (visibleWidth(partial) > budget) break;
    prefix = next;
    summary = partial;
  }
  return summary;
}

function packageText(width: number, theme: IntroTheme, names: readonly string[]): string {
  const count = names.length;
  const full = ` ${count} package update${count === 1 ? "" : "s"}`;
  const short = ` ${count} pkg${count === 1 ? "" : "s"}`;
  const command = theme.fg("muted", " · ") + theme.fg("accent", "pi update --extensions");
  for (const [title, action] of [[full, command], [short, command], [short, ""]] as const) {
    const summary = packageNames(names, width - visibleWidth(`${title}: ${action}`));
    if (summary !== undefined) return theme.fg("muted", `${title}: ${summary}`) + action;
  }
  return truncateToWidth(theme.fg("muted", short), width, "…");
}

export function renderIntroUpdate(width: number, theme: IntroTheme, style: IconStyle | undefined, notice: StartupUpdateNotice): string {
  const label = ` ${icon(style, "update")} update `;
  const warning = theme.colors.warning;
  const pill = " " + (warning ? renderOpaquePill(theme, label, { fg: pillInk, bg: warning }) : theme.bold(label));
  const remaining = width - visibleWidth(pill);
  if (remaining <= 0) return truncateToWidth(pill, width, "");
  return pill + (notice.kind === "release"
    ? releaseText(remaining, theme, notice.version, notice.changelog)
    : packageText(remaining, theme, notice.names));
}
