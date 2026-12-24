import type { ContextWithSystemEvent, ContextEventResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ROAM_ARRIVAL_MESSAGE_TYPE } from "./roam-arrival-card.js";

export function cleanMovedModelContext({ messages }: ContextWithSystemEvent, ctx: ExtensionContext): ContextEventResult | undefined {
  const arrival = messages.findLastIndex(message =>
    message.role === "custom" && message.customType === ROAM_ARRIVAL_MESSAGE_TYPE);
  // Rewinding to before the arrival takes it out of the context, but the session still has it.
  const last = ctx.sessionManager.getEntries().findLast(entry =>
    entry.type === "custom_message" && entry.customType === ROAM_ARRIVAL_MESSAGE_TYPE);
  if (arrival < 0 && !last) return undefined;
  const cutoff = last ? Date.parse(last.timestamp) : 0;

  const calls = new Map<string, string>();
  let changed = false;
  const cleaned = messages.flatMap<typeof messages[number]>((message, index) => {
    if (message.role !== "assistant" && message.role !== "toolResult") return [message];
    if (index >= arrival && message.timestamp >= cutoff) return [message];
    if (message.role === "toolResult") {
      const toolCallId = calls.get(message.toolCallId);
      return [toolCallId === undefined ? message : { ...message, toolCallId }];
    }
    if (message.content == null) return [message];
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
