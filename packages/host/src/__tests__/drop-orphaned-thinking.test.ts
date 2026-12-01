import { describe, expect, it } from "vitest";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { dropOrphanedThinking } from "../drop-orphaned-thinking";

const summary = (timestamp: number) => ({
  role: "compactionSummary" as const, summary: "summary", tokensBefore: 100, timestamp,
});
const assistant = (timestamp: number, content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant", timestamp, content, api: "anthropic-messages", provider: "anthropic", model: "example",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
});
const think = { type: "thinking" as const, thinking: "reasoning", thinkingSignature: "signature" };
const text = { type: "text" as const, text: "answer" };
const call = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "x" } };

describe("dropOrphanedThinking", () => {
  it("returns the original array without a compaction", () => {
    const messages: ContextEvent["messages"] = [assistant(1, [think, text])];
    expect(dropOrphanedThinking(messages)).toBe(messages);
  });

  it("removes old thinking while preserving text, tool calls, order and input", () => {
    const kept = assistant(99, [think, text, think, call, text]);
    const user = { role: "user" as const, content: "hi", timestamp: 2 };
    const messages: ContextEvent["messages"] = [summary(100), user, kept];
    const result = dropOrphanedThinking(messages);
    expect(result).not.toBe(messages);
    expect(result[0]).toBe(messages[0]);
    expect(result[1]).toBe(user);
    expect(result[2]).toEqual({ ...kept, content: [text, call, text] });
    expect(kept.content).toEqual([think, text, think, call, text]);
  });

  it("leaves new and same-time assistant messages untouched", () => {
    const later = assistant(101, [think, text]);
    const sameTime = assistant(100, [think, text]);
    const messages: ContextEvent["messages"] = [summary(100), later, sameTime];
    expect(dropOrphanedThinking(messages)).toBe(messages);
  });

  it("removes redacted and signature-only thinking", () => {
    const redacted = { type: "thinking" as const, thinking: "", thinkingSignature: "opaque", redacted: true };
    const signatureOnly = { type: "thinking" as const, thinking: "", thinkingSignature: "sig" };
    const kept = assistant(1, [redacted, text, signatureOnly, call]);
    const result = dropOrphanedThinking([summary(2), kept]);
    expect(result[1]).toEqual({ ...kept, content: [text, call] });
  });

  it("leaves a thinking-only message untouched rather than producing empty content", () => {
    const kept = assistant(1, [think]);
    const messages: ContextEvent["messages"] = [summary(2), kept];
    expect(dropOrphanedThinking(messages)).toBe(messages);
    expect(messages[1]).toBe(kept);
  });

  it("is idempotent and returns the same array on the second pass", () => {
    const first = dropOrphanedThinking([summary(2), assistant(1, [think, text])]);
    expect(dropOrphanedThinking(first)).toBe(first);
  });

  it("uses only the last summary and does not change messages before it", () => {
    const earlier = assistant(10, [think, text]);
    const kept = assistant(25, [think, text]);
    const recent = assistant(31, [think, text]);
    const messages: ContextEvent["messages"] = [summary(20), earlier, summary(30), kept, recent];
    const result = dropOrphanedThinking(messages);
    expect(result[1]).toBe(earlier);
    expect(result[3]).toEqual({ ...kept, content: [text] });
    expect(result[4]).toBe(recent);
  });
});
