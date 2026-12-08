import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

export const fixtureHash = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const minimalPaneFiles = ["package.json", ...["pane-endpoint.mjs", "viewer.mjs", "viewer-pi.mjs", "remote-runtime.mjs"]
  .map(file => posix.join("dist", "herdr", file))];

export function fixtureSwitchScripts(release: string, race = false, controlFile?: string): Record<string, string> {
  const scripts = join(release, "scripts"), source = join(process.cwd(), "scripts");
  return {
    [join(scripts, "extension-shim.mjs")]: readFileSync(join(source, "extension-shim.mjs"), "utf8"),
    [join(scripts, "intercom-switchover-real.mjs")]: readFileSync(join(source, "intercom-switchover.mjs"), "utf8"),
    [join(scripts, "intercom-switchover.mjs")]: `
      export * from './intercom-switchover-real.mjs';
      import { applyIntercomSwitchover as apply } from './intercom-switchover-real.mjs';
      import { createHash } from 'node:crypto';
      import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync, renameSync, lstatSync } from 'node:fs';
      import { dirname, isAbsolute, join, relative } from 'node:path';
      const hash = bytes => createHash('sha256').update(bytes).digest('hex');
      const fail = code => { throw Object.assign(new Error(code), { code }); };
      const control = ${controlFile === undefined ? "null" : `readFileSync(${JSON.stringify(controlFile)}, 'utf8')`};
      const packageFiles = ${JSON.stringify(minimalPaneFiles)};
      const proof = paths => paths.map(path => [hash(readFileSync(path)), lstatSync(path).mode & 0o7777]);
      const publishFixtureRegistry = (${publishFixtureRegistry.toString()});
      export async function applyIntercomSwitchover(input, ports) {
        const scoped = { ...ports,
          async writeAtomic(file, text) {
            if (file === input.journalFile) {
              const row = JSON.parse(text);
              if (control === 'cut-before-receipt' && row.paneReceipt || control === 'cut-before-done' && row.state === 'done') {
                fail('pane-registry-pending');
              }
            }
            return ports.writeAtomic(file, text);
          },
          async validateRelease(release) {
            if (control === 'stop-after-recovery') fail('pane-registry-pending');
            return ports.validateRelease(release);
          },
          async compareAndSwap(file, before, after) {
            if (control === 'cut-during-rollback' && file === input.activation?.activeFile) fail('pane-registry-pending');
            return ports.compareAndSwap(file, before, after);
          },
        };
        return ['rollback', 'rollback-race', 'cut-during-rollback'].includes(control)
          ? apply(input, scoped, { rollback: true }) : apply(input, scoped);
      }
      // Deliberately a fixture protocol, not the deployed package proof or lock.
      export async function requirePaneRegistry(globalRoot) {
        const dir = join(globalRoot, 'herdr'), registry = join(dir, 'installation.json');
        const publish = text => publishFixtureRegistry(registry, text, { closeSync, dirname, fsyncSync, openSync, renameSync, writeFileSync });
        const read = () => {
          let text;
          try { text = readFileSync(registry, 'utf8'); }
          catch (error) { if (error.code === 'ENOENT') return { text: null, observation: null }; throw error; }
          let value;
          try { value = JSON.parse(text); } catch { fail('pane-registry-unsafe'); }
          if (value?.version !== 1 || typeof value.packageRoot !== 'string' || !isAbsolute(value.packageRoot)) fail('pane-registry-unsafe');
          const { packageRoot: root, endpoint, previousDigest } = value;
          const retained = new Map();
          const verifyPackage = (path, digest) => {
            const paths = packageFiles.map(file => join(path, file)), evidence = proof(paths);
            if (hash(JSON.stringify(evidence)) !== digest) fail('pane-registry-unproved');
            paths.forEach((file, index) => retained.set(relative(dir, file), evidence[index]));
          };
          const pushed = root.startsWith(join(dir, 'packages') + '/');
          try {
            if (pushed) verifyPackage(root, root.split('/').at(-1));
            for (const digest of [endpoint?.digest, previousDigest]) {
              if (!digest) continue;
              const name = 'endpoints/pane-endpoint-' + digest + '.mjs';
              const [[actual, mode]] = proof([join(dir, name)]);
              if (actual !== digest || mode !== 0o600) fail('pane-registry-unproved');
              retained.set(name, [actual, mode]);
            }
            if (endpoint?.package) verifyPackage(endpoint.package.root, endpoint.package.digest);
            if (endpoint?.fixturePreviousPackage) verifyPackage(endpoint.fixturePreviousPackage.root, endpoint.fixturePreviousPackage.digest);
          } catch { fail('pane-registry-unproved'); }
          const masked = text.replace(',"packageRoot":' + JSON.stringify(root), ',"packageRoot":null');
          const artifactEntries = [...retained.keys()].sort().map(name => [name, ...retained.get(name)]);
          return { text, observation: { root, registrySha256: hash(text), endpointEntriesSha256: hash(masked),
            artifactsSha256: hash(JSON.stringify(artifactEntries)), verifiedPushedRoot: pushed } };
        };
        return {
          async readTopLevelRoot() { return read().observation; },
          async switchTopLevelRoot({ expected, nextRoot }) {
            if (${race} || control === 'rollback-race') publish(read().text.replace('"protocol": 1', '"protocol": 1, "fixtureWriterWon": true'));
            const { text, observation: before } = read();
            if (JSON.stringify(before) !== JSON.stringify(expected)) fail('pane-registry-changed');
            if (before && before.root !== nextRoot) publish(text.replace(',"packageRoot":' + JSON.stringify(before.root), ',"packageRoot":' + JSON.stringify(nextRoot)));
            return { before, after: read().observation };
          },
        };
      }
    `,
  };
}

export function writeFixtureSwitchScripts(root: string, race = false, controlFile?: string): void {
  for (const [file, bytes] of Object.entries(fixtureSwitchScripts(root, race, controlFile))) writeFileSync(file, bytes, { mode: 0o600 });
}

const publishIO = { closeSync, dirname, fsyncSync, openSync, renameSync, writeFileSync };
function publishFixtureRegistry(file: string, text: string, { closeSync, dirname, fsyncSync, openSync, renameSync, writeFileSync }: typeof publishIO): void {
  const stage = file + ".fixture-stage", fd = openSync(stage, "wx", 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(stage, file);
  const directory = openSync(dirname(file), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

export function seedPaneRegistry(globalRoot: string, oldRoot: string, kind: "normal" | "pushed" | "unadmitted", revision = ""): {
  registry: string; before: string; packageRoot: string; artifactFiles: string[];
} {
  const dir = join(globalRoot, "herdr"), registry = join(dir, "installation.json"), artifactFiles: string[] = [];
  const put = (file: string, bytes: string) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
    artifactFiles.push(file);
  };
  const artifact = (tag: string) => {
    const files = minimalPaneFiles.map(name => name === "package.json" ? '{"type":"module"}' : `// ${tag} ${name}\n`);
    const digest = fixtureHash(JSON.stringify(files.map(bytes => [fixtureHash(bytes), 0o600])));
    const root = join(dir, "packages", digest);
    for (const [i, file] of minimalPaneFiles.entries()) put(join(root, file), files[i]);
    const endpointDigest = fixtureHash(files[1]), name = `endpoints/pane-endpoint-${endpointDigest}.mjs`;
    put(join(dir, name), files[1]);
    return { name, endpointDigest, package: { root, digest } };
  };
  mkdirSync(oldRoot, { recursive: true, mode: 0o700 });
  let packageRoot = oldRoot, entries = "";
  if (kind !== "unadmitted") {
    const current = artifact("admitted" + revision), previous = artifact("previous" + revision);
    if (kind === "pushed") packageRoot = current.package.root;
    entries = `,"endpoint": { "protocol": 1, "digest": "${current.endpointDigest}", "file": "${current.name}", "package":${JSON.stringify(current.package)}, "fixturePreviousPackage":${JSON.stringify(previous.package)} },"previousDigest":"${previous.endpointDigest}"`;
  }
  const before = `{"version":1,"packageRoot":${JSON.stringify(packageRoot)}${entries}}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  publishFixtureRegistry(registry, before, publishIO);
  return { registry, before, packageRoot, artifactFiles };
}

export function retainedPaneFiles(paths: string[]): Array<{ mode: number; ino: number; bytes: Buffer }> {
  return paths.map(file => ({ mode: lstatSync(file).mode, ino: lstatSync(file).ino, bytes: readFileSync(file) }));
}
