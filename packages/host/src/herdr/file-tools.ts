// SPDX-License-Identifier: MIT
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, generateDiffString, type AgentToolResult, type ReadToolDetails } from '@earendil-works/pi-coding-agent';
import { posix } from 'node:path';
import type { HcClient, HerdrConfig, Owner } from '@spider/herdr';
import { HerdrError, object, parseJson } from '@spider/herdr/client/parse';
import { HERDR_NOTICES } from '@spider/herdr/notices';
import type { HerdrToolGuard } from '@spider/herdr/ssh/register';
import { createArgvClient } from '../../../herdr/src/client/argv-client.js';
import { resolveMachine } from './machine.js';
import { DIFF_BYTES, DIFF_LINES, EDIT_BYTES, EDIT_COUNT, FILE_REPLY_BYTES, FILE_REQUEST_BYTES, FILE_TOOL_PROGRAM, IMAGE_BYTES, TEXT_BYTES } from './file-tool-program.js';

export type RemoteFileRequest = { path: string } & (
  | { op: 'read'; offset?: number; limit?: number }
  | { op: 'write'; content: string }
  | { op: 'edit'; edits: { oldText: string; newText: string }[] }
);

export interface RemoteFileDetails extends ReadToolDetails {
  on: string;
  lines?: { added: number; removed: number };
  diff?: string;
  firstChangedLine?: number;
  outcome?: 'unknown';
  activityAccountingFailed?: true;
}

export type RemoteFileTool = (on: unknown, request: RemoteFileRequest, signal?: AbortSignal) => Promise<AgentToolResult<RemoteFileDetails>>;

export function isFileTool(name: unknown): name is RemoteFileRequest['op'] {
  return name === 'read' || name === 'write' || name === 'edit';
}

// Some providers fill optional arguments even on local calls. Never trim a
// nonempty name into an omission (or into a different configured name).
export function hasRemoteFileTarget(on: unknown): boolean {
  return on !== undefined && on !== null && on !== '';
}

export function fileTargetLabel(on: unknown, path: unknown): string {
  const label = (value: unknown, limit: number) => typeof value === 'string'
    ? JSON.stringify(value.slice(0, limit)).slice(1, -1) : '?';
  return `${label(on, 160)}:${label(path, 4096)}`;
}

export function fileToolError(on: unknown, request: RemoteFileRequest, message: string, uncertain = false): AgentToolResult<RemoteFileDetails> {
  const text = `${request.op} on ${fileTargetLabel(on, request.path)}: ${message}`;
  return {
    content: [{ type: 'text', text }],
    details: { on: typeof on === 'string' ? on.slice(0, 160) : '?', ...(uncertain ? { outcome: 'unknown' } : {}) },
    isError: true,
  };
}

interface ActiveFileSession {
  owner: Owner;
  hc: Pick<HcClient, 'machines'>;
  config: HerdrConfig;
  env: Readonly<NodeJS.ProcessEnv>;
}

const timeoutMs = 12_000;
const sessionChanged = 'The active Herdr session changed before the request was sent.';
const invalidReply = () => new HerdrError('invalid-reply', 'Herdr returned an invalid file response.');
const cancellation = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) throw new HerdrError('cli-aborted', 'Cancelled before sending the request.');
};

export function createRemoteFileTool(activeSession: () => ActiveFileSession | undefined, guard: HerdrToolGuard): RemoteFileTool {
  // Same-session mutations of the same destination must not overlap. Refuse
  // a second one instead of queuing work behind a possibly uncertain result.
  const mutating = new Set<string>();
  return async (on, input, signal) => {
    const path = typeof input.path === 'string' ? input.path.replace(/^@/, '') : '';
    const request = input.op === 'read' ? { ...input, path, offset: input.offset ?? undefined, limit: input.limit ?? undefined } : { ...input, path };
    if (typeof on !== 'string' || on.length > 160 || !on || on.trim() !== on || /[\x00-\x1f\x7f]/.test(on))
      return fileToolError(on, request, 'A valid configured Herdr machine is required.');
    if (!posix.isAbsolute(path) || path.endsWith('/') || ['.', '..'].includes(posix.basename(path)) || path.includes('\0') ||
        Buffer.byteLength(path) > 4096 || Buffer.from(path).toString('utf8') !== path)
      return fileToolError(on, request, 'Use an absolute POSIX path to a file on the remote machine.');
    if (request.op === 'read' && ((request.offset !== undefined && !validInteger(request.offset, 1)) ||
        (request.limit !== undefined && !validInteger(request.limit, 0))))
      return fileToolError(on, request, 'Remote read requires a positive integer offset and a nonnegative integer limit.');
    if (request.op === 'edit' && (!Array.isArray(request.edits) || !request.edits.length || request.edits.length > EDIT_COUNT))
      return fileToolError(on, request, `Supply 1 to ${EDIT_COUNT} edit blocks.`);
    const strings = request.op === 'write' ? [request.content] : request.op === 'edit' ? request.edits.flatMap(edit => [edit?.oldText, edit?.newText]) : [];
    if (strings.some(value => typeof value !== 'string')) return fileToolError(on, request, 'Remote write and edit require text.');
    const tooLarge = () => fileToolError(on, request, `Remote file request is too large (limit ${formatSize(FILE_REQUEST_BYTES)}).`);
    if (strings.reduce((total, value) => total + value.length, 0) > FILE_REQUEST_BYTES) return tooLarge();
    const stdin = Buffer.from(JSON.stringify(request.op === 'edit'
      ? { ...request, edits: request.edits.map(({ oldText, newText }) => ({ oldText, newText })) } : request));
    if (stdin.length > FILE_REQUEST_BYTES) return tooLarge();

    let target = on, mutation: string | undefined;
    let handedOff = false;
    try {
      cancellation(signal);
      const session = activeSession();
      const refusal = await guard({ toolName: request.op, input: { on } });
      if (refusal) return fileToolError(on, request, refusal.reason);
      if (!session) return fileToolError(on, request, HERDR_NOTICES.remoteDisabled.text);
      cancellation(signal);
      const selected = await resolveMachine(session.hc, session.config.machines, on, { signal, timeoutMs: 3000 });
      target = selected.on;
      if (selected.direct.kind === 'ambiguous') return fileToolError(target, request, 'The live machine route is ambiguous.');
      if (selected.direct.kind !== 'unique' || selected.direct.live.state !== 'connected')
        return fileToolError(target, request, 'The configured machine is not connected.');
      const id = selected.direct.live.id;
      if (id.toLowerCase() === session.owner.terminal.coreId.toLowerCase()) return fileToolError(target, request, 'The target resolves to the local core. Omit on for local files.');
      cancellation(signal);
      const requireCurrentSession = () => {
        if (activeSession()?.owner !== session.owner) throw new HerdrError('file-session-changed', sessionChanged);
      };
      requireCurrentSession();
      if (request.op !== 'read') {
        const key = JSON.stringify([id, posix.normalize(path)]);
        if (mutating.has(key)) return fileToolError(target, request, 'A mutation is already in progress for this destination.');
        mutating.add(key);
        mutation = key;
      }
      const argv = createArgvClient({ binary: session.config.core.binary, env: session.env });
      const bytes = await argv.exec(id, [selected.machine.nodePath ?? 'node', '-e', FILE_TOOL_PROGRAM], {
        // The argv client calls this after its final asynchronous core probe.
        stdinForTimeout: () => { cancellation(signal); requireCurrentSession(); return stdin; },
        signal, timeoutMs, remoteTimeoutMs: 10_000, maxBytes: FILE_REPLY_BYTES, onStdinHandoff: () => { handedOff = true; },
      });
      handedOff = true;
      return fileResult(target, request, object(parseJson(bytes)));
    } catch (error) {
      const code = error instanceof HerdrError ? error.code : undefined;
      const cancelled = code === 'cli-aborted' || signal?.aborted;
      const message = code === 'machine-unconfigured' || code === 'machine-ambiguous' ? (error as HerdrError).message
        : cancelled ? handedOff ? 'Cancelled while waiting for the remote reply.' : 'Cancelled before sending the request.'
        : code === 'file-session-changed' ? sessionChanged
        : code === 'cli-timeout' ? 'The remote file request timed out.'
        : code === 'invalid-reply' ? 'Herdr returned an invalid file response.'
        : code === 'reply-too-large' ? 'The remote file reply exceeded the transport limit.'
        : 'The Herdr file request failed. Check the connection and configured Node executable.';
      const uncertain = handedOff && request.op !== 'read';
      return fileToolError(target, request, message + (uncertain ? ' The outcome is unknown. Read the destination file before retrying.' : ''), uncertain);
    } finally { if (mutation !== undefined) mutating.delete(mutation); }
  };
}

function validInteger(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function fileResult(on: string, request: RemoteFileRequest, reply: Record<string, unknown>): AgentToolResult<RemoteFileDetails> {
  const label = fileTargetLabel(on, request.path);
  if (reply.kind === 'error') return fileToolError(on, request, remoteRefusal(reply, request));
  if (request.op === 'read') return readResult(on, label, request, reply);
  if (request.op === 'write' && reply.kind === 'write' && validInteger(reply.added, 1) && validInteger(reply.removed, 0)) {
    return { content: [{ type: 'text', text: `Successfully wrote to ${label}` }], details: { on, lines: { added: reply.added, removed: reply.removed } } };
  }
  if (request.op !== 'edit' || reply.kind !== 'edit') throw invalidReply();
  const message = `Successfully replaced ${request.edits.length} block(s) in ${label}.`;
  if (reply.hunks === null) return { content: [{ type: 'text', text: `${message} Diff exceeds the preview limit.` }], details: { on } };
  if (!Array.isArray(reply.hunks) || !reply.hunks.length || reply.hunks.length > request.edits.length) throw invalidReply();
  let added = 0, removed = 0, firstChangedLine: number | undefined;
  let byteBudget = DIFF_BYTES, lineBudget = DIFF_LINES;
  const diff = reply.hunks.map(value => {
    const { before, after, oldLine, newLine } = object(value);
    if (typeof before !== 'string' || typeof after !== 'string' || !validInteger(oldLine, 1) || !validInteger(newLine, 1)) throw invalidReply();
    // Bound work even if a peer returns a malformed hunk instead of the fixed program's preview.
    byteBudget -= Buffer.byteLength(before) + Buffer.byteLength(after);
    lineBudget -= before.split('\n').length + after.split('\n').length;
    if (byteBudget < 0 || lineBudget < 0) throw invalidReply();
    const local = generateDiffString(before, after, 1);
    if (firstChangedLine === undefined && local.firstChangedLine !== undefined) firstChangedLine = newLine + local.firstChangedLine - 1;
    return local.diff.replace(/^([+ -]) *(\d+) /gm, (_all, sign, line) => {
      if (sign === '+') added++;
      if (sign === '-') removed++;
      return `${sign}${Number(line) + (sign === '+' ? newLine : oldLine) - 1} `;
    });
  }).filter(Boolean).join('\n');
  return { content: [{ type: 'text', text: message }], details: { on, diff, firstChangedLine, lines: { added, removed } } };
}

function readResult(on: string, label: string, request: Extract<RemoteFileRequest, { op: 'read' }>, reply: Record<string, unknown>): AgentToolResult<RemoteFileDetails> {
  if (typeof reply.data !== 'string') throw invalidReply();
  const bytes = Buffer.from(reply.data, 'base64');
  if (bytes.toString('base64') !== reply.data) throw invalidReply();
  if (reply.kind === 'image' && typeof reply.mime === 'string' && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(reply.mime) && bytes.length <= IMAGE_BYTES) {
    const image = { type: 'image' as const, mimeType: reply.mime, data: reply.data };
    const note = `Read image from ${label} [${reply.mime}]`;
    return { content: [{ type: 'text', text: note }, image], details: { on }, structuredContent: { ...image, note } };
  }
  const { fileLines, selected, totalBytes, totalLines, outputLines, truncatedBy, firstLineBytes } = reply;
  if (reply.kind !== 'text' || bytes.length > DEFAULT_MAX_BYTES || !validInteger(fileLines, 1) || fileLines > TEXT_BYTES + 1 ||
      !validInteger(selected, 0) || selected > fileLines || !validInteger(totalBytes, bytes.length) || totalBytes > TEXT_BYTES ||
      !validInteger(totalLines, 0) || totalLines > selected || !validInteger(outputLines, 0) || outputLines > Math.min(totalLines, DEFAULT_MAX_LINES) ||
      !validInteger(firstLineBytes, 0) || firstLineBytes > totalBytes || (truncatedBy !== 'bytes' && truncatedBy !== 'lines' && truncatedBy !== null)) throw invalidReply();
  const offset = request.offset ?? 1;
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const details: RemoteFileDetails = { on };
  const firstLineExceedsLimit = firstLineBytes > DEFAULT_MAX_BYTES;
  let output = content;
  if (truncatedBy) {
    details.truncation = { content, truncated: true, truncatedBy, totalLines, totalBytes, outputLines, outputBytes: bytes.length,
      lastLinePartial: false, firstLineExceedsLimit, maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES };
    output += firstLineExceedsLimit ? `[Line ${offset} is ${formatSize(firstLineBytes)} and exceeds the ${formatSize(DEFAULT_MAX_BYTES)} limit. Use offset=${offset + 1} to continue.]`
      : `\n\n[Showing lines ${offset}-${offset + outputLines - 1} of ${fileLines}. Use offset=${offset + outputLines} to continue.]`;
  } else if (offset + selected <= fileLines) {
    output += `\n\n[${fileLines - offset - selected + 1} more lines in file. Use offset=${offset + selected} to continue.]`;
  }
  const text = `Read from ${label}\n\n${output}`;
  return { content: [{ type: 'text', text }], details, structuredContent: text };
}

function remoteRefusal(reply: Record<string, unknown>, request: RemoteFileRequest): string {
  const n = reply.number;
  if (reply.code === 'offset') {
    if (request.op !== 'read' || !validInteger(n, 1) || n > TEXT_BYTES + 1) throw invalidReply();
    return `Offset ${request.offset} is beyond end of file (${n} lines total).`;
  }
  if (reply.code === 'missing' || reply.code === 'ambiguous') {
    if (request.op !== 'edit' || !validInteger(n, 1) || n > request.edits.length) throw invalidReply();
    return reply.code === 'missing' ? `Edit ${n} is missing an exact match in the original file.` : `Edit ${n} is ambiguous. Match unique text in the original file.`;
  }
  if (n !== undefined) throw invalidReply();
  switch (reply.code) {
    case 'posix': return 'Remote file tools require a POSIX machine.';
    case 'ENOENT': return 'No such file or directory.';
    case 'ENOTDIR': return 'A path component is not a directory.';
    case 'ENOSPC': return 'No space remains on the remote filesystem.';
    case 'EDQUOT': return 'The remote filesystem quota was exceeded.';
    case 'EFBIG': return 'The remote filesystem file size limit was exceeded.';
    case 'ENAMETOOLONG': return 'The remote filesystem does not support a path component this long.';
    case 'private_launch': return 'Remote file tools do not access private launch records.';
    case 'access_control': return 'Cannot safely preserve access control on the remote filesystem. No file was published.';
    case 'EACCES': case 'EPERM': case 'EROFS': return 'Permission denied on the remote machine.';
    case 'ELOOP': case 'EISDIR': case 'file_type': return 'Use a regular file, not a directory, symlink or special file. Overwrites require a file owned by the remote account with no other hard links.';
    case 'file_changed': case 'EEXIST': return 'The destination file changed during the request. Read it before trying again.';
    case 'file_large': return `The remote file is too large (limit ${formatSize(request.op === 'edit' ? EDIT_BYTES : TEXT_BYTES)}).`;
    case 'image_large': return `The remote image exceeds the ${formatSize(IMAGE_BYTES)} attachment limit.`;
    case 'invalid_text': return 'Use valid UTF-8 text with no NUL bytes. Remote read also supports small PNG, JPEG, GIF and WebP images.';
    case 'path': return 'Use an absolute POSIX file path.';
    case 'request_large': return 'The remote file request is too large.';
    case 'edit_count': return `Supply 1 to ${EDIT_COUNT} edit blocks.`;
    case 'empty_edit': return 'An edit must match nonempty text.';
    case 'overlap': return 'Edit blocks overlap in the original file.';
    case 'unchanged': return 'The edits would not change the file.';
    default: throw invalidReply();
  }
}
