// SPDX-License-Identifier: MIT
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';

export async function canShareFixtureSource(source, root) {
  const ts = (await import('typescript')).default;
  const parsed = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let safe = parsed.parseDiagnostics.length === 0;
  const imports = [];
  const checkSpecifier = node => {
    if (!node || !ts.isStringLiteral(node)) { safe = false; return; }
    const spec = node.text;
    if (spec.startsWith('node:')) return;
    if (!isAbsolute(spec)) { safe = false; return; }
    const name = relative(root, spec).replaceAll('\\', '/');
    if (!name.startsWith('packages/') && !name.startsWith('scripts/')) safe = false;
    else imports.push(spec);
  };
  const visit = node => {
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) safe = false;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) && node.moduleSpecifier) checkSpecifier(node.moduleSpecifier);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require'
      || ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'require')) {
      if (node.arguments.length !== 1) safe = false;
      else checkSpecifier(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  if (!safe) return false;
  const physicalRoot = await realpath(root);
  for (const spec of imports) {
    try {
      const name = relative(physicalRoot, await realpath(spec)).replaceAll('\\', '/');
      if (!name.startsWith('packages/') && !name.startsWith('scripts/')) return false;
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  return true;
}
