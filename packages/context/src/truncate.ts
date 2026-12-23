/*
 * Derived from context-mode by Mert Koseoglu.
 * Copyright 2026 Mert Koseoglu. Licensed under the Elastic License 2.0.
 * Modified for spider. See ../LICENSE for the license terms.
 */

/**
 * truncate — Pure string truncation and escaping utilities for context-mode.
 *
 * These helpers are used by the core ContentStore (chunking) and
 * SessionDB (snapshot building). They are extracted here so any
 * consumer can import them without pulling in the full store or executor.
 */

// ─────────────────────────────────────────────────────────
// Internal: byte-safe prefix
// ─────────────────────────────────────────────────────────

/**
 * Return the longest character-prefix of `str` whose UTF-8 encoding is at
 * most `maxBytes` bytes. Uses binary search to avoid O(n²) scanning. Returns
 * "" when `maxBytes` is <= 0 so callers never exceed their budget.
 *
 * Guards against splitting a UTF-16 surrogate pair: if the prefix would end
 * on a lone high surrogate, back off one code unit so the result round-trips
 * through UTF-8 without producing a U+FFFD replacement character.
 */
function byteSafePrefix(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str) <= maxBytes) return str;

  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  // If we landed between a high and low surrogate, back off so the prefix
  // ends on a valid code point boundary.
  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return str.slice(0, lo);
}

// ─────────────────────────────────────────────────────────
// Char-count prefix (UTF-16 surrogate-safe)
// ─────────────────────────────────────────────────────────

/**
 * Return a prefix of `str` no longer than `maxChars` UTF-16 code units, with
 * the cut backed off by one unit if it would split a surrogate pair. Mirrors
 * the surrogate-safety semantics of the internal `byteSafePrefix`, but uses
 * a character budget rather than a byte budget.
 *
 * Use this instead of bare `str.slice(0, n)` whenever the result is later
 * JSON-encoded for an RFC 8259-strict consumer (e.g. tool_result payloads
 * sent back to the host LLM API). `JSON.stringify` will emit a lone high
 * surrogate as a literal `\uD8xx` escape, which is invalid JSON.
 *
 * @param str      - Input string.
 * @param maxChars - Hard cap in UTF-16 code units.
 */
export function charSafePrefix(str: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (str.length <= maxChars) return str;

  let end = maxChars;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

// ─────────────────────────────────────────────────────────
// maxBytes guard
// ─────────────────────────────────────────────────────────

/**
 * Return `str` unchanged if it fits within `maxBytes`, otherwise return a
 * byte-safe slice with an ellipsis appended. Useful for single-value fields
 * (e.g., tool response strings) where head+tail splitting is not needed.
 *
 * The returned string is always <= `maxBytes` bytes. When `maxBytes` is
 * smaller than the ellipsis marker, the marker itself is byte-safely truncated.
 *
 * @param str      - Input string.
 * @param maxBytes - Hard byte cap.
 */
export function capBytes(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str) <= maxBytes) return str;

  const marker = "...";
  const markerBytes = Buffer.byteLength(marker);

  if (maxBytes <= markerBytes) return byteSafePrefix(marker, maxBytes);

  return byteSafePrefix(str, maxBytes - markerBytes) + marker;
}
