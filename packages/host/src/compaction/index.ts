/**
 * Opt-in per-model compaction. Boundary drafts mirror pi's unexported recovery
 * cut correction and file helpers, verified against pi 0.87, 1.2.0, 1.5.2, 1.6.0, 1.10.0, 1.11.0 and 1.12.0.
 * Marked-hook checkpoint recovery is spider-specific. Re-run fuzz on upgrades.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  buildSessionProjection,
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
  findCutPoint,
  generateSummaryWithUsage,
  sessionEntryToContextMessages,
  SettingsManager,
  VERSION,
  type CompactionEntry,
  type ProjectedSessionEntry,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

import { SUMMARY_SECTION_NAMES, readCompactionConfig, compactionModelLabel } from './config.js';
import { legacyCompactionPath, legacyCompactionWarning } from './legacy.js';
import { modelName } from '../model-name.js';
import { showBusyCompaction } from '../input-band/status.js';
import { backgroundWarning } from '../warnings/index.js';
import { sessionHistory } from '../session-history.js';
import { fileTargetLabel, hasRemoteFileTarget, isFileTool } from '../herdr/file-tools.js';

function warn(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`spider-compaction: ${message.replace(/[\r\n]+/g, " ")}\n`);
}

/** Error messages can quote provider responses or model settings, including credentials. */
function diagnosticKind(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown error";
  const { code, name } = error as NodeJS.ErrnoException;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code)) return code;
  return typeof name === "string" && /^[a-zA-Z]{0,40}Error$/.test(name) ? name : "Error";
}

/** Map of "provider/id" -> compactAtPercent (0 < pct < 100). */
type ThresholdMap = Map<string, number>;

function normalizePercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // 0 (or below) disables; >= 100 is meaningless for an early trigger.
  if (value <= 0 || value >= 100) return null;
  return value;
}

// These file helpers are not root-exported by pi. File ops follow pi 1.2.0's
// compaction/utils.ts; extractFileOperations is minimally mirrored too.
// Also merge our marked hook details; pi itself merges only non-hook details,
// and foreign hook details stay excluded.
type SummaryMessages = Parameters<typeof generateSummaryWithUsage>[0];
function createFileOps() {
  return { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
}
function fileCalls(message: SummaryMessages[number]): ReadonlyArray<{ name: string; arguments?: Record<string, unknown> }> {
  if (message.role === "toolResult") {
    // Codemode records the calls it makes on the script's tool result.
    return (message as typeof message & { nestedCalls?: { calls: Array<{ name: string; arguments?: Record<string, unknown> }> } }).nestedCalls?.calls ?? [];
  }
  return message.role === "assistant" && Array.isArray(message.content) ? message.content.filter(block => block?.type === "toolCall") : [];
}
const operation = { read: "read", write: "written", edit: "edited" } as const;
function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: ReturnType<typeof createFileOps>) {
  if (!isFileTool(toolName) || typeof args?.path !== "string" || !args.path) return;
  fileOps[operation[toolName]].add(hasRemoteFileTarget(args.on) ? fileTargetLabel(args.on, args.path.replace(/^@/, '')) : args.path);
}

// Pi prepares its file sets before the hook and ignores `on`. Replace only the
// bare entries contributed by remote calls, preserving actual local touches
// and the preceding Pi checkpoint. This also covers stock fallback.
function qualifyPreparedFileOps(preparation: SessionBeforeCompactEvent['preparation'], previous: () => CompactionEntry | undefined) {
  const local = createFileOps();
  const remote: { kind: keyof typeof local; path: string; on: unknown }[] = [];
  for (const messages of [preparation.messagesToSummarize, preparation.turnPrefixMessages]) {
    for (const message of messages) for (const { name, arguments: args } of fileCalls(message)) {
      if (!isFileTool(name) || typeof args?.path !== 'string' || !args.path) continue;
      if (hasRemoteFileTarget(args.on)) remote.push({ kind: operation[name], path: args.path, on: args.on });
      else local[operation[name]].add(args.path);
    }
  }
  if (!remote.length) return;
  const checkpoint = previous();
  const details = !checkpoint?.fromHook ? checkpoint?.details as { readFiles?: string[]; modifiedFiles?: string[] } | undefined : undefined;
  if (Array.isArray(details?.readFiles)) for (const path of details.readFiles) local.read.add(path);
  if (Array.isArray(details?.modifiedFiles)) for (const path of details.modifiedFiles) local.edited.add(path);
  for (const { kind, path, on } of remote) {
    const files = preparation.fileOps[kind];
    if (!local[kind].has(path)) files.delete(path);
    files.add(fileTargetLabel(on, path.replace(/^@/, '')));
  }
}
function extractFileOperations(messages: SummaryMessages, previous?: CompactionEntry) {
  const fileOps = createFileOps();
  const details = previous?.details as { readFiles?: string[]; modifiedFiles?: string[]; source?: unknown } | undefined;
  if (previous && details && (!previous.fromHook ||
    (previous.fromHook === true && (details.source === "per-model-compaction" || details.source === "spider-compaction")))) {
    if (Array.isArray(details.readFiles)) for (const file of details.readFiles) fileOps.read.add(file);
    if (Array.isArray(details.modifiedFiles)) for (const file of details.modifiedFiles) fileOps.edited.add(file);
  }
  for (const message of messages) for (const call of fileCalls(message)) addFileOp(call.name, call.arguments, fileOps);
  return fileOps;
}
function computeFileLists(fileOps: ReturnType<typeof createFileOps>) {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  return {
    readFiles: [...fileOps.read].filter((file) => !modified.has(file)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}
/** Current-window last touches first, then the latest checkpoint's stored order. */
function computeMainFileLists(
  messages: SummaryMessages,
  preparedFileOps: ReturnType<typeof createFileOps>,
  previous: CompactionEntry | undefined,
  fileListCap: number,
) {
  const recent = createFileOps();
  const record = (name: string, args: Record<string, unknown> | undefined) => {
    // One set for both edit and write preserves their interleaved recency.
    addFileOp(name === "write" ? "edit" : name, args, recent);
  };
  for (const message of [...messages].reverse()) {
    for (const call of [...fileCalls(message)].reverse()) record(call.name, call.arguments);
  }
  const details = previous?.details as { readFiles?: string[]; modifiedFiles?: string[]; source?: unknown } | undefined;
  const eligible = previous && (!previous.fromHook || details?.source === "per-model-compaction" || details?.source === "spider-compaction");
  const earlier = eligible && details && (Array.isArray(details.readFiles) || Array.isArray(details.modifiedFiles))
    ? { readFiles: details.readFiles ?? [], modifiedFiles: details.modifiedFiles ?? [] }
    : computeFileLists(preparedFileOps);
  const modified = new Set([...recent.edited, ...earlier.modifiedFiles]);
  return {
    readFiles: [...new Set([...recent.read, ...earlier.readFiles])]
      .filter((file) => !modified.has(file)).slice(0, fileListCap || undefined),
    modifiedFiles: [...modified].slice(0, fileListCap || undefined),
  };
}

function formatFileOperations(readFiles: string[], modifiedFiles: string[]) {
  const sections: string[] = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
}

/** Estimates include section headings and whitespace; Progress is only a container. */
function measureMainSummary(summary: string, fileListText: string) {
  const sectionNames = SUMMARY_SECTION_NAMES;
  const summarySectionTokens: Record<string, number> = Object.fromEntries(sectionNames.map((name) => [name, 0]));
  // Only the plugin-owned suffix is excluded from section parsing. Model text is unchanged.
  const modelText = summary.slice(0, summary.length - fileListText.length);
  let section: string | undefined;
  let fence: { marker: string; length: number } | undefined;
  for (const line of modelText.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const content = line.replace(/\r?\n$/, "");
    const delimiter = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.marker && delimiter[1].length >= fence.length &&
        delimiter[2].trim() === "") fence = undefined;
    } else if (delimiter) {
      fence = { marker: delimiter[1][0], length: delimiter[1].length };
    } else {
      const heading = content.match(/^ {0,3}#{1,3}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
      if (heading) {
        const name = heading[1].replace(/^\*\*(.*?)\*\*$/, "$1").toLowerCase();
        if (name === "progress") section = undefined;
        else {
          const known = sectionNames.find((key) => key.toLowerCase() === name || (key === "Goal" && name === "goals"));
          if (known) section = known;
        }
      }
    }
    if (section) summarySectionTokens[section] += line.length / 4;
  }
  summarySectionTokens["File Lists"] = fileListText.length / 4;
  return { summarySectionTokens, summaryTotalTokens: summary.length / 4 };
}

// findCutPoint is root-exported, but findProjectedCutPoint is not. Mirror only
// its recovery-omission suffix correction, then redo adjacent-metadata inclusion.
function advanceRecoveryCut(entries: ProjectedSessionEntry[], start: number, cutIndex: number, keepRecentTokens: number) {
  let candidate = cutIndex;
  // Undo the exported finder's metadata inclusion to inspect its original candidate.
  while (candidate < entries.length && entries[candidate].sourceEntry.type !== "compaction" &&
    entries[candidate].messages.length === 0) candidate++;
  const suffix = entries.slice(candidate + 1);
  const isIntrinsicallyVisible = (entry: ProjectedSessionEntry) => entry.sourceEntry.type !== "context_edit" &&
    sessionEntryToContextMessages(entry.sourceEntry).length > 0;
  const isOmitted = (entry: ProjectedSessionEntry) => isIntrinsicallyVisible(entry) && entry.messages.length === 0;
  const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
  const hasExternalReplacement = suffix.some((entry) => entry.sourceEntry.type === "context_edit" &&
    entry.sourceEntry.replacement !== null && !omittedSuffixIds.has(entry.sourceEntry.targetId));
  if (hasExternalReplacement ||
    !suffix.some((entry) => entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry)) ||
    !suffix.every((entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry))) ||
    !entries[candidate]?.messages.some((message) => message.role !== "system" && message.role !== "toolResult") ||
    // Pi only exceeds the budget on a nonzero-token message, even when K is zero.
    entries.slice(start).reduce((sum, entry) => sum + entry.messages.reduce((tokens, message) => tokens + estimateTokens(message), 0), 0) < Math.max(1, keepRecentTokens)
  ) return cutIndex;
  cutIndex = candidate + 1;
  while (cutIndex > start && entries[cutIndex - 1].sourceEntry.type !== "compaction" &&
    entries[cutIndex - 1].messages.length === 0) cutIndex--;
  return cutIndex;
}

class SummaryAbortedError extends Error {}

/** Both paths summarize the complete history and any split prefix in one call. */
async function summarize(
  ctx: ExtensionContext,
  messages: SummaryMessages,
  model: Parameters<typeof generateSummaryWithUsage>[1],
  reserveTokens: number,
  signal: AbortSignal | undefined,
  customInstructions: string | undefined,
  previousSummary: string | undefined,
  thinking: Parameters<typeof generateSummaryWithUsage>[8],
  retry: Parameters<typeof generateSummaryWithUsage>[11],
  fileOps: ReturnType<typeof createFileOps>,
  fileLists?: ReturnType<typeof computeFileLists>,
  onStart?: () => void,
) {
  if (signal?.aborted) throw new SummaryAbortedError("compaction aborted");
  onStart?.();
  const summary = await generateSummaryWithUsage(
    messages, model, reserveTokens, undefined, undefined, signal,
    customInstructions, previousSummary, thinking,
    async (summaryModel, context, options) => {
      // Registry streaming resolves request-time Copilot auth and provider routing.
      const stream = ctx.modelRegistry.streamSimple(summaryModel, context, options);
      const response = await stream.result();
      if (response.stopReason === "aborted") {
        throw new SummaryAbortedError(`summarization ${response.rawStopReason ?? response.stopReason}`);
      }
      if (response.rawStopReason === "refusal") throw new Error("summarization refusal");
      return stream;
    },
    undefined, retry,
  );
  if (signal?.aborted) throw new SummaryAbortedError("compaction aborted");
  if (!summary.text.trim()) throw new Error("summarization returned no text");
  if (!/^#{1,3}\s*\**Goals?\b/im.test(summary.text)) {
    throw new Error("summarization did not return a structured summary");
  }
  const details = { ...(fileLists ?? computeFileLists(fileOps)), source: "spider-compaction" };
  return {
    summary: summary.text + formatFileOperations(details.readFiles, details.modifiedFiles),
    usage: summary.usage,
    details,
  };
}

async function managedSummary(
  ctx: ExtensionContext, config: ReturnType<typeof readCompactionConfig>, summaryModel: string,
  messages: SummaryMessages, reserveTokens: number, signal: AbortSignal | undefined,
  customInstructions: string | undefined, previousSummary: string | undefined,
  retry: Parameters<typeof generateSummaryWithUsage>[11], fileOps: ReturnType<typeof createFileOps>,
  previous: CompactionEntry | undefined,
  onStart?: () => void,
) {
  const separator = summaryModel.indexOf("/");
  const model = ctx.modelRegistry.find(summaryModel.slice(0, separator), summaryModel.slice(separator + 1));
  if (!model) throw new Error("model not found in registry");
  if (!ctx.modelRegistry.getAvailable().some((available) =>
    available.provider === model.provider && available.id === model.id)) {
    throw new Error("model not available (authentication or provider availability)");
  }
  const summary = await summarize(
    ctx, messages, model, Math.max(reserveTokens, Math.ceil(config.minSummaryOutputTokens / 0.8)), signal,
    customInstructions, previousSummary, config.summaryThinking, retry, fileOps,
    computeMainFileLists(messages, fileOps, previous, config.fileListCap), onStart,
  );
  const measurements = measureMainSummary(
    summary.summary, formatFileOperations(summary.details.readFiles, summary.details.modifiedFiles),
  );
  return { ...summary, details: { ...summary.details, summaryModel, summaryThinking: config.summaryThinking, ...measurements } };
}

export interface CompactionStatusState {
  current?: { label: string; percent: number; threshold: number };
  fallback?: boolean;
}

export interface CompactionDeps {
  readConfig: (cwd: string) => Record<string, unknown>;
  /** Inject a fixture path in tests instead of an environment override. */
  modelsPath?: string;
  status?: CompactionStatusState;
  admitted?(): boolean;
  beginManaged?(): () => void;
  onBusyCompaction?(ctx: ExtensionContext): void;
}

interface ContextReport {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  thresholds: { idle?: number; checkpoint?: number; warning?: number; compact: number } | null;
  stage: 'unknown' | 'unconfigured' | 'below' | 'checkpoint' | 'warning' | 'compact';
}

function contextThresholds(first: number, child: boolean): NonNullable<ContextReport['thresholds']> {
  if (child) return { compact: first };
  // Never advance a configured threshold, even one above 99%. At the
  // ceiling the highest due action wins over coincident warnings.
  const ceiling = Math.max(99, first);
  return { idle: first, checkpoint: first, warning: Math.min(first + 5, ceiling), compact: Math.min(first + 10, ceiling) };
}

function contextStage(percent: number | null, thresholds: ContextReport['thresholds']): ContextReport['stage'] {
  if (percent === null) return 'unknown';
  if (!thresholds) return 'unconfigured';
  if (percent >= thresholds.compact) return 'compact';
  if (thresholds.warning !== undefined && percent >= thresholds.warning) return 'warning';
  if (thresholds.checkpoint !== undefined && percent >= thresholds.checkpoint) return 'checkpoint';
  return 'below';
}

/** Parent and child paths share the single pi summary call. Registration is inert. */
export function registerCompaction(pi: ExtensionAPI, deps: CompactionDeps): (ctx: ExtensionContext) => ContextReport {
  const isChild = process.env.PI_SUBAGENT_CHILD === "1";
  const modelsPath = deps.modelsPath ?? join(getAgentDir(), 'models.json');
  const warnedSkipReasons = new Set<string>();
  let failedSummaryTokens: number | null | undefined;

  const admitted = () => isChild || deps.admitted?.() !== false;
  function busyWarning(ctx: ExtensionContext | undefined, message: string) {
    if (!isChild && ctx?.hasUI) backgroundWarning(ctx, `spider-compaction: ${message}`, "compaction");
    else warn(message);
  }
  function warnSkip(reason: string, ctx?: ExtensionContext) {
    if (warnedSkipReasons.has(reason)) return;
    warnedSkipReasons.add(reason);
    busyWarning(ctx, reason);
  }

  let cache: { mtimeMs: number; map: ThresholdMap } | null = null;
  let warnedParseError = false;
  // Pi's manual/automatic compaction owns the gate until its terminal event.
  // Our idle trigger releases its own gate from ctx.compact callbacks instead.
  const nativeAttempt = {};
  let compacting: object | undefined;
  let parentAttempt: object | undefined;
  type Cycle = { key: string; stage?: 'checkpoint' | 'warning' }
    | { key: string; stage: 'compact'; keepRecentTokens: number; baseline?: number };
  let cycle: Cycle | undefined;
  let pending: { id: string; summary: string; firstKeptEntryId: string } | undefined;

  // Pi reports unknown usage immediately after a draft. A large retained
  // tool result can keep the first known reading above even the last warning.
  function parentReady(key: string, threshold: number, percent: number, tokens: number | null) {
    if (tokens === null || !Number.isFinite(tokens) || !Number.isFinite(percent)) return false;
    const cycleKey = `${key}:${threshold}`;
    if (cycle?.key !== cycleKey || percent < threshold) {
      cycle = { key: cycleKey };
      failedSummaryTokens = undefined;
    } else if (cycle.stage === 'compact') {
      cycle.baseline ??= tokens;
      if (tokens - cycle.baseline < cycle.keepRecentTokens) return false;
      cycle = { key: cycleKey };
    }
    return percent >= threshold;
  }

  // A turn_end proposal can be replaced by a later handler. Pi appends the
  // final entries without session_compact, so confirm our draft on the branch.
  function confirmDraft(ctx: ExtensionContext) {
    const draft = pending;
    if (!draft) return;
    pending = undefined;
    if (!admitted()) return;
    const history = sessionHistory(ctx.sessionManager);
    const latest = history.kind === 'stock'
      ? { kind: 'known' as const, value: ctx.sessionManager.getBranch().findLast(entry => entry.type === 'compaction') }
      : history.kind === 'windowed' ? history.latestCompaction() : history;
    if (latest.kind !== 'known' || !latest.value) return;
    const entry = latest.value;
    if ((entry.details as { busyDraftId?: unknown } | undefined)?.busyDraftId !== draft.id ||
      entry.firstKeptEntryId !== draft.firstKeptEntryId || entry.summary !== draft.summary) return;
    deps.onBusyCompaction?.(ctx);
  }

  // Disk removal does not unload a parent extension; only registration/reload does.
  const latchedLegacy = isChild ? undefined : legacyCompactionPath({});
  let warnedLegacy = false;
  let warnedConfigError = false;
  function readValues(ctx: ExtensionContext, inline = false): Record<string, unknown> | undefined {
    try {
      return deps.readConfig(ctx.cwd);
    } catch (error) {
      if (!warnedConfigError) {
        warnedConfigError = true;
        const reason = inline || (isChild && !ctx.hasUI)
          ? error instanceof Error ? error.message : String(error)
          : diagnosticKind(error);
        const message = `spider-compaction: could not read config (${reason}); inactive for this attempt`;
        if (ctx.hasUI && inline) ctx.ui.notify(message, 'warning');
        else if (ctx.hasUI) backgroundWarning(ctx, message, 'compaction');
        else warn(message.replace(/^spider-compaction: /, ''));
      }
      return undefined;
    }
  }
  function inactive(ctx: ExtensionContext, values = readValues(ctx), inline = false): boolean {
    if (!values) return true;
    const legacy = latchedLegacy ?? legacyCompactionPath(values);
    if (!legacy) return false;
    if (!warnedLegacy) {
      warnedLegacy = true;
      const message = legacyCompactionWarning(legacy);
      if (ctx.hasUI && inline) ctx.ui.notify(message, 'warning');
      else if (ctx.hasUI) backgroundWarning(ctx, message, 'compaction');
      else warn(message.replace(/^spider-compaction: /, ''));
    }
    return true;
  }
  let closeProgress: (() => void) | undefined;
  const clearSession = () => {
    closeProgress?.();
    closeProgress = undefined;
    compacting = undefined;
    cycle = undefined;
    pending = undefined;
    failedSummaryTokens = undefined;
    parentAttempt = undefined;
    if (deps.status) deps.status.current = undefined;
  };
  pi.on('session_start', (_event, ctx) => { clearSession(); inactive(ctx); });
  pi.on('session_shutdown', clearSession);

  function loadThresholds(ctx: ExtensionContext, silent = false): ThresholdMap {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(modelsPath).mtimeMs;
    } catch {
      // No models.json at all -> nothing configured.
      return new Map();
    }
    if (cache && cache.mtimeMs === mtimeMs) return cache.map;

    const map: ThresholdMap = new Map();
    try {
      const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as {
        providers?: Record<
          string,
          {
            models?: Array<{ id?: unknown; compactAtPercent?: unknown }>;
            modelOverrides?: Record<string, { compactAtPercent?: unknown }>;
          }
        >;
      };

      for (const [providerId, providerCfg] of Object.entries(raw?.providers ?? {})) {
        for (const model of providerCfg?.models ?? []) {
          const pct = normalizePercent(model?.compactAtPercent);
          if (pct !== null && typeof model?.id === "string") {
            map.set(`${providerId}/${model.id}`, pct);
          }
        }
        for (const [modelId, override] of Object.entries(providerCfg?.modelOverrides ?? {})) {
          const pct = normalizePercent(override?.compactAtPercent);
          if (pct !== null) map.set(`${providerId}/${modelId}`, pct);
        }
      }
      warnedParseError = false;
    } catch (error) {
      if (silent) return new Map();
      // Fail closed: empty map -> pi default behavior for every model.
      if (!warnedParseError && (isChild || ctx.hasUI)) {
        warnedParseError = true;
        const message = error instanceof Error ? error.message : String(error);
        if (isChild) warn(`could not parse models.json (${message})`);
        // JSON parse errors can quote the contents of models.json, including keys.
        else backgroundWarning(ctx, `spider-compaction: could not parse models.json (${diagnosticKind(error)})`, "compaction");
      }
      cache = { mtimeMs, map: new Map() };
      return cache.map;
    }

    cache = { mtimeMs, map };
    return map;
  }

  function readContext(ctx: ExtensionContext) {
    const model = ctx.model;
    const first = model && loadThresholds(ctx, true).get(`${model.provider}/${model.id}`);
    const thresholds = first === undefined ? null : contextThresholds(first, isChild);
    let usage: ReturnType<ExtensionContext['getContextUsage']>;
    try { usage = ctx.getContextUsage(); } catch { /* No live estimate. */ }
    const tokens = usage?.tokens ?? null;
    const percent = tokens === null ? null : usage?.percent ?? null;
    const window = usage?.contextWindow ?? model?.contextWindow;
    return {
      tokens, contextWindow: window && window > 0 ? window : null,
      percent, thresholds, stage: contextStage(percent, thresholds),
    };
  }

  // Use the frozen branch boundary where Pi supplies one; do not read history
  // just to qualify file lists when there are no remote calls.
  const previousCheckpoint = (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    const history = sessionHistory(ctx.sessionManager);
    return history.kind === "stock"
      ? { kind: "known" as const, value: event.branchEntries.findLast(entry => entry.type === "compaction") }
      : history.kind === "windowed" ? history.latestCompaction({ event }) : history;
  };
  const qualify = (event: SessionBeforeCompactEvent, previous: () => ReturnType<typeof previousCheckpoint>) => {
    qualifyPreparedFileOps(event.preparation, () => {
      const checkpoint = previous();
      return checkpoint.kind === "known" ? checkpoint.value : undefined;
    });
  };

  if (isChild) {
    pi.on("session_before_compact", (event, ctx) => { qualify(event, () => previousCheckpoint(event, ctx)); });
    if (!VERSION.startsWith("0.87.") && VERSION !== "1.2.0" && VERSION !== "1.5.2" && VERSION !== "1.6.0" && VERSION !== "1.10.0" && VERSION !== "1.11.0" && VERSION !== "1.12.0") {
      warnSkip(`mirrored pi 0.87/1.2.0/1.5.2/1.6.0/1.10.0/1.11.0/1.12.0 internals; running ${VERSION}, re-run the fuzz`);
    }
  } else {
    const releaseNative = () => { if (compacting === nativeAttempt) compacting = undefined; };
    pi.on('turn_start', (_event, ctx) => confirmDraft(ctx));
    pi.on('session_compact_failed', releaseNative);
    pi.on('session_compact', () => {
      releaseNative();
      pending = undefined;
      cycle = undefined;
      failedSummaryTokens = undefined;
    });
  }

  function showStatus(ctx: ExtensionContext, model: NonNullable<ExtensionContext['model']>, percent: number, threshold: number, values: Record<string, unknown>) {
    const label = compactionModelLabel(ctx, values) ?? model.id;
    const current = { label, percent, threshold };
    if (deps.status) deps.status.current = current;
    return current;
  }

  pi.on("turn_end", async (event, ctx) => {
    if (
      compacting || !admitted() ||
      event.outcome !== "completed" ||
      event.toolResults.length === 0 ||
      event.entries.some((entry) => entry.type === "compaction") ||
      ctx.signal?.aborted
    ) return;

    if (!isChild && (event.context?.canContinue === false ||
      (event.toolResultEntryIds && event.toolResultEntryIds.length !== event.toolResults.length))) return;

    let attemptTokens: number | null | undefined;
    let attempt: object | undefined;
    try {
      const model = ctx.model;
      if (!model) return;
      const key = `${model.provider}/${model.id}`;
      const threshold = loadThresholds(ctx).get(key);
      if (threshold === undefined) return;
      // Pi has already persisted this batch and included its estimates in usage.
      const usage = ctx.getContextUsage();
      if (!usage || usage.percent === null || !Number.isFinite(usage.percent)) return;
      if (isChild ? usage.percent < threshold : !parentReady(key, threshold, usage.percent, usage.tokens)) return;
      const values = readValues(ctx);
      if (!values || inactive(ctx, values)) return;
      if (event.entries.some((entry) => entry.type === "context_edit")) {
        warnSkip("pending context edit; skipping this turn", ctx);
        return;
      }
      const thresholds = contextThresholds(threshold, isChild);
      const stage = contextStage(usage.percent, thresholds);
      if (cycle && (stage === 'checkpoint' || stage === 'warning')) {
        if (cycle.stage === 'warning' || cycle.stage === stage) return;
        cycle.stage = stage;
        const lead = stage === 'checkpoint' ? 'Checkpoint now' : 'Final warning: checkpoint now';
        const content = `Context ${Number(usage.percent.toFixed(2))}% used. ${lead}: record progress, outstanding tasks and the next step. ` +
          `At ${thresholds.compact}% Spider compacts after a safe tool batch. Resume naturally; do not schedule a wakeup for compaction.`;
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: 'spider-context', content, display: false }] };
      }
      if (!isChild && event.toolResults.some(result => result.isError)) return;
      const trigger = isChild ? undefined : showStatus(ctx, model, usage.percent, thresholds.compact, values);
      attempt = trigger ?? {};
      compacting = attempt;
      const settingsManager = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
      const settings = {
        ...DEFAULT_COMPACTION_SETTINGS,
        ...settingsManager.getCompactionSettings(model),
      };
      if (failedSummaryTokens !== undefined && (
        failedSummaryTokens === null || usage.tokens == null ||
        !(usage.tokens - failedSummaryTokens >= settings.keepRecentTokens)
      )) {
        warnSkip("failed summary back-off; waiting for keepRecentTokens of token growth", ctx);
        return;
      }
      // Projection starts with the latest summary, then its firstKeptEntryId
      // range and the new tail. It also applies context edits and converts
      // custom_message and branch_summary entries using pi's own rules.
      const history = sessionHistory(ctx.sessionManager);
      const projection = history.kind === "stock"
        ? { kind: "known" as const, value: buildSessionProjection(ctx.sessionManager.getBranch()) }
        : history.kind === "windowed" ? history.projection() : history;
      if (projection.kind === "unknown") { warnSkip("session history is unavailable", ctx); return; }
      const projected = projection.value.entries;
      const previous = projected[0]?.sourceEntry;
      const start = previous?.type === "compaction" ? 1 : 0;
      const previousSummary = previous?.type === "compaction" ? previous.summary : undefined;

      // Let the exported cut finder see edited, model-visible messages, not
      // omitted raw content. Preserve IDs and invisible metadata boundaries.
      const cutEntries: SessionEntry[] = projected.map(({ sourceEntry, messages }) => {
        if (sourceEntry.type === "compaction") return { ...sourceEntry, summary: "", systemMessage: undefined };
        if (messages.length > 0) return { ...sourceEntry, type: "message", message: messages[0] };
        return { ...sourceEntry, type: "custom", customType: "per-model-compaction-invisible" };
      });
      const cut = findCutPoint(cutEntries, start, cutEntries.length, settings.keepRecentTokens);
      // Defensive: advancement is unreachable at the current completed-tool-turn gate,
      // but kept for pi parity if that gate changes.
      const firstKeptEntryIndex = advanceRecoveryCut(projected, start, cut.firstKeptEntryIndex, settings.keepRecentTokens);
      const firstKeptEntryId = projected[firstKeptEntryIndex]?.sourceEntry.id;
      // Include the complete history AND any split-turn prefix in one call.
      // System state is checkpointed by pi when it appends the draft.
      const messages = projected.slice(start, firstKeptEntryIndex).flatMap((entry) =>
        entry.sourceEntry.type === "compaction" ? [] : entry.messages.filter((message) => message.role !== "system"),
      );
      if (!firstKeptEntryId || messages.length === 0) {
        warnSkip("nothing to compact", ctx);
        return;
      }
      if (messages.reduce((tokens, message) => tokens + estimateTokens(message), 0) < settings.keepRecentTokens) {
        warnSkip("too little to compact", ctx);
        return;
      }

      const fileOps = extractFileOperations(messages, previous?.type === "compaction" ? previous : undefined);
      attemptTokens = usage.tokens ?? null;
      const config = isChild ? undefined : readCompactionConfig(values);
      const retry = settingsManager.getRetrySettings();
      const onStart = trigger && (() => {
        closeProgress = showBusyCompaction(ctx, trigger, values['ui.icons']);
      });
      const summary = config?.summaryModel
        ? await managedSummary(ctx, config, config.summaryModel, messages, settings.reserveTokens, ctx.signal,
          undefined, previousSummary, retry, fileOps, previous?.type === 'compaction' ? previous : undefined, onStart)
        : await summarize(ctx, messages, model, settings.reserveTokens, ctx.signal,
          undefined, previousSummary, pi.getThinkingLevel(), retry, fileOps, undefined, onStart);
      if (compacting !== attempt || ctx.signal?.aborted || !admitted()) return;
      const busyDraftId = cycle && deps.onBusyCompaction ? randomUUID() : undefined;
      if (busyDraftId) pending = { id: busyDraftId, summary: summary.summary, firstKeptEntryId };
      if (cycle) cycle = { key: cycle.key, stage: 'compact', keepRecentTokens: Math.max(1, settings.keepRecentTokens) };
      failedSummaryTokens = undefined;
      return {
        entries: [...event.entries, {
          type: "compaction" as const,
          ...summary,
          details: busyDraftId ? { ...summary.details, busyDraftId } : summary.details,
          firstKeptEntryId,
        }],
      };
    } catch (error) {
      if (attempt && compacting !== attempt) return;
      if (!isChild && (ctx.signal?.aborted || !admitted())) return;
      if (attemptTokens !== undefined) failedSummaryTokens = attemptTokens;
      if (isChild) warn(error);
      else busyWarning(ctx, `busy compaction failed (${diagnosticKind(error)})`);
    } finally {
      if (attempt && compacting === attempt) {
        closeProgress?.();
        closeProgress = undefined;
        compacting = undefined;
      }
      if (attempt && deps.status?.current === attempt) deps.status.current = undefined;
    }
  });
  if (isChild) return readContext; // Never compact after child work is finished.

  pi.on("session_before_compact", async (event, ctx) => {
    if (!parentAttempt) compacting = nativeAttempt;
    let previous: ReturnType<typeof previousCheckpoint> | undefined;
    const latest = () => previous ??= previousCheckpoint(event, ctx);
    qualify(event, latest);
    // Pi also labels the compaction started by our agent_end hook as manual.
    const inline = event.reason === "manual" && !parentAttempt;
    const values = readValues(ctx, inline);
    if (!values) { if (deps.status) deps.status.fallback = true; return; }
    const config = readCompactionConfig(values);
    const SUMMARY_MODEL = config.summaryModel;
    if (SUMMARY_MODEL === null) { if (deps.status) deps.status.fallback = true; return; }
    if (inactive(ctx, values, inline)) { if (deps.status) deps.status.fallback = true; return; }
    // Throwing here does not cancel compaction: pi's extension runner catches
    // handler errors. Return the documented cancellation result on abort instead.
    if (event.signal.aborted) return { cancel: true };
    try {
      const { preparation } = event;
      const settingsManager = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
      const retry = settingsManager.getRetrySettings();
      const checkpoint = latest();
      if (checkpoint.kind === "unknown") throw Error("Session history is unavailable");
      const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
      const summary = await managedSummary(ctx, config, SUMMARY_MODEL, messages, preparation.settings.reserveTokens,
        event.signal, event.customInstructions, preparation.previousSummary, retry, preparation.fileOps, checkpoint.value);
      return { compaction: { ...summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
    } catch (error) {
      if (event.signal.aborted || error instanceof SummaryAbortedError) return { cancel: true };
      // If the configured summary fails after an earlier hook compaction, pi 0.87's default fallback
      // recomputes file lists from its own preparation and drops our earlier capped
      // lists because it ignores hook file details. Accepted: preserving them needs a pi change.
      if (deps.status) deps.status.fallback = true;
      const reason = error instanceof Error ? error.message : String(error);
      const label = modelName(ctx.modelRegistry, SUMMARY_MODEL) ?? SUMMARY_MODEL;
      const message = `spider-compaction: ${label} summary failed (${reason}); using default compaction`;
      if (ctx.hasUI && inline) ctx.ui.notify(message, "warning");
      // Do not write raw provider errors to disk: they can contain credentials.
      else if (ctx.hasUI) backgroundWarning(ctx, `spider-compaction: ${label} summary failed (${diagnosticKind(error)}); using default compaction`, "compaction");
      else warn(message.replace(/^spider-compaction: /, ""));
      return;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    confirmDraft(ctx);
    if (compacting || !admitted()) return; // don't stack compactions
    const model = ctx.model;
    if (!model) return;

    const threshold = loadThresholds(ctx).get(`${model.provider}/${model.id}`);
    if (threshold === undefined) return; // unlisted -> leave to pi's built-in compaction

    const usage = ctx.getContextUsage();
    // percent is null right after a compaction (tokens unknown) -> skip.
    if (!usage || usage.percent === null) return;
    if (!parentReady(`${model.provider}/${model.id}`, threshold, usage.percent, usage.tokens)) return;
    const values = readValues(ctx);
    if (!values || inactive(ctx, values)) return;

    const current = showStatus(ctx, model, usage.percent, threshold, values);
    compacting = parentAttempt = current;
    const release = deps.beginManaged?.();
    const finish = () => {
      if (parentAttempt === current) { compacting = undefined; parentAttempt = undefined; }
      if (deps.status?.current === current) deps.status.current = undefined;
      release?.();
    };
    try {
      // Pi reports cancellations and failures via compaction_end. The callbacks only release our gate.
      ctx.compact({ onComplete: finish, onError: finish });
    } catch (error) {
      finish();
      // A synchronous throw has no Pi transcript event. The context may already be retired.
      try {
        if (ctx.hasUI) ctx.ui.notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      } catch { /* The session is gone. */ }
    }
  });
  return readContext;
}
