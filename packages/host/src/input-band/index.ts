import type { CompactionEntry, ExtensionAPI, ExtensionUIContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isIconStyle } from "@spider/ui";
import { createBandEditor } from "./editor.js";
import { installSelectionHighlight } from "./selection.js";
import { installKittyRedraw } from "./kitty-redraw.js";
import { installTranscriptBands } from "./transcript.js";
import { installPendingBands } from "./pending.js";
import { installQueueOrder } from "./queue-order.js";
import { installCompactionCard } from "./compaction-card.js";
import { installCacheMissNotice } from "./cache-miss.js";
import { installCacheWarmNotice } from "./cache-warm.js";
import { compactionBill, compactionModel, openCompactionReader } from "./compaction-reader.js";
import { installMoonStatus, installQuietCompactionQueue } from "./status.js";
import { installReloadBand } from "./reload.js";
import type { CompactionStatusState } from "../compaction/index.js";
import { compactionModelLabel } from "../compaction/config.js";
import { sessionHistory, type HistoryRead } from "../session-history.js";

type Pi = typeof import("@earendil-works/pi-coding-agent");
type PiTui = typeof import("@earendil-works/pi-tui");
export type InputBandHost = Pick<Pi, "CustomEditor"> & { piVersion?: string } & Partial<Pick<Pi,
  "InteractiveMode" | "UserMessageComponent" | "AssistantMessageComponent" | "ToolExecutionComponent" | "CustomMessageComponent" |
  "BranchSummaryMessageComponent" | "CompactionSummaryMessageComponent" | "SkillInvocationMessageComponent"> &
  Pick<PiTui, "Box" | "Text" | "Markdown" | "Spacer" | "TruncatedText">>;

function* editorPrompts(entries: readonly SessionEntry[]): Iterable<string> {
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const { content } = entry.message;
    const text = typeof content === "string" ? content
      : content?.flatMap(block => block.type === "text" ? [block.text] : []).join("");
    if (text) yield text;
  }
}

function billingDetails(entry: CompactionEntry | undefined) {
  return entry && { model: (entry.details as { summaryModel?: unknown } | undefined)?.summaryModel, timestamp: entry.timestamp };
}

export function registerInputBand(pi: Pick<ExtensionAPI, "on">, host: InputBandHost, readConfig: (cwd: string) => Record<string, unknown>,
  compactionStatus?: CompactionStatusState): void {
  const BandEditor = createBandEditor(host.CustomEditor);
  let releaseTranscript: (() => void) | undefined;
  let releaseEditor: (() => void) | undefined;
  let releasePending: (() => void) | undefined;
  let releaseQueueOrder: (() => void) | undefined;
  let releaseCompaction: (() => void) | undefined;
  let releaseCacheWarm: (() => void) | undefined;
  let releaseCacheMiss: (() => void) | undefined;
  let releaseStatus: (() => void) | undefined;
  let releaseQueueStatus: (() => void) | undefined;
  let releaseReload: (() => void) | undefined;
  let releaseViewport: (() => void) | undefined;
  pi.on("session_start", (event, ctx) => {
    releaseEditor?.();
    releaseEditor = undefined;
    releaseViewport?.();
    releaseViewport = undefined;
    releaseTranscript?.();
    releaseTranscript = undefined;
    releasePending?.();
    releasePending = undefined;
    releaseQueueOrder?.();
    releaseQueueOrder = undefined;
    releaseCompaction?.();
    releaseCompaction = undefined;
    releaseCacheWarm?.();
    releaseCacheWarm = undefined;
    releaseCacheMiss?.();
    releaseCacheMiss = undefined;
    releaseStatus?.();
    releaseStatus = undefined;
    releaseQueueStatus?.();
    releaseQueueStatus = undefined;
    releaseReload?.();
    releaseReload = undefined;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    if (typeof ctx.ui.setWidget === "function") {
      ctx.ui.setWidget("spider-selection-highlight", tui => {
        releaseViewport?.();
        const releaseSelection = installSelectionHighlight(tui);
        const releaseKitty = installKittyRedraw(tui, host.piVersion);
        const release = () => { releaseKitty(); releaseSelection(); };
        releaseViewport = release;
        return { render: () => [], invalidate: () => {}, dispose: () => {
          release();
          if (releaseViewport === release) releaseViewport = undefined;
        } };
      });
    }
    const config = readConfig(ctx.cwd);
    const inputBand = config["ui.inputBand"] !== false;
    const style = config["ui.icons"];
    const iconStyle = () => isIconStyle(style) ? style : "text";
    const theme = () => ctx.ui.theme;
    const history = sessionHistory(ctx.sessionManager);
    const compactionEntry = (id: string | undefined, message: { summary: string; tokensBefore: number }): HistoryRead<CompactionEntry | undefined> => {
      if (history.kind === "unknown") return history;
      // Replayed cards have IDs. Only a live card without an ID uses the
      // latest checkpoint on the active path.
      const read = history.kind === "stock"
        ? { kind: "known" as const, value: id ? ctx.sessionManager?.getEntry(id) : ctx.sessionManager?.buildContextEntries()[0] }
        : id ? history.compaction(id) : history.latestCompaction();
      if (read.kind === "unknown") return read;
      const entry = read.value;
      return { kind: "known", value: entry?.type === "compaction" && entry.summary === message.summary && entry.tokensBefore === message.tokensBefore
        ? entry : undefined };
    };
    releaseCacheWarm = installCacheWarmNotice(host, theme);
    releaseCacheMiss = installCacheMissNotice(host, { theme, iconStyle, model: () => ctx.model });
    releaseCompaction = installCompactionCard(host, {
      theme, iconStyle,
      describe: (id, message) => {
        const read = compactionEntry(id, message);
        if (read.kind === "unknown") return { billing: () => read };
        const model = compactionModel(ctx, read.value);
        // Keep the stock reads at their original call sites. A windowed
        // layout keeps only attribution, not a decoded entry or its details.
        if (history.kind === "stock") return { model, billing: () => {
          const current = compactionEntry(id, message);
          return current.kind === "unknown" ? current : { kind: "known", value: billingDetails(current.value) };
        } };
        const bill = billingDetails(read.value);
        return { model, entryId: read.value?.id, billing: () => ({ kind: "known", value: bill }) };
      },
      open: typeof ctx.ui.custom === "function" ? (id, message, bill) => {
        const read = compactionEntry(id, message);
        if (read.kind === "unknown") { ctx.ui.notify("Compaction history is unavailable.", "error"); return; }
        const entry = read.value;
        void openCompactionReader(ctx.ui, { ...message,
          timestamp: entry?.timestamp ?? message.timestamp,
          model: compactionModel(ctx, entry), bill: compactionBill(entry) ?? (bill ? { tokens: bill.tokens } : undefined),
        }).catch(() => ctx.ui.notify("Could not open the compaction summary.", "error"));
      } : undefined,
    });
    releaseStatus = installMoonStatus(host, theme, iconStyle, () => {
      if (compactionStatus) compactionStatus.fallback = false;
      let values: Record<string, unknown> = {};
      try { values = readConfig(ctx.cwd); } catch { /* Pi keeps its own model on config errors. */ }
      const usage = ctx.getContextUsage();
      return { label: compactionModelLabel(ctx, values), fallbackLabel: compactionModelLabel(ctx, {}),
        fallback: () => compactionStatus?.fallback === true,
        percent: usage?.percent ?? undefined, trigger: compactionStatus?.current };
    });
    releaseQueueStatus = installQuietCompactionQueue(host);
    releaseTranscript = installTranscriptBands(host, { inputBand, theme, iconStyle });
    if (inputBand) {
      releasePending = installPendingBands(host, theme, iconStyle);
      releaseQueueOrder = installQueueOrder(host);
      releaseReload = installReloadBand(host, theme, iconStyle);
    }
    if (!inputBand || typeof ctx.ui.getEditorComponent !== "function" || ctx.ui.getEditorComponent() !== undefined) return;
    // Pi seeds the band after first startup. Reloads keep the shared history.
    // On session switches Pi already seeded its default editor before binding.
    const seed = event.reason !== "startup" && event.reason !== "reload";
    let prompts: string[] | undefined;
    if (seed && history.kind !== "stock") {
      const context = history.kind === "windowed" ? history.contextEntries() : history;
      if (context.kind === "unknown") { ctx.ui.notify("Editor history is unavailable.", "warning"); return; }
      prompts = Array.from(editorPrompts(context.value));
    }
    const factory: NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]> = (tui, theme, keys) => {
      const editor = new BandEditor(tui, theme, keys, () => ctx.ui.theme);
      if (seed && history.kind === "stock") {
        for (const prompt of editorPrompts(ctx.sessionManager.buildContextEntries())) editor.addToHistory(prompt);
      } else if (prompts) {
        for (const prompt of prompts) editor.addToHistory(prompt);
        prompts = undefined;
      }
      return editor;
    };
    ctx.ui.setEditorComponent(factory);
    releaseEditor = () => {
      if (ctx.ui.getEditorComponent() === factory) ctx.ui.setEditorComponent(undefined);
    };
  });
  pi.on("session_shutdown", () => {
    releaseEditor?.(); releaseEditor = undefined;
    releaseViewport?.(); releaseViewport = undefined;
    releaseTranscript?.(); releaseTranscript = undefined;
    releasePending?.(); releasePending = undefined;
    releaseQueueOrder?.(); releaseQueueOrder = undefined;
    releaseCompaction?.(); releaseCompaction = undefined;
    releaseCacheWarm?.(); releaseCacheWarm = undefined;
    releaseCacheMiss?.(); releaseCacheMiss = undefined;
    releaseStatus?.(); releaseStatus = undefined;
    releaseQueueStatus?.(); releaseQueueStatus = undefined;
    releaseReload?.(); releaseReload = undefined;
  });
}
