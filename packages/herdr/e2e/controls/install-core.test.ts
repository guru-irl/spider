import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';

const script = join(process.cwd(), 'scripts/ci/install-herdr-core.sh');
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function fixture() {
  const parent = join(process.cwd(), '.spider/scratch/e2-tests');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'core-install-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'), repo = join(root, 'repo');
  const pins = join(repo, 'packages/herdr/e2e/controls/ci-stories.json');
  const directory = join(repo, '.spider/scratch/herdr-ci');
  mkdirSync(source, { recursive: true });
  mkdirSync(join(repo, 'packages/herdr/e2e/controls'), { recursive: true });
  const binary = join(source, 'herdr-core'), archive = join(root, 'good.tar.gz');
  writeFileSync(binary, '#!/bin/sh\necho "hc 9.9.9"\n', { mode: 0o755 });
  writeFileSync(join(source, 'extracted-marker'), 'marker');
  execFileSync('tar', ['-czf', archive, '-C', source, 'herdr-core', 'extracted-marker']);
  const pin = { version: '9.9.9', url: pathToFileURL(archive).href, sha256: digest(archive), binarySha256: digest(binary) };
  const setPin = (value: Record<string, unknown>) => writeFileSync(pins, JSON.stringify(value));
  const run = (...args: string[]) => spawnSync('bash', [script, ...args], { cwd: repo, encoding: 'utf8' });
  setPin(pin);
  return { root, archive, directory, pin, setPin, run };
}

it('installs a verified archive and reuses the verified warm cache', () => {
  const f = fixture();
  const first = f.run();
  expect(first.status, first.stderr).toBe(0);
  expect(readFileSync(join(f.directory, 'hc'), 'utf8')).toContain('hc 9.9.9');
  rmSync(f.archive);
  const second = f.run();
  expect(second.status, second.stderr).toBe(0);
  expect(digest(join(f.directory, 'hc'))).toBe(f.pin.binarySha256);
  expect(f.run('--archive-sha256').stdout.trim()).toBe(f.pin.sha256);
});

it('rejects a tampered cached archive before extraction', () => {
  const f = fixture();
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, 'core.tar.gz'), Buffer.concat([readFileSync(f.archive), Buffer.from('tampered')]));
  const result = f.run();
  expect(result.status).not.toBe(0);
  expect(readdirSync(f.directory)).toEqual(['core.tar.gz']);
});

it('removes the temporary download when the archive pin is wrong', () => {
  const f = fixture();
  f.setPin({ ...f.pin, sha256: '0'.repeat(64) });
  expect(f.run().status).not.toBe(0);
  expect(readdirSync(f.directory)).toEqual([]);
});

it('does not install hc when the binary pin is wrong', () => {
  const f = fixture();
  f.setPin({ ...f.pin, binarySha256: '0'.repeat(64) });
  expect(f.run().status).not.toBe(0);
  expect(existsSync(join(f.directory, 'hc'))).toBe(false);
});

it('rejects malformed or missing pins before download, including checksum mode', () => {
  const f = fixture();
  for (const [key, bad] of [['sha256', 'not-a-digest'], ['binarySha256', 'F'.repeat(64)], ['url', ''], ['version', '']] as const) {
    for (const value of [bad, undefined]) {
      f.setPin({ ...f.pin, [key]: value });
      for (const args of [[], ['--archive-sha256']]) {
        const result = f.run(...args);
        expect(result.status, `${key} ${args.join(' ')}: ${result.stderr}`).not.toBe(0);
        expect(result.stderr).toContain(key);
        expect(existsSync(f.directory)).toBe(false);
      }
    }
  }
});

it('rejects a binary whose reported version does not match the pin', () => {
  const f = fixture();
  f.setPin({ ...f.pin, version: '1.0.0' });
  expect(f.run().status).not.toBe(0);
});
