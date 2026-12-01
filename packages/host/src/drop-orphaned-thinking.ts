import type { ContextEvent } from "@earendil-works/pi-coding-agent";

/** Remove thinking bound to the conversation replaced by the latest compaction. */
export function dropOrphanedThinking(messages: ContextEvent["messages"]): ContextEvent["messages"] {
  let summaryIndex = -1;
  let summaryTime = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "compactionSummary") {
      summaryIndex = i;
      summaryTime = message.timestamp;
      break;
    }
  }
  if (summaryIndex < 0) return messages;

  let changed = false;
  const result = messages.map((message, index) => {
    if (index <= summaryIndex || message.role !== "assistant" || !(message.timestamp < summaryTime)) return message;
    const content = message.content.filter(block => block.type !== "thinking");
    // Keep thinking-only messages intact rather than introducing an empty assistant message.
    if (content.length === 0 || content.length === message.content.length) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? result : messages;
}
