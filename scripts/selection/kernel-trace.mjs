// SPDX-License-Identifier: MIT
import { closeSync, openSync, readSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

// The trace can be hundreds of MB. Keep only the paths in the checkout
// inventory and the process ancestry, not the syscall text or argument lists.
function* lines(file) {
  const fd = openSync(file, 'r');
  const bytes = Buffer.alloc(128 * 1024);
  const decoder = new StringDecoder('utf8');
  let rest = '';
  try {
    for (let n; (n = readSync(fd, bytes)) > 0;) {
      const rows = (rest + decoder.write(bytes.subarray(0, n))).split('\n');
      rest = rows.pop();
      yield* rows;
    }
    if (rest || decoder.end()) yield null;
  } finally { closeSync(fd); }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decoded(text) {
  if (!text?.includes('\\')) return text;
  // strace -x uses hex byte escapes plus the usual quoted-string escapes.
  const chunks = [];
  for (const piece of text.match(/[^\\]+|\\(?:x[0-9a-f]{2}|[0-7]{1,3}|.)|\\$/gi)) {
    if (piece[0] !== '\\') chunks.push(Buffer.from(piece));
    else if (piece[1] === 'x' && piece.length === 4) chunks.push(Buffer.from([parseInt(piece.slice(2), 16)]));
    else if (/^\\[0-7]/.test(piece)) chunks.push(Buffer.from([parseInt(piece.slice(1), 8)]));
    else if (piece === '\\\\' || piece === '\\"') chunks.push(Buffer.from(piece[1]));
    else if (/^\\[abfnrtv]$/.test(piece)) chunks.push(Buffer.from([{ a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 }[piece[1]]]));
    else return null;
  }
  try { return utf8.decode(Buffer.concat(chunks)); }
  catch { return null; }
}

const fdArgument = /^(AT_FDCWD|-?\d+)(?:<([^>]+)>)?\s*,\s*/;
const quotedPath = /^"((?:[^"\\]|\\.)*)"(?=\s*,)/;
const procAlias = /^\/(?:proc\/(?:self|thread-self|\d+)\/(?:task\/\d+\/)?(?:fd|cwd|exe|root)|dev\/(?:fd|std(?:in|out|err)))(?:\/|$)/;
const anonymousFd = /^(?:(?:pipe|socket):\[\d+\]|anon_inode:\[[^\]]+\])$/;

function pathname(args, at) {
  const fd = at ? fdArgument.exec(args) : null;
  const rest = args.slice(fd?.[0].length ?? 0);
  const quoted = quotedPath.exec(rest);
  const operand = decoded(quoted?.[1]);
  const base = decoded(fd?.[2]);
  const absolute = operand && isAbsolute(operand);
  const anchored = base && isAbsolute(base) && !base.endsWith(' (deleted)');
  let kind = 'pathname unavailable';
  if (absolute) kind = procAlias.test(operand) ? 'proc/dev fd' : 'absolute pathname';
  else if (operand?.startsWith('node:')) kind = 'node: pathname';
  else if (operand) {
    const cwd = !fd || fd[1] === 'AT_FDCWD';
    kind = anchored ? cwd ? 'cwd-relative' : 'dirfd-relative' : cwd ? 'unknown cwd' : 'unknown dirfd';
  }
  // This is a lookup name, not a resolved target. In particular a symlink
  // followed by .. need not end up at the lexically normalized path.
  const candidate = operand && !operand.split('/').includes('..') &&
    (absolute ? operand : anchored ? join(base, operand) : null);
  return { operand, base, candidate, kind, tail: quoted ? rest.slice(quoted[0].length) : '' };
}

const creation = new Set(['clone', 'clone3', 'fork', 'vfork']);
const fileOpen = new Set(['open', 'openat', 'openat2', 'creat', 'open_by_handle_at']);
const exec = new Set(['execve', 'execveat']);
const directories = new Set(['getdents', 'getdents64']);
const descriptors = new Set(['recvmsg', 'recvmmsg']);
const unsupported = new Set(['unshare', 'setns', 'chroot', 'pivot_root', 'mount', 'umount2']);
const callName = /^\w+(?=\()/;
const syscall = /^(\w+)\((.*)\)\s+=\s+(-?\d+|\?)(.*)$/;
const resume = /^<\.\.\. (\w+) resumed>(.*)$/;
const changedPid = /^(execve(?:at)?\(.*) <pid changed to (\d+) \.\.\.>$/;
const localRead = name => fileOpen.has(name) || directories.has(name);

// Bound the JSON representation too: strace escapes can otherwise double it.
function boundedLine(text) {
  const line = text.slice(0, 256);
  if (Buffer.byteLength(JSON.stringify(line)) <= 256) return line;
  let low = 0, high = line.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(line.slice(0, middle))) <= 256) low = middle;
    else high = middle - 1;
  }
  return line.slice(0, low);
}

function unrecognizedLine(body, length = body.length) {
  const name = /^[a-z0-9_]{1,32}(?=\()/.exec(body)?.[0] ?? '?';
  return boundedLine(`${name} [length=${length}]`);
}

function diagnosticLine(body) {
  if (/^\+\+\+ (?:exited with \d+|killed by SIG[A-Z0-9_]+(?: \(core dumped\))?) \+\+\+$/.test(body)) {
    return boundedLine(body);
  }
  const signal = /^--- (SIG[A-Z0-9_]+)(?: \{.*\})? ---$/.exec(body);
  if (signal) return boundedLine(`--- ${signal[1]} ---`);
  const resumed = resume.exec(body);
  const complete = syscall.exec(body);
  const partial = body.endsWith('<unfinished ...>') || changedPid.test(body);
  const name = resumed?.[1] ?? complete?.[1] ?? (partial ? callName.exec(body)?.[0] : undefined);
  if (!name) return unrecognizedLine(body);
  if (fileOpen.has(name) || directories.has(name) || creation.has(name)) {
    const tail = resumed ? resumed[2] : body.slice(name.length + 1);
    const unquoted = tail.replace(/"(?:[^"\\]|\\.)*"/g, '');
    if (unquoted.includes('"') || /\w+\(/.test(unquoted)) {
      return unrecognizedLine(`${name}(`, body.length);
    }
    return boundedLine(body);
  }
  const status = complete?.[3] ?? (resumed ? /\)\s+=\s+(-?\d+|\?)(?:<[^>]*>)?(?:\s+.*)?$/.exec(body)?.[1] : undefined);
  let prefix = resumed ? `<... ${name} resumed>` : `${name}()`;
  if (exec.has(name) && !resumed) {
    const args = body.slice(name.length + 1);
    const fd = name === 'execveat' ? fdArgument.exec(args) : null;
    const path = quotedPath.exec(args.slice(fd?.[0].length ?? 0))?.[0];
    if (path) prefix = `${name}(${path})`;
  }
  return boundedLine(`${prefix}${status === undefined ? '' : ` = ${status}`}`);
}

function readTraceEvents(file) {
  const rings = new Map();
  const forks = new Map();
  let uniqueForkPids = true;
  let expected;
  let count = 0;
  for (const line of lines(file)) {
    if (line === null) return null;
    if (!line || line.startsWith('#')) {
      const header = /^# entries-in-buffer\/entries-written:\s*(\d+)\/(\d+)/.exec(line);
      if (header) {
        if (header[1] !== header[2] || expected !== undefined) return null;
        expected = Number(header[1]);
      }
      continue;
    }
    const event = /-(\d+)\s+\[\d+\].*:\s+(io_uring_submit_req|sched_process_fork): (.*)$/.exec(line);
    if (!event) return null;
    const [, pid, type, body] = event;
    if (type === 'sched_process_fork') {
      const fork = /^comm=.* pid=(\d+) child_comm=.* child_pid=(\d+)\s*$/.exec(body);
      if (!fork || fork[1] !== pid) return null;
      const child = Number(fork[2]);
      uniqueForkPids &&= !forks.has(child);
      forks.set(child, Number(pid));
    } else {
      const submit = /\bopcode (\w+),.*\bsq_thread (0|1)\s*$/.exec(body);
      if (!submit) return null;
      const [, opcode, polling] = submit;
      const entry = rings.get(Number(pid)) ?? { count: 0, epollOnly: true };
      entry.count++;
      entry.epollOnly &&= (opcode === 'EPOLL' || opcode === 'EPOLL_CTL') && polling === '0';
      rings.set(Number(pid), entry);
    }
    count++;
  }
  return count === expected ? { rings, forks, uniqueForkPids } : null;
}

export function readKernelTrace(file, { root, tracked, owners, ringFile, tracerStatus }) {
  const events = ringFile && readTraceEvents(ringFile);
  const tasks = new Map();
  const pending = new Map();
  const repoFiles = new Set(tracked);
  const repoDirs = new Set(['']);
  for (const path of repoFiles) {
    for (let i = path.lastIndexOf('/'); i >= 0; i = path.lastIndexOf('/', i - 1)) repoDirs.add(path.slice(0, i));
  }
  const task = pid => {
    if (!tasks.has(pid)) tasks.set(pid, { children: [], reads: new Set(), trees: new Set(), artifacts: new Set(), gaps: new Set(),
      nodeStarts: 0, ringSubmissions: 0 });
    return tasks.get(pid);
  };
  function checkoutPath(path) {
    const name = relative(root, path);
    return name === '..' || name.startsWith(`..${sep}`) || isAbsolute(name) ? null : name;
  }
  function input(row, path, tree = false) {
    const name = checkoutPath(path);
    if (name === null) return;
    const paths = name.endsWith(' (deleted)') ? [name, name.slice(0, -' (deleted)'.length)] : [name];
    for (const path of paths) {
      // Git can read source contents from an object rather than from its path.
      if (path.startsWith('.git/objects/')) row.gaps.add('checkout object database');
      if (tree && repoDirs.has(path)) row.trees.add(path);
      if (!tree && repoFiles.has(path)) row.reads.add(path);
      else if (!tree && path.startsWith('dist/')) row.artifacts.add(path);
    }
  }
  function notePath(row, kind) {
    const counts = row.pathCounts ??= new Map();
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  function pathGap(row, kind) {
    row.gaps.add('unresolved path');
    notePath(row, `unresolved: ${kind}`);
  }
  let rootPid;
  let lineNumber = 0;
  let pidChange;
  let firstError;
  const execHandoffs = [];
  const recent = [];
  const lastByPid = new Map();
  const diagnosticPending = new Map();
  let scanningDiagnostics = false;
  const diagnostics = { unpairedSyscalls: [], unpairedCount: 0, unrecognizedLines: [], unrecognizedCount: 0 };
  const fail = error => { firstError ??= error; };
  function unpaired(pid, body, before, samePid) {
    diagnostics.unpairedCount++;
    if (diagnostics.unpairedSyscalls.length < 4) {
      diagnostics.unpairedSyscalls.push({ pid, lineNumber, name: resume.exec(body)?.[1].slice(0, 64) ?? null,
        line: diagnosticLine(body), samePid, before });
    }
  }
  function unrecognized(body, length = body.length) {
    diagnostics.unrecognizedCount++;
    if (diagnostics.unrecognizedLines.length < 4) diagnostics.unrecognizedLines.push(unrecognizedLine(body, length));
  }
  function diagnosticEntry(body) {
    const name = callName.exec(body)?.[0];
    return { name: name?.length <= 64 ? name : null, length: body.length };
  }
  // After a fatal error, maintain only names and lengths to distinguish a
  // later paired resume from another missing entry. Never attribute more reads.
  function scanDiagnostics(pid, body, before, samePid) {
    if (body.startsWith('--- ')) return;
    const superseded = /^\+\+\+ superseded by execve in pid (\d+) \+\+\+$/.exec(body);
    if (superseded) {
      const tid = Number(superseded[1]);
      const partial = diagnosticPending.get(tid);
      if (tid !== pid && exec.has(partial?.name)) {
        diagnosticPending.set(pid, partial);
        diagnosticPending.delete(tid);
      }
      return;
    }
    if (/^\+\+\+ (?:exited with \d+|killed by SIG\w+(?: \(core dumped\))?) \+\+\+$/.test(body)) {
      diagnosticPending.delete(pid);
      return;
    }
    const changed = changedPid.exec(body);
    if (changed || body.endsWith('<unfinished ...>')) {
      if (diagnosticPending.has(pid)) fail('overlapping syscalls');
      else diagnosticPending.set(pid, diagnosticEntry((changed?.[1] ?? body.slice(0, -'<unfinished ...>'.length)).trimEnd()));
      return;
    }
    if (body.startsWith('<... ')) {
      const resumed = resume.exec(body);
      const partial = diagnosticPending.get(pid);
      if (!resumed || !partial?.name || partial.name !== resumed[1]) {
        unpaired(pid, body, before, samePid);
        fail('unpaired syscall');
        return;
      }
      diagnosticPending.delete(pid);
      const combined = `${partial.name}(${resumed[2]}`;
      if (!syscall.test(combined)) unrecognized(combined, partial.length + resumed[2].length);
      return;
    }
    if (!syscall.test(body)) unrecognized(body);
  }
  for (const line of lines(file)) {
    lineNumber++;
    const row = /^(\d+)\s+(\S.*)$/.exec(line ?? '');
    const pid = row ? Number(row[1]) : null;
    const before = recent.slice();
    const samePid = row ? lastByPid.get(pid) ?? null : null;
    const safe = row ? boundedLine(`${row[1]} ${diagnosticLine(row[2])}`) : unrecognizedLine(line ?? '');
    recent.push(safe);
    if (recent.length > 3) recent.shift();
    if (!row) { fail('unattributed or truncated trace line'); continue; }
    lastByPid.set(pid, safe);
    let body = row[2];
    const superseded = /^\+\+\+ superseded by execve in pid (\d+) \+\+\+$/.exec(body);
    let tracee;
    if (!firstError) {
      rootPid ??= pid;
      tracee = task(pid);
      if (tracee.exited) fail('PID reused in trace');
      else if (pidChange && (pid !== pidChange.leader || Number(superseded?.[1]) !== pidChange.tid)) {
        fail('invalid thread exec handoff');
      }
    }
    if (firstError) {
      if (!scanningDiagnostics) {
        for (const [pendingPid, partial] of pending) diagnosticPending.set(pendingPid, diagnosticEntry(partial));
        pending.clear();
        scanningDiagnostics = true;
      }
      scanDiagnostics(pid, body, before, samePid);
      continue;
    }
    if (body.startsWith('--- ')) continue;
    tracee.firstEvent ??= callName.exec(body)?.[0] ?? (body.startsWith('+++ ') ? 'exit' : 'other');
    if (superseded) {
      const tid = Number(superseded[1]);
      const oldThread = tasks.get(tid);
      const partial = pending.get(tid);
      if (tid === pid || !oldThread || oldThread.exited || !exec.has(partial && callName.exec(partial)?.[0])) {
        fail('invalid thread exec handoff');
        continue;
      }
      const displaced = pending.get(pid);
      if (displaced !== undefined) {
        if (!localRead(callName.exec(displaced)?.[0])) { fail('thread exec displaced an uncertain syscall'); continue; }
        tracee.gaps.add('unfinished syscall');
      }
      // Linux gives the execing thread the leader's PID. Keep both histories and
      // their fork edges, but move the in-flight exec and retire the old TID.
      pending.set(pid, partial);
      pending.delete(tid);
      oldThread.exited = true;
      execHandoffs.push({ leader: pid, tid, displacedRead: displaced !== undefined });
      pidChange = undefined;
      continue;
    }
    const exit = /^\+\+\+ (?:exited with (\d+)|killed by SIG\w+(?: \(core dumped\))?) \+\+\+$/.exec(body);
    if (exit) {
      tracee.exited = true;
      if (exit[1] !== undefined) tracee.exitStatus = Number(exit[1]);
      if (pending.delete(pid)) tracee.gaps.add('unfinished syscall');
      continue;
    }
    // A non-leader exec may be split by another tracee or end its entry
    // line with the PID change just before strace prints the handoff.
    const changed = changedPid.exec(body);
    if (changed || body.endsWith('<unfinished ...>')) {
      if (pending.has(pid)) { fail('overlapping syscalls'); continue; }
      pending.set(pid, (changed?.[1] ?? body.slice(0, -'<unfinished ...>'.length)).trimEnd());
      if (changed) pidChange = { tid: pid, leader: Number(changed[2]) };
      continue;
    }
    const split = body.startsWith('<... ');
    if (split) {
      const resumed = resume.exec(body);
      const partial = pending.get(pid);
      if (!resumed || !partial?.startsWith(`${resumed[1]}(`)) {
        // Other trace lines may be missing too. Do not trust any test in this shard.
        unpaired(pid, body, before, samePid);
        fail('unpaired syscall');
        continue;
      }
      pending.delete(pid);
      body = partial + resumed[2];
    }
    const call = syscall.exec(body);
    if (!call) { unrecognized(body); tracee.gaps.add('unrecognized syscall'); continue; }
    const [, name, args, status, result] = call;
    if (name === 'io_uring_enter') {
      const requested = /^\d+(?:<.*>)?, (\d+), /.exec(args)?.[1];
      if (requested === '0') continue;
      if (requested && Number(status) > 0 && Number(status) <= Number(requested)) tracee.ringSubmissions += Number(status);
      else tracee.gaps.add('unconfirmed io_uring submission');
      continue;
    }
    if (status === '?') { tracee.gaps.add('unknown syscall result'); continue; }
    if (Number(status) < 0) continue;
    if (name === 'io_uring_setup') {
      const flags = /\{flags=([^,}]+)[,}]/.exec(args)?.[1];
      // A polling ring can enqueue operations without io_uring_enter.
      if (!flags || /IORING_SETUP_SQPOLL|0x/.test(flags)) tracee.gaps.add('io_uring polling or unknown flags');
    } else if (creation.has(name)) {
      if (Number(status) <= 0) continue;
      if (/\bCLONE_UNTRACED\b/.test(args)) tracee.gaps.add('untraced clone');
      const child = task(Number(status));
      if (child.parent !== undefined) { fail('PID reused in trace'); continue; }
      child.parent = pid;
      tracee.children.push(Number(status));
    } else if (fileOpen.has(name)) {
      const { candidate, kind } = pathname(args, name === 'openat' || name === 'openat2');
      // Preserve a tracked lookup name even when it points outside the
      // checkout. Do not use a lookup name to exclude an unproven target.
      if (candidate) input(tracee, candidate);
      const target = decoded(/^<([^>]+)>$/.exec(result)?.[1]);
      if (target && isAbsolute(target)) {
        input(tracee, target);
        if (kind !== 'absolute pathname') notePath(tracee, `resolved: ${kind}`);
      } else if (target && anonymousFd.test(target)) notePath(tracee, 'resolved: anonymous fd');
      else pathGap(tracee, kind);
    } else if (directories.has(name)) {
      const target = decoded(fdArgument.exec(args)?.[2]);
      if (!target || !isAbsolute(target)) pathGap(tracee, 'getdents fd');
      else {
        input(tracee, target, true);
        if (split) notePath(tracee, checkoutPath(target) === null ? 'resumed getdents outside checkout' : 'resumed getdents in checkout');
      }
    } else if (exec.has(name)) {
      const { operand, base, candidate, kind, tail } = pathname(args, name === 'execveat');
      const fdExec = name === 'execveat' && operand === '' && /,\s*AT_EMPTY_PATH$/.test(tail);
      const path = fdExec ? base : operand;
      if (candidate) input(tracee, candidate);
      if (!path || !isAbsolute(path) || procAlias.test(path)) pathGap(tracee, `exec ${kind}`);
      else input(tracee, path);
      if (path && /^(node|nodejs)(\.exe)?$/i.test(basename(path))) {
        // Anything except the exact early version path needs a recorder
        // startup, even behind a clean shell.
        const version = process.versions.node === '26.4.0' && !fdExec && path === process.execPath &&
          /^, \["(?:[^"\\]|\\.)*", "--version"\], /.test(tail);
        if (!version) tracee.nodeStarts++;
      }
    } else if (unsupported.has(name) || (descriptors.has(name) && args.includes('SCM_RIGHTS'))) {
      tracee.gaps.add(name);
    } else if (!descriptors.has(name)) tracee.gaps.add('unrecognized syscall');
  }

  if (firstError) return { error: firstError, lifecycle: diagnostics };
  if (pidChange) return { error: 'invalid thread exec handoff', lifecycle: diagnostics };
  const first = tasks.get(rootPid);
  const unlinked = [];
  let missingExits = 0;
  for (const [pid, tracee] of tasks) {
    if (pid !== rootPid && tracee.parent === undefined) unlinked.push(pid);
    if (!tracee.exited) missingExits++;
  }
  const lifecycle = { rootPid, rootExited: first?.exited === true, rootStatus: first?.exitStatus ?? null,
    tracerStatus: tracerStatus ?? null, tasks: tasks.size, missingExits, unlinked: unlinked.length,
    unlinkedExamples: unlinked.slice(0, 8).map(pid => [pid, tasks.get(pid).firstEvent]),
    witnessedForks: events?.forks.size ?? null, forkProof: false, recoveredForks: 0, untracedForks: 0, ...diagnostics };
  if (!first || first.parent !== undefined) return { error: 'no unique trace root', lifecycle };
  if (!first.exited) return { error: 'missing trace root exit', lifecycle };
  if (tracerStatus !== undefined && tracerStatus !== first.exitStatus) return { error: 'trace root exit disagrees with tracer', lifecycle };

  // A fork can happen before strace obtains its return value from the
  // parent. The scheduler records the link at creation. Use it only when
  // it agrees with every observed link, and still require strace's exits.
  const forks = events?.forks;
  let forkProof = Boolean(events?.uniqueForkPids && forks.size);
  for (const [pid, tracee] of tasks) {
    if (!forkProof) break;
    if (pid === rootPid) continue;
    const parent = forks.get(pid);
    if (!tasks.has(parent) || (tracee.parent !== undefined && tracee.parent !== parent)) forkProof = false;
  }
  if (forkProof) {
    lifecycle.forkProof = true;
    for (const pid of unlinked) {
      const parent = forks.get(pid);
      tasks.get(pid).parent = parent;
      tasks.get(parent).children.push(pid);
      lifecycle.recoveredForks++;
    }
    for (const [child, parent] of forks) {
      if (tasks.has(child) || !tasks.has(parent)) continue;
      tasks.get(parent).gaps.add('untraced kernel fork');
      lifecycle.untracedForks++;
    }
  } else if (unlinked.length) return { error: 'unattributed trace process', lifecycle };

  const byTest = new Map();
  const todo = [[rootPid, null]];
  let visited = 0;
  while (todo.length) {
    const [pid, parent] = todo.pop();
    const name = owners.get(pid) ?? parent;
    const tracee = tasks.get(pid);
    if (++visited > tasks.size) return { error: 'cyclic trace ancestry', lifecycle };
    if (!name && (tracee.gaps.has('untraced kernel fork') || tracee.gaps.has('untraced clone'))) {
      return { error: 'untraced fork before test attribution', lifecycle };
    }
    if (!name && !tracee.exited) return { error: 'unobserved exit before test attribution', lifecycle };
    if (name) {
      if (!byTest.has(name)) byTest.set(name, { reads: new Set(), trees: new Set(), artifacts: new Set(),
        exited: new Set(), gaps: new Set(), nodeStarts: new Map(), pathCounts: new Map() });
      const test = byTest.get(name);
      if (parent && name !== parent) {
        test.gaps.add('nested test fork');
        byTest.get(parent).gaps.add('nested test fork');
      }
      for (const path of tracee.reads) test.reads.add(path);
      for (const path of tracee.trees) test.trees.add(path);
      for (const path of tracee.artifacts) test.artifacts.add(path);
      for (const gap of tracee.gaps) test.gaps.add(gap);
      for (const [kind, count] of tracee.pathCounts ?? []) test.pathCounts.set(kind, (test.pathCounts.get(kind) ?? 0) + count);
      const ring = events?.rings.get(pid);
      // A regular libuv loop submits EPOLL_CTL. Counting the opcodes is
      // evidence for those calls, not for other operations on the same ring.
      if ((tracee.ringSubmissions || ring) && (!ring?.epollOnly || ring.count !== tracee.ringSubmissions)) {
        test.gaps.add('io_uring submission');
      }
      if (tracee.nodeStarts) test.nodeStarts.set(pid, tracee.nodeStarts);
      if (tracee.exited) test.exited.add(pid);
      else test.gaps.add('unobserved exit');
    }
    for (const child of tracee.children) todo.push([child, name]);
  }
  if (visited !== tasks.size) return { error: 'disconnected trace process', lifecycle };
  // Only trust the handoff after both PIDs' ancestries have been checked.
  function ownerOf(pid) {
    for (; pid !== undefined; pid = tasks.get(pid).parent) {
      if (owners.has(pid)) return owners.get(pid);
    }
  }
  for (const { leader, tid, displacedRead } of execHandoffs) {
    const owner = ownerOf(leader);
    if (owner !== ownerOf(tid)) return { error: 'thread exec crossed test ownership', lifecycle };
    if (!owner && displacedRead) return { error: 'thread exec displaced an unattributed syscall', lifecycle };
  }
  return { byTest, lifecycle };
}
