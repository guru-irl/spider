import { expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { convertToLlm, ExtensionRunner, SessionManager, type ContextEventResult } from "@earendil-works/pi-coding-agent";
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

async function contextFixture(sessionManager?: SessionManager) {
  const fixture = createHostSessionFixture({ cwd: process.cwd(), sessionId: "fixture", hasUI: false, sessionManager });
  await spiderExtension(fixture.pi, hostUnitPorts);
  if (sessionManager) Object.assign(fixture.ctx.sessionManager, { buildSessionProjection: () => sessionManager.buildSessionProjection() });
  return fixture;
}

async function contextHook(sessionManager?: SessionManager) {
  const { hooks, ctx } = await contextFixture(sessionManager);
  return async (messages: AgentMessage[]) => {
    let changed: AgentMessage[] | undefined;
    for (const type of ["context", "context_with_system"]) {
      for (const handler of hooks.get(type) ?? []) {
        const output = await handler({ type, messages: changed ?? messages }, ctx) as ContextEventResult | undefined;
        changed = output?.messages ?? changed;
      }
    }
    return changed;
  };
}

it("preserves the provider's cached prefix across prompt and tool updates after a move", async () => {
  const { hooks, ctx } = await contextFixture();
  const errors: unknown[] = [];
  // Use Pi's real dispatch, including its context/system folding behavior.
  const runner = { extensions: [{ path: "fixture", handlers: hooks }], createContext: () => ctx, emitError: (error: unknown) => errors.push(error) };
  const wire = async (messages: AgentMessage[]) => {
    const output = await ExtensionRunner.prototype.emitContext.call(runner as unknown as ExtensionRunner, messages);
    return convertResponsesMessages(model, normalizeContext({ messages: convertToLlm(output) }), new Set([model.provider]), {
      supportsMidConvoSystemMessages: true, supportsAdditionalTools: true,
    });
  };
  const system: AgentMessage = { role: "system", content: "Original prompt", toolsAdded: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }], timestamp: 1 };
  const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 2 });
  const newReply: AssistantMessage = { ...reply(), stopReason: "stop", content: [{ type: "text", text: "Done.", textSignature: '{"v":1,"id":"msg_new"}' }] };
  const first: AgentMessage[] = [system, user("First"), reply(), result, arrival, user("Second"), newReply];
  const update: AgentMessage = { role: "system", content: "", sections: { context: "New section" }, toolsAdded: [{ name: "grep", description: "grep", parameters: { type: "object", properties: {} } }], timestamp: 4 };
  const previous = await wire(first);
  const next = await wire([...first, update, user("Third")]);
  expect(previous.length).toBeGreaterThan(0);
  expect(next.slice(0, previous.length)).toEqual(previous);
  expect(JSON.stringify(next)).not.toMatch(/rs_old|msg_old|fc_old|fixture_ciphertext/);
  expect(JSON.stringify(next)).toContain("New section");
  expect(JSON.stringify(next)).toContain("grep");
  expect(errors).toEqual([]);
});

it("leaves a never-moved transcript unchanged through Pi's dispatcher", async () => {
  const { hooks, ctx } = await contextFixture();
  hooks.set("context", [() => undefined]);
  const errors: unknown[] = [];
  const runner = { extensions: [{ path: "fixture", handlers: hooks }], createContext: () => ctx, emitError: (error: unknown) => errors.push(error) };
  const messages: AgentMessage[] = [
    { role: "system", content: "Prompt", timestamp: 1 }, reply(),
    { role: "system", content: "Update", timestamp: 2 },
  ];
  const output = await ExtensionRunner.prototype.emitContext.call(runner as unknown as ExtensionRunner, messages);
  expect(output).toEqual(messages);
  expect(errors).toEqual([]);
});

it("cleans pre-arrival entries after a tree rewind without touching newer replies", async () => {
  const session = SessionManager.inMemory();
  const old = reply();
  const oldId = session.appendMessage(old);
  session.appendMessage(result);
  session.appendCustomMessageEntry(arrival.customType, arrival.content, true);
  session.branch(oldId);
  const newer = { ...reply(), content: [{ type: "text" as const, text: "New", textSignature: '{"v":1,"id":"msg_new"}' }] };
  session.appendMessage(newer); // Deliberately shares the old message's timestamp.
  const { hooks, ctx } = await contextFixture(session);
  const errors: unknown[] = [];
  const runner = { extensions: [{ path: "fixture", handlers: hooks }], createContext: () => ctx, emitError: (error: unknown) => errors.push(error) };
  const output = await ExtensionRunner.prototype.emitContext.call(runner as unknown as ExtensionRunner, session.buildSessionContext().messages);
  expect(output).toEqual([{ ...old, content: cleanContent }, newer]);
  expect(errors).toEqual([]);
});

it("uses entry order when a context edit hides an arrival between identical replies", async () => {
  const session = SessionManager.inMemory();
  const assistant = reply();
  session.appendMessage(assistant);
  session.appendMessage(result);
  const marker = session.appendCustomMessageEntry(arrival.customType, arrival.content, true);
  session.appendMessage(structuredClone(assistant));
  session.appendMessage(structuredClone(result));
  session.appendContextEdit(marker, null);
  const messages = session.buildSessionContext().messages;
  expect(messages.some(message => message.role === "custom" && message.customType === arrival.customType)).toBe(false);
  const output = await (await contextHook(session))(messages);
  expect(output).toEqual([{ ...assistant, content: cleanContent }, { ...result, toolCallId: "call_read" }, assistant, result]);
});

it("uses the last session arrival across rewound branches", async () => {
  const session = SessionManager.inMemory();
  const first = reply();
  const firstId = session.appendMessage(first);
  session.appendCustomMessageEntry(arrival.customType, "First move", true);
  session.branch(firstId);
  const second = { ...reply(), content: [{ type: "text" as const, text: "Second", textSignature: "msg_second" }] };
  const secondId = session.appendMessage(second);
  session.appendCustomMessageEntry(arrival.customType, "Second move", true);
  session.branch(secondId);
  const latest = { ...reply(), content: [{ type: "text" as const, text: "Latest", textSignature: "msg_latest" }] };
  session.appendMessage(latest);
  const output = await (await contextHook(session))(structuredClone(session.buildSessionContext().messages));
  expect(output).toEqual([{ ...first, content: cleanContent }, { ...second, content: [{ type: "text", text: "Second" }] }, latest]);
});

it("uses timestamps for messages that have no matching session entry", async () => {
  const session = SessionManager.inMemory();
  const start = session.appendMessage({ role: "user", content: "Start", timestamp: 1 });
  session.appendCustomMessageEntry(arrival.customType, arrival.content, true);
  const marker = session.getEntries().find(entry => entry.type === "custom_message");
  if (!marker) throw new Error("Missing fixture arrival");
  session.branch(start);
  const time = Date.parse(marker.timestamp);
  const older = { ...reply(), timestamp: time - 1 }, newer = { ...reply(), timestamp: time + 1 };
  const messages = [...session.buildSessionContext().messages, older, newer];
  const output = await (await contextHook(session))(messages);
  expect(output).toEqual([messages[0], { ...older, content: cleanContent }, newer]);
});

it.each([null, undefined])("leaves assistant content %s intact while cleaning other replies", async content => {
  const { content: _, ...rest } = reply();
  const malformed = (content === undefined ? rest : { ...rest, content }) as AssistantMessage;
  const assistant = reply();
  const output = await (await contextHook())([malformed, assistant, result, arrival]);
  expect(output).toStrictEqual([malformed, { ...assistant, content: cleanContent }, { ...result, toolCallId: "call_read" }, arrival]);
});

it.each([null, undefined])("leaves tool-result content %s intact while cleaning other replies", async content => {
  const { content: _, ...rest } = result;
  const malformed = (content === undefined ? rest : { ...rest, content }) as ToolResultMessage;
  const assistant = reply();
  const output = await (await contextHook())([assistant, malformed, arrival]);
  expect(output).toStrictEqual([{ ...assistant, content: cleanContent }, malformed, arrival]);
});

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
  const session = SessionManager.inMemory();
  const apply = await contextHook(session);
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
