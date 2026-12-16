import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";
import type { ModelEntry } from "@spider/models";
import { catalogRows, CONFIGURABLE_MODEL_ROLES, isAgentModelRole, type ModelThinkingDisplay } from "./models-model.js";
import { CARD_TEXT_COLUMN, cardDetailIndent, cardMarker, sectionRule, fitResultLines, resultTrimmer } from "../renderers/types.js";

/** Model catalog grouped by tier. Each row shows availability, the model reference,
 *  capability badges, and a marker for role defaults. Every line is width-guarded. */
export interface ModelDefaultOrigins {
  sources: Record<string, "default" | "local" | "global">;
  global: Record<string, string>;
}

export function renderModels(entries: ModelEntry[], defaults: Record<string, string>, theme: ThemeAdapter, width: number, origins?: ModelDefaultOrigins, expanded = false, thinking?: ModelThinkingDisplay, transcript = false): string[] {
  const trim = resultTrimmer(expanded);
  const body: string[] = [];
  const groups = catalogRows(entries, defaults, thinking);
  const roles = origins ? Object.entries(defaults) : [];
  const manyGroups = groups.length + Number(roles.length > 0) > 1;
  const indent = transcript ? cardDetailIndent() : "";
  const roleLabel = (role: string) => isAgentModelRole(role) ? theme.italic?.(role) ?? role : role;
  for (const group of groups) {
    if (!transcript || manyGroups) body.push(indent + sectionRule(theme, group.tier, width - indent.length));
    for (const row of group.rows) {
      const glyph = theme.fg(row.available ? "accent" : "muted", icon(theme.iconStyle, row.available ? "running" : "open"));
      const badges: string[] = [];
      if (row.thinking) badges.push(theme.fg("dim", "R"));
      if (row.vision) badges.push(theme.fg("dim", "V"));
      const badge = badges.length ? ` ${badges.join("")}` : "";
      const dflt = row.isDefaultFor.length ? theme.fg("success", ` ${icon(theme.iconStyle, "modelDefault")} ${row.isDefaultFor.map(roleLabel).join(",")}`) : "";
      const name = theme.modelName?.(row.ref)?.trim() || row.ref;
      body.push(trim(`${transcript ? cardMarker(glyph) : glyph + " "}${theme.fg("text", name)}${badge}${dflt}`, width, ""));
      if (row.thinkingLevels.length) body.push(trim(theme.fg("dim", `${transcript ? indent : "  "}thinking: ${row.thinkingLevels.join(", ")}`), width, ""));
    }
  }
  if (origins && roles.length) {
    if (!transcript || manyGroups) body.push(indent + sectionRule(theme, "Role defaults", width - indent.length));
    for (const [role, ref] of roles) {
      const source = origins.sources[role] ?? "global";
      const shadow = source === "local" && origins.global[role] !== undefined
        ? `; shadows global ${origins.global[role]}` : "";
      body.push(trim(`${indent}${roleLabel(role)}: ${ref} (${source}${shadow})`, width, ""));
    }
  }
  if (transcript && !body.length) body.push(indent + "(no models)");
  return fitResultLines(body, width, expanded, transcript ? CARD_TEXT_COLUMN : undefined);
}

/** Component wrapper (cached by width) for mounting via ctx.ui.custom. */
export class ModelsView {
  private cachedWidth = -1;
  private cachedLines: string[] = [];
  constructor(private entries: ModelEntry[], private defaults: Record<string, string>, private theme: ThemeAdapter, private origins?: ModelDefaultOrigins, private thinking?: ModelThinkingDisplay) {}
  invalidate(): void { this.cachedWidth = -1; }
  render(width: number): string[] {
    if (width === this.cachedWidth) return this.cachedLines;
    this.cachedLines = renderModels(this.entries, this.defaults, this.theme, width, this.origins, false, this.thinking);
    this.cachedWidth = width;
    return this.cachedLines;
  }
}

export interface ModelAssignment {
  role: string;
  model?: string;
  source: string;
  thinkingSource?: string;
  thinking?: string;
  requested?: string;
  supported?: readonly string[];
  invalid?: boolean;
  unavailable?: boolean;
  fallback?: boolean;
}

const labels: Record<string, string> = {
  worker_complex: "Complex worker", background_review: "Background review",
  memory_review: "Memory review", skill_review: "Skill review",
};

/** Use one set of column stops for both groups. Pi owns expansion and wrapping. */
export function renderAssignments(rows: ModelAssignment[], theme: ThemeAdapter, width: number, expanded: boolean): string[] {
  const indent = cardDetailIndent();
  const lines: string[] = [];
  const items = rows.map(row => ({ ...row,
    label: labels[row.role] ?? row.role[0].toUpperCase() + row.role.slice(1),
    name: row.model ? theme.modelName?.(row.model)?.trim() || row.model.slice(row.model.indexOf("/") + 1) : "—",
  }));
  const roleWidth = Math.max(4, ...items.map(item => visibleWidth(item.label)));
  const modelWidth = Math.max(5, Math.min(width - indent.length - roleWidth - 12, Math.max(...items.map(item => visibleWidth(item.name)))));
  const cell = (text: string, size: number) => {
    const clipped = truncateToWidth(text, size, "…");
    return clipped + " ".repeat(size + 2 - visibleWidth(clipped));
  };
  for (const agents of [true, false]) {
    const group = items.filter(item => CONFIGURABLE_MODEL_ROLES.includes(item.role) === agents);
    if (!group.length) continue;
    lines.push(indent + sectionRule(theme, agents ? "AGENTS" : "AUTOMATION", Math.max(1, width - indent.length)));
    lines.push(indent + theme.fg("dim", cell("Role", roleWidth) + cell("Model", modelWidth) + "Thinking"));
    for (const row of group) {
      const level = row.thinking ?? (row.unavailable || row.invalid ? "—" : "default");
      const flags = [row.invalid ? "invalid" : row.unavailable ? "unavailable" : "",
        row.fallback ? "worker fallback" : "", row.requested && row.thinking && row.requested !== row.thinking ? `from ${row.requested}` : ""].filter(Boolean);
      const line = indent + cell(agents ? theme.italic?.(row.label) ?? row.label : row.label, roleWidth)
        + cell(theme.fg("text", row.name), modelWidth) + theme.fg("muted", level);
      const note = theme.fg(row.invalid || row.unavailable ? "error" : "muted", flags.join(" · "));
      if (!flags.length) lines.push(line);
      else if (visibleWidth(line) + 2 + visibleWidth(note) <= width) lines.push(line + "  " + note);
      else lines.push(line, indent + "  " + note);
      if (expanded) {
        const thinking = row.thinkingSource && row.thinkingSource !== row.source ? ` · thinking: ${row.thinkingSource}` : "";
        const levels = row.supported?.length ? ` · supports ${row.supported.join(", ")}` : "";
        lines.push(indent + "  " + theme.fg("dim", `${row.model ?? "—"} · ${row.source}${thinking}${levels}`));
      }
    }
  }
  return fitResultLines(lines, width, expanded, CARD_TEXT_COLUMN);
}
