// SPDX-License-Identifier: MIT
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from '@earendil-works/pi-coding-agent';
import { isPrivateLaunchPath } from '@spider/herdr/sessions/launch-path';

export const FILE_REQUEST_BYTES: number = 256 * 1024;
export const FILE_REPLY_BYTES: number = 256 * 1024;
export const IMAGE_BYTES: number = 128 * 1024;
export const TEXT_BYTES: number = 8 * 1024 * 1024;
export const EDIT_BYTES: number = 512 * 1024;
export const EDIT_COUNT = 32;
export const DIFF_BYTES: number = 16 * 1024;
export const DIFF_LINES = 200;

// This fixed program runs via argv, never through a shell. Everything supplied
// by the caller (including the path) arrives as JSON on stdin. No remote install.
export const FILE_TOOL_PROGRAM: string = `const limits = ${JSON.stringify({
  request: FILE_REQUEST_BYTES, image: IMAGE_BYTES, text: TEXT_BYTES, edit: EDIT_BYTES, edits: EDIT_COUNT,
  readBytes: DEFAULT_MAX_BYTES, readLines: DEFAULT_MAX_LINES, diffBytes: DIFF_BYTES, diffLines: DIFF_LINES,
})};\nconst isPrivateLaunchPath = ${isPrivateLaunchPath.toString()};\n` + String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { O_RDONLY, O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const fail = (code, number) => { throw { code, number }; };
const bytes = s => Buffer.byteLength(s, 'utf8');
const lineBreaks = (s, start = 0, end = s.length) => {
  let count = 0;
  for (let i = s.indexOf('\n', start); i !== -1 && i < end; i = s.indexOf('\n', i + 1)) count++;
  return count;
};
function boundedRead(fd, limit) {
  const buffer = Buffer.allocUnsafe(limit + 1);
  let size = 0;
  while (size < buffer.length) {
    const n = fs.readSync(fd, buffer, size, buffer.length - size, null);
    if (!n) break;
    size += n;
  }
  return buffer.subarray(0, size);
}
function decode(buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    if (!text.includes('\0')) return text;
  } catch {}
  fail('invalid_text');
}
function checkText(text) {
  if (typeof text !== 'string' || text.includes('\0') || !text.isWellFormed()) fail('invalid_text');
}
function stat(file) { return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }); }
function rejectPrivate(candidate) {
  if (isPrivateLaunchPath(candidate) || isPrivateLaunchPath(path.normalize(candidate))) fail('private_launch');
}
function resolveDirectory(dir, allowMissing) {
  let resolved;
  try { resolved = fs.realpathSync.native(dir); }
  catch (error) {
    if (!allowMissing || error?.code !== 'ENOENT' || stat(dir)) throw error;
    return path.join(resolveDirectory(path.dirname(dir), true), path.basename(dir));
  }
  if (!fs.statSync(resolved).isDirectory()) fail('ENOTDIR');
  return resolved;
}
function selectFile(request) {
  rejectPrivate(request.path);
  const name = path.basename(request.path), write = request.op === 'write';
  // Resolve the existing ancestors even if the write would create directories.
  const dir = resolveDirectory(path.dirname(request.path), write);
  rejectPrivate(path.join(dir, name));
  if (write) fs.mkdirSync(dir, { recursive: true });
  // Pin the verified parent for all subsequent filesystem operations.
  process.chdir(dir);
  const actual = fs.realpathSync.native('.');
  rejectPrivate(path.join(actual, name));
  if (actual !== dir) fail('file_changed');
  if (stat(name)?.isSymbolicLink()) {
    try { rejectPrivate(fs.realpathSync.native(name)); }
    catch (error) { if (error?.code === 'private_launch') throw error; }
    fail('file_type');
  }
  return name;
}
function sameVersion(a, b) {
  return !a || !b ? a === b : a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
}
function readRegular(file, previous, limit, mutable = false) {
  if (!previous) fail('ENOENT');
  if (!previous.isFile() || (mutable && (previous.nlink !== 1n || previous.uid !== BigInt(process.geteuid())))) fail('file_type');
  if (previous.size > BigInt(limit)) fail('file_large');
  const fd = fs.openSync(file, (mutable ? O_RDWR : O_RDONLY) | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!sameVersion(previous, fs.fstatSync(fd, { bigint: true }))) fail('file_changed');
    const buffer = boundedRead(fd, Number(previous.size));
    if (buffer.length !== Number(previous.size) || !sameVersion(previous, fs.fstatSync(fd, { bigint: true }))) fail('file_changed');
    return buffer;
  } finally { fs.closeSync(fd); }
}
function mimeType(buffer) {
  const starts = value => buffer.subarray(0, value.length).equals(Buffer.from(value));
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  const signature = buffer.toString('ascii', 0, 12);
  if (signature.startsWith('GIF87a') || signature.startsWith('GIF89a')) return 'image/gif';
  if (signature.startsWith('RIFF') && signature.endsWith('WEBP')) return 'image/webp';
}
function readFile(file, offset = 1, limit = Infinity) {
  const buffer = readRegular(file, stat(file), limits.text);
  const mime = mimeType(buffer);
  if (mime) {
    if (buffer.length > limits.image) fail('image_large');
    return { kind: 'image', mime, data: buffer.toString('base64') };
  }
  const source = decode(buffer);
  let fileLines = 0, start = -1, end = source.length;
  for (let from = 0;;) {
    const lf = source.indexOf('\n', from);
    fileLines++;
    if (fileLines === offset) start = from;
    if (fileLines === offset + limit - 1) end = lf === -1 ? source.length : lf;
    if (lf === -1) break;
    from = lf + 1;
  }
  if (start === -1) fail('offset', fileLines);
  const selected = Math.min(limit, fileLines - offset + 1);
  const value = selected === 0 ? '' : source.slice(start, end);
  const totalBytes = bytes(value), totalLines = value ? selected - Number(value.endsWith('\n')) : 0;
  let outputLines = totalLines, output = value, truncatedBy = null, firstLineBytes = 0;
  if (totalLines > limits.readLines || totalBytes > limits.readBytes) {
    let from = 0, kept = 0;
    outputLines = 0;
    truncatedBy = 'lines';
    for (; outputLines < Math.min(totalLines, limits.readLines); outputLines++) {
      const lf = value.indexOf('\n', from), to = lf < 0 ? value.length : lf;
      const lineBytes = bytes(value.slice(from, to));
      if (outputLines === 0) firstLineBytes = lineBytes;
      if (kept + lineBytes + Number(outputLines > 0) > limits.readBytes) { truncatedBy = 'bytes'; break; }
      kept += lineBytes + Number(outputLines > 0);
      from = to + 1;
    }
    output = value.slice(0, Math.max(0, from - 1));
    if (outputLines < limits.readLines) truncatedBy = 'bytes';
  }
  return { kind: 'text', data: Buffer.from(output).toString('base64'), fileLines, selected, totalBytes, totalLines, outputLines, truncatedBy, firstLineBytes };
}
function splice(original, ranges, from, to) {
  const pieces = [];
  for (const edit of ranges) {
    pieces.push(original.slice(from, edit.start), edit.newText);
    from = edit.end;
  }
  return pieces.join('') + original.slice(from, to);
}
function preview(original, ranges) {
  // Send changed line spans, never the rest of the file. Merge edits touching
  // the same line before building a diff, so line numbers and inline text agree.
  const groups = [];
  for (const edit of ranges) {
    const from = edit.start === 0 ? 0 : original.lastIndexOf('\n', edit.start - 1) + 1;
    const preservesBoundary = original[edit.end - 1] === '\n' &&
      (edit.newText.endsWith('\n') || edit.newText === '' && edit.start === from);
    const lf = preservesBoundary ? edit.end - 1 : original.indexOf('\n', edit.end);
    const to = lf < 0 ? original.length : lf + 1;
    const last = groups.at(-1);
    if (last && from < last.to) { last.to = to; last.edits.push(edit); }
    else groups.push({ from, to, edits: [edit] });
  }
  let prev = 0, oldLine = 1, shift = 0, budget = limits.diffBytes, lines = limits.diffLines;
  const hunks = [];
  for (const group of groups) {
    oldLine += lineBreaks(original, prev, group.from);
    const before = original.slice(group.from, group.to).replaceAll('\r\n', '\n');
    const after = splice(original, group.edits, group.from, group.to).replaceAll('\r\n', '\n');
    const oldBreaks = lineBreaks(before), newBreaks = lineBreaks(after);
    budget -= bytes(before) + bytes(after);
    lines -= oldBreaks + newBreaks + 2;
    if (budget < 0 || lines < 0) return null;
    hunks.push({ before, after, oldLine, newLine: oldLine + shift });
    shift += newBreaks - oldBreaks;
    oldLine += oldBreaks;
    prev = group.to;
  }
  return hunks;
}
// ENODATA is the only result that proves the requested ACL is absent.
const linuxAclProbe = [
  'import errno, os, sys',
  'try:',
  '    os.getxattr(sys.argv[2], sys.argv[1], follow_symlinks=False)',
  'except OSError as error:',
  '    sys.exit(0 if error.errno == errno.ENODATA else 1)',
  'sys.exit(1)',
].join('\n');
// Node cannot inspect ACLs. Use bounded, fixed system probes and refuse to
// publish if the original or staged inode has an access ACL, a checked
// parent has a default ACL, or an applicable check is inconclusive.
function requireSimpleAccess(file, checkDefault = false) {
  const options = { encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 1000, maxBuffer: 32 * 1024, killSignal: 'SIGKILL' };
  const operand = './' + file; // A file named '-' is not the probe's stdin marker.
  let result;
  if (process.platform === 'linux') {
    // Limit both probes to local filesystems with POSIX ACLs. Neither can
    // establish that an alternate ACL model (for example NFSv4) is absent.
    if (![0xef53, 0x58465342, 0x9123683e, 0x01021994].includes(fs.statfsSync('.').type)) fail('access_control');
    const attribute = checkDefault ? 'system.posix_acl_default' : 'system.posix_acl_access';
    result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', linuxAclProbe, attribute, operand], options);
    // An inconclusive Python result is a refusal, not a reason to try getfacl.
    if (result.error?.code === 'ENOENT') {
      result = spawnSync('/usr/bin/getfacl', [checkDefault ? '-cdn' : '-cns', '--', operand], options);
    }
    if (!result.error && result.status === 0 && !result.stderr && result.stdout.trim() === '') return;
  } else if (process.platform === 'darwin') {
    result = spawnSync('/bin/ls', ['-lde', '-q', '-n', '--', operand], options);
    // -q replaces embedded newlines; -e produces a separate line per ACL
    // entry even when the mode marker is @ because xattrs are also present.
    if (!result.error && result.status === 0 && !result.stderr && /^-[rwxstST-]{9}@? +[^\n]+\n$/.test(result.stdout)) return;
  }
  fail('access_control');
}
function publish(file, previous, text) {
  if (previous) {
    if (previous.mode & 0o7000n) fail('access_control');
    requireSimpleAccess(file);
  } else if (process.platform === 'linux') {
    // Mode 0600 can mask an inherited restriction that chmod would undo.
    requireSimpleAccess('.', true); // selectFile pinned the destination parent.
  }
  const temp = path.join(path.dirname(file), '.spider-file-' + randomUUID());
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      requireSimpleAccess(temp); // Never write user data through an inherited ACL.
      if (!sameVersion(fs.fstatSync(fd, { bigint: true }), stat(temp))) fail('file_changed');
      fs.writeFileSync(fd, text, 'utf8');
      if (previous && fs.fstatSync(fd, { bigint: true }).gid !== previous.gid) fs.fchownSync(fd, Number(previous.uid), Number(previous.gid));
      const mode = previous ? Number(previous.mode & 0o777n) : 0o666 & ~process.umask();
      fs.fchmodSync(fd, mode);
      const staged = fs.fstatSync(fd, { bigint: true });
      if ((staged.mode & 0o7777n) !== BigInt(mode) || previous && (staged.uid !== previous.uid || staged.gid !== previous.gid)) fail('access_control');
      if (!sameVersion(staged, stat(temp))) fail('file_changed');
    } finally { fs.closeSync(fd); }
    if (!sameVersion(previous, stat(file))) fail('file_changed');
    if (previous) fs.renameSync(temp, file);
    else fs.linkSync(temp, file); // A concurrent creator must not be overwritten.
  } finally { try { fs.unlinkSync(temp); } catch {} }
}
function mutate(request) {
  if (request.op === 'write') checkText(request.content);
  if (request.op === 'edit') {
    if (!Array.isArray(request.edits) || !request.edits.length || request.edits.length > limits.edits) fail('edit_count');
    for (const { oldText, newText } of request.edits) { checkText(oldText); checkText(newText); if (!oldText) fail('empty_edit'); }
  }
  const file = selectFile(request);
  const previous = stat(file);
  if (request.op === 'write') {
    const old = previous ? decode(readRegular(file, previous, limits.text, true)) : null;
    publish(file, previous, request.content);
    return { kind: 'write', added: lineBreaks(request.content) + 1, removed: old === null ? 0 : lineBreaks(old) + 1 };
  }
  const original = decode(readRegular(file, previous, limits.edit, true));
  const ranges = request.edits.map(({ oldText, newText }, index) => {
    const start = original.indexOf(oldText);
    if (start < 0) fail('missing', index + 1);
    if (original.indexOf(oldText, start + 1) !== -1) fail('ambiguous', index + 1);
    return { start, end: start + oldText.length, newText };
  }).sort((a, b) => a.start - b.start);
  if (ranges.some((range, i) => i && ranges[i - 1].end > range.start)) fail('overlap');
  const edited = splice(original, ranges, 0, original.length);
  if (edited === original) fail('unchanged');
  if (bytes(edited) > limits.edit) fail('file_large');
  const hunks = preview(original, ranges);
  publish(file, previous, edited);
  return { kind: 'edit', hunks };
}
function main() {
  if (process.platform === 'win32') fail('posix');
  const raw = boundedRead(0, limits.request);
  if (raw.length > limits.request) fail('request_large');
  const request = JSON.parse(decode(raw));
  if (!request || !['read', 'write', 'edit'].includes(request.op) || typeof request.path !== 'string' ||
      !path.isAbsolute(request.path) || request.path.includes('\0') || request.path.endsWith('/') || ['.', '..'].includes(path.basename(request.path))) fail('path');
  return request.op === 'read' ? readFile(selectFile(request), request.offset, request.limit) : mutate(request);
}
let reply;
try { reply = main(); }
catch (error) { reply = { kind: 'error', code: error?.code, number: error?.number }; }
process.stdout.write(JSON.stringify(reply));
`;
