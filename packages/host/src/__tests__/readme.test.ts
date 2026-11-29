import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../../..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const release = 'npm:@guru-irl/spider@https://github.com/guru-irl/spider/releases/download/v0.1.0/guru-irl-spider-0.1.0.tgz';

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
  it('leads with a named release tarball and gives matching update and remove commands', () => {
    expect(readme).toContain(`pi install ${release}`);
    expect(readme.indexOf(`pi install ${release}`)).toBeLessThan(readme.indexOf('git clone'));
    expect(readme).toContain(`pi update ${release}`);
    expect(readme).toContain(`pi remove ${release}`);
  });

  it('puts a theme-aware decorative web mark beside the title', () => {
    const title = readme.match(/<h1>[\s\S]*?<\/h1>/)?.[0];
    expect(title).toBeDefined();
    expect(title).toMatch(/<picture>[\s\S]*<source\b[^>]*media="\(prefers-color-scheme: dark\)"[^>]*srcset="docs\/assets\/spider-mark-dark.svg"/);
    expect(title).toMatch(/<img\b[^>]*src="docs\/assets\/spider-mark-light.svg"[^>]*alt=""[^>]*width="32"[^>]*height="32"[^>]*style="vertical-align: middle;?"/);
    expect(title).toMatch(/<\/picture>\s*spider\s*<\/h1>/);
  });

  it('uses fixed theme colors without changing the source web paths', () => {
    const original = readFileSync(join(root, 'packages/herdr/assets/tabs/spider.svg'), 'utf8');
    for (const [theme, color] of [['dark', '#e6edf3'], ['light', '#1f2328']]) {
      const file = join(root, `docs/assets/spider-mark-${theme}.svg`);
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(original.replace('stroke="currentColor"', `stroke="${color}"`));
    }
  });

  it('resolves every relative README link and anchor', () => {
    const links = [...readme.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)|\b(?:src|srcset)="([^"]+)"/g)];
    expect(links.length).toBeGreaterThan(20);
    for (const match of links) {
      const target = match[1] ?? match[2]!;
      if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue;
      const [path, fragment] = target.split('#');
      const file = path ? join(root, decodeURIComponent(path)) : join(root, 'README.md');
      expect(existsSync(file), target).toBe(true);
      if (fragment) expect(anchors(readFileSync(file, 'utf8')).has(decodeURIComponent(fragment)), target).toBe(true);
    }
  });

  it('describes decisions and status, credits rpiv, and points to its MIT notice', () => {
    expect(readme).toContain('### Ask for a decision without stopping work');
    expect(readme).toContain('`decisions.statusNudgeMinutes`');
    expect(readme).toMatch(/\[rpiv-ask-user-question\]\(https:\/\/github\.com\/juicesharp\/rpiv-mono\/tree\/main\/packages\/rpiv-ask-user-question\) by juicesharp \(MIT\)/);
    expect(readme).toContain('[NOTICE.md](NOTICE.md)');
    expect(readFileSync(join(root, 'NOTICE.md'), 'utf8')).toMatch(/## rpiv-ask-user-question[\s\S]*Copyright \(c\) 2026 juicesharp/);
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

  it('keeps the README-only web marks out of the npm package', () => {
    expect(existsSync(join(root, 'docs/assets/spider-mark-dark.svg'))).toBe(true);
    expect(existsSync(join(root, 'docs/assets/spider-mark-light.svg'))).toBe(true);
    const directory = join(root, '.spider/scratch/readme-pack');
    mkdirSync(directory, { recursive: true });
    const pack = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', env: { ...process.env, npm_config_cache: directory }, timeout: 60_000 });
    const files = JSON.parse(pack)[0].files.map((file: { path: string }) => file.path) as string[];
    expect(files).toContain('README.md');
    expect(files).not.toContain('docs/assets/spider-mark-dark.svg');
    expect(files).not.toContain('docs/assets/spider-mark-light.svg');
    expect(files).not.toContain('docs/assets/readme/decisions-status.png');
    expect(files).not.toContain('scripts/capture-decisions-readme.mjs');
  });
});
