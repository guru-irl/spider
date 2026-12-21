import { Type, type TSchema } from "typebox";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, formatReadLineRange, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, Container, Text } from "@earendil-works/pi-tui";
import { HERDR_NOTICES } from "@spider/herdr/notices";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { recordResult, REMOTE_ACTIVITY_WARNING } from "./tracking";
import { editPresentation } from "./edit-presentation.js";
import { fileTargetLabel, fileToolError, hasRemoteFileTarget, type RemoteFileDetails, type RemoteFileRequest, type RemoteFileTool } from "../herdr/file-tools.js";
import type { Db } from "@spider/db-core";
import { ensureNonEmptyToolContent, rethrowWithMessage } from "../result";
import { sanitizeIntentPayload } from "./safety";

export function validateDescription(desc: unknown): string | null {
  if (typeof desc !== "string" || desc.trim() === "")
    return "A one-line `description` is required for edit/write: explain WHY this change is made.";
  if (desc.includes("\n")) return "`description` must be a single line (no newlines).";
  return null;
}

export function countPatchLines(patch: string): { added: number; removed: number } {
  let added = 0,
    removed = 0;
  for (const line of (patch ?? "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], details: {}, isError: true };
}

export interface OverrideDeps {
  db: Db | undefined;
  getSessionId: () => string;
  getCwd: () => string;
  makeEditDelegate?: (cwd: string) => { execute: Function };
  makeWriteDelegate?: (cwd: string) => { execute: Function };
  admitted?: () => boolean;
  runRemoteFile?: RemoteFileTool;
}

const on = Type.Optional(Type.String({ description: "Configured Herdr machine. Supply an absolute path on that machine. Omit on (or use an empty string) for local files." }));
const remoteHint = " With a nonempty `on`, use an absolute path on the configured Herdr machine. There is no local fallback.";
const notAdmitted = "Session ownership is not available; run /spider roam doctor.";

async function remoteFile(deps: OverrideDeps, on: unknown, request: RemoteFileRequest, signal?: AbortSignal) {
  if (signal?.aborted) return fileToolError(on, request, "Cancelled before sending the request.");
  return deps.runRemoteFile?.(on, request, signal) ?? fileToolError(on, request, HERDR_NOTICES.remoteDisabled.text);
}

// In particular, Pi's native edit call renderer opens the file to preview a diff.
// A local renderer must never receive a remote path, even for a blocked tool call.
type FileRenderArgs = { path?: unknown; on?: unknown; offset?: unknown; limit?: unknown };
export interface FileRenderTracking {
  finalRemoteArgs(toolCallId: string): FileRenderArgs | undefined;
  pendingEdits: Map<string, (args: FileRenderArgs) => void>;
}
type FileRenderState = Record<string, unknown> & { finalRemoteArgs?: FileRenderArgs; confirmedEditArgs?: FileRenderArgs };
function fileCallRenderer<P extends TSchema, D, S>(tool: ToolDefinition<P, D, S>, tracking?: FileRenderTracking): NonNullable<ToolDefinition<P, D, S>["renderCall"]> {
  return (args, theme, ctx) => {
    const state = ctx.state as FileRenderState;
    // Pi can mark a streaming row complete while it still has partial args.
    if (ctx.argsComplete) state.finalRemoteArgs ??= tracking?.finalRemoteArgs(ctx.toolCallId);
    const isTrackedEdit = tracking && tool.name === "edit";
    if (isTrackedEdit && ctx.isPartial && (ctx.argsComplete || ctx.executionStarted) && !state.confirmedEditArgs) {
      tracking.pendingEdits.set(ctx.toolCallId, confirmed => {
        state.confirmedEditArgs = confirmed;
        ctx.invalidate();
      });
    }
    const currentArgs = (state.confirmedEditArgs ?? state.finalRemoteArgs ?? args) as typeof args;
    const { on, path, offset, limit } = (currentArgs as FileRenderArgs | undefined) ?? {};
    if (!hasRemoteFileTarget(on)) {
      // Only execute() sees edit arguments after validation and tool_call hooks.
      // Until then the native renderer may draw the header but must not read.
      const localCtx = isTrackedEdit ? { ...ctx, argsComplete: !!state.confirmedEditArgs } : ctx;
      if (state.remoteFileCall) {
        delete state.remoteFileCall;
        return tool.renderCall!(currentArgs, theme, { ...localCtx, lastComponent: undefined });
      }
      return tool.renderCall!(currentArgs, theme, localCtx);
    }
    state.remoteFileCall = true;
    delete state.callComponent; // Drop any local edit header created while arguments were streaming.
    const range = tool.name === "read" ? formatReadLineRange(offset, limit) : "";
    const text = theme.fg("toolTitle", theme.bold(tool.name)) + " " + theme.fg("accent", fileTargetLabel(on, path)) + theme.fg("warning", range);
    if (tool.name !== "edit") return new Text(text, 0, 0);
    const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
    const box = new Box(ctx.outputPad, 0, line => theme.bg(bg, line));
    box.addChild(new Text(text, 0, 0));
    return box;
  };
}

export function registerReadOverride(pi: Pick<ExtensionAPI, "registerTool" | "getSettings">, deps: OverrideDeps, tracking?: FileRenderTracking): void {
  const read = createReadToolDefinition(process.cwd());
  pi.registerTool({
    ...read,
    defaultActive: false, // Keep Pi's built-in selection, including restricted child loadouts.
    description: read.description + remoteHint,
    parameters: Type.Object({ ...read.parameters.properties, on }),
    renderCall: fileCallRenderer(read, tracking),
    async execute(id, { on, ...params }, signal, onUpdate, ctx) {
      if (deps.admitted?.() === false) return errorResult(notAdmitted);
      if (hasRemoteFileTarget(on)) {
        const { path, offset, limit } = params;
        const result = await remoteFile(deps, on, { op: "read", path, offset, limit }, signal);
        if (result.content.some(block => block.type === "image") && ctx?.model && !ctx.model.input.includes("image"))
          result.details.imageUnsupportedByModel = ctx.model.id;
        return result;
      }
      const local = createReadToolDefinition(ctx?.cwd ?? deps.getCwd(), { autoResizeImages: pi.getSettings?.().images?.autoResize });
      return local.execute(id, params, signal, onUpdate, ctx);
    },
  });
}

async function remoteMutation(deps: OverrideDeps, on: unknown, request: Extract<RemoteFileRequest, { op: "write" | "edit" }>, toolCallId: string, description: string, signal?: AbortSignal) {
  const sessionId = deps.getSessionId();
  const result = await remoteFile(deps, on, request, signal);
  if (!result.isError) {
    try {
      if (deps.admitted?.() !== false && deps.getSessionId() === sessionId) {
        const { on, lines } = result.details;
        recordResult(deps.db, { sessionId, tool: request.op, toolCallId, description, ...lines,
          payload: sanitizeIntentPayload({ on, path: request.path }) });
      }
    } catch {
      result.details.activityAccountingFailed = true;
      result.content.push({ type: "text", text: `\n${REMOTE_ACTIVITY_WARNING}` });
    }
  }
  return ensureNonEmptyToolContent(result);
}

export function registerEditWriteOverrides(pi: { registerTool: Function }, deps: OverrideDeps, tracking?: FileRenderTracking): void {
  const editDelegate = deps.makeEditDelegate ?? ((cwd: string) => createEditToolDefinition(cwd));
  const writeDelegate = deps.makeWriteDelegate ?? ((cwd: string) => createWriteToolDefinition(cwd));
  const edit = createEditToolDefinition(process.cwd());
  const write = createWriteToolDefinition(process.cwd());
  const renderEditResult: NonNullable<typeof edit.renderResult> = (result, options, theme, ctx) => {
    const state = ctx.state as FileRenderState;
    const target = state.confirmedEditArgs ?? state.finalRemoteArgs ?? (ctx.args as FileRenderArgs | undefined);
    if (!hasRemoteFileTarget(target?.on) || ctx.isError) return edit.renderResult!(result, options, theme, ctx);
    if (!result.details?.diff) return new Text(result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n"), ctx.outputPad, 0);
    if (!("activityAccountingFailed" in result.details) || result.details.activityAccountingFailed !== true) return edit.renderResult!(result, options, theme, ctx);
    const output = new Container();
    output.addChild(edit.renderResult!(result, options, theme, { ...ctx, lastComponent: undefined }));
    output.addChild(new Text(theme.fg("warning", REMOTE_ACTIVITY_WARNING), ctx.outputPad, 0));
    return output;
  };
  pi.registerTool({
    name: "edit",
    label: "Edit",
    ...editPresentation,
    renderCall: fileCallRenderer(edit, tracking),
    renderResult: renderEditResult,
    description: "Edit a file by replacing text. Requires a one-line `description` of the change." + remoteHint,
    parameters: Type.Object({
      path: Type.String({ description: "File to edit." }),
      description: Type.String({ description: "One-line explanation of WHY this edit is made (no newlines)." }),
      edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
      on,
    }),
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: unknown, ctx: any) {
      if (deps.admitted?.() === false) return errorResult(notAdmitted);
      const err = validateDescription(params?.description);
      if (err) return errorResult(err);
      const { description, on, ...rest } = params;
      if (tracking) {
        const confirmPreview = tracking.pendingEdits.get(toolCallId);
        tracking.pendingEdits.delete(toolCallId);
        try { confirmPreview?.(params); } catch { /* The preview must not block an edit. */ }
      }
      if (hasRemoteFileTarget(on)) return remoteMutation(deps, on, { op: "edit", path: rest.path, edits: rest.edits }, toolCallId, description, signal);
      let result: any;
      try {
        const delegate = editDelegate(deps.getCwd());
        result = await delegate.execute(toolCallId, rest, signal, onUpdate, ctx);
      } catch (error) {
        rethrowWithMessage(error, "edit delegate");
      }
      if (!result?.isError && deps.admitted?.() !== false) {
        const { added, removed } = countPatchLines(result?.details?.patch ?? "");
        recordResult(deps.db, { sessionId: deps.getSessionId(), tool: "edit", toolCallId, description, added, removed });
      }
      return ensureNonEmptyToolContent(result);
    },
  });
  pi.registerTool({
    name: "write",
    label: "Write",
    renderCall: fileCallRenderer(write, tracking),
    renderResult: ((result, options, theme, ctx) => {
      if (!ctx.isError && (result.details as RemoteFileDetails | undefined)?.activityAccountingFailed)
        return new Text(theme.fg("warning", REMOTE_ACTIVITY_WARNING), ctx.outputPad, 0);
      return write.renderResult!(result, options, theme, ctx);
    }) satisfies NonNullable<typeof write.renderResult>,
    description: "Write (create/overwrite) a file. Requires a one-line `description` of the change." + remoteHint,
    parameters: Type.Object({
      path: Type.String({ description: "File to write." }),
      description: Type.String({ description: "One-line explanation of WHY this file is written (no newlines)." }),
      content: Type.String({ description: "Full file content." }),
      on,
    }),
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: unknown, ctx: any) {
      if (deps.admitted?.() === false) return errorResult(notAdmitted);
      const err = validateDescription(params?.description);
      if (err) return errorResult(err);
      const { description, on, ...rest } = params;
      if (hasRemoteFileTarget(on)) return remoteMutation(deps, on, { op: "write", path: rest.path, content: rest.content }, toolCallId, description, signal);
      const cwd = deps.getCwd();
      const abs = isAbsolute(rest.path) ? rest.path : join(cwd, rest.path);
      let removed = 0;
      try {
        if (existsSync(abs)) removed = readFileSync(abs, "utf-8").split("\n").length;
      } catch {}
      const added = String(rest.content ?? "").split("\n").length;
      let result: any;
      try {
        const delegate = writeDelegate(cwd);
        result = await delegate.execute(toolCallId, rest, signal, onUpdate, ctx);
      } catch (error) {
        rethrowWithMessage(error, "write delegate");
      }
      if (!result?.isError && deps.admitted?.() !== false) recordResult(deps.db, { sessionId: deps.getSessionId(), tool: "write", toolCallId, description, added, removed });
      return ensureNonEmptyToolContent(result);
    },
  });
}
