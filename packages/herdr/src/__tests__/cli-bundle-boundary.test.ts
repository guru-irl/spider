import { expect, test } from 'vitest';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { pathToFileURL } from 'node:url';

test('an unrelated Pi TUI import stays external to the Herdr CLI', async () => {
  const root = mkdtempSync(resolve('.spider/scratch/tmp/cli-boundary-'));
  try {
    const entry = join(root, 'entry.ts');
    writeFileSync(entry, "import { ProcessTerminal } from '@earendil-works/pi-tui'; console.log(ProcessTerminal);\n");
    const { default: herdrConfig } = await import(pathToFileURL(resolve('vite.herdr.config.mjs')).href);
    const config = herdrConfig({ command: 'build', mode: 'cli' });
    await build({ ...config, configFile: false, logLevel: 'silent', build: { ...config.build, ssr: entry, outDir: root, emptyOutDir: false } });
    const output = readFileSync(join(root, 'cli.mjs'), 'utf8');
    expect(output).toMatch(/from ["']@earendil-works\/pi-tui["']/);
    expect(output).not.toContain('node_modules/@earendil-works/pi-tui/dist/terminal.js');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the bundle check rejects an additional inlined Pi TUI module', () => {
  const root = mkdtempSync(resolve('.spider/scratch/tmp/cli-gate-'));
  try {
    cpSync(resolve('dist'), join(root, 'dist'), { recursive: true });
    for (const name of ['packages', 'scripts', 'licenses']) symlinkSync(resolve(name), join(root, name));
    for (const name of ['LICENSE', 'NOTICE.md', 'package.json']) cpSync(resolve(name), join(root, name));
    appendFileSync(join(root, 'dist/herdr/cli.mjs'), '\n// node_modules/@earendil-works/pi-tui/dist/terminal.js\n');
    appendFileSync(join(root, 'dist/herdr/feed-reader.mjs'), '\nfunction (\n');
    const result = spawnSync(process.execPath, [resolve('scripts/assert-bundle.mjs'), '--root', root], { encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Herdr peer/native inlined in cli.mjs');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
