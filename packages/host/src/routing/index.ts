import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionIdFromCtx } from "@spider/subagents";
import { recordIntent, recordResult, correlateResult, isExempt, REMOTE_ACTIVITY_WARNING } from "./tracking";
import { guardForegroundSleep } from "./sleep-guard";
import { processToolContent, sanitizeIntentPayload, scrubToolData } from "./safety";
import { ContentStore } from "@spider/context";
import { capBytes } from "../../../context/src/truncate.js";
import { registerEditWriteOverrides, registerReadOverride, type FileRenderTracking, type OverrideDeps } from "./overrides";
import { hasRemoteFileTarget, isFileTool } from "../herdr/file-tools.js";
import { packExecMessage } from "../exec-session-storage";

export interface RoutingConfig {
  tracking: boolean;
  secretScrub: boolean;
  injectionScan: boolean;
  autoIndexThreshold: number;
}

export interface RoutingDeps extends OverrideDeps {
  config: RoutingConfig;
}

export const DEFAULT_ROUTING_CONFIG: RoutingConfig = {
  tracking: true,
  secretScrub: true,
  injectionScan: true,
  autoIndexThreshold: 10_000,
};

const OVERRIDDEN = new Set(["edit", "write"]); // their override already records the after-event

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content.filter((p: any) => p?.type === "text").map((p: any) => p.text ?? "").join("");
}

export function registerRouting(pi: ExtensionAPI, deps: RoutingDeps): void {
  // Only keep the latest assistant message's remote display arguments. Pi
  // notifies extensions of the final message before completing streamed rows.
  const finalized = new Map<string, { on: unknown; path: unknown; offset: unknown; limit: unknown }>();
  const rendering: FileRenderTracking = { finalRemoteArgs: id => finalized.get(id), pendingEdits: new Map() };
  registerReadOverride(pi, deps, rendering);
  registerEditWriteOverrides(pi, deps, rendering);

  const routeToolCall = (event: any, ctx: ExtensionContext) => {
    if (deps.admitted?.() === false) return { block: true, reason: "Session ownership is not available; run /spider roam doctor." };
    const tool = event?.toolName;
    if (isExempt(tool)) {
      return guardForegroundSleep(event.input, sessionIdFromCtx(ctx) || deps.getSessionId(), tool);
    }
    if (!tool || isExempt(tool) || !deps.config.tracking) return;
    recordIntent(deps.db, { sessionId: deps.getSessionId(), tool, payload: sanitizeIntentPayload(event.input),
      toolCallId: event.toolCallId, parentToolCallId: event.parentToolCallId });
    return;
  };
  pi.on("tool_call", routeToolCall);

  pi.on("message_start", event => {
    if (event.message.role !== "assistant") return;
    finalized.clear();
    rendering.pendingEdits.clear();
  });
  pi.on("tool_execution_end", event => { rendering.pendingEdits.delete(event.toolCallId); });
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") {
      finalized.clear();
      for (const call of event.message.content) {
        if (call.type !== "toolCall" || !isFileTool(call.name) || !hasRemoteFileTarget(call.arguments?.on)) continue;
        const { on, path, offset, limit } = call.arguments;
        finalized.set(call.id, { on, path, offset, limit });
      }
    }
    if (deps.admitted?.() === false) return undefined;
    const message = packExecMessage(event.message);
    return message ? { message } : undefined;
  });

  pi.on("tool_result", (event: any) => {
    if (deps.admitted?.() === false) return;
    const tool = event?.toolName;
    if (!tool) return;
    const confirmedRemoteChange = !event.isError && OVERRIDDEN.has(tool) && hasRemoteFileTarget(event.input?.on);
    let accountingFailed = false;
    const account = (write: () => boolean | void) => {
      try {
        if (write() === false && confirmedRemoteChange) accountingFailed = true;
      } catch (error) {
        if (!confirmedRemoteChange) throw error;
        accountingFailed = true;
      }
    };
    let config: RoutingConfig | undefined;
    account(() => { config = deps.config; });
    // Even if local configuration is unavailable, scrub the remote reply.
    const safety = config ?? DEFAULT_ROUTING_CONFIG;
    const text = textOf(event.content);
    const scan = !isExempt(tool) || (tool === "spider" && ["search", "recall", "exec"].includes(event.input?.action));
    const safe = processToolContent(text, scan ? safety : { ...safety, injectionScan: false });
    let cleanText = safe.content;
    if (tool === "spider" && event.input?.action === "exec" && Buffer.byteLength(cleanText) > 10_000) {
      const at = cleanText.lastIndexOf("\n\n… [output truncated at 10KB");
      const suffix = capBytes(at < 0 ? "\n[output truncated at 10KB]" : cleanText.slice(at), 3000);
      cleanText = capBytes(at < 0 ? cleanText : cleanText.slice(0, at), 10_000 - Buffer.byteLength(suffix)) + suffix;
    }
    const details = scrubToolData(event.details, safety.secretScrub);
    const structured = scrubToolData(event.structuredContent, safety.secretScrub);
    if (isExempt(tool)) {
      if (cleanText !== text || details.changed || structured.changed) return { content: [{ type: "text", text: cleanText }], details: details.value, structuredContent: structured.value };
      return;
    }
    // Storage checks are independent of display-scrubbing settings.
    if (config && safe.content && safe.content.length >= config.autoIndexThreshold) {
      account(() => {
        try {
          const db = deps.db;
          if (!db) return false;
          db.withRetry(() => new ContentStore(db).indexContent({ content: text, source: `tool:${tool}` }));
          return true;
        } catch { return false; } // Auto-indexing is best effort.
      });
    }
    if (config?.tracking) {
      account(() => {
        const activity = { sessionId: deps.getSessionId(), tool, flagged: safe.flagged,
          toolCallId: event.toolCallId, parentToolCallId: event.parentToolCallId };
        if (OVERRIDDEN.has(tool)) correlateResult(deps.db, activity);
        else recordResult(deps.db, activity);
      });
    }
    accountingFailed &&= event.details?.activityAccountingFailed !== true;
    const content = safe.changed ? [{ type: "text", text: safe.content }] : event.content;
    if (safe.changed || details.changed || structured.changed || accountingFailed) return {
      content: accountingFailed ? [...content, { type: "text", text: `\n${REMOTE_ACTIVITY_WARNING}` }] : content,
      details: accountingFailed ? { ...details.value, activityAccountingFailed: true } : details.value, structuredContent: structured.value,
    };
    return;
  });
}
