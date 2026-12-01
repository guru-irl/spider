import { expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve('packages/host/src');
// These are not pi contexts. Restrict adapters to the files that own them.
const otherShutdowns: Record<string, readonly string[]> = {
  'roam/relocate-control.ts': ['input'],
  'roam/control.ts': ['ports'],
  'herdr/child.ts': ['monitor'],
  'loop/index.ts': ['this', 'scheduler'],
  'extension.ts': ['accounting'],
};

function directShutdowns(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const matches: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'shutdown') {
      const receiver = node.expression.expression;
      // Explicitly cover ctx?.shutdown(), context.shutdown(), and
      // input.context()?.shutdown(); unknown receivers also need review.
      const isContext = ts.isIdentifier(receiver) && /^(ctx|context|.*Context)$/.test(receiver.text)
        || ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression) && receiver.expression.name.text === 'context';
      const allowed = (ts.isIdentifier(receiver) || receiver.kind === ts.SyntaxKind.ThisKeyword)
        && (['scheduler', 'accounting'].includes(receiver.getText(source)) || (otherShutdowns[file] ?? []).includes(receiver.getText(source)));
      if (isContext || !allowed) matches.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return matches;
}

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return /\.(?:[cm]?[jt]s|tsx)$/.test(entry.name) && !/\.test\.[cm]?[jt]s$/.test(entry.name) ? [path] : [];
  });
}

it('recognizes the context forms without mistaking other shutdown methods', () => {
  const sample = 'ctx?.shutdown(); context.shutdown(); input.context()?.shutdown(); scheduler.shutdown(); accounting.shutdown();';
  expect(directShutdowns('loop/index.ts', sample)).toEqual([
    'loop/index.ts:1: ctx?.shutdown()',
    'loop/index.ts:1: context.shutdown()',
    'loop/index.ts:1: input.context()?.shutdown()',
  ]);
  expect(directShutdowns('extension.ts', 'accounting.shutdown()')).toEqual([]);
});

it('routes pi context shutdowns through the intent helper', () => {
  const violations = sources(root).filter(path => relative(root, path) !== 'shutdown-intent.ts')
    .flatMap(path => directShutdowns(relative(root, path), readFileSync(path, 'utf8')));
  expect(violations).toEqual([]);
});
