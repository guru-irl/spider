import type { ContextWithSystemEvent, ContextEventResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ROAM_ARRIVAL_MESSAGE_TYPE } from "./roam-arrival-card.js";

export function cleanMovedModelContext({ messages }: ContextWithSystemEvent, ctx: ExtensionContext): ContextEventResult | undefined {
  const arrival = messages.findLastIndex(message =>
    message.role === "custom" && message.customType === ROAM_ARRIVAL_MESSAGE_TYPE);
  let cutoff = 0;
  const positions = new Map<string, boolean[]>();
  if (arrival < 0) {
    const entries = ctx.sessionManager.getEntries();
    const boundary = entries.findLastIndex(entry => entry.type === "custom_message" && entry.customType === ROAM_ARRIVAL_MESSAGE_TYPE);
    if (boundary < 0) return undefined;
    cutoff = Date.parse(entries[boundary].timestamp);
    const earlier = new Set(entries.slice(0, boundary).map(entry => entry.id));
    // Pi clones messages; projection retains their source order, even after context edits.
    for (const { sourceEntry, messages: projected } of ctx.sessionManager.buildSessionProjection().entries)
      for (const message of projected) {
        const key = JSON.stringify(message), matches = positions.get(key) ?? [];
        matches.push(earlier.has(sourceEntry.id)); positions.set(key, matches);
      }
  }

  const calls = new Map<string, string>();
  let changed = false;
  const cleaned = messages.flatMap((message, index) => {
    if ((message.role !== "assistant" && message.role !== "toolResult") || message.content == null) return [message];
    const old = arrival >= 0 ? index < arrival : (positions.get(JSON.stringify(message))?.shift() ?? message.timestamp < cutoff);
    if (!old) return [message];
    if (message.role === "toolResult") {
      const toolCallId = calls.get(message.toolCallId);
      return [toolCallId === undefined ? message : { ...message, toolCallId }];
    }
    // All three APIs replay item IDs and encrypted reasoning through Pi's shared converter.
    if (message.api !== "openai-responses" && message.api !== "azure-openai-responses" && message.api !== "openai-codex-responses") return [message];
    changed = true;

    const content = message.content.flatMap<typeof message.content[number]>(block => {
      if (block.type === "thinking") return [];
      if (block.type === "text") return [{ type: "text", text: block.text }];
      const { thoughtSignature: _, ...call } = block;
      const id = call.id.split("|", 1)[0];
      if (id !== call.id) calls.set(call.id, id);
      return [{ ...call, id }];
    });
    // A thinking-only turn cannot have a tool result to preserve.
    return content.length === 0 ? [] : [{ ...message, content }];
  });
  return arrival < 0 && !changed ? undefined : { messages: cleaned };
}
