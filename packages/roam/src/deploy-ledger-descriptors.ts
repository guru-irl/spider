import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { localBootId } from '@spider/herdr/sessions/id-lock';

export type Descriptor = { path: string; dev: bigint; ino: bigint; deleted: boolean };
export type Listener = { pid: number; path: string; clients: number[] };
const execute = promisify(execFile);
function requireRead(ok: unknown): asserts ok {
  if (!ok) throw Error('ledger-descriptor-incomplete');
}
async function command(program: string, args: string[], omitSelf = false) {
  const request = execute(program, args, { encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin' } });
  const { stdout, stderr } = await request;
  requireRead(!stderr && !stdout.includes('\ufffd'));
  if (!omitSelf) return stdout;
  const lines = stdout.split('\n').filter(line => line.trim());
  const others = lines.filter(line => Number(line.trim().split(/\s+/)[0]) !== request.child.pid);
  requireRead(others.length + 1 === lines.length);
  return others.join('\n');
}
function handle(name: string, dev: bigint, ino: bigint): Descriptor {
  const deleted = name.endsWith(' (deleted)'), path = deleted ? name.slice(0, -10) : name;
  requireRead(isAbsolute(path) && resolve(path) === path && !/[\x00-\x1f\ufffd]/.test(path) && ino > 0n && dev >= 0n);
  return { path, dev, ino, deleted };
}

// Use the descriptor itself for identity. A new file at the symlink target
// need not be the one open in the process. Include mappings after close(2).
export async function linuxDescriptors(directory: string): Promise<Descriptor[]> {
  const result: Descriptor[] = [];
  requireRead(isAbsolute(directory) && resolve(directory) === directory);
  const entries = await opendir(join(directory, 'fd'));
  for await (const entry of entries) {
    requireRead(/^\d+$/.test(entry.name) && entry.isSymbolicLink());
    const file = join(directory, 'fd', entry.name), name = await readlink(file);
    const info = await stat(file, { bigint: true });
    requireRead(await readlink(file) === name);
    if (name.startsWith('/')) result.push(handle(name, info.dev, info.ino));
    else requireRead(/^(?:(?:socket|pipe):\[\d+\]|anon_inode:.+)$/.test(name) && !info.isFile());
  }
  const maps = await readFile(join(directory, 'maps'), 'utf8');
  requireRead(maps.endsWith('\n'));
  for (const line of maps.slice(0, -1).split('\n')) {
    const parsed = /^[\da-f]+-[\da-f]+ [r-][w-][x-][ps] [\da-f]+ ([\da-f]+):([\da-f]+) +(\d+) *(.*)$/.exec(line);
    requireRead(parsed);
    const [, major, minor, inode, name] = parsed;
    if (inode === '0' && (!name || /^\[.*\]$/.test(name))) continue;
    const a = BigInt(`0x${major}`), b = BigInt(`0x${minor}`);
    const device = ((a & 4095n) << 8n) | ((a >> 12n) << 44n) | (b & 255n) | ((b >> 8n) << 20n);
    requireRead(!name.includes('\\012'));
    result.push(handle(name, device, BigInt(inode)));
  }
  return result;
}

type LsofRow = { pid: number; fd: string; type: string; name: string; device: string; inode: string };
function lsofRows(output: string): LsofRow[] {
  requireRead(output.endsWith('\0\n'));
  const rows: LsofRow[] = [];
  let pid = 0;
  for (const record of output.slice(0, -2).split('\0\n')) {
    if (/^p\d+$/.test(record)) {
      pid = Number(record.slice(1)); requireRead(Number.isSafeInteger(pid) && pid > 0); continue;
    }
    const fields = new Map<string, string>();
    for (const field of record.split('\0')) {
      requireRead(/^[ftDin].+$/s.test(field) && !fields.has(field[0]));
      fields.set(field[0], field.slice(1));
    }
    const fd = fields.get('f'), type = fields.get('t');
    requireRead(pid && fd && type && !['NOFD', 'err', 'unknown'].includes(fd));
    rows.push({ pid, fd, type, name: fields.get('n') ?? '', device: fields.get('D') ?? '', inode: fields.get('i') ?? '' });
  }
  return rows;
}
export function darwinDescriptors(output: string, pid: number): Descriptor[] {
  const rows = lsofRows(output), result: Descriptor[] = [];
  requireRead(rows.some(row => row.fd === 'txt'));
  for (const row of rows) {
    requireRead(row.pid === pid);
    if (['unix', 'IPv4', 'IPv6', 'PIPE', 'KQUEUE', 'PSXSEM', 'PSXSHM', 'systm', 'NPOLICY', 'ndrv'].includes(row.type)) continue;
    requireRead(['REG', 'DIR', 'CHR', 'BLK', 'FIFO', 'LINK'].includes(row.type) && /^0x[\da-f]+$/i.test(row.device) && /^\d+$/.test(row.inode));
    result.push(handle(row.name, BigInt(row.device), BigInt(row.inode)));
  }
  return result;
}

// Match both directions of each accepted stream. A socket pathname alone
// neither identifies the listener nor enumerates its peers.
type UnixSocket = { pid: number; address: string; peer: string; path: string; listen: boolean };
function listeners(rows: UnixSocket[], path: string): Listener[] {
  const bound = rows.filter(row => row.path === path);
  if (!bound.length) return [];
  const servers = bound.filter(row => row.listen);
  requireRead(servers.length === 1);
  const pid = servers[0].pid, clients: number[] = [];
  requireRead(Number.isSafeInteger(pid) && pid > 0 && servers[0].peer === '0');
  requireRead(rows.every(row => row.pid !== pid || row.path === path));
  for (const stream of bound) {
    requireRead(stream.pid === pid && rows.filter(row => row.address === stream.address).length === 1);
    if (stream.listen) continue;
    const peers = rows.filter(row => row.address === stream.peer);
    requireRead(peers.length === 1 && peers[0].peer === stream.address && !peers[0].listen && peers[0].pid !== pid && peers[0].pid > 0);
    clients.push(peers[0].pid);
  }
  return [{ pid, path, clients: clients.sort((a, b) => a - b) }];
}
export function linuxListeners(text: string, path: string): Listener[] {
  const rows: UnixSocket[] = [];
  requireRead(text.endsWith('\n'));
  for (const line of text.split('\n').filter(Boolean)) {
    const m = /^u_str\s+(\S+)\s+(\d+)\s+\d+\s+(\S+)\s+(\d+)\s+\S+\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) { requireRead(!line.includes(path) && /^u_(?:dgr|seq)\s/.test(line)); continue; }
    const [, state, queue, name, address, peer, users] = m;
    const owners = [...users.matchAll(/,pid=(\d+),fd=\d+/g)];
    if (line.includes(path)) requireRead(owners.length === 1);
    if (name === path) requireRead((state === 'LISTEN' && queue === '0' || state === 'ESTAB') && owners.length === 1);
    if (owners.length === 1) rows.push({ path: name, address, peer, pid: Number(owners[0][1]), listen: state === 'LISTEN' });
  }
  requireRead(rows.length);
  return listeners(rows, path);
}
export function darwinListeners(text: string, files: string, path: string): Listener[] {
  requireRead(text.endsWith('\n'));
  const owners = lsofRows(files), rows: UnixSocket[] = [];
  const hex = (value: string) => BigInt(`0x${value.replace(/^0x/, '')}`).toString(16);
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields[1] !== 'stream') { requireRead(!line.includes(path) && (!line.trim() || /^(?:Active |Address\s)/.test(line.trim()) || ['dgram', 'seqpacket'].includes(fields[1]))); continue; }
    requireRead(fields.length >= 8);
    const address = hex(fields[0]), peer = hex(fields[5]), name = fields.slice(8).join(' ');
    const matches = owners.filter(row => row.type === 'unix' && row.device && hex(row.device) === address);
    if (line.includes(path)) requireRead(name === path && matches.length === 1 && address !== '0');
    if (matches.length === 1) rows.push({ path: name, address, peer, pid: matches[0].pid, listen: peer === '0' });
  }
  requireRead(rows.length);
  return listeners(rows, path);
}

type PlatformReads = {
  table(): Promise<string>;
  descriptors(pid: number): Promise<Descriptor[]>;
  sockets(path: string): Promise<Listener[]>;
  probe(pid: number): Promise<{ uid: number; boot: string; birth: string; executable: string; dev: bigint; ino: bigint; path: string } | null>;
};
export function ledgerPlatform(platform: NodeJS.Platform): PlatformReads {
  requireRead(platform === 'linux' || platform === 'darwin');
  const darwinFiles = (pid: number) => command('/usr/sbin/lsof', ['-nP', '-p', String(pid), '-F0pftDin']);
  return {
    table: () => {
      const uid = String(process.getuid!());
      const selector = platform === 'linux' ? ['-U', uid, '-u', uid] : ['-U', uid];
      return command('/bin/ps', ['-ww', ...selector, '-o', 'pid=,ppid=,pgid=,uid=,comm=,args='], true);
    },
    async descriptors(pid: number) {
      return platform === 'linux' ? linuxDescriptors(`/proc/${pid}`) : darwinDescriptors(await darwinFiles(pid), pid);
    },
    async sockets(path: string) {
      const result = platform === 'linux' ? linuxListeners(await command('/usr/bin/ss', ['-xapnH']), path) :
        darwinListeners(await command('/usr/sbin/netstat', ['-an', '-f', 'unix']), await command('/usr/sbin/lsof', ['-nP', '-U', '-F0pftDin']), path);
      try {
        const socket = await lstat(path);
        requireRead(socket.isSocket() && socket.uid === process.getuid!() && await realpath(path) === path && result.length === 1);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || result.length) throw error; }
      return result;
    },
    async probe(pid: number) {
      const birth = processStartIdentity(pid);
      if (!birth) return null;
      const boot = await localBootId();
      const owner = await command('/bin/ps', ['-p', String(pid), '-o', 'uid=,comm=']);
      const match = /^\s*(\d+)\s+([^\n]+)\n?$/.exec(owner);
      requireRead(match);
      const uid = Number(match[1]);
      const path = platform === 'linux' ? await readlink(`/proc/${pid}/exe`) : match[2];
      requireRead(isAbsolute(path) && await realpath(path) === path);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat({ bigint: true });
        requireRead(info.isFile() && (info.mode & 0o111n) !== 0n && info.size > 0n && info.size <= 512n * 1024n * 1024n);
        if (platform === 'linux') {
          const exe = await stat(`/proc/${pid}/exe`, { bigint: true });
          requireRead(info.dev === exe.dev && info.ino === exe.ino);
        } else {
          const texts = lsofRows(await darwinFiles(pid)).filter(row => row.pid === pid && row.fd === 'txt' && row.name === path);
          requireRead(texts.length === 1 && BigInt(texts[0].device) === info.dev && BigInt(texts[0].inode) === info.ino);
        }
        const hash = createHash('sha256');
        for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
        const after = await lstat(path, { bigint: true });
        requireRead(info.dev === after.dev && info.ino === after.ino && info.ctimeNs === after.ctimeNs && processStartIdentity(pid) === birth);
        return { uid, boot, birth, executable: hash.digest('hex'), dev: info.dev, ino: info.ino, path };
      } finally { await file.close(); }
    },
  };
}
