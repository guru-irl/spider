import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { trustedDirectory } from './trusted-directory';

export type EventsClient = { binary: string; node: { path: string; sha256: string } };
export type EventsCommand = { kind: 'herdr-events'; argv0: string; argvPrefix: readonly string[]; clientSha256: string };

// hc is spawned with exactly two arguments. A Node shebang adds the script
// and may leave the literal word "node" in argv[0], not the executable path.
function clientPath(argv: readonly string[]): string | null {
  if (argv.at(-2) !== 'events' || argv.at(-1) !== '--json') return null;
  if (argv.length === 3) return argv[0];
  if (argv.length !== 4 || !['node', 'nodejs'].includes(basename(argv[0])) ||
      (!isAbsolute(argv[0]) && argv[0] !== basename(argv[0]))) return null;
  return argv[1];
}

function digest(file: string): string | null {
  if (!isAbsolute(file) || resolve(file) !== file || !trustedDirectory(dirname(file)) || realpathSync(file) !== file) return null;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = fstatSync(fd, { bigint: true });
    if (!first.isFile() || first.nlink !== 1n || first.uid !== 0n && first.uid !== BigInt(process.getuid!()) ||
        (first.mode & 0o7022n) || !(first.mode & 0o111n) || first.size <= 0n || first.size > 256n * 1024n * 1024n) return null;
    const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(64 * 1024);
    let left = Number(first.size);
    while (left > 0) {
      const n = readSync(fd, chunk, 0, Math.min(left, chunk.length), null);
      if (!n) return null;
      hash.update(chunk.subarray(0, n)); left -= n;
    }
    const last = lstatSync(file, { bigint: true });
    if (last.ino !== first.ino || last.dev !== first.dev || last.ctimeNs !== first.ctimeNs || last.size !== first.size ||
        last.mode !== first.mode || realpathSync(file) !== file) return null;
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function pinEventsClient(argv: readonly string[], client: EventsClient, live: { path: string; executable: string }): EventsCommand | null {
  const file = clientPath(argv);
  if (!file || client.binary !== file) return null;
  if (argv.length === 4 && (live.path !== client.node.path || live.executable !== client.node.sha256 ||
      isAbsolute(argv[0]) && argv[0] !== live.path)) return null;
  const clientSha256 = digest(client.binary);
  if (!clientSha256 || argv.length === 3 && (live.path !== client.binary || live.executable !== clientSha256)) return null;
  return { kind: 'herdr-events', argv0: argv[0], argvPrefix: argv.slice(1), clientSha256 };
}

export function matchesEventsClient(argv: readonly string[], pin: EventsCommand): boolean {
  const client = clientPath(argv);
  return !!client && pin.argv0 === argv[0] && Array.isArray(pin.argvPrefix) && argv.length === pin.argvPrefix.length + 1 &&
    pin.argvPrefix.every((arg, i) => arg === argv[i + 1]) && /^[a-f0-9]{64}$/.test(pin.clientSha256) && digest(client) === pin.clientSha256;
}
