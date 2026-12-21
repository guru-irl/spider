// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import * as ts from 'typescript';
import { commandName, normalizeSshHost, parseSshDestinations, shellCommands } from '../ssh/parse.js';

function scanTestSource(file: string, text: string): string[] {
  const failures: string[] = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const check = (node: ts.Node, name: string) => {
    const host = normalizeSshHost(name);
    // An empty name means the local machine, so it never reaches a remote destination.
    if (name === '') return;
    if (host.endsWith('.invalid')) return;
    // Parser-only syntax coverage uses RFC 3849/5737 documentation networks.
    if (file.endsWith('ssh-policy.test.ts') && (/^2001:db8:/i.test(host) || /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(host))) return;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    failures.push(`${file}:${line}: unreserved test machine ${name}`);
  };
  const isClockMachine = (node: ts.PropertyAssignment): boolean => {
    if (!ts.isObjectLiteralExpression(node.parent)) return false;
    const owner = node.parent.parent;
    if (ts.isVariableDeclaration(owner) && owner.type?.getText(source) === 'Hlc') return true;
    return ts.isCallExpression(owner) && ['compareHlc', 'observeHlc'].includes(owner.expression.getText(source));
  };
  const isDeployMachineIdentity = (node: ts.PropertyAssignment): boolean => {
    if (!ts.isStringLiteral(node.initializer) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(node.initializer.text) ||
        !ts.isObjectLiteralExpression(node.parent)) return false;
    const properties = node.parent.properties.filter(p => ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p));
    if (properties.length !== node.parent.properties.length) return false;
    const fields = properties.map(p => p.name.getText(source).replace(/^['"]|['"]$/g, '')).sort().join(',');
    return fields === 'beforeSha256,machine,outcome,proof' || fields === 'doctor,machine,status,sync' ||
      fields === 'additional,globalRoot,machine,projects,repos,transcriptRoots,version' || fields === 'core,machine' ||
      fields === 'core,handler,machine,node,tree';
  };
  const walk = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node)) {
      const key = node.name.getText(source).replace(/^['"]|['"]$/g, '');
      const value = node.initializer;
      const machineSummary = ts.isObjectLiteralExpression(node.parent) && ['id', 'name'].every(required => node.parent.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText(source) === required));
      if (machineSummary && ['host', 'target'].includes(key) && ts.isStringLiteral(value) && !value.text.startsWith('/')) check(value, value.text);
      const machineConfig = key === 'name' && ts.isObjectLiteralExpression(node.parent)
        && node.parent.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText(source) === 'runtime');
      const machineProperty = ['machine', 'machineName', 'on', 'spider.machine'].includes(key)
        && !(key === 'machine' && (isClockMachine(node) || isDeployMachineIdentity(node)));
      if ((machineConfig || machineProperty) && ts.isStringLiteral(value) && value.text !== 'spider.machine') check(value, value.text);
      // Rate-table model aliases are not machine aliases.
      const modelRates = ts.isObjectLiteralExpression(node.parent) && node.parent.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText(source) === 'tiers');
      if (key === 'aliases' && !modelRates && ts.isArrayLiteralExpression(value)) for (const alias of value.elements) if (ts.isStringLiteral(alias)) check(alias, alias.text);
      if (key === 'aliases' && ts.isObjectLiteralExpression(value)) for (const mapping of value.properties) if (ts.isPropertyAssignment(mapping)) {
        check(mapping.name, mapping.name.getText(source).replace(/^['"]|['"]$/g, ''));
        if (ts.isArrayLiteralExpression(mapping.initializer)) for (const alias of mapping.initializer.elements) if (ts.isStringLiteral(alias)) check(alias, alias.text);
      }
    }
    if (ts.isAsExpression(node) && /\bMachineName$/.test(node.type.getText(source)) && ts.isStringLiteral(node.expression)) check(node.expression, node.expression.text);
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) && /[/\\]ssh(?:\.exe)?$/i.test(node.arguments[0].text)) {
      failures.push(`${file}: direct absolute SSH executable is forbidden in tests`);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      for (const label of node.text.matchAll(/spider\.machine=([\w.-]+)/g)) check(node, label[1]);
      const parentKey = ts.isPropertyAssignment(node.parent) ? node.parent.name.getText(source) : '';
      const outputAssertion = ts.isCallExpression(node.parent) && ts.isPropertyAccessExpression(node.parent.expression) && node.parent.expression.name.text === 'toBe';
      const testTitle = ts.isCallExpression(node.parent) && node.parent.arguments[0] === node && /^(?:it|test|describe)(?:\.(?:only|skip|todo))?$/.test(node.parent.expression.getText(source));
      if (!testTitle && !['stdout', 'stderr', 'name', 'task', 'text'].includes(parentKey) && !outputAssertion && /\bssh\b/.test(node.text)) {
        let commands: string[][] = [];
        try { commands = shellCommands(node.text); } catch { /* Deliberately malformed parser inputs never execute. */ }
        for (const argv of commands) if (commandName(argv[0]) === 'ssh') {
          for (const route of parseSshDestinations(argv.slice(1))) if (!route.ambiguous) check(node, route.host);
        }
      }
      // Also cover destinations embedded in nested shell/program strings.
      if (!testTitle && !/^git\+ssh:\/\//.test(node.text) && /\b(?:ssh|scp|rsync)\b|sshBinary/.test(node.text)) {
        for (const name of node.text.match(/(?<![\w.-])(?:remote|elsewhere|managed(?:-alias|\.example)?|alias|new-machine|other|host)(?![\w.-])/g) ?? []) check(node, name);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return failures;
}

it('distinguishes clock identities from machine and SSH destinations', () => {
  const text = [
    'const clock: Hlc = { ms: 1, count: 0, stream: "s", machine: "id-1" };',
    'compareHlc({ ...clock, machine: "clock-identity" }, clock);',
    'const destination = { ms: 1, count: 0, stream: "s", machine: "unsafe.example" };',
    'const selection = { on: "unsafe.example" };',
    'const command = "ssh unsafe.example";',
  ].join('\n');
  expect(scanTestSource('fixture.test.ts', text)).toEqual([
    'fixture.test.ts:3: unreserved test machine unsafe.example',
    'fixture.test.ts:4: unreserved test machine unsafe.example',
    'fixture.test.ts:5: unreserved test machine unsafe.example',
  ]);
}, 5000);

it('recognizes deploy machine IDs without exempting UUID destinations', () => {
  const id = '00000000-0000-4000-8000-000000000003';
  const text = [
    `const health = { machine: "${id}", doctor: "ok", status: "ok", sync: "ok" };`,
    `const peer = { machine: "${id}", outcome: "held", proof: null, beforeSha256: "x" };`,
    `const route = { machine: "${id}" };`,
    'const badHealth = { machine: "unsafe.example", doctor: "ok", status: "ok", sync: "ok" };',
  ].join('\n');
  expect(scanTestSource('fixture.test.ts', text)).toEqual([
    `fixture.test.ts:3: unreserved test machine ${id}`,
    'fixture.test.ts:4: unreserved test machine unsafe.example',
  ]);
});

it.each([
  ['collector identity with shorthand', 'const value = { version: 1 as const, machine: "00000000-0000-4000-8000-000000000003", globalRoot, projects: [], repos: [], transcriptRoots: [], additional: [] };', []],
  ['collector identity with an extra field', 'const value = { version: 1 as const, machine: "00000000-0000-4000-8000-000000000003", globalRoot, projects: [], repos: [], transcriptRoots: [], additional: [], extra: true };', ['fixture.test.ts:1: unreserved test machine 00000000-0000-4000-8000-000000000003']],
  ['collector identity with a non-UUID', 'const value = { version: 1 as const, machine: "unsafe.example", globalRoot, projects: [], repos: [], transcriptRoots: [], additional: [] };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['peer identity', 'const value = { machine: "00000000-0000-4000-8000-000000000003", core: "extra" };', []],
  ['peer identity with an extra field', 'const value = { machine: "00000000-0000-4000-8000-000000000003", core: "extra", extra: true };', ['fixture.test.ts:1: unreserved test machine 00000000-0000-4000-8000-000000000003']],
  ['peer identity with a non-UUID', 'const value = { machine: "unsafe.example", core: "extra" };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['peer identity with a spread', 'const value = { machine: "00000000-0000-4000-8000-000000000003", core: "extra", ...other };', ['fixture.test.ts:1: unreserved test machine 00000000-0000-4000-8000-000000000003']],
  ['peer identity with a method', 'const value = { machine: "00000000-0000-4000-8000-000000000003", core: "extra", other() {} };', ['fixture.test.ts:1: unreserved test machine 00000000-0000-4000-8000-000000000003']],
  ['installed build identity', 'const value = { machine: "00000000-0000-4000-8000-000000000003", core: "x", tree: "x", handler: "x", node };', []],
  ['installed build with a hostname', 'const value = { machine: "unsafe.example", core: "x", tree: "x", handler: "x", node };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['installed build with an extra field', 'const value = { machine: "00000000-0000-4000-8000-000000000003", core: "x", tree: "x", handler: "x", node, extra: true };', ['fixture.test.ts:1: unreserved test machine 00000000-0000-4000-8000-000000000003']],
])('checks deploy %s', (_name, text, expected) => {
  expect(scanTestSource('fixture.test.ts', text)).toEqual(expected);
});

it.each([
  ['machine', 'const selection = { machine: "unsafe.example" };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['machineName', 'const selection = { machineName: "unsafe.example" };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['on', 'const selection = { on: "unsafe.example" };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['quoted label key', 'const selection = { "spider.machine": "unsafe.example" };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['runtime name', 'const box = { name: "unsafe.example", runtime: "node" };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['summary destinations', 'const box = { id: "1", name: "x", host: "unsafe.example", target: "other.example" };', [
    'fixture.test.ts:1: unreserved test machine unsafe.example', 'fixture.test.ts:1: unreserved test machine other.example',
  ]],
  ['alias array', 'const config = { aliases: ["unsafe.example"] };', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['alias mapping', 'const config = { aliases: { "unsafe.example": ["other.example"] } };', [
    'fixture.test.ts:1: unreserved test machine unsafe.example', 'fixture.test.ts:1: unreserved test machine other.example',
  ]],
  ['machine type assertion', 'const box = "unsafe.example" as MachineName;', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['SSH command', 'const command = "ssh unsafe.example";', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['escaped SSH command', 'const command = "s\\u0073h unsafe.example";', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['SSH template head', 'const command = `ssh unsafe.example ${argument}`;', ['fixture.test.ts:1: unreserved test machine unsafe.example']],
  ['absolute SSH executable', 'run("/usr/bin/ssh", []);', ['fixture.test.ts: direct absolute SSH executable is forbidden in tests']],
  ['nested copy destination', 'const command = "scp remote:/file box.invalid:/file";', ['fixture.test.ts:1: unreserved test machine remote']],
])('preserves detection of %s', (_name, text, expected) => {
  expect(scanTestSource('fixture.test.ts', text)).toEqual(expected);
}, 5000);

async function findTestFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        // Hidden folders hold per-process test folders that other workers delete mid-walk.
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') await walk(path);
      } else if (/\.(?:ts|mts|js|mjs)$/.test(path) && /(?:^|[\\/])__tests__[\\/]|\.(?:test|spec)\./.test(path)) {
        files.push(path);
      }
    }
  };
  await walk('packages');
  return files;
}

it('lists package tests without entering hidden or dependency folders', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'reserved-scan-'));
  try {
    for (const file of [
      'packages/a/src/__tests__/kept.test.ts',
      'packages/a/.spider/work/1/__tests__/temporary.test.ts',
      'packages/a/node_modules/b/__tests__/dependency.test.ts',
    ]) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), '');
    }
    expect(await findTestFiles(root)).toEqual([join('packages', 'a', 'src', '__tests__', 'kept.test.ts')]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 5000);

let listedFiles: Promise<readonly string[]> | undefined;
function listTestFiles(): Promise<readonly string[]> {
  return listedFiles ??= findTestFiles(resolve('.')).then(files => files
    .filter(file => file !== 'packages/herdr/src/__tests__/reserved-machines.test.ts'));
}

const partitionCount = 8;
function partitionFor(file: string): number {
  let hash = 0;
  for (let i = 0; i < file.length; i++) hash = (Math.imul(hash, 31) + file.charCodeAt(i)) >>> 0;
  return hash % partitionCount;
}

it.each(Array.from({ length: partitionCount }, (_, index) => index))(
  'package test machine names and SSH destinations use reserved domains (part %i)', async (partition) => {
    const failures: string[] = [];
    let scanned = 0;
    for (const file of await listTestFiles()) {
      if (partitionFor(file) !== partition) continue;
      failures.push(...scanTestSource(file, await readFile(file, 'utf8')));
      scanned++;
    }
    expect(scanned).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  },
);
