import { redactCredentials } from "./redact.js";

export type ConversationKind = "user" | "assistant" | "tool" | "message";

export interface ConversationRow {
  entryAt: string;
  entryId: string;
  part: number;
  kind: ConversationKind;
  label: string | null;
  text: string;
}

export interface EntryRows {
  rows: ConversationRow[];
  name?: string | null;
}

export const MAX_ROW_TEXT = 65_536;
export const MAX_TOOL_LINE = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const blocks: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    const text = block.text.trim();
    if (text) blocks.push(text);
  }
  return blocks.join("\n");
}

export function entryRows(entry: unknown): EntryRows {
  const rows: ConversationRow[] = [];
  if (!isRecord(entry)) return { rows };
  const { id: entryId, timestamp: entryAt } = entry;
  if (typeof entryId !== "string" || !entryId || typeof entryAt !== "string" || !entryAt) return { rows };

  const add = (part: number, kind: ConversationKind, label: string | null, text: string): void => {
    if (!text) return;
    rows.push({
      entryAt, entryId, part, kind, label,
      text: redactCredentials(text).slice(0, kind === "tool" ? MAX_TOOL_LINE : MAX_ROW_TEXT),
    });
  };

  if (entry.type === "session_info") {
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    return { rows, name: name ? redactCredentials(name) : null };
  }
  if (entry.type === "custom_message" && entry.display === true && typeof entry.customType === "string") {
    const label = redactCredentials(entry.customType.replace(/^spider\./, ""));
    add(0, "message", label, textContent(entry.content));
  }
  if (entry.type !== "message" || !isRecord(entry.message)) return { rows };

  const { role, content, command } = entry.message;
  if (role === "user" || role === "assistant") add(0, role, null, textContent(content));
  if (role === "bashExecution" && typeof command === "string") {
    const text = command.trim();
    if (text) add(0, "tool", "shell", `! ${text}`);
  }
  if (role === "assistant" && Array.isArray(content)) {
    let part = 0;
    for (const call of content) {
      if (!isRecord(call) || call.type !== "toolCall") continue;
      part++;
      if (typeof call.name !== "string" || !call.name.trim() || !isRecord(call.arguments)) continue;
      let args: string;
      try {
        args = JSON.stringify(call.arguments);
      } catch {
        // A malformed or excessively nested call should not hide later calls.
        continue;
      }
      const name = call.name.trim();
      add(part, "tool", redactCredentials(name), `${name} ${args}`);
    }
  }
  return { rows };
}

export function rowKey(row: Pick<ConversationRow, "entryAt" | "entryId" | "part">): string {
  return `${row.entryAt}:${row.entryId}:${row.part}`;
}
