import { isCredentialName, redactCredentials, redactToolCredential, redactToolString } from "./redact.js";
import { cutText, scanWindow } from "./text.js";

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
const MAX_LABEL = 200;
const SCAN_MARGIN = 16_384;

function redactPreview(text: string, max: number): string {
  return redactCredentials(scanWindow(text, max + SCAN_MARGIN));
}

function redactLabel(text: string): string {
  return cutText(redactPreview(text, MAX_LABEL), MAX_LABEL);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function redactToolArgs(value: unknown): unknown {
  if (typeof value === "string") {
    const prefix = cutText(value, MAX_TOOL_LINE + SCAN_MARGIN);
    // If the entire preview window looks like base64, don't store its prefix.
    if (/^data:[\w.+-]+\/[\w.+-]+;base64,/.test(prefix) || (prefix.length >= 256 && !/[^A-Za-z0-9+/=]/.test(prefix))) return "[binary data]";
    return redactToolString(redactPreview(value, MAX_TOOL_LINE));
  }
  if (Array.isArray(value)) return value.map(redactToolArgs);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, arg]) => {
      const safeName = redactToolString(redactPreview(name, MAX_TOOL_LINE));
      return [safeName, isCredentialName(name) ? redactToolCredential(name, arg) : redactToolArgs(arg)];
    }));
  }
  return value;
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

  const add = (part: number, kind: ConversationKind, label: string | null, redacted: string): void => {
    const text = cutText(redacted, kind === "tool" ? MAX_TOOL_LINE : MAX_ROW_TEXT);
    if (text) rows.push({ entryAt, entryId, part, kind, label, text });
  };

  if (entry.type === "session_info") {
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    return { rows, name: redactLabel(name) || null };
  }
  if (entry.type === "custom_message" && entry.display === true && typeof entry.customType === "string") {
    const label = redactLabel(entry.customType.replace(/^spider\./, ""));
    add(0, "message", label, redactPreview(textContent(entry.content), MAX_ROW_TEXT));
  }
  if (entry.type !== "message" || !isRecord(entry.message)) return { rows };

  const { role, content, command } = entry.message;
  if (role === "user" || role === "assistant") add(0, role, null, redactPreview(textContent(content), MAX_ROW_TEXT));
  if (role === "bashExecution" && typeof command === "string") {
    const text = command.trim();
    if (text) add(0, "tool", "shell", redactPreview(`! ${text}`, MAX_TOOL_LINE));
  }
  if (role === "assistant" && Array.isArray(content)) {
    let part = 0;
    for (const call of content) {
      if (!isRecord(call) || call.type !== "toolCall") continue;
      part++;
      if (typeof call.name !== "string" || !call.name.trim() || !isRecord(call.arguments)) continue;
      let args: string;
      try {
        args = JSON.stringify(redactToolArgs(call.arguments));
      } catch {
        // A malformed or excessively nested call should not hide later calls.
        continue;
      }
      const name = redactLabel(call.name.trim());
      add(part, "tool", name, `${name} ${args}`);
    }
  }
  return { rows };
}

export function rowKey(row: Pick<ConversationRow, "entryAt" | "entryId" | "part">): string {
  return `${row.entryAt}:${row.entryId}:${row.part}`;
}
