import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadSkillsFromDir, parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { parseLedger } from '@spider/ledger';
import { RunLedgerParams } from '../../../subagents/src/schemas';
import { ROUTE_REFS } from '../../../subagents/src/worker-policy';

const root = resolve(import.meta.dirname, '../../../..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const release = 'npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/latest/download/guru-irl-spider.tgz';
const pinned = 'npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/download/v0.1.0/guru-irl-spider-0.1.0.tgz';

function anchors(text: string): Set<string> {
  const headings = [...text.matchAll(/^#{1,6}\s+(.+)$|<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gm)];
  const ids = new Set([...text.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]!));
  for (const match of headings) {
    const title = (match[1] ?? match[2]!).replace(/<[^>]*>/g, '').trim();
    const base = title.toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
    let id = base;
    for (let count = 1; ids.has(id); count++) id = `${base}-${count}`;
    ids.add(id);
  }
  return ids;
}

describe('README contracts', () => {
  it('keeps the Ledger guide examples valid for the action and assignment contracts', () => {
    const guide = readFileSync(join(root, 'docs/guide/using-spider.md'), 'utf8');
    const ledgerBlock = guide.match(/<!-- ledger-examples:start -->\s*```json\s*([\s\S]*?)\s*```\s*<!-- ledger-examples:end -->/);
    expect(ledgerBlock, 'Ledger examples').not.toBeNull();
    const calls: Array<Record<string, unknown>> = JSON.parse(ledgerBlock![1]!);
    expect(calls.map(call => call.op)).toEqual(['add', 'update', 'record', 'deliver', 'list', 'view', 'history', 'evidence']);
    for (const call of calls) expect(() => parseLedger(call, 'example-call')).not.toThrow();

    const assignmentBlock = guide.match(/<!-- ledger-assignment:start -->\s*```json\s*([\s\S]*?)\s*```\s*<!-- ledger-assignment:end -->/);
    expect(assignmentBlock, 'Ledger assignment example').not.toBeNull();
    const assignment = JSON.parse(assignmentBlock![1]!);
    expect(assignment.action).toBe('run');
    expect(assignment.task).toBeTruthy();
    expect(Value.Check(RunLedgerParams, assignment.ledger)).toBe(true);
  });

  it('ships the status-report skill with Ledger and loads it in Pi', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const skillsDir = 'packages/pstack/skills';
    expect(manifest.files).toContain(skillsDir);
    expect(manifest.pi.skills).toContain(`./${skillsDir}`);
    const { skills } = loadSkillsFromDir({ dir: join(root, skillsDir), source: 'test' });
    const reports = skills.filter(skill => skill.name === 'status-report');
    const skillPath = `${skillsDir}/status-report/SKILL.md`;
    expect(reports.map(skill => skill.filePath)).toEqual([join(root, skillPath)]);
  });

  it('installs the named latest release and links to the full instructions', () => {
    expect(readme).toContain(`pi install ${release}`);
    expect(readme).toMatch(/\]\(docs\/reference\.md#install-update-and-remove\)/);
  });

  it('ships a portable setup skill with the README install command and prompt', () => {
    const skillPath = 'skills/setup-spider/SKILL.md';
    const skillFile = join(root, skillPath);
    expect(existsSync(skillFile), skillPath).toBe(true);
    const skill = readFileSync(skillFile, 'utf8');
    expect(skill).toMatch(/^---\n[\s\S]*?\n---\n/);
    const { frontmatter } = parseFrontmatter(skill);
    expect(Object.keys(frontmatter).sort()).toEqual(['description', 'name']);
    expect(frontmatter.name).toBe('setup-spider');
    expect(frontmatter.description).toMatch(/^Use when .+/);
    const loaded = loadSkillsFromDir({ dir: dirname(skillFile), source: 'test' });
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.skills.map(item => item.name)).toEqual(['setup-spider']);
    const installCommand = readme.match(/^\s*(pi install npm:@guru-irl\/spider@\S+)$/m)?.[1];
    expect(installCommand).toBeDefined();
    expect(skill.split('\n')).toContain(installCommand);
    const prompt = `https://raw.githubusercontent.com/guru-irl/spider/main/${skillPath}`;
    expect(readme).toContain(prompt);
    expect(readFileSync(join(root, 'docs/reference.md'), 'utf8')).toContain(prompt);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(manifest.pi.skills).toContain('./skills/setup-spider');
  });

  it('gives matching install, update, and removal commands for both release URLs', () => {
    const reference = readFileSync(join(root, 'docs/reference.md'), 'utf8');
    for (const source of [release, pinned]) {
      for (const command of ['install', 'update', 'remove']) {
        expect(reference).toContain(`pi ${command} ${source}`);
      }
      expect(reference.indexOf(`pi install ${source}`)).toBeLessThan(reference.indexOf('git clone'));
    }
  });

  it('explains Linux tarball installation and switching release sources', () => {
    const reference = readFileSync(join(root, 'docs/reference.md'), 'utf8');
    expect(reference).toContain('`pi install npm:@guru-irl/spider`');
    expect(reference).toContain('ONNXRUNTIME_NODE_INSTALL_CUDA=skip');
    expect(reference).toContain('Spider uses CPU inference');
    expect(reference).toContain('To pick up a newer release from the same URL');
    expect(reference).toContain('If you already installed from one, run the `pi install` command above to switch to the latest-release URL');
    expect(reference).toContain('If the latest release has no alias yet, use the version-specific command on its release page');
  });

  it('gives the banner and screenshots text alternatives', () => {
    const images = new Map([...readme.matchAll(/!\[([^\]]*)\]\(docs\/assets\/readme\/([a-z-]+\.png)\)/g)]
      .map(([, alt, file]) => [file, alt.trim()]));
    expect(readme.trimStart()).toMatch(/^(?:# )?!\[[^\]]+\]\(docs\/assets\/readme\/banner\.png\)/);
    expect(images.get('banner.png')).toBe('SPIDER. Give pi a memory and a team.');
    for (const file of ['banner.png', 'transcript.png', 'agents-table.png', 'run-view.png', 'herdr.png', 'roaming.png', 'skills.png', 'ledger.png', 'status.png', 'decisions.png', 'routing.png', 'usage.png']) {
      expect(images.get(file), file).toBeTruthy();
      const png = readFileSync(join(root, 'docs/assets/readme', file));
      expect(png.subarray(0, 8).toString('hex'), file).toBe('89504e470d0a1a0a');
    }
  });

  it('lists every automatic worker assignment in the routing table', () => {
    const table = readme.split('### Let spider pick the model for each task')[1]?.split('### Track work in the Ledger')[0];
    expect(table).toBeDefined();
    for (const [slot, reference] of Object.entries(ROUTE_REFS)) {
      const row = table!.split('\n').find(line => line.toLowerCase().startsWith(`| ${slot}:`));
      const [model, thinking] = reference.replace(/^github-copilot\//, '').split(':');
      expect(row, slot).toContain(`| \`${model}\`, ${thinking} |`);
    }
  });

  it('uses fixed theme colors without changing the source web paths', () => {
    const original = readFileSync(join(root, 'packages/herdr/assets/tabs/spider.svg'), 'utf8');
    for (const [theme, color] of [['dark', '#e6edf3'], ['light', '#1f2328']]) {
      const file = join(root, `docs/assets/spider-mark-${theme}.svg`);
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(original.replace('stroke="currentColor"', `stroke="${color}"`));
    }
  });

  it.each(['README.md', 'docs/reference.md', 'docs/release-process.md'])('resolves every relative link and anchor in %s', source => {
    const document = join(root, source);
    const links = [...readFileSync(document, 'utf8').matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)|\b(?:src|srcset)="([^"]+)"/g)];
    expect(links.length).toBeGreaterThan(0);
    for (const match of links) {
      const target = match[1] ?? match[2]!;
      if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue;
      const [path, fragment] = target.split('#');
      const file = path ? join(dirname(document), decodeURIComponent(path)) : document;
      expect(existsSync(file), target).toBe(true);
      if (fragment) expect(anchors(readFileSync(file, 'utf8')).has(decodeURIComponent(fragment)), target).toBe(true);
    }
  });

  it.each(['README.md', 'docs/reference.md'])('lets GitHub wrap the prose in %s', source => {
    // Each paragraph and list item is one source line; GitHub wraps it.
    const block = /^\s*(?:#|\||<|!\[|>)/;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+/;
    const wrapped: string[] = [];
    let fenced = false;
    let previous = '';
    readFileSync(join(root, source), 'utf8').split('\n').forEach((line, index) => {
      if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; previous = ''; return; }
      const prose = !fenced && line.trim() !== '' && !block.test(line) && !item.test(line);
      if (prose && previous) wrapped.push(`${source}:${index + 1}`);
      previous = !fenced && line.trim() !== '' && !block.test(line) ? line : '';
    });
    expect(wrapped).toEqual([]);
  });

  it('describes decisions and status, credits rpiv, and points to its MIT notice', () => {
    expect(readme).toContain('### Answer questions when you\'re ready');
    expect(readme).not.toContain('`decisions.statusNudgeMinutes`');
    expect(readme).toMatch(/Ledger[\s\S]*?survives compaction/i);
    const configGuide = readFileSync(join(root, 'docs/guide/configuration.md'), 'utf8');
    expect(configGuide).not.toContain('`decisions.statusNudgeMinutes`');
    expect(readme).toMatch(/\[rpiv-ask-user-question\]\(https:\/\/github\.com\/juicesharp\/rpiv-mono\/tree\/main\/packages\/rpiv-ask-user-question\) by juicesharp \(MIT\)/);
    expect(readme).toContain('[NOTICE.md](NOTICE.md)');
    const reference = readFileSync(join(root, 'docs/reference.md'), 'utf8');
    expect(reference).toContain('| `ask` |');
    expect(reference).toContain('| `status` |');
    expect(reference).not.toContain('| `notify` |');
    expect(readFileSync(join(root, 'NOTICE.md'), 'utf8')).toMatch(/## rpiv-ask-user-question[\s\S]*Copyright \(c\) 2026 juicesharp/);
  });

  it('shows a staged session report and documents both screen shortcuts', () => {
    for (const text of ['Option+Shift+D', 'Option+Shift+S']) expect(readme).toContain(text);
    const config = readFileSync(join(root, 'docs/guide/configuration.md'), 'utf8');
    for (const text of ['decisions.openKey', 'decisions.statusKey']) expect(config).toContain(text);
  });

  it('renders the staged README rows as escaped terminal cells with their colors intact', () => {
    const scratch = join(root, '.spider/scratch'); mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, 'readme-rows-'));
    try {
      const input = join(directory, 'rows.json'), output = join(directory, 'capture.html');
      writeFileSync(input, JSON.stringify({
        decisions: ['Decisions · 2 open', 'laptop · ~/code/shop-api · spiderman', '\x1b[38;2;133;204;190mCache strategy\x1b[0m', '<script>&Release timing'],
        status: ['Status · updated 12m ago', 'build-box · ~/code/shop-api · spiderman', 'Keep the fallback until we have the write results.'],
      }));
      const script = join(root, 'scripts/capture-decisions-readme.mjs');
      expect(existsSync(script), 'README capture command').toBe(true);
      execFileSync(process.execPath, [script, input, output, '--html']);
      const rendered = readFileSync(output, 'utf8');
      expect(rendered).toContain('color:rgb(133,204,190)');
      expect(rendered).toContain('&lt;script&gt;&amp;Release timing');
      expect(rendered).not.toContain('<script>');
      expect(rendered).toContain('Status · updated 12m ago');
      expect(rendered).toContain('120ch');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('keeps documentation assets out of the npm package', () => {
    expect(existsSync(join(root, 'docs/assets/spider-mark-dark.svg'))).toBe(true);
    expect(existsSync(join(root, 'docs/assets/spider-mark-light.svg'))).toBe(true);
    const directory = join(root, '.spider/scratch/readme-pack');
    mkdirSync(directory, { recursive: true });
    const pack = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', env: { ...process.env, npm_config_cache: directory }, timeout: 60_000 });
    const files = JSON.parse(pack)[0].files.map((file: { path: string }) => file.path) as string[];
    expect(files).toContain('README.md');
    expect(files).toContain('skills/setup-spider/SKILL.md');
    expect(files.filter(file => file.startsWith('docs/assets/'))).toEqual([]);
    expect(files).not.toContain('scripts/capture-decisions-readme.mjs');
  });
});
