// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import type { Owner } from '../contracts.js';
import type { PresenceRecord } from '../sessions/presence.js';
import type { ProcessProbe } from '../sessions/lease.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';

export function ownerPresence(owner: Owner, records: readonly PresenceRecord[]): PresenceRecord[] {
  return records.filter(p => p.kind === 'top-level' && p.sessionId === owner.sessionId &&
    p.sessionFile === owner.sessionFile && p.hcAddress === owner.terminal.address);
}

export interface ProcessTree { idleShell(pid: number): boolean; contains(root: number, pid: number): boolean }
/** A failed or partial probe does not establish an idle shell or process ancestry. */
export function processTree(): ProcessTree | null {
  try {
    const rows = new Map<number, { parent: number; command: string }>();
    const parents = new Set<number>();
    const output = execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 1000, maxBuffer: 4 * 1024 * 1024 });
    for (const line of output.trim().split('\n')) {
      const match = /^\s*([1-9]\d*)\s+(\d+)\s+(\S.*)$/.exec(line);
      if (!match || rows.has(Number(match[1]))) return null;
      const parent = Number(match[2]);
      rows.set(Number(match[1]), { parent, command: basename(match[3]) });
      parents.add(parent);
    }
    return {
      idleShell(pid: number) {
        return /^(?:-)?(?:bash|csh|dash|fish|ksh|sh|tcsh|zsh)$/.test(rows.get(pid)?.command ?? '') && !parents.has(pid);
      },
      contains(root: number, pid: number) {
        const seen = new Set<number>();
        for (let cursor = pid; rows.has(cursor) && !seen.has(cursor); cursor = rows.get(cursor)!.parent) {
          if (cursor === root) return true;
          seen.add(cursor);
        }
        return false;
      },
    };
  } catch { return null; }
}

export async function probeOwnerProcess(pid: number): Promise<ProcessProbe> {
  try { process.kill(pid, 0); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { kind: 'absent' };
    if (code !== 'EPERM') return { kind: 'unknown' };
  }
  const startIdentity = processStartTime(pid);
  return startIdentity ? { kind: 'live', startIdentity } : { kind: 'unknown' };
}

export async function liveOwnerPresence(terminalPid: number, records: readonly PresenceRecord[],
  probe: (pid: number) => Promise<ProcessProbe>,
  processes: () => ReturnType<typeof processTree>): Promise<boolean> {
  for (const record of records) {
    const observed = await probe(record.pid);
    if (observed.kind === 'live' && observed.startIdentity === record.startIdentity &&
        (terminalPid === record.pid || processes()?.contains(terminalPid, record.pid))) return true;
  }
  return false;
}
