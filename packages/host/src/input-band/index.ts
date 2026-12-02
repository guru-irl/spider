import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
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
import { modelName } from "../model-name.js";

type Pi = typeof import("@earendil-works/pi-coding-agent");
type PiTui = typeof import("@earendil-works/pi-tui");
export type InputBandHost = Pick<Pi, "CustomEditor"> & { piVersion?: string } & Partial<Pick<Pi,
  "InteractiveMode" | "UserMessageComponent" | "AssistantMessageComponent" | "ToolExecutionComponent" | "CustomMessageComponent" |
  "BranchSummaryMessageComponent" | "CompactionSummaryMessageComponent" | "SkillInvocationMessageComponent"> &
  Pick<PiTui, "Box" | "Text" | "Markdown" | "Spacer" | "TruncatedText">>;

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
    const compactionEntry = (id: string | undefined, message: { summary: string; tokensBefore: number }) => {
      // Live compaction cards do not have a message ID. Pi just placed the
      // current compaction at the front of the active context.
      const entry = id ? ctx.sessionManager?.getEntry(id) : ctx.sessionManager?.buildContextEntries()[0];
      if (entry?.type === "compaction" && entry.summary === message.summary && entry.tokensBefore === message.tokensBefore) return entry;
    };
    releaseCacheWarm = installCacheWarmNotice(host, theme);
    releaseCacheMiss = installCacheMissNotice(host, { theme, iconStyle, model: () => ctx.model });
    releaseCompaction = installCompactionCard(host, {
      theme, iconStyle,
      model: (id, message) => compactionModel(ctx, compactionEntry(id, message)),
      billing: (id, message) => {
        const entry = compactionEntry(id, message);
        return entry && { model: (entry.details as { summaryModel?: unknown } | undefined)?.summaryModel, timestamp: entry.timestamp };
      },
      open: typeof ctx.ui.custom === "function" ? (id, message, bill) => {
        const entry = compactionEntry(id, message);
        void openCompactionReader(ctx.ui, { ...message,
          timestamp: entry?.timestamp ?? message.timestamp,
          model: compactionModel(ctx, entry), bill: compactionBill(entry) ?? (bill ? { tokens: bill.tokens } : undefined),
        }).catch(() => ctx.ui.notify("Could not open the compaction summary.", "error"));
      } : undefined,
    });
    releaseStatus = installMoonStatus(host, theme, iconStyle, () => {
      const model = ctx.model;
      const usage = ctx.getContextUsage();
      return { label: model ? modelName(ctx.modelRegistry, `${model.provider}/${model.id}`) ?? model.id : undefined,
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
    const factory: NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]> = (tui, theme, keys) => {
      const editor = new BandEditor(tui, theme, keys, () => ctx.ui.theme);
      // On session switches (new, resume, fork) Pi seeds its default editor before extensions bind.
      // At first startup Pi instead seeds the band itself after binding, and a reload keeps the shared history.
      if (event.reason !== "startup" && event.reason !== "reload") {
        for (const entry of ctx.sessionManager.buildContextEntries()) {
          if (entry.type !== "message" || entry.message.role !== "user") continue;
          const { content } = entry.message;
          const text = typeof content === "string" ? content
            : content?.flatMap(block => block.type === "text" ? [block.text] : []).join("");
          if (text) editor.addToHistory(text);
        }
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
