import type { ContextEvent, ContextEventResult } from "@earendil-works/pi-coding-agent";
import { ROAM_ARRIVAL_MESSAGE_TYPE } from "./roam-arrival-card.js";

export function cleanMovedModelContext({ messages }: ContextEvent): ContextEventResult | undefined {
  const arrival = messages.findLastIndex(message =>
    message.role === "custom" && message.customType === ROAM_ARRIVAL_MESSAGE_TYPE);
  // If compaction removed the arrival, it also removed all messages before it.
  if (arrival < 0) return undefined;

  const calls = new Map<string, string>();
  return {
    messages: messages.flatMap((message, index) => {
      if (index >= arrival) return [message];
      if (message.role === "toolResult") {
        const toolCallId = calls.get(message.toolCallId);
        return [toolCallId === undefined ? message : { ...message, toolCallId }];
      }
      // All three APIs replay item IDs and encrypted reasoning through Pi's shared converter.
      if (message.role !== "assistant" || (message.api !== "openai-responses" &&
          message.api !== "azure-openai-responses" && message.api !== "openai-codex-responses")) return [message];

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
    }),
  };
}
