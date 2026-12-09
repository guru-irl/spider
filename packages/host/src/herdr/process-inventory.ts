import { execFile, execFileSync } from "node:child_process";
import { promisify } from 'node:util';
import { readlinkSync } from "node:fs";
import { lstat, realpath, readdir, readlink } from 'node:fs/promises';
import { assertTestConfigPath } from '@spider/db-core';
import { join, resolve } from "node:path";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { probeOwnerProcess } from '@spider/herdr/feed/owner-liveness';
import { createSessionLeases, type ProcessInventoryPorts } from "@spider/herdr/sessions/lease";
import { processStartTime } from "../../../subagents/src/process-identity";
import { fixtureProcessDomain } from "./fixture-process-domain";
export function isPiProcessRow(platform: NodeJS.Platform, row: { title: string; executable: string; args: string }): boolean {
  const title = row.title.split(/[/\\]/).pop()!;
  const executable = (platform === 'linux' ? row.executable || row.args.trim().split(/\s+/, 1)[0] : row.executable).split(/[/\\]/).pop()!;
  const pi = /^(?:pi|pi-coding-agent)(?:\.exe)?$/.test(title);
  const nodeEntry = /^(?:node|nodejs)(?:\.exe)?$/.test(executable) && /^\S+\s+\S*[/\\]pi-coding-agent[/\\]dist[/\\](?:bundle[/\\])?cli\.m?js(?:\s|$)/.test(row.args);
  return pi || nodeEntry;
}

const execFileAsync = promisify(execFile);

export function sessionHolderEvidence(file: string, pids: readonly number[], psRows: string, openPids: readonly number[], sessionId?: string): number[] {
  const candidates = new Set(pids), holders = new Set(openPids.filter(pid => candidates.has(pid)));
  const flag = (name: string, value: string) => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)--${name}(?:=|\\s+)(?:${escaped}|["']${escaped}["'])(?=\\s|$)`);
  };
  const session = flag('session', file), id = sessionId ? flag('session-id', sessionId) : null;
  for (const row of psRows.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(row);
    if (match && candidates.has(Number(match[1])) && (session.test(match[2]) || id?.test(match[2]))) holders.add(Number(match[1]));
  }
  return [...holders].sort((a, b) => a - b);
}

export function createProcessInventory(root: string, readOnly = false, additionalRoots: readonly string[] = []): ProcessInventoryPorts {
  const storedPresence = createProcessPresence(root);
  const leases = createSessionLeases(root), domain = fixtureProcessDomain(root);
  const otherRoots = domain ? [] : [...new Set(additionalRoots.map(path => resolve(path)))].filter(path => path !== resolve(root));
  const presence: ProcessInventoryPorts['presence'] = {
    record: storedPresence.record,
    // Foreign registrations are evidence, never ours to prune or replace.
    remove: readOnly ? async () => {} : storedPresence.remove,
    async list() {
      const records = await storedPresence.list();
      for (const other of otherRoots) {
        assertTestConfigPath(other);
        try {
          const info = await lstat(other);
          if (!info.isDirectory() || info.isSymbolicLink() || await realpath(other) !== other ||
              process.getuid && info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw new Error('unsafe-process-presence-root');
        } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        const foreign = await createProcessPresence(other).list();
        records.push(...foreign.filter(record => record.sessionId !== null && record.sessionFile !== null));
      }
      return records;
    },
  };
  const probe: ProcessInventoryPorts['probe'] = probeOwnerProcess;
  return { presence, leases, probe, async sessionHolders(file, pids, sessionId) {
    if (domain || !pids.length) return [];
    const candidates = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
    if (!candidates.length) return [];
    let rows = '', openPids: number[] = [];
    try { rows = (await execFileAsync('ps', ['-p', candidates.join(','), '-o', 'pid=,args='], { encoding: 'utf8', timeout: 2000 })).stdout; } catch { /* No argument evidence. */ }
    if (process.platform === 'linux') {
      await Promise.all(candidates.map(async pid => {
        try {
          const directory = `/proc/${pid}/fd`;
          const links = await readdir(directory);
          const paths = await Promise.all(links.map(name => readlink(join(directory, name)).catch(() => '')));
          if (paths.includes(file)) openPids.push(pid);
        } catch { /* The process exited or its descriptors are unavailable. */ }
      }));
    } else if (process.platform === 'darwin') {
      try { openPids = (await execFileAsync('lsof', ['-t', '--', file], { encoding: 'utf8', timeout: 2000 })).stdout.split(/\s+/).map(Number).filter(Number.isSafeInteger); } catch { /* No open-file evidence. */ }
    }
    return sessionHolderEvidence(file, candidates, rows, openPids, sessionId);
  }, async processes() {
    if (domain) return domain.processes();
    // Same-user inventory remains read-only. An unreadable process is blocking, not absent.
    // Keep the mutable process title and the untruncated executable name on macOS.
    const rows = execFileSync('ps', ['-U', String(process.getuid?.() ?? 0), '-o', process.platform === 'darwin' ? 'pid=,comm=,ucomm=,args=' : 'pid=,comm=,comm=,args='], { encoding: 'utf8' }).split('\n');
    return rows.flatMap(line => {
      const match = /^\s*(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line); if (!match) return [];
      const pid = Number(match[1]);
      let executable = match[3];
      if (process.platform === 'linux') {
        try { executable = readlinkSync(`/proc/${pid}/exe`); } catch { executable = ''; }
      }
      if (!isPiProcessRow(process.platform, { title: match[2], executable, args: match[4] ?? '' })) return [];
      return [{ pid, startIdentity: processStartTime(pid), classification: 'pi' as const }];
    });
  } };
}
