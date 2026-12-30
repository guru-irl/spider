import { expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
