import type { SearchKind, SearchResultRow } from "@spider/context";
import { INJECTION_NOTE } from "@spider/memory";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { SpiderArgs } from "./dispatch";
import { toToolResult, type ToolResult } from "./result";
import { processToolContent, scrubToolData, type SafetyConfig } from "./routing/safety";

const ADAPTER_ACTIONS = ["search", "recall", "exec"] as const;
export const STRUCTURED_TOOL_NAMES: ReadonlySet<string> = new Set(ADAPTER_ACTIONS.map(action => `spider_${action}`));

const MAX_BYTES = 10_000;
const PAGE_BYTES = 8192;
const searchKinds = ["memory", "content", "session", "ledger", "status", "run", "conversation"] as const satisfies readonly SearchKind[];
const kinds = new Set(searchKinds);
const scopedKind = (kind: unknown) => kind === "ledger" || kind === "status";
const searchSelectors = {
  kinds: { type: "array", items: { type: "string", enum: searchKinds } },
  cursor: { type: "string", minLength: 1, maxLength: 4096, description: "Continue Ledger or status with the same filters and limit." },
  since: { type: "string", description: "Ledger and status: inclusive UTC date or timestamp ending in Z." },
  until: { type: "string", description: "Ledger and status: exclusive UTC date or timestamp ending in Z." },
};
const nullableId = Type.Union([Type.String(), Type.Null()]);
const nullableNumber = Type.Union([Type.Integer(), Type.Null()]);
const linkInfo = Type.Object({
  source: Type.Enum(["work", "event", "reference", "status"]),
  sessionId: Type.String(), time: Type.String(), workId: nullableId, eventId: nullableId,
  reportId: nullableId, sectionId: nullableId, version: nullableNumber, coveredRevision: nullableNumber,
}, { additionalProperties: false });
const hitSchema = Type.Object({
  id: Type.String(), kind: Type.Enum(searchKinds),
  source: Type.String(), title: Type.String(), snippet: Type.String(), info: Type.Optional(linkInfo),
}, { additionalProperties: false });
const hitOutput = Type.Object({
  outcome: Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("unavailable")]),
  hits: Type.Array(hitSchema), truncated: Type.Boolean(),
  cursor: Type.Optional(Type.String()), incomplete: Type.Optional(Type.Boolean()),
  unverified: Type.Optional(Type.Literal(true)), warning: Type.Optional(Type.String()),
}, { additionalProperties: false });
const execOutput = Type.Object({
  outcome: Type.Union(["exited", "signal", "spawn-error", "aborted", "timeout", "unknown", "error", "unavailable"].map(value => Type.Literal(value))),
  exitCode: Type.Union([Type.Integer(), Type.Null()]), output: Type.String(), truncated: Type.Boolean(),
}, { additionalProperties: false });

export interface AdapterTool {
  name: string;
  description: string;
  parameters: unknown;
  outputSchema?: unknown;
  exposure?: "codemode";
  execute(id: string, args: SpiderArgs, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<unknown>;
}
type Hit = Static<typeof hitSchema>;
const execOutcomes = new Set(["exited", "signal", "spawn-error", "aborted", "timeout", "unknown"]);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function hitsFor(action: "search" | "recall", details: unknown, args: SpiderArgs, config: SafetyConfig): Hit[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const hits: Hit[] = [];
  for (const row of details) {
    if (!row || typeof row !== "object") return undefined;
    const id = action === "search" ? row.id : row.uuid;
    const kind = action === "search" ? row.kind : "memory";
    if (typeof id !== "string" || !kinds.has(kind)) return undefined;
    const source = action === "search" ? row.source ?? `${kind}:${id}` : row.link ?? `memory:${args.scope === "global" ? "global" : "repo"}:${id}`;
    const title = action === "search" ? row.title : row.category;
    const snippet = action === "search" ? row.snippet : row.content;
    if (typeof source !== "string" || typeof title !== "string" || typeof snippet !== "string") return undefined;
    const hit: Hit = { id, kind, source, title, snippet: processToolContent(snippet, config).content };
    if (scopedKind(kind)) {
      if (!Value.Check(linkInfo, row.info)) return undefined;
      hit.info = row.info;
    }
    hits.push(hit);
  }
  return hits;
}

/** Keep valid JSON and complete Unicode code points inside the same 10 KB exec budget. */
function boundExec(value: { outcome: string; exitCode: number | null; output: string; truncated: boolean }) {
  if (bytes(value) <= MAX_BYTES) return value;
  const chars = Array.from(value.output);
  value.truncated = true;
  let low = 0, high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes({ ...value, output: chars.slice(0, mid).join("") }) <= MAX_BYTES) low = mid;
    else high = mid - 1;
  }
  return { ...value, output: chars.slice(0, low).join("") };
}

interface SearchPage { rows: SearchResultRow[]; cursor?: string; incomplete?: boolean; unverified?: true }

// The action sealed its cursor after the last returned row. Shorten only the
// duplicate text preview, never the hits or the cursor, and omit raw details.
function searchPage(text: string, hits: Hit[] | undefined, failed: boolean, page?: SearchPage) {
  const { cursor, incomplete, unverified } = page ?? {};
  const structuredContent: Static<typeof hitOutput> = {
    outcome: failed ? "error" : hits ? "ok" : "unavailable", hits: hits ?? [], truncated: false, incomplete, unverified,
    cursor: !failed && hits ? cursor : undefined,
  };
  const reply = {
    content: [{ type: "text" as const, text }], details: null, isError: failed || hits === undefined, structuredContent,
  };
  if (bytes(reply) <= PAGE_BYTES) return reply;
  reply.content[0].text = [
    incomplete && "Incomplete results.",
    unverified && "Ledger history unverified: check limit reached.",
    reply.isError ? "Search failed. Narrow the request." : `${structuredContent.hits.length} results. See structured hits.`,
    text.includes("Search the other kinds separately") && "Search the other kinds separately for more results.",
  ].filter(Boolean).join(" ");
  if (bytes(reply) <= PAGE_BYTES) return reply;
  // The scanner can add the same warning to every preview. Share it only
  // when necessary, and never strip a prefix present in the original data.
  if (page && hits) {
    const prefix = `${INJECTION_NOTE}\n\n`;
    const compact = hits.map((hit, index) => hit.snippet === prefix + page.rows[index].snippet
      ? { ...hit, snippet: page.rows[index].snippet } : hit);
    const warned = { ...reply, structuredContent: { warning: INJECTION_NOTE, ...structuredContent, hits: compact } };
    if (bytes(warned) <= PAGE_BYTES) return warned;
  }
  // An oversized producer must not advance the caller past unseen results.
  return { content: [{ type: "text", text: "Search page too large. Narrow the request." }], details: null,
    isError: true, structuredContent: { outcome: "error", hits: [], truncated: false } };
}

function structuredResult(action: "search" | "recall" | "exec", raw: ToolResult, args: SpiderArgs, config: SafetyConfig) {
  const text = processToolContent(raw.content.map(block => block.text).join(""), config).content;
  const details = scrubToolData(raw.details, config.secretScrub).value;
  const result = { ...raw, content: [{ type: "text" as const, text }], details };
  if (action !== "exec") {
    const page = action === "search" && Array.isArray(details?.rows) ? details : undefined;
    const hits = raw.isError ? [] : hitsFor(action, page?.rows ?? details, args, config);
    if (action === "search" && (page || args.cursor !== undefined ||
        (Array.isArray(args.kinds) && args.kinds.some(scopedKind)) ||
        (Array.isArray(details) && details.some(row => scopedKind(row?.kind))))) {
      return searchPage(text, hits, raw.isError, page);
    }
    const value = { outcome: raw.isError ? "error" : hits ? "ok" : "unavailable", hits: hits ?? [], truncated: false };
    while (bytes(value) > MAX_BYTES && value.hits.length) { value.hits.pop(); value.truncated = true; }
    return { ...result, isError: raw.isError || hits === undefined, structuredContent: value };
  }
  const data = details as Record<string, unknown> | null;
  const valid = data && execOutcomes.has(String(data.outcome)) &&
    (data.exitCode === null || Number.isSafeInteger(data.exitCode));
  const value = boundExec({
    outcome: valid ? String(data.outcome) : raw.isError ? "error" : "unavailable",
    exitCode: valid ? data.exitCode as number | null : null,
    output: text,
    truncated: text.includes("[output truncated at 10KB"),
  });
  return { ...result, isError: raw.isError || !valid, structuredContent: value };
}

/** No alternate services, active declarations or changes to the interactive spider tool. */
export function registerStructuredTools(
  pi: { registerTool(tool: AdapterTool): void }, spider: AdapterTool,
  safety: (args: SpiderArgs, ctx: unknown) => SafetyConfig,
): void {
  const properties = (spider.parameters as { properties: Record<string, unknown> }).properties;
  for (const action of ADAPTER_ACTIONS) {
    const keys = action === "search" ? ["query", "limit", "session", "around", "cwd"]
      : action === "recall" ? ["query", "category", "scope", "limit", "cwd"]
      : ["language", "code", "timeout", "background", "cwd"];
    const inputs = Object.fromEntries(keys.map(key => [key, properties[key]]));
    pi.registerTool({
      name: `spider_${action}`, exposure: "codemode",
      description: `Run spider ${action} with a bounded typed result. Inspect outcome before using the result.`,
      parameters: { type: "object", properties: action === "search" ? { ...inputs, ...searchSelectors } : inputs,
        ...(action === "exec" ? { required: ["language", "code"] } : {}) },
      outputSchema: action === "exec" ? execOutput : hitOutput,
      async execute(id, input, signal, onUpdate, ctx) {
        const args = { ...input, action };
        const config = safety(args, ctx);
        let result: ToolResult;
        try { result = await spider.execute(id, args, signal, onUpdate, ctx) as ToolResult; }
        catch (error) { result = toToolResult({ error: error instanceof Error ? error.message || "Tool failed (no message)" : String(error) || "Tool failed (no message)" }); }
        return structuredResult(action, result, args, config);
      },
    });
  }
}
