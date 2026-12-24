import { expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { convertToLlm, SessionManager, type ContextEventResult } from "@earendil-works/pi-coding-agent";
import spiderExtension from "../extension.js";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events.js";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model: Model<"openai-responses"> = {
  id: "fixture-model", name: "Fixture", provider: "github-copilot", api: "openai-responses",
  baseUrl: "https://example.invalid", reasoning: true, input: ["text"], cost, contextWindow: 8192, maxTokens: 1024,
};

function reply(): AssistantMessage {
  return {
    role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 30,
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    content: [
      { type: "thinking", thinking: "old reasoning", thinkingSignature: '{"type":"reasoning","id":"rs_old","encrypted_content":"fixture_ciphertext"}' },
      { type: "text", text: "I will read it.", textSignature: '{"v":1,"id":"msg_old"}' },
      { type: "toolCall", id: "call_read|fc_old", name: "read", arguments: { path: "notes.txt" }, thoughtSignature: "old signature" },
    ],
  };
}
const result: ToolResultMessage = {
  role: "toolResult", toolCallId: "call_read|fc_old", toolName: "read", isError: false, timestamp: 31,
  content: [{ type: "text", text: "notes" }],
};
const arrival = { role: "custom", customType: "spider-roam-arrival", display: true, timestamp: 20, content: "Moved." } as const;
const cleanContent = [
  { type: "text", text: "I will read it." },
  { type: "toolCall", id: "call_read", name: "read", arguments: { path: "notes.txt" } },
];

async function contextHook() {
  const { pi, hooks, ctx } = createHostSessionFixture({ cwd: process.cwd(), sessionId: "fixture", hasUI: false });
  await spiderExtension(pi, hostUnitPorts);
  return async (messages: AgentMessage[]) => {
    let changed: AgentMessage[] | undefined;
    for (const handler of hooks.get("context") ?? []) {
      const output = await handler({ type: "context", messages: changed ?? messages }, ctx) as ContextEventResult | undefined;
      changed = output?.messages ?? changed;
    }
    return changed;
  };
}

it.each(["openai-responses", "azure-openai-responses", "openai-codex-responses"] as const)(
  "keeps text and the tool pair without the old %s replay metadata",
  async api => {
    const assistant = { ...reply(), api };
    const messages = [assistant, result, arrival];
    const before = structuredClone(messages);
    expect(await (await contextHook())(messages)).toStrictEqual([
      { ...assistant, content: cleanContent }, { ...result, toolCallId: "call_read" }, arrival,
    ]);
    expect(messages).toStrictEqual(before);
  },
);

it("cleans both old visits at the last arrival and leaves the new visit untouched", async () => {
  const first = reply(), second = reply(), current = { ...reply(), timestamp: 10 };
  const back = { ...arrival, timestamp: 15, content: "Moved back." };
  const output = await (await contextHook())([first, arrival, second, back, current, result]);
  expect(output).toStrictEqual([
    { ...first, content: cleanContent }, arrival, { ...second, content: cleanContent }, back, current, result,
  ]);
  expect(output?.[4]).toBe(current);
  expect(output?.[5]).toBe(result);
});

it("returns no override without an arrival", async () => {
  const apply = await contextHook();
  const assistant = reply();
  expect(await apply([assistant, { ...arrival, customType: "other-extension" }])).toBeUndefined();
  expect(await apply([assistant, arrival])).toStrictEqual([{ ...assistant, content: cleanContent }, arrival]);
});

it("leaves Anthropic messages and their tool results alone", async () => {
  const assistant = reply();
  const claude: AssistantMessage = {
    ...reply(), api: "anthropic-messages", provider: "anthropic",
    content: [
      { type: "thinking", thinking: "Anthropic reasoning", thinkingSignature: "anthropic signature" },
      { type: "toolCall", id: "toolu_anthropic", name: "read", arguments: { path: "claude.txt" } },
    ],
  };
  const claudeResult = { ...result, toolCallId: "toolu_anthropic" };
  const output = await (await contextHook())([assistant, claude, claudeResult, arrival]);
  expect(output).toStrictEqual([{ ...assistant, content: cleanContent }, claude, claudeResult, arrival]);
  expect(output?.[1]).toBe(claude);
  expect(output?.[2]).toBe(claudeResult);
});

it("omits a thinking-only turn and Pi serializes the remaining tool pair without old item IDs", async () => {
  const assistant = reply();
  const thinkingOnly: AssistantMessage = { ...reply(), content: [assistant.content[0]], stopReason: "stop" };
  const messages = [thinkingOnly, assistant, result, arrival];
  const apply = await contextHook();
  const output = await apply(messages) ?? messages;
  const request = convertResponsesMessages(model, normalizeContext({ messages: convertToLlm(output) }), new Set([model.provider]));
  expect(JSON.stringify(request)).not.toMatch(/rs_old|msg_old|fc_old|fixture_ciphertext/);
  expect(request.filter(item => item.type === "function_call" || item.type === "function_call_output")).toEqual([
    expect.objectContaining({ type: "function_call", call_id: "call_read", arguments: '{"path":"notes.txt"}' }),
    expect.objectContaining({ type: "function_call_output", call_id: "call_read", output: "notes" }),
  ]);
  expect(output).toHaveLength(3);
});

it("uses the arrival projected by Pi until compaction removes the entire old prefix", async () => {
  const apply = await contextHook();
  const session = SessionManager.inMemory();
  const assistant = reply();
  const old = session.appendMessage(assistant);
  session.appendCustomMessageEntry(arrival.customType, arrival.content, true);
  const current = reply();
  const kept = session.appendMessage(current);
  session.appendCompaction("First summary", old, 100);
  const withArrival = session.buildSessionContext().messages;
  expect(withArrival).toContainEqual(expect.objectContaining({ role: "custom", customType: arrival.customType }));
  expect((await apply(withArrival))?.[1]).toEqual({ ...assistant, content: cleanContent });
  session.appendCompaction("Second summary", kept, 100);
  const withoutArrival = session.buildSessionContext().messages;
  expect(withoutArrival.map(message => message.role)).toEqual(["compactionSummary", "assistant"]);
  expect(await apply(withoutArrival)).toBeUndefined();
});

it("cleans inherited history in a forked child", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  try {
    const assistant = reply();
    const apply = await contextHook();
    expect(await apply([assistant])).toBeUndefined();
    expect(await apply([assistant, arrival])).toStrictEqual([{ ...assistant, content: cleanContent }, arrival]);
  } finally { vi.unstubAllEnvs(); }
});
