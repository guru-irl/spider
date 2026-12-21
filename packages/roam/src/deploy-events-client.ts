import { basename, isAbsolute } from 'node:path';
import { executableDigest } from './deploy-executable';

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

export function pinEventsClient(argv: readonly string[], client: EventsClient, live: { path: string; executable: string }): EventsCommand | null {
  const file = clientPath(argv);
  if (!file || client.binary !== file) return null;
  if (argv.length === 4 && (live.path !== client.node.path || live.executable !== client.node.sha256 ||
      isAbsolute(argv[0]) && argv[0] !== live.path)) return null;
  const clientSha256 = executableDigest(client.binary);
  if (!clientSha256 || argv.length === 3 && (live.path !== client.binary || live.executable !== clientSha256)) return null;
  return { kind: 'herdr-events', argv0: argv[0], argvPrefix: argv.slice(1), clientSha256 };
}

export function matchesEventsClient(argv: readonly string[], pin: EventsCommand): boolean {
  const client = clientPath(argv);
  return !!client && pin.argv0 === argv[0] && Array.isArray(pin.argvPrefix) && argv.length === pin.argvPrefix.length + 1 &&
    pin.argvPrefix.every((arg, i) => arg === argv[i + 1]) && /^[a-f0-9]{64}$/.test(pin.clientSha256) && executableDigest(client) === pin.clientSha256;
}
