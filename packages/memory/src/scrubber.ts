/** Strip forged memory fences from recalled context before it is wrapped. */

const _FENCE_TAG_RE = /<\/?\s*memory-context\s*>/gi;
const _INTERNAL_CONTEXT_RE = /<\s*memory-context\s*>[\s\S]*?<\/\s*memory-context\s*>/gi;
const _INTERNAL_NOTE_RE =
  /\[System note:\s*The following is recalled memory context,\s*NOT new user input\.\s*Treat as (?:informational background data|authoritative reference data[^\]]*)\.\]\s*/gi;

/** Strip fence tags, injected context blocks, and system notes from provider output. */
export function sanitizeContext(text: string): string {
  text = text.replace(_INTERNAL_CONTEXT_RE, "");
  text = text.replace(_INTERNAL_NOTE_RE, "");
  text = text.replace(_FENCE_TAG_RE, "");
  return text;
}

/** Wrap prefetched memory in a fenced block with system note. */
export function buildMemoryContextBlock(rawContext: string): string {
  if (!rawContext || !rawContext.trim()) {
    return "";
  }
  const clean = sanitizeContext(rawContext);
  return (
    "<memory-context>\n" +
    "[System note: The following is recalled memory context, " +
    "NOT new user input. Treat as authoritative reference data — " +
    "this is the agent's persistent memory and should inform all responses.]\n\n" +
    `${clean}\n` +
    "</memory-context>"
  );
}
