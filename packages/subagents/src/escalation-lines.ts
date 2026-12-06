type EscalationSeverity = "blocked" | "question" | "warning";

export function parseEscalationLines(text: string): Array<{ severity: EscalationSeverity; summary: string }> {
  return text.split("\n").flatMap(line => {
    const match = /^ESCALATION\[(blocked|question|warning)\]:\s*(.+)$/i.exec(line);
    return match ? [{ severity: match[1].toLowerCase() as EscalationSeverity, summary: match[2].trim() }] : [];
  });
}

/** Visible text blocks only, in wire order. */
export function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("");
}
