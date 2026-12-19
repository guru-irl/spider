// Shared Spider UI. Glyphs come from the selected icon style; colours use pi theme tokens.

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component } from "./component";
import { fitResultLines } from "./renderers/types";
import { cardTitleIcon, icon, type IconStyle } from "./icons.js";
export type { Component } from "./component";
export { cachedLines } from "./component";
export { paintedChildHeights, joinToolCards } from "./tool-card-join.js";
export { bindHalfBox, bindToolCardShell, edgeInk, halfEdge, isHalfEdge, isImageRow, stripRow } from "./tool-card-edge.js";
export { foregroundFromBackground, reopenBackground } from "./ansi.js";
export { renderOpaquePill } from "./highlight.js";
export { ICON_STYLES, ACTIVITY_FRAMES, BAND_GLYPHS, REPLY_FRAME, cardTitleIcon, icon, isIconStyle, type IconStyle, type IconRole } from "./icons.js";
export { formatRunUsage, formatCompactionCount } from "./agents/usage";

// Phase 0 kept a static ANSI token table; that is gone. Colour is NEVER hardcoded here —
// all spider colouring flows through pi's live theme tokens via the ThemeAdapter (piTheme).
// The only "token" left is the box-drawing rule char used by SectionRule (not a colour).
const DEFAULT_TOKENS: Record<string, string> = {
  rule: "─",
};

export const theme: { glyph: string; token(name: string): string } = {
  glyph: icon("text", "spider"),
  token(name: string): string {
    return DEFAULT_TOKENS[name] ?? "";
  },
};

function clamp(s: string, width: number): string {
  return truncateToWidth(s, width, "…");
}

export function SectionRule(title?: string, iconStyle?: IconStyle, tool?: string): Component {
  return {
    render(width: number): string[] {
      const glyph = tool === undefined ? icon(iconStyle, "spider") : cardTitleIcon(iconStyle, tool);
      const label = title ? ` ${glyph} ${title} ` : ` ${glyph} `;
      const fill = theme.token("rule");
      const remaining = Math.max(0, width - visibleWidth(label));
      return [clamp(label + fill.repeat(remaining), width)];
    },
  };
}

export function Panel(opts: { title?: string; body: string[]; expanded?: boolean; iconStyle?: IconStyle; tool?: string }): Component {
  return {
    render(width: number): string[] {
      const out: string[] = [];
      if (opts.title) out.push(...SectionRule(opts.title, opts.iconStyle, opts.tool).render(width));
      if (opts.expanded) out.push(...fitResultLines(opts.body, width, true));
      else for (const line of opts.body) out.push(clamp(line, width));
      return out;
    },
  };
}

export function StatusLine(opts: { left?: string; right?: string }): Component {
  return {
    render(width: number): string[] {
      const left = opts.left ?? "";
      const right = opts.right ?? "";
      const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
      return [clamp(left + " ".repeat(gap) + right, width)];
    },
  };
}

export function LiveWidget(
  source: { subscribe(fn: () => void): () => void },
  render: (width: number) => string[],
): Component {
  let dirty = true;
  let last: string[] = [];
  let lastWidth = 0;
  source.subscribe(() => { dirty = true; });
  return {
    render(width: number): string[] {
      if (dirty || width !== lastWidth) {
        last = render(width);
        lastWidth = width;
        dirty = false;
      }
      return last;
    },
    invalidate() { dirty = true; },
  };
}

// ---- Phase 5: subagents footer + live grid ----
export * from "./agents/types";
export { AgentStore, projectRow, applyEvent } from "./agents/store";
export { FrameScheduler } from "./agents/coalesce";
export { diffLines, hasChanges } from "./agents/diff";
export { AgentFooter, formatDuration, formatAgentLine, shortModel } from "./agents/footer";
export { DockItems } from "./agents/dock-items";
export { AgentsTable } from "./agents/agents-table";
export { AgentList } from "./agents/agent-list";
export { renderGridCell } from "./agents/grid-cell";
export { MOON_CYCLE_MS, moonFrame } from "./components/spinner";
export { renderProgressBar } from "./components/progress-bar";
export { FULLSCREEN_READER_OVERLAY, ReaderPane, TabbedReader, type ReaderAnchor, type ReaderDocument, type ReaderEnvironment, type ReaderTab } from "./components/reader.js";
export { coverTranscript, prepareTranscriptCover } from "./components/cover-transcript.js";
export { DecisionScreen, renderDecisionPreview, type DecisionScreenPorts, type DecisionView, type ScreenDraft } from "./decisions/decision-screen.js";
export { StatusScreen, statusAge, type StatusSeenSnapshot, type StatusView } from "./decisions/status-screen.js";
export { renderStatusPullRequest, type StatusPullRequest } from "./decisions/status-pull-request.js";
export type { DockLink } from "./decisions/links.js";
export { renderDiffView } from "./components/diff-view";
export { renderTable } from "./components/table";
export { StartupHeader, type IntroTheme, type StartupFacts, type StartupResourceCounts, type StartupSessionStats } from "./components/intro-header.js";
export type { StartupUpdateNotice } from "./components/intro-updates.js";
export { DEFAULT_INTRO_STYLE, DEFAULT_UPDATE_NOTICE, isIntroStyle, isUpdateNoticeMode } from "./intro-style.js";
export { renderDocked, type DockedFacts, type DockedUsage } from "./components/docked.js";

// ---- Phase 8: per-action renderers ----
export type {
  RenderCtx, ExecKind, ExecDetails, ExecTransferDetails, IndexDetails, MemoryRecordView, MemoryCardDetails,
  RunView, RunResultDetails, MessageDetails,
} from "./renderers/types";
export { card, kv, statusIcon, sectionRule, fitResultLines, cardDetailIndent, cardMarker, CARD_TEXT_COLUMN, flushLeft } from "./renderers/types";
export { renderErrorResult } from "./renderers/error";
export { renderExecCall, renderExecResult } from "./renderers/exec";
export { terminalOutput } from "./renderers/terminal-output";
export { renderIndexResult } from "./renderers/index-fetch";
export { renderMessageResult } from "./renderers/message";
export { renderKillResult } from "./renderers/kill";
export type { KillDetails, KillResultLine } from "./renderers/kill";
export { renderEscalation } from "./renderers/escalation";
export type { EscalationDetails } from "./renderers/escalation";
export { renderMigrateResult } from "./renderers/migrate";
export type { MigrateDetails } from "./renderers/migrate";
export { renderBindResult } from "./renderers/bind";
export type { BindDetails } from "./renderers/bind";

// ---- Phase 8: observability + config screens ----
export { summarizeStats } from "./screens/stats-collect";
export type { StatsInput, StatsSummary, ModelStatRow } from "./screens/stats-collect";
export { renderStats, StatsView } from "./screens/stats-view";
export { renderInsights, InsightsView } from "./screens/insights-view";
export type { InsightGraphView } from "./screens/insights-view";
export { catalogRows, resolveDefault, MODEL_ROLES, CONFIGURABLE_MODEL_ROLES, isAgentModelRole } from "./screens/models-model";
export type { CatalogRow, TierGroup, ModelThinkingDisplay } from "./screens/models-model";
export { renderModels, ModelsView, renderAssignments, type ModelAssignment } from "./screens/models-view";
export { isAbsolutePathList } from "./screens/absolute-paths";
export { CONFIG_SCHEMA, createConfigSchema, getField, coerce, isToolSelectorList } from "./screens/config-schema";
export type { ConfigField, ConfigGroup, ConfigFieldType } from "./screens/config-schema";
export { buildConfigModel, readPath } from "./screens/config-model";
export type { ConfigFieldRow, ConfigGroupModel } from "./screens/config-model";
export { renderConfig, ConfigView } from "./screens/config-view";

export { ledgerScreen, type LedgerPage, type LedgerWork, type LedgerView, type LedgerAction } from "./screens/ledger.js";
